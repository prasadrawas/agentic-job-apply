import fs from "node:fs";
import path from "node:path";
import { AnswerBank, Profile, Settings } from "../config/schemas.js";
import { GreenhouseRepo, SessionRow } from "../db/queries.js";
import { GreenhouseApiClient } from "../discovery/greenhouse-api.js";
import { harvestBoards } from "../discovery/harvest.js";
import { discoverBoards, pendingCandidates } from "../discovery/discover.js";
import { ingestBoards } from "../discovery/ingest.js";
import { naukriSyncDue } from "../discovery/naukri.js";
import { PlatformId, PLATFORMS } from "../platforms.js";
import { resolveQualifiedJobs } from "../answers/resolver.js";
import { buildQuestionsTask, listPendingApprovals } from "../answers/agent-questions.js";
import { buildCoverTask } from "../answers/cover-paragraph.js";
import { buildTriageTask, runHardFilterPass } from "../matching/triage.js";
import { isStatusProcessAlive, readStatus } from "../apply/status.js";
import { logger } from "../logger.js";
import { placeholderProblems } from "./doctor.js";
import { buildCompactProfilePrefix } from "../llm/prompts.js";

/**
 * The single entry point an agent loops on. `computeNext` does every free,
 * deterministic step itself (harvest seed, ingest, filter, fetch questions,
 * resolve) and returns only when it needs the agent's brain, the user's
 * approval, or a browser run. Each step is small, compact JSON.
 */

export const CLI = "npm run -s gh --";

export type NextStep =
  | { step: "no_session"; say: string; run: string }
  | { step: "setup_needed"; say: string; problems: string[] }
  | {
      step: "triage";
      input_file: string;
      output_file: string;
      jobs: number;
      then_run: string;
      progress: Progress;
    }
  | {
      step: "answer_questions";
      input_file: string;
      output_file: string;
      questions: number;
      then_run: string;
      progress: Progress;
    }
  | {
      step: "tailor_applications";
      input_file: string;
      output_file: string;
      jobs: number;
      then_run: string;
      progress: Progress;
    }
  | {
      step: "approve_answers";
      say: string;
      items: Array<{ id: number; scope: string; question: string; answer: string }>;
      approve_all: string;
      approve_some: string;
      edit: string;
      reject: string;
      progress: Progress;
    }
  | {
      step: "apply";
      run: string;
      limit: number;
      dry_run: boolean;
      note: string;
      progress: Progress;
    }
  | {
      step: "apply_running";
      say: string;
      poll: string;
      progress: Progress;
    }
  | {
      step: "email_code";
      say: string;
      provide_code: string;
      progress: Progress;
    }
  | {
      step: "chat_question";
      say: string;
      job: { company: string; title: string };
      question: string;
      type: string;
      options: string[];
      can_skip: boolean;
      candidate: string;
      answer: string;
      answer_written_approved: string;
      answer_with_key: string;
      unknown: string;
      progress: Progress;
    }
  | {
      step: "naukri_sync";
      say: string;
      run: string;
      then_run: string;
      progress: Progress;
    }
  | {
      step: "find_boards";
      say: string;
      search_queries: string[];
      save_urls_to: string;
      then_run: string;
      skip_if_no_web_search: string;
      progress: Progress;
    }
  | { step: "done"; say: string; summary: Summary };

export interface Progress {
  target: number;
  done: number;
  remaining: number;
  mode: "submit" | "dry_run";
  ready_now: number;
}

export interface Summary {
  target: number;
  done: number;
  mode: "submit" | "dry_run";
  applications: Array<{ company: string; title: string; status: string; url: string; note?: string }>;
  needs_attention: string[];
}

export interface FlowDeps {
  /** Internal: discovery already ran in this `next` call (prevents loops). */
  discoveredThisCall?: boolean;
  /**
   * This platform's run (`next --platform …`). `settings` must then be that platform's
   * (platformSettings: own work folder and browser profile).
   */
  platform?: PlatformId;
  repo: GreenhouseRepo;
  api: GreenhouseApiClient;
  profile: Profile;
  answerBank: AnswerBank;
  settings: Settings;
}

function workFile(settings: Settings, name: string): string {
  const dir = path.resolve(settings.work_dir);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(settings.work_dir, name);
}

function sessionDone(repo: GreenhouseRepo, s: SessionRow): number {
  const p = s.platform ?? undefined;
  return s.dry_run ? repo.countDryRunSince(s.started_at, p) : repo.countSubmittedSince(s.started_at, p);
}

export function buildSummary(repo: GreenhouseRepo, s: SessionRow): Summary {
  const rows = repo.getApplicationsSince(s.started_at, s.platform ?? undefined);
  const applications = rows.map((r) => ({
    company: r.company_name ?? r.board_token,
    title: r.title,
    status: s.dry_run && r.status === "ready" ? "dry_run_ok" : r.status,
    url: r.apply_url,
    ...(r.error ? { note: r.error.slice(0, 160) } : {}),
  }));
  const needs_attention = applications
    .filter((a) => ["unconfirmed", "needs_email_code", "failed", "blocked_captcha"].includes(a.status))
    .map((a) => `${a.status}: ${a.company} — ${a.title} (${a.url})`);
  return {
    target: s.target,
    done: sessionDone(repo, s),
    mode: s.dry_run ? "dry_run" : "submit",
    applications,
    needs_attention,
  };
}

function searchQueries(profile: Profile): string[] {
  const titles = profile.preferences.target_titles.slice(0, 3);
  const places = ["India", "Remote", "Bengaluru"];
  const out: string[] = [];
  for (const t of titles) {
    for (const p of places.slice(0, 2)) {
      out.push(`site:job-boards.greenhouse.io "${t}" ${p}`);
    }
  }
  out.push(`site:boards.greenhouse.io "Software Engineer" India`);
  out.push(`site:jobs.ashbyhq.com "Software Engineer" India`);
  out.push(`site:jobs.ashbyhq.com "${titles[0] ?? "Software Engineer"}" Remote`);
  return out.slice(0, 8);
}

/** Things that would make every application fail or be wrong. */
export function checkSetup(profile: Profile, answerBankPath?: string): string[] {
  const problems: string[] = [];
  const placeholders = placeholderProblems(profile, { answerBankPath });
  if (placeholders.length > 0) {
    problems.push(
      `Setup still has example details: ${placeholders.join("; ")}. Guide the user through docs/SETUP-GUIDE.md.`,
    );
  }
  for (const [variant, file] of Object.entries(profile.documents.resumes)) {
    if (!fs.existsSync(path.resolve(file))) problems.push(`Resume "${variant}" not found at ${file}`);
  }
  return problems;
}

export async function computeNext(deps: FlowDeps): Promise<NextStep> {
  const { repo, api, profile, answerBank, settings } = deps;
  const session = repo.getActiveSession(deps.platform);
  if (!session) {
    return {
      step: "no_session",
      say: "No active run. Start one with the number of applications wanted.",
      run: `${CLI} start --target 50`,
    };
  }

  const problems = checkSetup(profile, settings.answer_bank_path);
  if (problems.length > 0) {
    return {
      step: "setup_needed",
      say: "Fix these before applying (tell the user; do not invent values):",
      problems,
    };
  }

  const cap = profile.preferences.max_apps_per_company_per_30d;
  const drySince = session.dry_run ? session.started_at : undefined;
  // A platform run (`start --platform naukri`) only scores and applies to that platform's jobs
  // (Naukri: recommended ones first); other platforms run in parallel with their own runs.
  const platform = session.platform ?? undefined;
  const pf = platform ? ` --platform ${platform}` : "";
  const progress = (): Progress => {
    const done = sessionDone(repo, session);
    return {
      target: session.target,
      done,
      remaining: Math.max(0, session.target - done),
      mode: session.dry_run ? "dry_run" : "submit",
      ready_now: repo.countClaimableReady(cap, drySince, platform),
    };
  };

  // 0. A browser run in progress takes priority.
  const status = readStatus(settings.work_dir);
  if (status && status.state !== "idle" && isStatusProcessAlive(status)) {
    if (status.state === "awaiting_chat_answer" && status.question) {
      const q = status.question;
      return {
        step: "chat_question",
        say:
          `${status.current?.company ?? ""} — ${status.current?.title ?? ""}: Naukri's chatbot is waiting on this question with the chat open. ` +
          "Answer NOW from the candidate facts only (a skill they lack → 0 / No). Never guess. " +
          (q.can_skip
            ? "It is OPTIONAL (it has a Skip button): if the facts don't answer it truthfully, run `unknown` and the tool presses Skip — don't ask the user."
            : "If it commits the user (relocation, onsite days, weekend or shift availability, current pay, notice, interview dates) or you are unsure, ask the user in one line and send their answer.") +
          " A written answer (a sentence, over 80 characters) must be shown to the user word for word first; after their yes send it with `answer_written_approved` (without it, it waits in approve_answers and this job is skipped).",
        job: { company: status.current?.company ?? "", title: status.current?.title ?? "" },
        question: q.question,
        type: q.type,
        options: q.options,
        can_skip: Boolean(q.can_skip),
        candidate: buildCompactProfilePrefix(profile),
        answer: `${CLI} chat-answer${pf} --fp ${q.fingerprint} --value "<answer or exact option; several options: comma-separated>"`,
        answer_written_approved: `${CLI} chat-answer${pf} --fp ${q.fingerprint} --approved --value "<the exact written answer the user approved>"`,
        answer_with_key: `${CLI} chat-answer${pf} --fp ${q.fingerprint} --key <canonical_key, e.g. experience.notice_period_days>`,
        unknown: `${CLI} chat-answer${pf} --fp ${q.fingerprint} --unknown`,
        progress: progress(),
      };
    }
    if (status.state === "awaiting_email_code") {
      return {
        step: "email_code",
        say: status.message ?? "A security code was emailed. Ask the user for it.",
        provide_code: `${CLI} email-code${pf} <CODE>`,
        progress: progress(),
      };
    }
    return {
      step: "apply_running",
      // awaiting_captcha: the message asks the user to solve the CAPTCHA in the browser.
      say:
        status.state === "awaiting_captcha" && status.message
          ? status.message
          : `Applying: ${status.current?.company ?? ""} — ${status.current?.title ?? ""}`,
      poll: `${CLI} status${pf}`,
      progress: progress(),
    };
  }

  let p = progress();
  if (p.remaining <= 0) {
    repo.endSession(session.id);
    return {
      step: "done",
      say: `${platform ? `${PLATFORMS[platform].label}: ` : ""}Target reached: ${p.done}/${p.target}.`,
      summary: buildSummary(repo, session),
    };
  }

  // 0b. Naukri (opt-in): fresh jobs come from the user's logged-in browser, not HTTP.
  if ((!platform || platform === "naukri") && naukriSyncDue(repo, settings)) {
    return {
      step: "naukri_sync",
      say:
        "Fetch new Naukri jobs. A browser window opens with the user's Naukri session; if Naukri asks for an OTP or CAPTCHA at login, tell the user to complete it in that window (the command waits up to 5 min).",
      run: `${CLI} naukri sync`,
      then_run: `${CLI} next${pf}`,
      progress: p,
    };
  }

  // 1. Seed boards on first use, then refresh stale boards (free, no LLM).
  // (A Naukri run skips this: its jobs come from `naukri sync`.)
  if (platform !== "naukri" && repo.countBoards().total === 0 && fs.existsSync(path.resolve(settings.seed_boards_file))) {
    logger.info("Validating seed board list (first run)…");
    await harvestBoards(repo, api, { file: settings.seed_boards_file, source: "seed" });
  }
  if (platform !== "naukri") {
    const ingest = await ingestBoards(repo, api, { staleHours: settings.ingest_stale_hours });
    if (ingest.boardsChecked > 0) logger.info(ingest, "Ingested boards");
  }
  runHardFilterPass(repo, profile);

  // 2. Resolve qualified jobs deterministically (fetches questions=true as needed).
  const fetchBudget = Math.max(20, p.remaining * 3);
  await resolveQualifiedJobs(repo, api, profile, answerBank, settings, { maxFetch: fetchBudget });
  p = progress();

  // Before any apply: the jobs about to be applied need their cover-letter paragraph
  // written and approved (only forms that take a cover letter).
  const approvalStep = (): NextStep | null => {
    const pending = listPendingApprovals(repo, profile);
    if (pending.length === 0) return null;
    return {
      step: "approve_answers",
      say:
        "Show these answers to the user in ONE compact list (id, scope, question, answer) and ask them to approve all, or name ids to edit/reject. Do not apply until they reply.",
      items: pending,
      approve_all: `${CLI} approve --all`,
      approve_some: `${CLI} approve --ids 1,2,3`,
      edit: `${CLI} approve --id <ID> --text "<new answer>"`,
      reject: `${CLI} reject --ids <IDS>`,
      progress: p,
    };
  };
  const beforeApply = (limit: number): NextStep | null => {
    // Naukri sends the profile resume and has no cover letter: nothing to tailor in a Naukri-only run.
    const cover = platform === "naukri" ? null : buildCoverTask(repo, profile, limit, drySince, platform);
    if (cover) {
      const input = workFile(settings, "tailor-in.json");
      const output = workFile(settings, "tailor-out.json");
      fs.writeFileSync(input, JSON.stringify(cover, null, 1), "utf8");
      return {
        step: "tailor_applications",
        input_file: input,
        output_file: output,
        jobs: cover.jobs.length,
        then_run: `${CLI} import tailor ${output}`,
        progress: p,
      };
    }
    return approvalStep();
  };

  const applyStep = (limit: number): NextStep => ({
    step: "apply",
    run: `${CLI} apply ${session.dry_run ? "--dry-run" : "--submit"} --limit ${limit}${pf}`,
    limit,
    dry_run: Boolean(session.dry_run),
    note:
      "Long-running (~30-60 s per application; a browser opens with parallel tabs, submits one at a time). Run it in the background if your tool supports that and poll `status`; " +
      "if status reports a security code, ask the user for it and run `email-code <CODE>`. " +
      "If you cannot run background commands, run it normally — the user can type any code directly in the browser window.",
    progress: p,
  });

  // 3. Enough ready → apply now (cheapest path, no more tokens).
  if (p.ready_now >= p.remaining) return beforeApply(p.remaining) ?? applyStep(p.remaining);

  // 4. Unique unresolved questions blocking jobs → one batch to the agent.
  const qTask = buildQuestionsTask(repo, profile, settings.questions.batch_size, platform);
  if (qTask) {
    const input = workFile(settings, "questions-in.json");
    const output = workFile(settings, "questions-out.json");
    fs.writeFileSync(input, JSON.stringify(qTask, null, 1), "utf8");
    return {
      step: "answer_questions",
      input_file: input,
      output_file: output,
      questions: qTask.questions.length,
      then_run: `${CLI} import answers ${output}`,
      progress: p,
    };
  }

  // 5. Free-text answers awaiting the user's single bulk approval (after all questions are answered).
  const approve = approvalStep();
  if (approve) return approve;

  // 6. More qualified jobs needed → triage the next batch.
  const tTask = buildTriageTask(repo, profile, settings, settings.triage.batch_size, platform);
  if (tTask) {
    const input = workFile(settings, "triage-in.json");
    const output = workFile(settings, "triage-out.json");
    fs.writeFileSync(input, JSON.stringify(tTask, null, 1), "utf8");
    return {
      step: "triage",
      input_file: input,
      output_file: output,
      jobs: tTask.jobs.length,
      then_run: `${CLI} import triage ${output}`,
      progress: p,
    };
  }

  // 7. Partial supply → apply what we have.
  if (p.ready_now > 0) return beforeApply(p.ready_now) ?? applyStep(p.ready_now);

  // 8. Out of jobs → first try more company boards from boards/candidates.txt (free API
  //    lookups, no web search), then re-run the whole pipeline once.
  //    (Not in a Naukri run: new jobs there come from the next `naukri sync`.)
  if (platform !== "naukri" && !deps.discoveredThisCall && pendingCandidates(repo, settings.candidates_file).length > 0) {
    const found = await discoverBoards(repo, api, { file: settings.candidates_file, maxNames: 120 });
    logger.info({ checked: found.names_checked, found: found.found.length, remaining: found.remaining }, "Discovered boards");
    return computeNext({ ...deps, discoveredThisCall: true });
  }

  // 9. Still out of jobs → ask the agent to find more boards by web search (once per session).
  const marker = workFile(settings, `find-boards-${session.id}.flag`);
  if (platform !== "naukri" && !fs.existsSync(marker)) {
    fs.writeFileSync(marker, new Date().toISOString(), "utf8");
    const urls = workFile(settings, "boards.txt");
    return {
      step: "find_boards",
      say: "No more matching jobs on known boards. Use your web search to find more Greenhouse (job-boards.greenhouse.io/<company>) or Ashby (jobs.ashbyhq.com/<company>) boards.",
      search_queries: searchQueries(profile),
      save_urls_to: urls,
      then_run: `${CLI} harvest -f ${urls} && ${CLI} next${pf}`,
      skip_if_no_web_search: `${CLI} finish${pf}`,
      progress: p,
    };
  }

  repo.endSession(session.id);
  // "All" runs: hand this platform's shortfall to the platforms of the same request that still
  // find jobs, so the request still reaches N per platform in total (top-up).
  const moved = topUpShortfall(repo, session, p.target - p.done);
  return {
    step: "done",
    say:
      `${platform ? `${PLATFORMS[platform].label}: ` : ""}No more matching jobs right now: ${p.done}/${p.target} done.` +
      (moved.length > 0 ? ` Moved ${p.target - p.done} to ${moved.join(", ")}.` : " Try again later or add boards."),
    summary: buildSummary(repo, session),
  };
}

/**
 * Splits a finished run's shortfall across the other runs of the same "All" request that have not run
 * out of jobs themselves (re-activating ones that already reached their target). Returns their labels.
 */
export function topUpShortfall(repo: GreenhouseRepo, session: SessionRow, shortfall: number): string[] {
  repo.setMeta(`session-exhausted:${session.id}`, new Date().toISOString());
  if (shortfall <= 0) return [];
  const others = repo.getGroupSessions(session.id).filter((o) => !o.exhausted);
  if (others.length === 0) return [];
  const each = Math.floor(shortfall / others.length);
  let extra = shortfall % others.length;
  const moved: string[] = [];
  for (const o of others) {
    const add = each + (extra > 0 ? 1 : 0);
    if (extra > 0) extra--;
    if (add <= 0) continue;
    repo.growSession(o.id, add);
    moved.push(`${o.platform ? PLATFORMS[o.platform].label : "all"} (+${add})`);
  }
  return moved;
}
