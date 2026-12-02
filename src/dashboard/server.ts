import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { Profile, Settings } from "../config/schemas.js";
import { readStatus, isStatusProcessAlive } from "../apply/status.js";
import { RESUME_FP } from "../resume/plan.js";

/**
 * Local, read-only dashboard of every application. Binds to 127.0.0.1 only:
 * the data (answers, salary, resumes) never leaves the machine.
 */

const PAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), "page.html");

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".tex": "text/plain; charset=utf-8",
};

interface Row {
  board_token: string;
  job_id: number;
  status: string;
  submitted_at: string | null;
  updated_at: string;
  confirmation: string | null;
  error: string | null;
  attempts: number;
  title: string;
  location: string;
  apply_url: string;
  company: string | null;
  score: number | null;
  reason: string | null;
  resume_plan: string | null;
  resume_plan_approved: number | null;
}

function collect(
  db: Database.Database,
  profile: Profile,
  settings: Settings,
  opts: { fileBase?: string; embedAnswers?: boolean } = {},
) {
  const rows = db
    .prepare(
      `SELECT a.board_token, a.job_id, a.status, a.submitted_at, a.updated_at, a.confirmation, a.error, a.attempts,
              j.title, j.location, j.apply_url, b.name AS company,
              e.triage_score AS score, e.reason,
              g.answer AS resume_plan, g.approved AS resume_plan_approved
       FROM applications a
       JOIN jobs j ON j.board_token = a.board_token AND j.job_id = a.job_id
       JOIN company_boards b ON b.token = a.board_token
       LEFT JOIN job_evaluations e ON e.board_token = a.board_token AND e.job_id = a.job_id
       LEFT JOIN generated_answers g ON g.fingerprint = @rfp AND g.board_token = a.board_token
            AND g.job_id = a.job_id AND g.profile_version = @pv
       ORDER BY COALESCE(a.submitted_at, a.updated_at) DESC`,
    )
    .all({ rfp: RESUME_FP, pv: profile.version }) as Row[];

  const artifactsRoot = path.resolve(settings.artifacts_dir);
  const resumeName = profile.resume?.output_name ?? "Resume.pdf";
  // Employer replies (Gmail), newest first per application.
  const replyRows = hasTable(db, "application_replies")
    ? (db
        .prepare(
          `SELECT board_token, job_id, status, received_at, from_addr, subject, snippet
           FROM application_replies WHERE status != 'other' ORDER BY received_at DESC`,
        )
        .all() as Array<{ board_token: string; job_id: number; status: string; received_at: string; from_addr: string; subject: string; snippet: string }>)
    : [];
  const repliesByApp = new Map<string, typeof replyRows>();
  for (const r of replyRows) {
    const k = `${r.board_token}:${r.job_id}`;
    repliesByApp.set(k, [...(repliesByApp.get(k) ?? []), r]);
  }
  const applications = rows.map((r) => {
    const dir = `${r.board_token}-${r.job_id}`;
    const has = (f: string) => fs.existsSync(path.join(artifactsRoot, dir, f));
    const tailoredFile = `resume/${resumeName}`;
    const plan = r.resume_plan ? (JSON.parse(r.resume_plan) as { use_base?: boolean; summary?: string }) : null;
    const tailored = Boolean(plan && !plan.use_base && r.resume_plan_approved === 1 && has(tailoredFile));
    const base = opts.fileBase ?? "/artifacts";
    const file = (f: string) => (has(f) ? `${base}/${dir}/${f}` : null);
    let answers: Array<{ label: string; value: string }> | undefined;
    if (opts.embedAnswers && has("answers.json")) {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(artifactsRoot, dir, "answers.json"), "utf8")) as {
          resolved?: Array<{ label: string; value: string; type: string }>;
        };
        answers = (j.resolved ?? []).filter((x) => x.type !== "input_file").map((x) => ({ label: x.label, value: x.value }));
      } catch {
        answers = undefined;
      }
    }
    const replies = (repliesByApp.get(`${r.board_token}:${r.job_id}`) ?? []).map((x) => ({
      status: x.status,
      received_at: x.received_at,
      from: x.from_addr,
      subject: x.subject,
      snippet: x.snippet,
    }));
    return {
      key: `${r.board_token}:${r.job_id}`,
      reply: replies[0]?.status ?? null, // latest reply decides the current state
      replies,
      company: (r.company ?? r.board_token).trim(),
      title: r.title.trim(),
      location: r.location,
      status: r.status,
      submitted_at: r.submitted_at,
      updated_at: r.updated_at,
      attempts: r.attempts,
      score: r.score,
      reason: r.reason,
      error: r.error,
      apply_url: r.apply_url,
      confirmation: r.confirmation,
      resume: tailored ? "tailored" : plan?.use_base ? "base (agent kept)" : "base",
      resume_summary: tailored ? plan?.summary ?? null : null,
      files: {
        form: file("form.png"),
        after_submit: file("after-submit.png"),
        incomplete: file("form-incomplete.png"),
        cover_letter: file("cover-letter.txt"),
        answers: file("answers.json"),
        resume: tailored ? file(tailoredFile) : null,
      },
      ...(answers ? { answers } : {}),
    };
  });

  const status = readStatus(settings.work_dir);
  const running = Boolean(status && status.state !== "idle" && isStatusProcessAlive(status));
  return {
    generated_at: new Date().toISOString(),
    candidate: `${profile.personal.first_name} ${profile.personal.last_name}`,
    run: running ? { state: status!.state, current: status!.current ?? null, message: status!.message ?? null } : null,
    replies_synced_at: hasTable(db, "meta")
      ? ((db.prepare("SELECT value FROM meta WHERE key = 'replies_synced_at'").get() as { value: string } | undefined)?.value ?? null)
      : null,
    applications,
  };
}

function hasTable(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

/** Runs `replies` in a child process (the server's DB connection is read-only). */
function syncRepliesNow(): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [...process.execArgv, path.resolve("src/cli.ts"), "replies"], { timeout: 180_000 }, (err, stdout) =>
      resolve({ ok: !err, output: String(stdout).slice(0, 4000) }),
    );
  });
}

function send(res: http.ServerResponse, code: number, type: string, body: string | Buffer) {
  res.writeHead(code, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(body);
}

export function startDashboard(opts: {
  dbPath: string;
  profile: Profile;
  settings: Settings;
  port: number;
}): Promise<http.Server> {
  const db = new Database(path.resolve(opts.dbPath), { readonly: true, fileMustExist: true });
  const artifactsRoot = path.resolve(opts.settings.artifacts_dir);

  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/api/sync-replies") {
        void syncRepliesNow().then((r) => send(res, r.ok ? 200 : 500, "application/json; charset=utf-8", JSON.stringify(r)));
        return;
      }
      if (req.method !== "GET") return send(res, 405, "text/plain", "read-only");

      if (url.pathname === "/" || url.pathname === "/index.html") {
        return send(res, 200, "text/html; charset=utf-8", fs.readFileSync(PAGE, "utf8"));
      }
      if (url.pathname === "/api/data") {
        return send(res, 200, "application/json; charset=utf-8", JSON.stringify(collect(db, opts.profile, opts.settings)));
      }
      if (url.pathname.startsWith("/artifacts/")) {
        const rel = decodeURIComponent(url.pathname.slice("/artifacts/".length));
        const file = path.resolve(artifactsRoot, rel);
        // Only files inside the artifacts folder, with known types.
        if (!file.startsWith(artifactsRoot + path.sep) || !MIME[path.extname(file)] || !fs.existsSync(file)) {
          return send(res, 404, "text/plain", "not found");
        }
        return send(res, 200, MIME[path.extname(file)], fs.readFileSync(file));
      }
      return send(res, 404, "text/plain", "not found");
    } catch (err) {
      return send(res, 500, "text/plain", String(err));
    }
  });

  // While the live dashboard is open, check Gmail for replies every 15 minutes.
  const timer =
    process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD
      ? setInterval(() => void syncRepliesNow(), 15 * 60_000)
      : null;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, "127.0.0.1", () => resolve(server));
    server.on("close", () => {
      if (timer) clearInterval(timer);
      db.close();
    });
  });
}

/**
 * Self-contained snapshot you can open by double-clicking: data and answers are
 * embedded, file links are relative to the project folder.
 */
export function writeStaticDashboard(opts: {
  dbPath: string;
  profile: Profile;
  settings: Settings;
  outFile: string;
}): string {
  const db = new Database(path.resolve(opts.dbPath), { readonly: true, fileMustExist: true });
  try {
    const outFile = path.resolve(opts.outFile);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    const rel = path.relative(path.dirname(outFile), path.resolve(opts.settings.artifacts_dir)).split(path.sep).join("/") || ".";
    const data = { ...collect(db, opts.profile, opts.settings, { fileBase: rel, embedAnswers: true }), run: null, snapshot: true };
    const json = JSON.stringify(data).replace(/</g, "\\u003c");
    const html = fs
      .readFileSync(PAGE, "utf8")
      .replace("<script>", `<script>window.__DASHBOARD__ = ${json};</script>\n<script>`);
    fs.writeFileSync(outFile, html, "utf8");
    return outFile;
  } finally {
    db.close();
  }
}

/** Rebuilds the generated report; never throws (a report must not break an apply run). */
export function refreshDashboard(profile: Profile, settings: Settings): string | null {
  try {
    return writeStaticDashboard({ dbPath: settings.db_path, profile, settings, outFile: settings.dashboard_file });
  } catch {
    return null;
  }
}
