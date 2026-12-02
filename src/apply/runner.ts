/**
 * Browser execution of `ready` applications.
 *
 * Per job: load the embed form → upload resume (tailored if approved, else the base PDF) →
 * fill every resolved field → fill built-in widgets (location, phone country, employment,
 * education, voluntary demographics) → stop if a required field is still empty → read every
 * field back and compare → screenshot → submit (unless dry run) → handle the emailed security
 * code (Gmail auto-read or the agent asks the user) → record the outcome.
 *
 * runApplyBatch runs several tabs that fill forms in parallel but pass a single SubmitQueue,
 * so submissions go out one at a time with a random 15–45 s gap. It never bypasses CAPTCHAs:
 * a visible challenge stops the whole batch.
 */
import fs from "node:fs";
import path from "node:path";
import { Page } from "playwright";
import {
  companyDisplayName,
  fillTemplate,
  ResolvedField,
} from "../answers/resolver.js";
import { valuesMatch, waitForUpload } from "../browser/common.js";
import {
  detectEmailCodePrompt,
  enterEmailCode,
} from "../browser/email-code.js";
import { AshbyFormFiller } from "../browser/ashby-form/filler.js";
import {
  ChatAnswerer,
  executeNaukriApplication,
  NAUKRI_DAILY_CAP,
  NAUKRI_LOGIN_REQUIRED,
  naukriOutcomeChecker,
  naukriSubmittedSince,
} from "../browser/naukri/applier.js";
import { isNaukriToken, NAUKRI_PREFIX } from "../discovery/naukri.js";
import type { PlatformId } from "../platforms.js";
import { LegacyFormFiller } from "../browser/legacy-form/filler.js";
import {
  NewFormFiller,
  selectComboboxOption,
} from "../browser/new-form/filler.js";
import {
  fillEducationHistory,
  fillEmploymentHistory,
} from "../browser/new-form/history.js";
import {
  detectFormTemplate,
  detectVisibleCaptcha,
} from "../browser/template-detector.js";
import { FormTemplate, SPAM_FLAG, SubmitOutcome, TemplateFiller } from "../browser/types.js";
import { Profile, Settings } from "../config/schemas.js";
import {
  ClaimedApplication,
  GreenhouseRepo,
  isoStartOfLocalDay,
} from "../db/queries.js";
import { jobKey } from "../matching/triage.js";
import { logger } from "../logger.js";
import { consumeEmailCode, readStatus, writeStatus } from "./status.js";
import { GmailCodeReader, gmailCredentials } from "./gmail-code.js";
import { getApprovedCoverParagraph } from "../answers/cover-paragraph.js";
import { getTailoredResume } from "../resume/plan.js";
import { refreshDashboard } from "../dashboard/server.js";

export interface ApplyOptions {
  submit: boolean;
  limit?: number;
  boardToken?: string;
  jobId?: number;
  noDelay?: boolean;
  confirmTimeoutMs?: number;
  /** Skip jobs already dry-run since this ISO time (so a dry-run session moves forward). */
  dryRunSince?: string;
  /** Unattended mode: answers new Naukri chatbot questions in-process. */
  chatAnswerer?: ChatAnswerer;
  /** Platform run (`apply --platform …`): only its jobs (Naukri: recommended first), its daily cap. */
  platform?: PlatformId;
}

export interface SingleApplyResult {
  board_token: string;
  job_id: number;
  company?: string;
  title?: string;
  status: string;
  screenshot_path?: string;
  mismatches?: Array<{
    field: string;
    expected: string;
    actual: string | null;
  }>;
  error?: string;
}

/** One filler per form template. A new ATS adds its template here (docs/ADDING-AN-ATS.md). */
export function getFillerForTemplate(template: FormTemplate): TemplateFiller {
  if (template === "ashby") return new AshbyFormFiller();
  return template === "legacy" ? new LegacyFormFiller() : new NewFormFiller();
}

function renderCoverLetter(
  profile: Profile,
  app: ClaimedApplication,
  artifactDir: string,
  repo: GreenhouseRepo,
): string | null {
  const tpl = profile.documents.cover_letter_template;
  if (!tpl || !fs.existsSync(path.resolve(tpl))) return null;
  const text = fillTemplate(fs.readFileSync(path.resolve(tpl), "utf8"), {
    company: companyDisplayName(app),
    title: app.title,
    total_years: String(profile.experience.total_years),
    full_name: `${profile.personal.first_name} ${profile.personal.last_name}`,
    email: profile.personal.email,
    phone: `${profile.personal.phone.country_code} ${profile.personal.phone.number}`,
    job_paragraph: getApprovedCoverParagraph(
      repo,
      profile.version,
      app.board_token,
      app.job_id,
    ),
  })
    // Without a paragraph, drop its empty line instead of leaving a gap.
    .replace(/\n{3,}/g, "\n\n");
  const out = path.join(artifactDir, "cover-letter.txt");
  fs.writeFileSync(out, text, "utf8");
  return out;
}

async function waitForEmailCode(
  page: Page,
  filler: TemplateFiller,
  app: ClaimedApplication,
  settings: Settings,
  confirmTimeoutMs: number,
  submittedAt: Date,
): Promise<SubmitOutcome> {
  const deadline = Date.now() + settings.apply.email_code_wait_ms;
  const company = companyDisplayName(app);
  const creds = gmailCredentials();
  let gmail: GmailCodeReader | null = creds ? new GmailCodeReader(creds) : null;
  let message = gmail
    ? `Reading the security code for ${company} — ${app.title} from Gmail automatically. If that fails, paste it with: email-code <code>.`
    : `Greenhouse emailed a security code for ${company} — ${app.title}. Paste it with: email-code <code> (or type it in the browser window).`;
  let nextGmailPoll = 0;

  const tryCode = async (code: string): Promise<SubmitOutcome | null> => {
    await enterEmailCode(page, code).catch((err) =>
      // Submitting the code often navigates to the confirmation page mid-call.
      logger.debug({ err: String(err) }, "Page changed while entering the code"),
    );
    // The code prompt stays on screen briefly after resubmitting, so an immediate
    // "email_code" reading is not a rejection; keep checking until the deadline.
    const until = Date.now() + confirmTimeoutMs;
    while (Date.now() < until) {
      try {
        const outcome = await filler.detectOutcome(page, 3000);
        if (outcome.outcome === "submitted" || outcome.outcome === "captcha")
          return outcome;
      } catch {
        // Navigation in progress: wait for the new page, then check again.
        await page.waitForLoadState("domcontentloaded").catch(() => undefined);
      }
      await page.waitForTimeout(1000);
    }
    return null;
  };

  try {
    while (Date.now() < deadline) {
      writeStatus(settings.work_dir, {
        state: "awaiting_email_code",
        pid: process.pid,
        current: {
          job_key: jobKey(app.board_token, app.job_id),
          company,
          title: app.title,
        },
        message,
      });

      // The user may have typed the code into the browser directly.
      if (!(await detectEmailCodePrompt(page))) {
        const outcome = await filler.detectOutcome(page, 2000);
        if (outcome.outcome !== "timeout" && outcome.outcome !== "email_code")
          return outcome;
      }

      const manual = consumeEmailCode(settings.work_dir);
      if (manual) {
        const outcome = await tryCode(manual);
        if (outcome) return outcome;
        message = `That code was not accepted for ${company}. Paste the new code with: email-code <code>`;
      } else if (gmail && Date.now() >= nextGmailPoll) {
        nextGmailPoll = Date.now() + 5000;
        let found: { uid: number; code: string } | null = null;
        try {
          found = await gmail.findCode(submittedAt, company);
        } catch (err) {
          logger.warn(
            { err: String(err) },
            "gmail: reading failed; falling back to manual code entry",
          );
          await gmail.close();
          gmail = null;
          message = `Could not read Gmail. Greenhouse emailed a security code for ${company} — ${app.title}. Paste it with: email-code <code> (or type it in the browser window).`;
        }
        // Entering the code is a page action, not a Gmail problem: keep it outside that catch.
        if (found && gmail) {
          gmail.markUsed(found.uid);
          logger.info({ company }, "gmail: security code found, entering it");
          const outcome = await tryCode(found.code);
          if (outcome) return outcome;
          logger.warn({ company }, "gmail: code not confirmed yet; checking for a newer one");
        }
      }
      await page.waitForTimeout(2000).catch(() => undefined);
    }
  } finally {
    await gmail?.close();
  }
  return {
    outcome: "email_code",
    details: "No security code received in time",
  };
}

/** Fills the job-boards form's built-in widgets when present and not already answered. */
async function fillStandardExtras(
  page: Page,
  profile: Profile,
  resolved: ResolvedField[],
): Promise<void> {
  const handled = new Set(resolved.map((r) => r.field_name));
  const extras: Array<{ id: string; value: string; skipIf: string[] }> = [
    {
      id: "country",
      value: profile.personal.location.country,
      skipIf: ["country"],
    },
    {
      id: "candidate-location",
      value: profile.personal.location.city,
      skipIf: ["location", "candidate-location"],
    },
  ];
  for (const x of extras) {
    if (x.skipIf.some((k) => handled.has(k))) continue;
    const loc = page.locator(`[id="${x.id}"]`);
    if (
      (await loc.count()) === 0 ||
      !(await loc
        .first()
        .isVisible()
        .catch(() => false))
    )
      continue;
    try {
      await selectComboboxOption(page, loc.first(), x.value);
    } catch (err) {
      logger.warn(
        { field: x.id, err: String(err).split("\n")[0] },
        "Standard field fill error",
      );
    }
  }
}

const DEMOGRAPHIC_LABEL =
  /gender|race|ethnic|veteran|disab|sexual orientation|pronoun|transgender|lgbt|demographic/i;
const DECLINE_OPTION =
  /(don'?t|do not) wish|prefer not|decline|not to (say|answer|disclose|self)|rather not/i;

/**
 * Company-specific voluntary demographic surveys (e.g. MongoDB's "Gender Identity") that the
 * job API doesn't list. Answers with the profile's chosen value, else the "decline" option,
 * and ticks the survey's data-processing consent box. Never touches non-demographic fields.
 */
async function fillVoluntaryDemographics(
  page: Page,
  profile: Profile,
  known: Set<string>,
): Promise<void> {
  const targets = await page.evaluate(
    (knownIds) => {
      const out: Array<{ id: string; label: string }> = [];
      for (const el of document.querySelectorAll<HTMLInputElement>(
        "input[role='combobox']",
      )) {
        if (!el.id || knownIds.includes(el.id)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const byFor =
          document.querySelector(`label[for="${CSS.escape(el.id)}"]`)
            ?.textContent ?? "";
        const byAria = (el.getAttribute("aria-labelledby") ?? "")
          .split(/\s+/)
          .map((id) =>
            id ? (document.getElementById(id)?.textContent ?? "") : "",
          )
          .join(" ");
        const label = byFor || byAria || el.getAttribute("aria-label") || "";
        let node: HTMLElement | null = el;
        let selected = false;
        for (let i = 0; i < 5 && node && !selected; i++) {
          node = node.parentElement;
          selected = Boolean(
            node?.querySelector(
              '[class*="single-value"], [class*="multi-value"]',
            ),
          );
        }
        if (!selected) out.push({ id: el.id, label: label.trim() });
      }
      return out;
    },
    [...known],
  );

  const d = profile.demographics;
  for (const t of targets) {
    if (!DEMOGRAPHIC_LABEL.test(t.label)) continue;
    const preferred = /gender/i.test(t.label)
      ? d.gender
      : /race|ethnic/i.test(t.label)
        ? d.race_ethnicity
        : /veteran/i.test(t.label)
          ? d.veteran_status
          : /disab/i.test(t.label)
            ? d.disability_status
            : undefined;
    try {
      const loc = page.locator(`[id="${t.id.replace(/"/g, '\\"')}"]`).first();
      await loc.click();
      const options = page.locator('[role="option"]:visible');
      await options
        .first()
        .waitFor({ state: "visible", timeout: 2000 })
        .catch(() => undefined);
      const texts = await options.allInnerTexts().catch(() => [] as string[]);
      let idx = preferred
        ? texts.findIndex(
            (x) => x.trim().toLowerCase() === preferred.toLowerCase(),
          )
        : -1;
      if (idx < 0) idx = texts.findIndex((x) => DECLINE_OPTION.test(x));
      if (idx < 0) {
        await page.keyboard.press("Escape").catch(() => undefined);
        logger.warn(
          { field: t.label },
          "Demographic question has no decline option; leaving it",
        );
        continue;
      }
      await options.nth(idx).click();
      logger.info(
        { field: t.label, answer: texts[idx].trim() },
        "Answered voluntary demographic question",
      );
    } catch (err) {
      logger.warn(
        { field: t.label, err: String(err).split("\n")[0] },
        "Demographic fill error",
      );
    }
  }

  // GDPR consents some forms require before they accept a submission: processing of the
  // application itself, and of the (declined) survey answers. Optional consents such as
  // keeping data for future roles are left unticked.
  const consent = page.locator(
    'input[type="checkbox"][name^="gdpr_demographic_data_consent"]:visible, input[type="checkbox"][name^="gdpr_processing_consent"]:visible',
  );
  for (let i = 0; i < (await consent.count()); i++) {
    await consent
      .nth(i)
      .check({ force: true })
      .catch(() => undefined);
  }
}

/**
 * Waits (up to apply.captcha_wait_ms) for the user to solve a CAPTCHA that appeared after
 * Submit, in the open browser window. The tool never interacts with the challenge; it only
 * watches the page and reports the outcome once the challenge is gone. The status file tells
 * the agent to ask the user.
 */
async function waitForHumanCaptcha(
  page: Page,
  filler: Pick<TemplateFiller, "detectOutcome">,
  app: ClaimedApplication,
  settings: Settings,
  reason?: string,
): Promise<SubmitOutcome> {
  const company = companyDisplayName(app);
  const spam = reason?.startsWith(SPAM_FLAG) ?? false;
  const message = spam
    ? `${company} — ${app.title}: the site flagged the submission as possible spam. Please check the form in the browser window (the tab is in front) and press Submit yourself; the application continues automatically.`
    : `A CAPTCHA appeared when submitting ${company} — ${app.title}. Please solve it in the browser window (the tab is in front); the application continues automatically.`;
  logger.warn(
    { company, title: app.title },
    spam
      ? "Spam flag after submit: waiting for the user to resubmit in the browser"
      : "CAPTCHA after submit: waiting for the user to solve it in the browser",
  );
  await page.bringToFront().catch(() => undefined);
  const deadline = Date.now() + settings.apply.captcha_wait_ms;
  try {
    while (Date.now() < deadline) {
      writeStatus(settings.work_dir, {
        state: "awaiting_captcha",
        pid: process.pid,
        current: { job_key: jobKey(app.board_token, app.job_id), company, title: app.title },
        message,
      });
      try {
        const outcome = await filler.detectOutcome(page, 3000);
        if (outcome.outcome !== "captcha" && outcome.outcome !== "timeout") return outcome;
      } catch {
        // The page is navigating (the form was sent after the challenge): check again.
        await page.waitForLoadState("domcontentloaded").catch(() => undefined);
      }
      await page.waitForTimeout(1000);
    }
    return { outcome: "captcha", details: spam ? reason : "CAPTCHA not solved in time" };
  } finally {
    writeStatus(settings.work_dir, {
      state: "running",
      pid: process.pid,
      current: { job_key: jobKey(app.board_token, app.job_id), company, title: app.title },
    });
  }
}

export async function executeApplicationOnPage(
  page: Page,
  app: ClaimedApplication,
  profile: Profile,
  settings: Settings,
  repo: GreenhouseRepo,
  options: {
    submit: boolean;
    confirmTimeoutMs?: number;
    /** Serializes the submit step across parallel workers; resolves to a release fn, or null to abort. */
    submitGate?: () => Promise<((sent: boolean) => void) | null>;
    chatAnswerer?: ChatAnswerer;
  },
): Promise<SingleApplyResult> {
  const base = {
    board_token: app.board_token,
    job_id: app.job_id,
    company: companyDisplayName(app),
    title: app.title,
  };
  const artifactDir = path.resolve(
    settings.artifacts_dir,
    `${app.board_token}-${app.job_id}`,
  );
  fs.mkdirSync(artifactDir, { recursive: true });
  const confirmTimeoutMs =
    options.confirmTimeoutMs ?? settings.apply.confirm_timeout_ms;

  const finish = (
    status: string,
    extra: Partial<SingleApplyResult> & {
      submitted_at?: string;
      confirmation?: string;
    } = {},
  ): SingleApplyResult => {
    repo.upsertApplication({
      board_token: app.board_token,
      job_id: app.job_id,
      status,
      screenshot_path: extra.screenshot_path ?? null,
      submitted_at: extra.submitted_at ?? null,
      confirmation: extra.confirmation ?? null,
      error: extra.error ?? null,
      missing_fields_json: null,
    });
    const { submitted_at: _s, confirmation: _c, ...rest } = extra;
    return { ...base, status, ...rest };
  };

  // Never submit without the resume: fail before touching the page.
  const variant =
    app.resume_variant ?? Object.keys(profile.documents.resumes)[0];
  const basePath = profile.documents.resumes[variant];
  if (!basePath || !fs.existsSync(path.resolve(basePath))) {
    return finish("failed", {
      error: `resume_missing: ${basePath ?? variant}`,
    });
  }
  // An approved tailored resume for this job wins; otherwise the base PDF.
  const tailored = await getTailoredResume(repo, profile, settings, app.board_token, app.job_id).catch((err) => {
    logger.warn({ err: String(err) }, "Tailored resume unavailable; using the base resume");
    return null;
  });
  const resumePath = tailored ?? basePath;
  if (tailored) logger.info({ job: app.job_id }, "Using tailored resume");

  try {
    // Naukri is a logged-in job platform with a chatbot instead of a form (src/browser/naukri/).
    if (isNaukriToken(app.board_token)) {
      return await executeNaukriApplication(page, app, profile, settings, repo, {
        submit: options.submit,
        artifactDir,
        base,
        finish,
        submitGate: options.submitGate,
        chatAnswerer: options.chatAnswerer,
        waitForCaptcha: () => waitForHumanCaptcha(page, naukriOutcomeChecker, app, settings),
      });
    }

    page.setDefaultTimeout(8000);
    await page.goto(app.apply_url, {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });
    await page
      .waitForLoadState("networkidle", { timeout: 8000 })
      .catch(() => undefined);

    if (await detectVisibleCaptcha(page)) {
      return finish("blocked_captcha", {
        error: "Visible CAPTCHA challenge detected on load",
      });
    }

    const template = await detectFormTemplate(page);
    const filler = getFillerForTemplate(template);

    const resolved: ResolvedField[] = app.answers_json
      ? JSON.parse(app.answers_json)
      : [];

    // 1. Upload resume first, so any resume auto-fill is then overwritten by our values.
    const uploaded = await filler.uploadResume(page, resumePath);
    const resumeRequired = resolved.some(
      (f) => f.value === "__RESUME__" && f.required,
    );
    if (!uploaded && resumeRequired) {
      return finish("failed", { error: "resume_input_not_found" });
    }

    // 2. Fill all pre-resolved fields (cover letter rendered from the template).
    // One broken field must not abort the form: required ones are caught by read-back.
    for (const field of resolved) {
      try {
        if (field.value === "__COVER_LETTER__") {
          const coverPath = renderCoverLetter(profile, app, artifactDir, repo);
          if (!coverPath) {
            if (field.required)
              return finish("failed", {
                error: "cover_letter_template_missing",
              });
            continue;
          }
          await filler.fillField(page, { ...field, value: coverPath });
          continue;
        }
        const ok = await filler.fillField(page, field);
        if (!ok && field.required) {
          logger.warn(
            { field: field.field_name },
            "Could not fill required field",
          );
        }
      } catch (err) {
        logger.warn(
          { field: field.field_name, err: String(err).split("\n")[0] },
          "Field fill error",
        );
      }
    }

    // 2c. Standard widgets the API doesn't list (phone country, location autocomplete).
    // After the fields, so typing the phone number can't reset the country picker.
    // Greenhouse-only widgets (another ATS whose questions list every field skips these).
    if (template !== "ashby") {
      await fillStandardExtras(page, profile, resolved);
      await fillEmploymentHistory(page, profile);
      await fillEducationHistory(page, profile);
      await fillVoluntaryDemographics(
        page,
        profile,
        new Set(
          resolved
            .map((r) => r.field_name)
            .concat(["country", "candidate-location"]),
        ),
      );
    }

    // 3. Newly revealed conditional required fields → stop (never guess).
    const conditionalMissing = await filler.findUnresolvedRequiredFields(
      page,
      resolved,
    );
    if (conditionalMissing.length > 0) {
      await page
        .screenshot({
          path: path.join(artifactDir, "form-incomplete.png"),
          fullPage: true,
        })
        .catch(() => undefined);
      repo.upsertApplication({
        board_token: app.board_token,
        job_id: app.job_id,
        status: "skipped:conditional_unresolved",
        missing_fields_json: JSON.stringify(conditionalMissing),
        error: `Conditional required fields unresolved: ${conditionalMissing.join(", ")}`,
      });
      return {
        ...base,
        status: "skipped:conditional_unresolved",
        error: conditionalMissing.join(", "),
      };
    }

    // 4. Read back every field.
    const mismatches: Array<{
      field: string;
      expected: string;
      actual: string | null;
    }> = [];
    for (const field of resolved) {
      if (field.type === "input_file") continue;
      const actual = await filler.readBackField(page, field);
      if (!valuesMatch(field.value, actual, field)) {
        mismatches.push({
          field: field.field_name,
          expected: field.value,
          actual,
        });
      }
    }

    // 5. Evidence: screenshot + submitted values.
    const screenshotPath = path.join(artifactDir, "form.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    fs.writeFileSync(
      path.join(artifactDir, "answers.json"),
      JSON.stringify(
        { url: app.apply_url, template, resolved, mismatches },
        null,
        2,
      ),
      "utf8",
    );

    const requiredMismatches = mismatches.filter((m) =>
      resolved.find((r) => r.field_name === m.field && r.required),
    );
    if (requiredMismatches.length > 0) {
      const res = finish(options.submit ? "failed" : "ready", {
        screenshot_path: screenshotPath,
        error: `Read-back mismatch on required fields: ${requiredMismatches.map((m) => m.field).join(", ")}`,
      });
      if (!options.submit) {
        repo.upsertApplication({
          board_token: app.board_token,
          job_id: app.job_id,
          status: "ready",
          last_dry_run_at: new Date().toISOString(),
          error: res.error,
        });
        return { ...res, status: "dry_run_mismatch", mismatches };
      }
      return { ...res, mismatches };
    }

    if (!options.submit) {
      repo.upsertApplication({
        board_token: app.board_token,
        job_id: app.job_id,
        status: "ready",
        screenshot_path: screenshotPath,
        last_dry_run_at: new Date().toISOString(),
        error: null,
      });
      return {
        ...base,
        status: "dry_run_ok",
        screenshot_path: screenshotPath,
        mismatches,
      };
    }

    // 5b. Never submit before the resume upload has finished ("Resume/CV is required").
    if (uploaded && !(await waitForUpload(page, resumePath, 30_000))) {
      await page.screenshot({ path: path.join(artifactDir, "form-incomplete.png"), fullPage: true }).catch(() => undefined);
      return finish("failed", {
        screenshot_path: screenshotPath,
        error: "resume_upload_incomplete: the resume was still uploading after 30 s; nothing was submitted",
      });
    }

    // 6. Submit exactly once, one form at a time across all workers (pacing + email codes).
    const release = options.submitGate
      ? await options.submitGate()
      : () => undefined;
    if (!release) {
      return finish("ready", {
        screenshot_path: screenshotPath,
        error: "Batch stopped before submit",
      });
    }
    let sent = false;
    try {
      // 'submitting' marks that a click may have happened, so a crash from here on is never retried.
      sent = true;
      repo.upsertApplication({
        board_token: app.board_token,
        job_id: app.job_id,
        status: "submitting",
      });
      const submittedAt = new Date().toISOString();
      await filler.submit(page);
      let outcome = await filler.detectOutcome(page, confirmTimeoutMs);

      // A CAPTCHA after Submit is never solved by the tool: keep the tab open and let the
      // user solve it in the browser, then continue with whatever the page shows.
      if (outcome.outcome === "captcha" && settings.apply.captcha_wait_ms > 0) {
        repo.upsertApplication({
          board_token: app.board_token,
          job_id: app.job_id,
          status: "awaiting_captcha",
          submitted_at: submittedAt,
        });
        outcome = await waitForHumanCaptcha(page, filler, app, settings, outcome.details);
      }

      if (outcome.outcome === "email_code") {
        repo.upsertApplication({
          board_token: app.board_token,
          job_id: app.job_id,
          status: "awaiting_email_code",
          submitted_at: submittedAt,
        });
        outcome = await waitForEmailCode(
          page,
          filler,
          app,
          settings,
          confirmTimeoutMs,
          new Date(submittedAt),
        );
        if (outcome.outcome === "email_code") {
          return finish("needs_email_code", {
            screenshot_path: screenshotPath,
            submitted_at: submittedAt,
            error: outcome.details ?? "Security code not provided",
          });
        }
      }

      await page
        .screenshot({
          path: path.join(artifactDir, "after-submit.png"),
          fullPage: true,
        })
        .catch(() => undefined);

      switch (outcome.outcome) {
        case "submitted":
          return finish("submitted", {
            screenshot_path: screenshotPath,
            submitted_at: submittedAt,
            confirmation: outcome.details ?? "confirmed",
          });
        case "captcha":
          // Not solved in time. Most forms only send after the CAPTCHA passes, but that
          // can't be verified here.
          return finish("unconfirmed", {
            screenshot_path: screenshotPath,
            submitted_at: submittedAt,
            error: outcome.details?.startsWith(SPAM_FLAG)
              ? "The site flagged the submission as possible spam and it was not resubmitted — apply by hand"
              : "CAPTCHA challenge appeared after submit and was not solved in time — verify manually",
          });
        case "timeout":
          return finish("unconfirmed", {
            screenshot_path: screenshotPath,
            submitted_at: submittedAt,
            error: outcome.details ?? "Timeout after submit",
          });
        default:
          return finish("failed", {
            screenshot_path: screenshotPath,
            error: outcome.details ?? "Validation error",
          });
      }
    } finally {
      release(sent);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error(
      { board_token: app.board_token, job_id: app.job_id, err: message },
      "Apply execution failed",
    );
    const current = repo.getApplication(app.board_token, app.job_id);
    // If we may already have clicked submit, never mark it retryable.
    if (
      current &&
      ["submitting", "awaiting_email_code", "awaiting_captcha"].includes(current.status)
    ) {
      return finish("unconfirmed", { error: message });
    }
    return finish("failed", { error: message });
  }
}

/**
 * One submit at a time, with a random pause between consecutive submissions.
 * Filling forms happens in parallel; only the gate is serialized.
 */
export class SubmitQueue {
  private tail: Promise<void> = Promise.resolve();
  private lastSentAt = 0;
  private nextDelayMs = 0;

  constructor(
    private readonly pickDelayMs: () => number,
    private readonly shouldStop: () => boolean,
    private readonly onPause?: (ms: number) => void,
  ) {}

  async acquire(): Promise<((sent: boolean) => void) | null> {
    let open!: () => void;
    const prev = this.tail;
    this.tail = new Promise<void>((r) => (open = r));
    await prev;
    const wait = this.lastSentAt
      ? this.lastSentAt + this.nextDelayMs - Date.now()
      : 0;
    if (wait > 0 && !this.shouldStop()) {
      this.onPause?.(wait);
      await new Promise((r) => setTimeout(r, wait));
    }
    if (this.shouldStop()) {
      open();
      return null;
    }
    let released = false;
    return (sent: boolean) => {
      if (released) return;
      released = true;
      if (sent) {
        this.lastSentAt = Date.now();
        this.nextDelayMs = this.pickDelayMs();
      }
      open();
    };
  }
}

export async function runApplyBatch(
  pages: Page | Page[],
  repo: GreenhouseRepo,
  profile: Profile,
  settings: Settings,
  options: ApplyOptions,
): Promise<SingleApplyResult[]> {
  const workers = Array.isArray(pages) ? pages : [pages];
  const recovered = repo.recoverStaleApplications();
  if (recovered.requeued || recovered.unconfirmed) {
    logger.info(recovered, "Recovered applications from an interrupted run");
  }

  let maxJobs = options.limit ?? settings.apply.daily_cap;
  if (options.submit) {
    // A platform run counts only its own submissions against its own cap (settings via platformSettings).
    const submittedToday = repo.countSubmittedSince(isoStartOfLocalDay(), options.platform);
    const remainingToday = settings.apply.daily_cap - submittedToday;
    if (remainingToday <= 0) {
      logger.warn(
        { daily_cap: settings.apply.daily_cap },
        "Daily cap reached; nothing submitted",
      );
      writeStatus(settings.work_dir, {
        state: "idle",
        message: "Daily cap reached",
      });
      return [];
    }
    maxJobs = Math.min(maxJobs, remainingToday);
  }

  const results: SingleApplyResult[] = [];
  let submitted = 0;
  let started = 0;
  let stop = false;
  const batchStartedAt = new Date().toISOString();
  // Naukri: one tab only (worker 0), its own daily cap, and no more claims once login is needed.
  let naukriBlocked =
    options.submit && naukriSubmittedSince(repo, isoStartOfLocalDay()) >= settings.naukri.daily_cap;

  const queue = new SubmitQueue(
    () => {
      if (options.noDelay) return 0;
      const { min_delay_ms: min, max_delay_ms: max } = settings.apply;
      return min + Math.floor(Math.random() * Math.max(0, max - min));
    },
    () => stop,
    (ms) =>
      logger.info(
        { seconds: Math.round(ms / 1000) },
        "Pausing before next submission",
      ),
  );

  // Fill workers must not hide a pending security-code prompt from the agent.
  const setRunning = (app: ClaimedApplication) => {
    const cur = readStatus(settings.work_dir);
    if ((cur?.state === "awaiting_email_code" || cur?.state === "awaiting_captcha" || cur?.state === "awaiting_chat_answer") && cur.pid === process.pid) return;
    writeStatus(settings.work_dir, {
      state: "running",
      pid: process.pid,
      current: {
        job_key: jobKey(app.board_token, app.job_id),
        company: companyDisplayName(app),
        title: app.title,
      },
      progress: { processed: results.length, limit: maxJobs, submitted },
    });
  };

  const worker = async (page: Page, n: number) => {
    // Stagger start-up so the first page loads don't fire at the same instant.
    if (n > 0) await new Promise((r) => setTimeout(r, n * 4000));
    while (!stop && started < maxJobs) {
      started++;
      const app = repo.claimNextReadyApplication({
        boardToken: options.boardToken,
        jobId: options.jobId,
        companyCap: profile.preferences.max_apps_per_company_per_30d,
        // A dry run leaves the job 'ready', so skip anything already dry-run in this batch.
        excludeDryRunSince: options.submit
          ? undefined
          : (options.dryRunSince ?? batchStartedAt),
        countAttempt: options.submit,
        excludeBoardPrefix: n > 0 || naukriBlocked ? NAUKRI_PREFIX : undefined,
        platform: options.platform,
      });
      if (!app) {
        started--;
        break;
      }
      setRunning(app);

      const res = await executeApplicationOnPage(
        page,
        app,
        profile,
        settings,
        repo,
        {
          submit: options.submit,
          confirmTimeoutMs: options.confirmTimeoutMs,
          submitGate: options.submit ? () => queue.acquire() : undefined,
          chatAnswerer: options.chatAnswerer,
        },
      );
      results.push(res);
      if (res.status === "submitted") submitted++;
      refreshDashboard(profile, settings); // keep generated/dashboard current after every application
      logger.info(
        { worker: n, job: `${res.company} — ${res.title}`, status: res.status },
        "Application processed",
      );

      if (res.status === "blocked_captcha" || res.error?.includes("CAPTCHA")) {
        logger.warn("Stopping batch: visible CAPTCHA challenge");
        stop = true;
      }
      if (res.error?.startsWith(NAUKRI_LOGIN_REQUIRED) || res.error?.startsWith(NAUKRI_DAILY_CAP)) {
        logger.warn({ reason: res.error }, "Skipping further Naukri jobs in this batch");
        naukriBlocked = true;
      }
      if (res.error?.startsWith("resume_missing")) {
        logger.error(res.error);
        stop = true;
      }
    }
  };

  await Promise.all(workers.map((p, n) => worker(p, n)));

  writeStatus(settings.work_dir, {
    state: "idle",
    progress: { processed: results.length, limit: maxJobs, submitted },
    last_results: results.map((r) => ({
      job_key: jobKey(r.board_token, r.job_id),
      status: r.status,
    })),
  });
  return results;
}
