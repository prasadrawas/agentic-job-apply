/**
 * Applies to one Naukri job in the user's logged-in browser profile.
 *
 * Job page → (dry run: stop at the Apply button) → Apply → Naukri's chatbot asks questions
 * one at a time → each is answered by the shared resolver (same 6 layers and saved answers as
 * every ATS form) and read back from the chat → "successfully applied" → recorded.
 *
 * A question with no saved answer is never guessed: it is stored in job_questions, the
 * chatbot is closed without finishing (nothing is sent), and the job goes to the normal
 * answer_questions → approval steps; the next run answers it. "Apply on company site" jobs
 * are not applied here; Greenhouse/Ashby links behind them are queued for `harvest`.
 * CAPTCHAs are left to the user (the shared wait in runner.ts).
 */
import fs from "node:fs";
import path from "node:path";
import { Page } from "playwright";
import { importAnswers } from "../../answers/agent-questions.js";
import { companyDisplayName, resolveJobFields } from "../../answers/resolver.js";
import { ChatAnswer, ChatQuestionStatus, consumeChatAnswer, writeStatus } from "../../apply/status.js";
import { jobKey } from "../../matching/triage.js";
import { computeQuestionFingerprint } from "../../answers/fingerprint.js";
import { AnswerMemory } from "../../answers/similar.js";
import type { SingleApplyResult } from "../../apply/runner.js";
import { loadAnswerBank } from "../../config/loader.js";
import { AnswerBank, Profile, Settings } from "../../config/schemas.js";
import { ClaimedApplication, GreenhouseRepo, isoStartOfLocalDay, JobQuestionRow } from "../../db/queries.js";
import { extractBoardTokens } from "../../discovery/harvest.js";
import { NAUKRI_CHAT_PREFIX, NAUKRI_EXTERNAL_FILE } from "../../discovery/naukri.js";
import { logger } from "../../logger.js";
import { detectVisibleCaptcha } from "../template-detector.js";
import { SubmitOutcome } from "../types.js";
import { CHAT_QUESTION_JS, JOB_PAGE_STATE_JS, runPageScript } from "./page-scripts.js";
import { isNaukriLoginPage } from "./session.js";

/** Naukri job page and chatbot selectors, in one place (text fallbacks are in the code). */
export const NAUKRI_JOB = {
  apply: "#apply-button",
  companySite: "#company-site-button",
  alreadyApplied: "#already-applied",
  loginToApply: "#login-apply-button",
  chatbot: ".chatbot_DrawerContentWrapper, [class*='chatbot_Drawer']",
  botMessage: "li.botItem, [class*='botItem']",
  userMessage: "li.userItem, [class*='userItem']",
  chip: ".chatbot_Chip, [class*='chatbot_Chip'], .chipItem",
  textInput: "[contenteditable='true'], textarea, input[type='text']",
  save: ".sendMsg, [class*='sendMsg']",
  close: ".crossIcon, [class*='crossIcon'], [class*='chatBot-close']",
  /** The chatbot's opening message, which is not a question. */
  greeting: "thank you for showing interest|answer all the recruiter'?s questions",
  /** The chatbot's own "Skip this question" button (optional questions). */
  skip: "^\\s*skip( this question)?\\s*$",
  /** The chatbot's last message after the final answer; Naukri applies right after it. */
  closing: "thank you for your responses|thanks for your responses|your responses have been (recorded|submitted)",
};
const SUCCESS_TEXT = /you have successfully applied|successfully applied|applied successfully|application (has been )?(sent|submitted)/i;
// "Job you are looking for is expired": Naukri then shows a search page instead of the job.
const CLOSED_TEXT = /no longer (available|accepting)|job (has )?expired|is expired|this job is closed/i;

/** Blocks Naukri claims for the rest of a batch (see runApplyBatch). */
export const NAUKRI_LOGIN_REQUIRED = "naukri_login_required";
export const NAUKRI_DAILY_CAP = "naukri_daily_cap";

type PageState = "login" | "closed" | "already_applied" | "external" | "apply" | "unknown";

export interface ChatQuestion {
  label: string;
  kind: "radio" | "checkbox" | "chips" | "text";
  options: Array<{ label: string; id: string }>;
  userCount: number;
  /** The chatbot said its closing message: all questions are answered. */
  done?: boolean;
  /** The chatbot offers "Skip this question": the question is optional. */
  canSkip?: boolean;
}

let lastNaukriClickAt = 0;

export function naukriSubmittedSince(repo: GreenhouseRepo, iso: string): number {
  return (
    repo.db
      .prepare(
        `SELECT COUNT(*) AS c FROM applications
         WHERE board_token LIKE 'naukri.%' AND status IN ('submitted', 'unconfirmed') AND submitted_at >= ?`,
      )
      .get(iso) as { c: number }
  ).c;
}

export async function jobPageState(page: Page): Promise<PageState> {
  return runPageScript<PageState>(page, JOB_PAGE_STATE_JS, { sel: NAUKRI_JOB, closed: CLOSED_TEXT.source });
}

function buttonLocator(page: Page, id: string, text: RegExp) {
  return page.locator(`${id}:visible`).or(page.getByRole("button", { name: text })).first();
}

/** Reads the chatbot's current question, or null when no chatbot is open. */
export async function readChatQuestion(page: Page): Promise<ChatQuestion | null> {
  return runPageScript<ChatQuestion | null>(page, CHAT_QUESTION_JS, NAUKRI_JOB);
}

async function lastUserMessage(page: Page): Promise<{ count: number; text: string }> {
  return page.evaluate((sel) => {
    const drawer = document.querySelector(sel.chatbot);
    const items = drawer ? Array.from(drawer.querySelectorAll(sel.userMessage)) : [];
    return { count: items.length, text: (items[items.length - 1]?.textContent ?? "").replace(/\s+/g, " ").trim() };
  }, NAUKRI_JOB);
}

/** Types/clicks one answer into the chatbot and returns what the chat shows as the user's reply. */
async function answerChat(page: Page, q: ChatQuestion, value: string): Promise<string | null> {
  const drawer = page.locator(NAUKRI_JOB.chatbot).filter({ visible: true }).first();
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  if (q.kind === "radio" || q.kind === "checkbox") {
    const wanted = q.kind === "checkbox" ? value.split(",").map(norm) : [norm(value)];
    for (const opt of q.options) {
      if (!wanted.includes(norm(opt.label))) continue;
      // Naukri keeps the real input off-screen and shows its label: click the label like a person would.
      const id = opt.id.replace(/"/g, '\\"');
      const label = opt.id
        ? drawer.locator(`label[for="${id}"]`).first()
        : drawer.locator("label").filter({ hasText: opt.label }).first();
      if (await label.count()) {
        await label.scrollIntoViewIfNeeded().catch(() => undefined);
        await label.click();
      } else {
        await drawer.locator(`[id="${id}"]`).first().dispatchEvent("click");
      }
    }
  } else if (q.kind === "chips") {
    const chip = drawer.locator(NAUKRI_JOB.chip).filter({ hasText: new RegExp(`^\\s*${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i") });
    await chip.first().click();
  } else {
    const input = drawer.locator(NAUKRI_JOB.textInput).filter({ visible: true }).last();
    await input.click();
    await input.fill(value);
  }
  const save = drawer.locator(NAUKRI_JOB.save).filter({ visible: true }).first();
  if (await save.count()) await save.click().catch(() => undefined);
  // Read back: the chat echoes the answer as the user's message.
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const last = await lastUserMessage(page);
    if (last.count > q.userCount) return last.text;
    await page.waitForTimeout(300);
  }
  return null;
}

function chatEchoMatches(q: ChatQuestion, expected: string, actual: string | null): boolean {
  if (actual === null) return false;
  const n = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const e = n(expected);
  const a = n(actual);
  if (!e) return false;
  if (q.kind === "checkbox") return expected.split(",").every((part) => a.includes(n(part)));
  return a === e || a.includes(e) || (q.kind !== "text" && e.includes(a) && a.length >= 2);
}

function chatQuestionRow(app: ClaimedApplication, q: ChatQuestion): JobQuestionRow {
  const type = q.kind === "checkbox" ? "multi_value_multi_select" : q.kind === "text" ? "input_text" : "multi_value_single_select";
  const options = q.options.map((o) => ({ value: o.label, label: o.label }));
  const fingerprint = computeQuestionFingerprint({ label: q.label, type, options, companyName: companyDisplayName(app) });
  return {
    board_token: app.board_token,
    job_id: app.job_id,
    field_name: `${NAUKRI_CHAT_PREFIX}${fingerprint}`,
    label: q.label,
    type,
    // A skippable question is optional: it never blocks this job (or a later retry).
    required: q.canSkip ? 0 : 1,
    options_json: JSON.stringify(options),
    fingerprint,
    section: "questions",
    raw_json: JSON.stringify({ label: q.label, kind: q.kind, options: q.options.map((o) => o.label) }),
  };
}

/** Adds a chatbot question to the job's stored questions (kept for answer_questions and reuse). */
function rememberQuestion(repo: GreenhouseRepo, row: JobQuestionRow): void {
  const existing = repo.getJobQuestions(row.board_token, row.job_id);
  if (existing.some((q) => q.field_name === row.field_name)) return;
  repo.replaceJobQuestions(
    row.board_token,
    row.job_id,
    [...existing, row].map(({ board_token: _b, job_id: _j, ...rest }) => rest),
  );
}

/** Presses the chatbot's "Skip this question"; true once the chat has moved past the question. */
async function skipChat(page: Page, q: ChatQuestion): Promise<boolean> {
  const drawer = page.locator(NAUKRI_JOB.chatbot).filter({ visible: true }).first();
  const chip = drawer.locator(NAUKRI_JOB.chip).filter({ hasText: new RegExp(NAUKRI_JOB.skip, "i") }).last();
  if (!(await chip.count())) return false;
  await chip.scrollIntoViewIfNeeded().catch(() => undefined);
  await chip.click();
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const now = await readChatQuestion(page);
    if (!now || now.done || now.userCount > q.userCount || (now.label && now.label !== q.label)) return true;
    await page.waitForTimeout(300);
  }
  return false;
}

async function closeChat(page: Page): Promise<void> {
  const close = page.locator(NAUKRI_JOB.close).filter({ visible: true }).first();
  if (await close.count()) await close.click().catch(() => undefined);
  else await page.keyboard.press("Escape").catch(() => undefined);
}

/** Clicks "Apply on company site" and returns where it leads (popup or same tab). */
async function companySiteUrl(page: Page): Promise<string | null> {
  const popup = page.context().waitForEvent("page", { timeout: 10000 }).catch(() => null);
  await buttonLocator(page, NAUKRI_JOB.companySite, /apply on company site/i).click({ timeout: 10000 });
  const p = await popup;
  if (p) {
    await p.waitForLoadState("domcontentloaded", { timeout: 15000 }).catch(() => undefined);
    const url = p.url();
    await p.close().catch(() => undefined);
    return url;
  }
  await page.waitForLoadState("domcontentloaded", { timeout: 10000 }).catch(() => undefined);
  return /naukri\.com/i.test(page.url()) ? null : page.url();
}

async function naukriOutcome(page: Page): Promise<SubmitOutcome> {
  if (await detectVisibleCaptcha(page).catch(() => false)) return { outcome: "captcha" };
  const text = await page.evaluate(() => document.body?.innerText ?? "").catch(() => "");
  if (SUCCESS_TEXT.test(text)) return { outcome: "submitted", details: "Naukri: successfully applied" };
  const open = await readChatQuestion(page).catch(() => null);
  if ((await jobPageState(page).catch(() => "unknown")) === "already_applied" && (!open || !open.label)) {
    return { outcome: "submitted", details: "Naukri: Apply button now shows Applied" };
  }
  return { outcome: "timeout" };
}

/** The chatbot-free outcome check used by the shared CAPTCHA wait. */
export const naukriOutcomeChecker = {
  async detectOutcome(page: Page, timeoutMs = 3000): Promise<SubmitOutcome> {
    const deadline = Date.now() + timeoutMs;
    let o = await naukriOutcome(page);
    while (o.outcome === "timeout" && Date.now() < deadline) {
      if (await readChatQuestion(page)) return { outcome: "validation_error", details: "chatbot" };
      await page.waitForTimeout(500);
      o = await naukriOutcome(page);
    }
    return o;
  },
};

/**
 * Waits (with the chat open) for an answer to a new chatbot question. Agent mode: the run status
 * says "awaiting_chat_answer" and `chat-answer` delivers it. Returns null on timeout.
 */
async function waitForChatAnswer(
  page: Page,
  app: ClaimedApplication,
  settings: Settings,
  row: JobQuestionRow,
  q: ChatQuestion,
  answerer?: ChatAnswerer,
): Promise<ChatAnswer | null> {
  const company = companyDisplayName(app);
  const question: ChatQuestionStatus = {
    fingerprint: row.fingerprint,
    question: q.label,
    type: row.type,
    options: q.options.map((o) => o.label),
    can_skip: Boolean(q.canSkip),
  };
  if (answerer) {
    try {
      const a = await answerer({ ...question, company, title: app.title });
      return a ? { ...a, fingerprint: row.fingerprint } : null;
    } catch (err) {
      logger.warn({ err: String(err).split("\n")[0] }, "naukri: unattended answerer failed");
      return null;
    }
  }
  if (settings.naukri.answer_wait_ms <= 0) return null;
  const current = { job_key: jobKey(app.board_token, app.job_id), company, title: app.title };
  const options = question.options.length > 0 ? ` Options: ${question.options.join(" | ")}.` : "";
  writeStatus(settings.work_dir, {
    state: "awaiting_chat_answer",
    pid: process.pid,
    current,
    question,
    message: `${company} — ${app.title}: Naukri's chatbot asks "${q.label}".${options} The chat stays open for ${Math.round(settings.naukri.answer_wait_ms / 60000)} min.`,
  });
  logger.info({ company, question: q.label }, "naukri: waiting for an answer to a new chatbot question");
  const deadline = Date.now() + settings.naukri.answer_wait_ms;
  try {
    while (Date.now() < deadline) {
      const a = consumeChatAnswer(settings.work_dir, row.fingerprint);
      if (a) return a;
      await page.waitForTimeout(1000);
    }
    return null;
  } finally {
    writeStatus(settings.work_dir, { state: "running", pid: process.pid, current });
  }
}

export interface NaukriApplyContext {
  submit: boolean;
  artifactDir: string;
  base: { board_token: string; job_id: number; company: string; title: string };
  finish: (status: string, extra?: Partial<SingleApplyResult> & { submitted_at?: string; confirmation?: string }) => SingleApplyResult;
  submitGate?: () => Promise<((sent: boolean) => void) | null>;
  waitForCaptcha: () => Promise<SubmitOutcome>;
  answerBank?: AnswerBank;
  /**
   * Unattended mode: answers a new chatbot question in-process (e.g. through the LLM_* API).
   * Without it, the open chat waits for `chat-answer` from the agent or the user.
   */
  chatAnswerer?: ChatAnswerer;
}

export type ChatAnswerer = (q: ChatQuestionStatus & { company: string; title: string }) => Promise<Omit<ChatAnswer, "fingerprint"> | null>;

export async function executeNaukriApplication(
  page: Page,
  app: ClaimedApplication,
  profile: Profile,
  settings: Settings,
  repo: GreenhouseRepo,
  ctx: NaukriApplyContext,
): Promise<SingleApplyResult> {
  const { finish, base, artifactDir } = ctx;
  const transcript: Array<{ question: string; kind: string; answer: string; echoed: string | null; source: string }> = [];
  const saveTranscript = () =>
    fs.writeFileSync(path.join(artifactDir, "answers.json"), JSON.stringify({ url: app.apply_url, template: "naukri", chat: transcript }, null, 2), "utf8");

  page.setDefaultTimeout(8000);
  await page.goto(app.apply_url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => undefined);

  if (await detectVisibleCaptcha(page)) return finish("blocked_captcha", { error: "Visible CAPTCHA challenge detected on load" });
  if (await isNaukriLoginPage(page)) {
    return finish("ready", { error: `${NAUKRI_LOGIN_REQUIRED}: run \`npm run -s gh -- naukri login\`` });
  }

  const state = await jobPageState(page);
  const screenshotPath = path.join(artifactDir, "form.png");
  await page.screenshot({ path: screenshotPath, fullPage: false }).catch(() => undefined);

  switch (state) {
    case "login":
      return finish("ready", { error: `${NAUKRI_LOGIN_REQUIRED}: run \`npm run -s gh -- naukri login\`` });
    case "closed":
      repo.markJobClosed(app.board_token, app.job_id);
      return finish("skipped:closed", { error: "Naukri: job no longer available" });
    case "already_applied":
      // Terminal status: never claimed or re-resolved again.
      return finish("already_applied", { screenshot_path: screenshotPath, error: "Naukri already shows this job as applied" });
    case "unknown":
      return finish("failed", { screenshot_path: screenshotPath, error: "Naukri: no Apply button found on the job page" });
    case "external": {
      if (!ctx.submit) {
        return finish("external_apply", { screenshot_path: screenshotPath, error: "Naukri: Apply on company site (not applied here)" });
      }
      const url = await companySiteUrl(page).catch(() => null);
      if (url && extractBoardTokens(url).length > 0) {
        fs.mkdirSync(path.resolve(settings.work_dir), { recursive: true });
        fs.appendFileSync(path.resolve(settings.work_dir, NAUKRI_EXTERNAL_FILE), `${url}\n`, "utf8");
      }
      return finish("external_apply", {
        screenshot_path: screenshotPath,
        error: `Naukri: Apply on company site${url ? ` → ${url}` : ""}`,
      });
    }
    case "apply":
      break;
  }

  if (!ctx.submit) {
    repo.upsertApplication({
      board_token: app.board_token,
      job_id: app.job_id,
      status: "ready",
      screenshot_path: screenshotPath,
      last_dry_run_at: new Date().toISOString(),
      error: null,
    });
    return { ...base, status: "dry_run_ok", screenshot_path: screenshotPath, mismatches: [] };
  }

  if (naukriSubmittedSince(repo, isoStartOfLocalDay()) >= settings.naukri.daily_cap) {
    return finish("ready", { error: `${NAUKRI_DAILY_CAP}: ${settings.naukri.daily_cap} Naukri applications today` });
  }

  const release = ctx.submitGate ? await ctx.submitGate() : () => undefined;
  if (!release) return finish("ready", { screenshot_path: screenshotPath, error: "Batch stopped before submit" });
  let clicked = false;
  try {
    // Naukri pacing on top of the shared gap: a logged-in account should look like one person.
    const { min_delay_ms: min, max_delay_ms: max } = settings.naukri;
    const gap = min + Math.floor(Math.random() * Math.max(0, max - min));
    const wait = lastNaukriClickAt ? lastNaukriClickAt + gap - Date.now() : 0;
    if (wait > 0) {
      logger.info({ seconds: Math.round(wait / 1000) }, "naukri: pausing before the next application");
      await page.waitForTimeout(wait);
    }

    const submittedAt = new Date().toISOString();
    repo.upsertApplication({ board_token: app.board_token, job_id: app.job_id, status: "submitting" });
    clicked = true;
    lastNaukriClickAt = Date.now();
    await buttonLocator(page, NAUKRI_JOB.apply, /^\s*apply\s*$/i).click({ timeout: 10000 });

    const answerBank = ctx.answerBank ?? loadAnswerBank(settings.answer_bank_path);
    const memory = AnswerMemory.load(repo, profile.version, profile);
    const job = repo.getJob(app.board_token, app.job_id);
    const jobForResolution = {
      board_token: app.board_token,
      job_id: app.job_id,
      title: app.title,
      location: job?.location ?? "",
      company_name: app.company_name,
    };

    // Confirms on the job page itself (never clicks Apply again): "Applied" → submitted, else unconfirmed.
    const confirmOnJobPage = async (how: string): Promise<SingleApplyResult> => {
      await page.screenshot({ path: path.join(artifactDir, "after-submit.png"), fullPage: false }).catch(() => undefined);
      saveTranscript();
      await page.goto(app.apply_url, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => undefined);
      await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => undefined);
      if ((await jobPageState(page).catch(() => "unknown")) === "already_applied") {
        return finish("submitted", { screenshot_path: screenshotPath, submitted_at: submittedAt, confirmation: `Naukri: ${how}; job page shows Applied` });
      }
      return finish("unconfirmed", { screenshot_path: screenshotPath, submitted_at: submittedAt, error: `Naukri: ${how}, but the job page does not show Applied — check by hand` });
    };
    const jobPath = new URL(app.apply_url).pathname;
    let lastChatAt = Date.now();

    const deadline = Date.now() + Math.max(settings.apply.confirm_timeout_ms, 30000) * 6;
    let lastAsked = "";
    while (Date.now() < deadline) {
      let outcome = await naukriOutcome(page);
      if (outcome.outcome === "captcha" && settings.apply.captcha_wait_ms > 0) {
        repo.upsertApplication({ board_token: app.board_token, job_id: app.job_id, status: "awaiting_captcha", submitted_at: submittedAt });
        outcome = await ctx.waitForCaptcha();
        repo.upsertApplication({ board_token: app.board_token, job_id: app.job_id, status: "submitting" });
        if (outcome.outcome === "captcha") {
          saveTranscript();
          return finish("unconfirmed", { screenshot_path: screenshotPath, submitted_at: submittedAt, error: "CAPTCHA appeared on Naukri and was not solved in time — check by hand" });
        }
      }
      if (outcome.outcome === "submitted") {
        saveTranscript();
        await page.screenshot({ path: path.join(artifactDir, "after-submit.png"), fullPage: false }).catch(() => undefined);
        return finish("submitted", { screenshot_path: screenshotPath, submitted_at: submittedAt, confirmation: outcome.details ?? "confirmed" });
      }
      if (await isNaukriLoginPage(page)) {
        saveTranscript();
        return finish("unconfirmed", { screenshot_path: screenshotPath, error: `${NAUKRI_LOGIN_REQUIRED}: Naukri asked to log in after Apply — check by hand` });
      }

      // One-click Apply (no chatbot) sends Naukri to another page, e.g. the homepage.
      if (!page.url().includes(jobPath)) {
        await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => undefined);
        return confirmOnJobPage("Apply redirected away from the job page");
      }
      const q = await readChatQuestion(page);
      if (q) lastChatAt = Date.now();
      if (q?.done) {
        // All questions answered and Naukri said so.
        await page.waitForTimeout(3000);
        return confirmOnJobPage("chatbot finished");
      }
      if (!q && Date.now() - lastChatAt > 20000) return confirmOnJobPage("no chatbot after Apply");
      if (!q || !q.label) {
        await page.waitForTimeout(700);
        continue;
      }
      const key = `${q.label}#${q.userCount}`;
      if (key === lastAsked) {
        // Same question still on screen after answering: let the chat catch up.
        await page.waitForTimeout(700);
        continue;
      }
      // Only answer a question that has finished loading: it must read the same a second later.
      await page.waitForTimeout(1000);
      const again = await readChatQuestion(page);
      if (!again || JSON.stringify(again) !== JSON.stringify(q)) continue;

      const row = chatQuestionRow(app, q);
      rememberQuestion(repo, row);
      let { resolved, missing } = resolveJobFields(repo, jobForResolution, [row], profile, answerBank, memory);
      // A question nobody has answered yet: keep the chat open and get an answer now (the agent,
      // the user, or the unattended answerer), instead of closing the chat. Naukri keeps answers
      // already given, so a stopped chat can't be corrected later.
      const known = repo.isUnanswerable(row.fingerprint, profile.version); // marked "no truthful answer" before
      if (!resolved[0] && !known && missing.every((m) => m.reason === "unresolved_required")) {
        const live = await waitForChatAnswer(page, app, settings, row, q, ctx.chatAnswerer);
        if (live) {
          const { approved, ...entry } = live;
          // Only the agent passes `approved`, after the user OK'd this exact text; the unattended
          // answerer never does, so its written answers still wait for approval.
          const imported = importAnswers(repo, profile, settings, { answers: [entry] }, ctx.chatAnswerer ? "api:live" : "agent:live", {
            approveFreeText: Boolean(approved) && !ctx.chatAnswerer,
          });
          if (imported.errors.length > 0) logger.warn({ errors: imported.errors }, "naukri: live answer not accepted");
          ({ resolved, missing } = resolveJobFields(repo, jobForResolution, [row], profile, answerBank, memory));
        }
      }
      const answer = resolved[0];
      // No truthful answer, but the question is optional: press the chatbot's Skip and carry on.
      if (!answer && q.canSkip) {
        const skipped = await skipChat(page, q);
        transcript.push({ question: q.label, kind: q.kind, answer: "(skipped)", echoed: skipped ? "(skipped)" : null, source: "skip" });
        if (!skipped) {
          await page.screenshot({ path: path.join(artifactDir, "form-incomplete.png"), fullPage: false }).catch(() => undefined);
          await closeChat(page);
          saveTranscript();
          return finish("failed", { screenshot_path: screenshotPath, error: `Naukri: pressed "Skip this question" on "${q.label}" but the chat did not move on` });
        }
        logger.info({ company: base.company, question: q.label }, "naukri: no truthful answer; skipped the optional question");
        lastAsked = key;
        continue;
      }
      if (!answer) {
        // Never guess: leave the chat unfinished (nothing is sent) and ask the agent/user.
        await page.screenshot({ path: path.join(artifactDir, "form-incomplete.png"), fullPage: false }).catch(() => undefined);
        await closeChat(page);
        saveTranscript();
        const reasons = missing.map((m) => m.reason);
        const status = reasons.includes("unanswerable") ? "skipped:unanswerable" : "skipped:missing_required_answers";
        repo.upsertApplication({
          board_token: app.board_token,
          job_id: app.job_id,
          status,
          missing_fields_json: JSON.stringify(missing),
          error: `Naukri chatbot asked a new question: ${q.label}`,
        });
        logger.info({ company: base.company, question: q.label }, "naukri: new chatbot question; job waits for an answer");
        return { ...base, status, error: `New Naukri question: ${q.label}` };
      }

      const echoed = await answerChat(page, q, answer.value);
      transcript.push({ question: q.label, kind: q.kind, answer: answer.value, echoed, source: answer.source });
      if (!chatEchoMatches(q, answer.value, echoed)) {
        await page.screenshot({ path: path.join(artifactDir, "form-incomplete.png"), fullPage: false }).catch(() => undefined);
        await closeChat(page);
        saveTranscript();
        return finish("failed", {
          screenshot_path: screenshotPath,
          error: `Naukri chat read-back mismatch on "${q.label}": expected "${answer.value}", chat shows "${echoed ?? "nothing"}"`,
        });
      }
      lastAsked = key;
    }

    saveTranscript();
    await page.screenshot({ path: path.join(artifactDir, "after-submit.png"), fullPage: false }).catch(() => undefined);
    return finish("unconfirmed", { screenshot_path: screenshotPath, submitted_at: submittedAt, error: "Naukri: no confirmation after Apply — check by hand" });
  } finally {
    release(clicked);
  }
}
