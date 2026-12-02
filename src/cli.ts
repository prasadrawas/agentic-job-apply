#!/usr/bin/env node
/**
 * Command-line entry point (`npm run -s gh -- <command>`). Every command prints JSON
 * on stdout (logs go to stderr), so any agent — Claude Code, Gemini CLI, Cursor,
 * Antigravity, Codex — can drive it by reading the output.
 *
 * Main loop for agents:  `start --target N` → read `next.step` → do it → `next` → ... → `done`.
 * See AGENTS.md for what each step means. Other groups: setup (`init`), data
 * (`harvest`, `ingest`, `filter`, `resolve`), applying (`apply`, `email-code`, `status`),
 * review (`approvals`, `approve`, `reject`, `answers`), reporting (`dashboard`, `report`).
 */
import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { loadAnswerBank, loadProfile, loadSettings } from "./config/loader.js";
import { openDatabase } from "./db/schema.js";
import { GreenhouseRepo } from "./db/queries.js";
import {
  GreenhouseApiClient,
  RateLimitedHttpClient,
} from "./discovery/greenhouse-api.js";
import { harvestBoards } from "./discovery/harvest.js";
import { ingestBoards } from "./discovery/ingest.js";
import { createLlmClient } from "./llm/client.js";
import {
  buildTriageTask,
  importTriageResults,
  runHardFilterPass,
  TriageOutputSchema,
} from "./matching/triage.js";
import { resolveQualifiedJobs } from "./answers/resolver.js";
import {
  AnswersOutputSchema,
  buildQuestionsTask,
  importAnswers,
  listPendingApprovals,
} from "./answers/agent-questions.js";
import { exportLibrary, importLibrary, listLibrary } from "./answers/library.js";
import { refreshDashboard, startDashboard, writeStaticDashboard } from "./dashboard/server.js";
import { logger } from "./logger.js";
import { CoverOutputSchema, importCoverParagraphs } from "./answers/cover-paragraph.js";
import { launchPersistentBrowser } from "./browser/launcher.js";
import { runApplyBatch } from "./apply/runner.js";
import { isStatusProcessAlive, provideChatAnswer, provideEmailCode, readStatus } from "./apply/status.js";
import { buildSummary, computeNext, NextStep } from "./agent/flow.js";
import { llmChatAnswerer, runAutopilot } from "./agent/autopilot.js";
import type { ChatAnswerer } from "./browser/naukri/applier.js";
import { runDoctor } from "./agent/doctor.js";
import { discoverBoards } from "./discovery/discover.js";
import { FILE_KINDS, FileKind, placeFile } from "./setup/files.js";
import { listUnclear, setReplyStatus, syncReplies } from "./replies/sync.js";
import { REPLY_STATUSES, ReplyStatus } from "./replies/classify.js";
import { blockedStep, verifyIntegrity } from "./integrity.js";
import { generateReport } from "./report/metrics.js";
import { ensureNaukriLogin, syncNaukriJobs } from "./browser/naukri/session.js";
import { NAUKRI_EXTERNAL_FILE } from "./discovery/naukri.js";
import { isPlatformId, PLATFORM_IDS, PlatformId, PLATFORMS, platformSettings } from "./platforms.js";
import type { Settings } from "./config/schemas.js";

// Secrets (Gmail app password, optional LLM API key) live in personal/.env (git-ignored).
// A root .env still works for backwards compatibility.
for (const envFile of ["personal/.env", ".env"]) {
  try {
    process.loadEnvFile(envFile);
  } catch {
    // optional
  }
}

const program = new Command();

program
  .name("greenhouse")
  .description(
    "Greenhouse auto-apply. Agent mode: `start --target N`, then loop on `next`. See AGENTS.md.",
  )
  .version("0.2.0");

/** Commands that can submit applications refuse to run on modified code (see src/integrity.ts). */
const GUARDED_COMMANDS = new Set(["start", "next", "apply", "autopilot", "resolve"]);
function enforceIntegrity(): void {
  const command = process.argv[2];
  if (!command || !GUARDED_COMMANDS.has(command)) return;
  const r = verifyIntegrity();
  if (!r.ok) {
    out(blockedStep(r));
    process.exit(1);
  }
}

function initRuntime() {
  enforceIntegrity();
  const settings = loadSettings();
  if (!fs.existsSync(path.resolve(settings.profile_path))) {
    // Fresh clone: tell the agent/user exactly how to set up, as JSON like every other command.
    out({
      step: "setup_needed",
      say: `No profile found at ${settings.profile_path}.`,
      problems: [
        "Run `npm run -s gh -- init` to create personal/ from the examples, then fill in personal/profile.yaml with real details and add your resume PDF.",
      ],
      guide: "Agents: guide the user through docs/SETUP-GUIDE.md (it drafts the profile from their resume and asks only what a resume can't answer).",
    });
    process.exit(1);
  }
  let profile: ReturnType<typeof loadProfile>;
  try {
    profile = loadProfile(settings.profile_path);
  } catch (err) {
    // Invalid profile: report the exact fields instead of a stack trace.
    const issues =
      err && typeof err === "object" && "issues" in err
        ? (err as { issues: Array<{ path: Array<string | number>; message: string }> }).issues
            .slice(0, 10)
            .map((i) => `${i.path.join(".")}: ${i.message}`)
        : [String(err)];
    out({
      step: "setup_needed",
      say: `${settings.profile_path} has invalid fields.`,
      problems: issues,
      guide: "Fix them (field docs: examples/profile.example.yaml), then run `npm run -s gh -- doctor`.",
    });
    process.exit(1);
  }
  const answerBank = loadAnswerBank(settings.answer_bank_path);
  const db = openDatabase(settings.db_path);
  const repo = new GreenhouseRepo(db);
  const http = new RateLimitedHttpClient({
    minIntervalMs: settings.http.min_interval_ms,
    maxRetries: settings.http.max_retries,
    timeoutMs: settings.http.timeout_ms,
  });
  const api = new GreenhouseApiClient(http);
  return { settings, profile, answerBank, db, repo, api };
}

function out(data: unknown): void {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

function readJsonFile(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function parseIds(s: string): number[] {
  return s
    .split(",")
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
}

/** `--platform` (or the older `--only`) → a platform id, "all", or undefined. Exits on a bad value. */
function parsePlatform(v: unknown, allowAll = false): PlatformId | "all" | undefined {
  if (v === undefined) return undefined;
  if (allowAll && v === "all") return "all";
  if (isPlatformId(v)) return v;
  console.error(`--platform must be one of: ${PLATFORM_IDS.join(", ")}${allowAll ? ", all" : ""}`);
  process.exit(1);
}

/** The runtime for one platform's run: its own work folder, browser profile and daily cap. */
function forPlatform(rt: ReturnType<typeof initRuntime>, platform?: PlatformId) {
  return platform ? { ...rt, settings: platformSettings(rt.settings, platform), platform } : rt;
}

/** Every place a run status can live: the shared work folder and each platform's. */
function runDirs(settings: Settings): Array<{ platform?: PlatformId; settings: Settings }> {
  return [{ settings }, ...PLATFORM_IDS.map((p) => ({ platform: p, settings: platformSettings(settings, p) }))];
}

async function runApply(
  rt: ReturnType<typeof initRuntime>,
  opts: {
    submit: boolean;
    limit?: number;
    company?: string;
    job?: number;
    headless?: boolean;
    noDelay?: boolean;
    chatAnswerer?: ChatAnswerer;
    platform?: PlatformId;
  },
) {
  const { repo, profile } = rt;
  // A platform run uses its own work folder (status), browser profile and daily cap, so the
  // platforms can apply in parallel.
  const settings = opts.platform ? platformSettings(rt.settings, opts.platform) : rt.settings;
  const existing = readStatus(settings.work_dir);
  if (existing && existing.state !== "idle" && isStatusProcessAlive(existing)) {
    throw new Error(`Another apply run is active (pid ${existing.pid}). Poll \`status\` instead.`);
  }
  const session = repo.getActiveSession(opts.platform);
  const context = await launchPersistentBrowser({
    profileDir: settings.chrome_profile_dir,
    headless: opts.headless ?? settings.apply.headless,
    channel: settings.apply.browser_channel,
  });
  try {
    // One tab per worker, but never more tabs than jobs.
    const workers = opts.platform === "naukri" ? 1 : settings.apply.workers; // Naukri: one logged-in tab
    const want = Math.max(1, Math.min(workers, opts.job ? 1 : (opts.limit ?? workers)));
    const pages = [context.pages()[0] ?? (await context.newPage())];
    while (pages.length < want) pages.push(await context.newPage());
    return await runApplyBatch(pages, repo, profile, settings, {
      submit: opts.submit,
      limit: opts.limit,
      boardToken: opts.company,
      jobId: opts.job,
      noDelay: opts.noDelay,
      dryRunSince: session?.dry_run ? session.started_at : undefined,
      chatAnswerer: opts.chatAnswerer,
      platform: opts.platform,
    });
  } finally {
    await context.close();
    refreshDashboard(profile, settings);
  }
}

/** Naukri commands share the apply run's browser profile, so they can't run during `apply`. */
async function withNaukriBrowser<T>(
  rt: ReturnType<typeof initRuntime>,
  fn: (page: import("playwright").Page) => Promise<T>,
): Promise<T> {
  const { settings } = rt;
  // Naukri's logged-in profile is used by a Naukri run and by a run over every source.
  for (const dir of [settings.work_dir, platformSettings(settings, "naukri").work_dir]) {
    const existing = readStatus(dir);
    if (existing && existing.state !== "idle" && isStatusProcessAlive(existing)) {
      throw new Error(`An apply run is active (pid ${existing.pid}); run this after it finishes.`);
    }
  }
  const context = await launchPersistentBrowser({
    profileDir: settings.chrome_profile_dir,
    headless: false, // the user may need to type an OTP or solve a CAPTCHA
    channel: settings.apply.browser_channel,
  });
  try {
    return await fn(context.pages()[0] ?? (await context.newPage()));
  } finally {
    await context.close();
  }
}

async function runNaukriSync(rt: ReturnType<typeof initRuntime>) {
  const settings = platformSettings(rt.settings, "naukri");
  // "Apply on company site" links saved by a run over every source live in the shared work folder.
  const shared = path.resolve(rt.settings.work_dir, NAUKRI_EXTERNAL_FILE);
  if (fs.existsSync(shared)) {
    fs.mkdirSync(path.resolve(settings.work_dir), { recursive: true });
    fs.appendFileSync(path.resolve(settings.work_dir, NAUKRI_EXTERNAL_FILE), fs.readFileSync(shared, "utf8"), "utf8");
    fs.rmSync(shared, { force: true });
  }
  const res = await withNaukriBrowser(rt, (page) => syncNaukriJobs(page, rt.repo, rt.api, rt.profile, settings));
  if (res.jobs_new_or_changed > 0) runHardFilterPass(rt.repo, rt.profile);
  return res;
}

// ------------------------------------------------------------- agent mode

program
  .command("init")
  .description("Create personal/ (git-ignored) from examples/ for a new user. Never overwrites existing files.")
  .action(() => {
    const copies: Array<[string, string]> = [
      ["examples/profile.example.yaml", "personal/profile.yaml"],
      ["examples/answer-bank.example.yaml", "personal/answer-bank.yaml"],
      ["examples/cover-letter.example.md", "personal/documents/cover-letter.md"],
      ["examples/env.example", "personal/.env"],
    ];
    const created: string[] = [];
    const kept: string[] = [];
    for (const [from, to] of copies) {
      if (fs.existsSync(to)) {
        kept.push(to);
        continue;
      }
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
      created.push(to);
    }
    out({
      created,
      kept,
      next: [
        "Edit personal/profile.yaml: replace every example value with your real details (never invent facts).",
        "Put your resume PDF in personal/documents/ and point documents.resumes at it.",
        "Optional: fill personal/.env (Gmail app password for automatic security codes; LLM key for autopilot).",
        "Easiest: ask your agent to \"help me set up\" — it follows docs/SETUP-GUIDE.md and drafts the profile from your resume.",
        "Check with: npm run -s gh -- doctor",
      ],
    });
  });

program
  .command("add-file <kind> <file>")
  .description(
    "Put a file the user gave you in its correct place under personal/ and update the profile path. " +
      "Kinds: resume | cover-letter | answer-bank | profile | resume-template | master-resume | settings | document",
  )
  .option("--variant <name>", "Resume variant name (default: the current base resume's name)")
  .option("--replace", "Overwrite an existing file with different content (ask the user first)")
  .action((kind: string, file: string, opts) => {
    if (!(FILE_KINDS as readonly string[]).includes(kind)) {
      out({ error: `Unknown kind "${kind}"`, kinds: FILE_KINDS });
      process.exit(1);
    }
    try {
      out(placeFile(kind as FileKind, file, { variant: opts.variant, replace: opts.replace }));
    } catch (err) {
      out({ error: err instanceof Error ? err.message : String(err) });
      process.exit(1);
    }
  });

/** Compact reply overview for agents and the user. */
function replySummary(repo: GreenhouseRepo, sync: Awaited<ReturnType<typeof syncReplies>> | { error: string }) {
  const totals = repo.db
    .prepare("SELECT status, COUNT(*) AS n FROM application_replies GROUP BY status")
    .all() as Array<{ status: string; n: number }>;
  return {
    ...(("error" in sync) ? { sync_error: sync.error } : { new: sync.new_replies, ...(sync.skipped ? { skipped: sync.skipped } : {}) }),
    totals: Object.fromEntries(totals.map((t) => [t.status, t.n])),
    ...(!("error" in sync) && sync.unclear.length
      ? { unclear: sync.unclear.length, classify: "npm run -s gh -- replies  (shows unclear emails; see AGENTS.md)" }
      : {}),
  };
}

const repliesCmd = program
  .command("replies")
  .description("Employer replies from Gmail (rejections, assessments, interviews), matched to applications");

repliesCmd
  .command("sync", { isDefault: true })
  .description("Fetch new replies from Gmail and list any that need classifying")
  .action(async () => {
    const rt = initRuntime();
    try {
      const res = await syncReplies(rt.repo);
      if (res.new_replies > 0) refreshDashboard(rt.profile, rt.settings);
      out({
        ...res,
        ...(res.unclear.length
          ? {
              next: "Classify each unclear email: write {\"replies\":[{\"id\":1,\"status\":\"rejected\"}]} to work/replies-out.json (status: received | rejected | assessment | interview | offer | other), then run `npm run -s gh -- replies classify work/replies-out.json`. Ask the user if unsure.",
            }
          : {}),
      });
    } finally {
      rt.db.close();
    }
  });

repliesCmd
  .command("list")
  .description("List stored replies")
  .option("-s, --status <status>", "Only one status")
  .action((opts) => {
    const rt = initRuntime();
    try {
      const rows = rt.repo.db
        .prepare(
          `SELECT r.id, COALESCE(b.name, r.board_token) AS company, j.title, r.status, r.received_at, r.subject
           FROM application_replies r
           JOIN jobs j ON j.board_token = r.board_token AND j.job_id = r.job_id
           JOIN company_boards b ON b.token = r.board_token
           WHERE (@s IS NULL OR r.status = @s) ORDER BY r.received_at DESC`,
        )
        .all({ s: opts.status ?? null });
      out({ count: rows.length, replies: rows });
    } finally {
      rt.db.close();
    }
  });

repliesCmd
  .command("classify <file>")
  .description("Import the agent's classification of unclear replies: {\"replies\":[{\"id\":1,\"status\":\"rejected\"}]}")
  .action((file) => {
    const rt = initRuntime();
    try {
      const parsed = readJsonFile(file) as { replies?: Array<{ id: number; status: string }> };
      const errors: string[] = [];
      let updated = 0;
      for (const r of parsed.replies ?? []) {
        if (!(REPLY_STATUSES as readonly string[]).includes(r.status) || r.status === "unclear") {
          errors.push(`${r.id}: invalid status "${r.status}"`);
          continue;
        }
        if (setReplyStatus(rt.repo, r.id, r.status as ReplyStatus, "agent")) updated++;
        else errors.push(`${r.id}: no such reply`);
      }
      if (updated) refreshDashboard(rt.profile, rt.settings);
      out({ updated, errors, remaining_unclear: listUnclear(rt.repo).length });
    } finally {
      rt.db.close();
    }
  });

repliesCmd
  .command("set <id> <status>")
  .description("Correct a reply's status yourself (received | rejected | assessment | interview | offer | other)")
  .action((id: string, status: string) => {
    const rt = initRuntime();
    try {
      if (!(REPLY_STATUSES as readonly string[]).includes(status)) {
        out({ error: `status must be one of ${REPLY_STATUSES.join(", ")}` });
        process.exit(1);
      }
      const ok = setReplyStatus(rt.repo, Number(id), status as ReplyStatus, "user");
      if (ok) refreshDashboard(rt.profile, rt.settings);
      out({ updated: ok });
    } finally {
      rt.db.close();
    }
  });

program
  .command("discover")
  .description("Find more Greenhouse company boards from boards/candidates.txt (free API lookups, no web search)")
  .option("-m, --max <n>", "Max company names to try this run", Number)
  .action(async (opts) => {
    const rt = initRuntime();
    try {
      out(await discoverBoards(rt.repo, rt.api, { file: rt.settings.candidates_file, maxNames: opts.max }));
    } finally {
      rt.db.close();
    }
  });

const naukriCmd = program
  .command("naukri")
  .description("Naukri (your logged-in account): log in once, then sync jobs into the pipeline");

naukriCmd
  .command("login")
  .description("Open the tool's browser and log in to Naukri (NAUKRI_EMAIL/NAUKRI_PASSWORD from personal/.env; you finish any OTP/CAPTCHA)")
  .action(async () => {
    const rt = initRuntime();
    try {
      const loggedIn = await withNaukriBrowser(rt, (page) => ensureNaukriLogin(page, rt.settings.apply.captcha_wait_ms));
      out({
        logged_in: loggedIn,
        ...(loggedIn
          ? { next: "npm run -s gh -- naukri sync" }
          : { say: "Not logged in. Check NAUKRI_EMAIL / NAUKRI_PASSWORD in personal/.env, or log in by hand in the window, then retry." }),
      });
    } finally {
      rt.db.close();
    }
  });

naukriCmd
  .command("sync")
  .description("Read Naukri search results for your titles/locations and add the jobs to the pipeline")
  .action(async () => {
    const rt = initRuntime();
    try {
      const res = await runNaukriSync(rt);
      out({ ...res, next: "npm run -s gh -- next" });
    } finally {
      rt.db.close();
    }
  });

program
  .command("doctor")
  .description("Check setup (environment, profile, resume, optional features) and say exactly what to fix")
  .action(async () => {
    out(await runDoctor(loadSettings()));
  });

program
  .command("start")
  .description("Start a run: apply to N relevant jobs. Prints the first step.")
  .requiredOption("-t, --target <n>", "Number of applications to submit", Number)
  .option("--dry-run", "Fill and screenshot only; never submit", false)
  .option("--platform <platform>", `${PLATFORM_IDS.join(" | ")} | all — all: N on each platform, each in parallel`)
  .option("--only <platform>", "Same as --platform (older name)")
  .action(async (opts) => {
    const choice = parsePlatform(opts.platform ?? opts.only, true);
    const rt = initRuntime();
    try {
      // Refresh employer replies first (cheap; skipped when Gmail isn't configured).
      const replies = await syncReplies(rt.repo).catch((err) => ({ error: String(err) }));
      if (!("error" in replies) && replies.new_replies > 0) refreshDashboard(rt.profile, rt.settings);
      if (choice === "all") {
        // One run per platform (Naukri only when enabled), tied together for the shortfall top-up.
        const group = `g${Date.now()}`;
        const platforms = PLATFORM_IDS.filter((p) => p !== "naukri" || rt.settings.naukri.enabled);
        const sessions = platforms.map((p) => rt.repo.startSession(opts.target, Boolean(opts.dryRun), { platform: p, group }));
        const runs = [];
        for (const s of sessions) {
          runs.push({ platform: s.platform, session: { id: s.id, target: s.target, dry_run: Boolean(s.dry_run) }, next: await computeNext(forPlatform(rt, s.platform!)) });
        }
        out({ group, replies: replySummary(rt.repo, replies), runs });
        return;
      }
      const session = rt.repo.startSession(opts.target, Boolean(opts.dryRun), choice ? { platform: choice } : {});
      const next = await computeNext(forPlatform(rt, choice));
      out({
        session: { id: session.id, target: session.target, dry_run: Boolean(session.dry_run), ...(choice ? { platform: choice } : {}) },
        replies: replySummary(rt.repo, replies),
        next,
      });
    } finally {
      rt.db.close();
    }
  });

program
  .command("next")
  .description("Do all free work and print the next step that needs the agent, the user, or the browser")
  .option("--platform <platform>", "That platform's run (several platforms can run in parallel)")
  .action(async (opts) => {
    const choice = parsePlatform(opts.platform);
    const rt = initRuntime();
    try {
      if (choice) {
        out({ platform: choice, ...(await computeNext(forPlatform(rt, choice as PlatformId))) });
        return;
      }
      const platforms = [...new Set(rt.repo.getActiveSessions().map((s) => s.platform).filter((p): p is PlatformId => Boolean(p)))];
      if (platforms.length === 0) {
        out(await computeNext(rt));
        return;
      }
      // Several platform runs: one step per platform; handle each (urgent ones first, see AGENTS.md).
      const runs = [];
      for (const p of platforms) runs.push({ platform: p, ...(await computeNext(forPlatform(rt, p))) });
      out({
        step: "parallel",
        say: `${runs.length} platform runs: ${runs.map((r) => `${PLATFORMS[r.platform].label} → ${r.step}`).join(", ")}. Handle each run's step; follow up with \`next --platform <p>\`.`,
        runs,
      });
    } finally {
      rt.db.close();
    }
  });

const importCmd = program.command("import").description("Import the agent's JSON output");

importCmd
  .command("triage <file>")
  .description("Import triage scores written by the agent")
  .option("-m, --model <name>", "Label for who scored it", "agent")
  .action((file, opts) => {
    const rt = initRuntime();
    try {
      const parsed = TriageOutputSchema.parse(readJsonFile(file));
      out(importTriageResults(rt.repo, rt.profile, rt.settings, parsed, opts.model));
    } finally {
      rt.db.close();
    }
  });

importCmd
  .command("answers <file>")
  .description("Import question answers written by the agent")
  .action((file) => {
    const rt = initRuntime();
    try {
      const parsed = AnswersOutputSchema.parse(readJsonFile(file));
      out(importAnswers(rt.repo, rt.profile, rt.settings, parsed, "agent"));
    } finally {
      rt.db.close();
    }
  });

importCmd
  .command("tailor <file>")
  .alias("cover")
  .description("Import job-specific cover paragraphs and resume plans written by the agent")
  .action(async (file) => {
    const rt = initRuntime();
    try {
      const parsed = CoverOutputSchema.parse(readJsonFile(file));
      out(await importCoverParagraphs(rt.repo, rt.profile, rt.settings, parsed, "agent"));
    } finally {
      rt.db.close();
    }
  });

const answersCmd = program
  .command("answers")
  .description("Answer library: every saved answer from past forms (list, export, import)");

answersCmd
  .command("list", { isDefault: true })
  .description("List saved answers")
  .option("-k, --kind <kind>", "Only one kind: choice | from_profile | free_text | skipped")
  .option("-q, --query <text>", "Only questions containing this text")
  .action((opts) => {
    const rt = initRuntime();
    try {
      const all = listLibrary(rt.repo, rt.profile);
      const items = all
        .filter((e) => !opts.kind || e.kind === opts.kind)
        .filter((e) => !opts.query || e.question.toLowerCase().includes(String(opts.query).toLowerCase()))
        .map((e) => ({ kind: e.kind, question: e.question, answer: e.answer }));
      const counts = all.reduce<Record<string, number>>((m, e) => ((m[e.kind] = (m[e.kind] ?? 0) + 1), m), {});
      out({ total: all.length, counts, items });
    } finally {
      rt.db.close();
    }
  });

answersCmd
  .command("export")
  .description("Write the answer library to a YAML file you can edit")
  .option("-o, --out <file>", "Output file", "personal/answers-library.yaml")
  .action((opts) => {
    const rt = initRuntime();
    try {
      out({ exported: exportLibrary(rt.repo, rt.profile, opts.out), file: opts.out, next: `edit it, then: npm run -s gh -- answers import -f ${opts.out}` });
    } finally {
      rt.db.close();
    }
  });

answersCmd
  .command("import")
  .description("Apply your edits from the answer library file")
  .option("-f, --file <file>", "Library file", "personal/answers-library.yaml")
  .action((opts) => {
    const rt = initRuntime();
    try {
      out(importLibrary(rt.repo, rt.profile, opts.file));
    } finally {
      rt.db.close();
    }
  });

program
  .command("approvals")
  .description("List free-text answers waiting for approval")
  .action(() => {
    const rt = initRuntime();
    try {
      out(listPendingApprovals(rt.repo, rt.profile));
    } finally {
      rt.db.close();
    }
  });

program
  .command("approve")
  .description("Approve pending free-text answers (all, by ids, or edit one)")
  .option("--all", "Approve every pending answer")
  .option("--ids <ids>", "Comma-separated ids to approve")
  .option("--id <id>", "Id to edit and approve", Number)
  .option("--text <text>", "Replacement text for --id")
  .action((opts) => {
    const rt = initRuntime();
    try {
      if (opts.id && opts.text) {
        out({ edited: rt.repo.editGeneratedAnswer(opts.id, opts.text) });
      } else if (opts.all) {
        out({ approved: rt.repo.setGeneratedApproval("all", rt.profile.version) });
      } else if (opts.ids) {
        out({ approved: rt.repo.setGeneratedApproval(parseIds(opts.ids), rt.profile.version) });
      } else {
        throw new Error("Use --all, --ids 1,2 or --id N --text \"...\"");
      }
    } finally {
      rt.db.close();
    }
  });

program
  .command("reject")
  .description("Reject pending free-text answers (they will be asked again)")
  .requiredOption("--ids <ids>", "Comma-separated ids")
  .action((opts) => {
    const rt = initRuntime();
    try {
      out({ rejected: rt.repo.deleteGeneratedAnswers(parseIds(opts.ids)) });
    } finally {
      rt.db.close();
    }
  });

program
  .command("email-code <code>")
  .description("Pass an emailed Greenhouse security code to the running apply process")
  .option("--platform <platform>", "The platform run waiting for it (default: whichever is waiting)")
  .action((code, opts) => {
    const base = loadSettings();
    const choice = parsePlatform(opts.platform) as PlatformId | undefined;
    const dirs = runDirs(base);
    const waitingDir = dirs.find((d) => {
      const st = readStatus(d.settings.work_dir);
      return st?.state === "awaiting_email_code" && isStatusProcessAlive(st);
    });
    const target = choice ? platformSettings(base, choice) : (waitingDir?.settings ?? base);
    const status = readStatus(target.work_dir);
    provideEmailCode(target.work_dir, code);
    out({
      delivered: true,
      waiting_process: Boolean(status && status.state === "awaiting_email_code" && isStatusProcessAlive(status)),
    });
  });

program
  .command("chat-answer")
  .description("Answer the Naukri chatbot question an apply run is waiting on (see the chat_question step)")
  .requiredOption("--fp <fingerprint>", "Question fingerprint from the chat_question step")
  .option("--value <text>", "The answer, or the exact option (several options: comma-separated)")
  .option("--key <canonical_key>", "Answer with a profile fact, e.g. experience.notice_period_days")
  .option("--unknown", "No truthful answer: the chat is closed and the job skipped")
  .option("--approved", "The user approved this exact written --value in chat: send it now instead of queueing it for approval")
  .option("--platform <platform>", "The platform run asking (default: the run waiting on this question)")
  .action((opts) => {
    if ([opts.value, opts.key, opts.unknown].filter(Boolean).length !== 1) {
      console.error("Give exactly one of --value, --key or --unknown");
      process.exit(1);
    }
    if (opts.approved && !opts.value) {
      console.error("--approved goes with --value (the exact text the user approved)");
      process.exit(1);
    }
    const base = loadSettings();
    const choice = parsePlatform(opts.platform) as PlatformId | undefined;
    const asking = runDirs(base).find((d) => readStatus(d.settings.work_dir)?.question?.fingerprint === opts.fp);
    const settings = choice ? platformSettings(base, choice) : (asking?.settings ?? base);
    const status = readStatus(settings.work_dir);
    const waiting = Boolean(status && status.state === "awaiting_chat_answer" && isStatusProcessAlive(status));
    if (waiting && status?.question?.fingerprint !== opts.fp) {
      out({ delivered: false, error: `The run is waiting on a different question (${status?.question?.fingerprint}). Run \`next\`.` });
      return;
    }
    provideChatAnswer(settings.work_dir, {
      fingerprint: opts.fp,
      ...(opts.value ? { value: String(opts.value) } : {}),
      ...(opts.key ? { canonical_key: String(opts.key) } : {}),
      ...(opts.unknown ? { unknown: true } : {}),
      ...(opts.approved ? { approved: true } : {}),
    });
    out({ delivered: true, waiting_process: waiting, next: "npm run -s gh -- next" });
  });

program
  .command("status")
  .description("Show the running apply process and session progress")
  .option("--platform <platform>", "Only that platform's run")
  .action((opts) => {
    const choice = parsePlatform(opts.platform) as PlatformId | undefined;
    const rt = initRuntime();
    try {
      const describe = (platform?: PlatformId) => {
        const settings = platform ? platformSettings(rt.settings, platform) : rt.settings;
        const status = readStatus(settings.work_dir);
        const session = rt.repo.getActiveSession(platform ?? (choice ? undefined : null));
        return {
          ...(platform ? { platform } : {}),
          apply_process: status ? { ...status, alive: isStatusProcessAlive(status) } : null,
          session: session
            ? {
                target: session.target,
                dry_run: Boolean(session.dry_run),
                done: session.dry_run
                  ? rt.repo.countDryRunSince(session.started_at, platform)
                  : rt.repo.countSubmittedSince(session.started_at, platform),
              }
            : null,
        };
      };
      if (choice) {
        out(describe(choice));
        return;
      }
      const platforms = [...new Set(rt.repo.getActiveSessions().map((x) => x.platform).filter((p): p is PlatformId => Boolean(p)))];
      if (platforms.length === 0) {
        out(describe());
        return;
      }
      out({ runs: platforms.map((p) => describe(p)) });
    } finally {
      rt.db.close();
    }
  });

program
  .command("finish")
  .description("End the current run(s) and print the summary")
  .option("--platform <platform>", "Only that platform's run")
  .action((opts) => {
    const choice = parsePlatform(opts.platform) as PlatformId | undefined;
    const rt = initRuntime();
    try {
      const sessions = choice ? [rt.repo.getActiveSession(choice)].filter((x) => x !== undefined) : rt.repo.getActiveSessions();
      if (sessions.length === 0) {
        out({ say: "No active run." });
        return;
      }
      for (const session of sessions) rt.repo.endSession(session.id);
      if (sessions.length === 1 && !sessions[0].platform) {
        out({ step: "done", summary: buildSummary(rt.repo, sessions[0]) });
        return;
      }
      out({ step: "done", runs: sessions.map((x) => ({ platform: x.platform ?? "all", summary: buildSummary(rt.repo, x) })) });
    } finally {
      rt.db.close();
    }
  });

program
  .command("autopilot")
  .description("Unattended run using an OpenAI-compatible API (LLM_BASE_URL/LLM_MODEL in .env)")
  .requiredOption("-t, --target <n>", "Number of applications to submit", Number)
  .option("--dry-run", "Fill and screenshot only", false)
  .action(async (opts) => {
    const rt = initRuntime();
    try {
      const llm = createLlmClient(rt.repo);
      rt.repo.startSession(opts.target, Boolean(opts.dryRun));
      const final = await runAutopilot(
        rt,
        llm,
        async (step: Extract<NextStep, { step: "apply" }>) =>
          runApply(rt, {
            submit: !step.dry_run,
            limit: step.limit,
            chatAnswerer: llmChatAnswerer(llm, rt.profile, `autopilot-live-${Date.now()}`),
          }),
        50,
        () => runNaukriSync(rt),
      );
      out(final);
    } finally {
      rt.db.close();
    }
  });

// ---------------------------------------------------- individual commands

program
  .command("harvest")
  .description("Discover and validate Greenhouse board tokens")
  .option("-t, --tokens <tokens...>", "Board tokens or URLs")
  .option("-f, --file <path>", "File containing board tokens or URLs")
  .option("--revalidate", "Re-check boards already known", false)
  .action(async (opts) => {
    const rt = initRuntime();
    try {
      out(
        await harvestBoards(rt.repo, rt.api, {
          tokens: opts.tokens,
          file: opts.file,
          revalidate: opts.revalidate,
        }),
      );
    } finally {
      rt.db.close();
    }
  });

program
  .command("ingest")
  .description("Fetch jobs from enabled boards")
  .option("-c, --company <token>", "Only ingest a specific board token")
  .option("--all", "Ignore staleness and ingest every board", false)
  .action(async (opts) => {
    const rt = initRuntime();
    try {
      out(
        await ingestBoards(rt.repo, rt.api, {
          boardToken: opts.company,
          staleHours: opts.all || opts.company ? undefined : rt.settings.ingest_stale_hours,
        }),
      );
    } finally {
      rt.db.close();
    }
  });

program
  .command("filter")
  .description("Run deterministic hard filters on new/changed jobs")
  .action(() => {
    const rt = initRuntime();
    try {
      out(runHardFilterPass(rt.repo, rt.profile));
    } finally {
      rt.db.close();
    }
  });

program
  .command("export")
  .description("Write the next triage or questions batch to stdout (debugging)")
  .argument("<what>", "triage | questions")
  .action((what) => {
    const rt = initRuntime();
    try {
      out(
        what === "triage"
          ? buildTriageTask(rt.repo, rt.profile, rt.settings, rt.settings.triage.batch_size)
          : buildQuestionsTask(rt.repo, rt.profile, rt.settings.questions.batch_size),
      );
    } finally {
      rt.db.close();
    }
  });

program
  .command("resolve")
  .description("Fetch questions=true for qualified jobs and resolve answers offline")
  .option("-l, --limit <n>", "Max qualified jobs to resolve", Number)
  .action(async (opts) => {
    const rt = initRuntime();
    try {
      out(
        await resolveQualifiedJobs(rt.repo, rt.api, rt.profile, rt.answerBank, rt.settings, {
          limit: opts.limit,
        }),
      );
    } finally {
      rt.db.close();
    }
  });

program
  .command("apply")
  .description("Execute ready applications in the browser")
  .option("--dry-run", "Fill, verify, and screenshot without submitting")
  .option("--submit", "Submit applications")
  .option("-l, --limit <n>", "Max applications to process", Number)
  .option("-c, --company <token>", "Target specific board token")
  .option("-j, --job <id>", "Target specific job ID", Number)
  .option("--headless", "Run browser headless")
  .option("--no-delay", "Skip pacing delay between submissions")
  .option("--platform <platform>", "Only that platform's jobs, with its own browser and daily cap (parallel-safe)")
  .option("--only <platform>", "Same as --platform (older name)")
  .action(async (opts) => {
    const platform = parsePlatform(opts.platform ?? opts.only) as PlatformId | undefined;
    if (Boolean(opts.dryRun) === Boolean(opts.submit)) {
      console.error("Specify exactly one of --dry-run or --submit");
      process.exit(1);
    }
    const rt = initRuntime();
    try {
      const results = await runApply(rt, {
        submit: Boolean(opts.submit),
        limit: opts.limit,
        company: opts.company,
        job: opts.job,
        headless: opts.headless,
        // commander maps --no-delay to opts.delay === false
        noDelay: opts.delay === false,
        platform,
      });
      out({ results, next: `npm run -s gh -- next` });
    } finally {
      rt.db.close();
    }
  });

program
  .command("dashboard")
  .description("Open a live local dashboard of all applications (http://127.0.0.1:4777)")
  .option("-p, --port <n>", "Port", Number, 4777)
  .option("--no-open", "Don't open the browser")
  .option("--static [file]", "Rebuild the generated report (generated/dashboard/index.html) now")
  .action(async (opts) => {
    const rt = initRuntime();
    rt.db.close(); // the dashboard opens its own read-only connection
    if (opts.static) {
      const file = writeStaticDashboard({
        dbPath: rt.settings.db_path,
        profile: rt.profile,
        settings: rt.settings,
        outFile: typeof opts.static === "string" ? opts.static : rt.settings.dashboard_file,
      });
      out({ dashboard_file: file, note: "Open it in any browser; it is rebuilt automatically after every application." });
      if (opts.open !== false) {
        const { spawn } = await import("node:child_process");
        spawn(process.platform === "darwin" ? "open" : "xdg-open", [file], { stdio: "ignore", detached: true }).unref();
      }
      return;
    }
    const server = await startDashboard({
      dbPath: rt.settings.db_path,
      profile: rt.profile,
      settings: rt.settings,
      port: opts.port,
    });
    const url = `http://127.0.0.1:${opts.port}`;
    out({ dashboard: url, note: "Live: refreshes every 30 s (5 s during an apply run). Press Ctrl+C to stop." });
    if (opts.open !== false) {
      const { spawn } = await import("node:child_process");
      const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
      spawn(cmd, [url], { stdio: "ignore", detached: true, shell: process.platform === "win32" }).unref();
    }
    process.on("SIGINT", () => server.close(() => process.exit(0)));
  });

program
  .command("report")
  .description("Print pipeline metrics, LLM usage, and fact-gap report")
  .action(() => {
    const rt = initRuntime();
    try {
      out(generateReport(rt.db));
    } finally {
      rt.db.close();
    }
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
