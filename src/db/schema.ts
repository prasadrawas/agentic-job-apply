/**
 * SQLite schema and forward-only migrations (MIGRATIONS[i] = version i+1).
 * Add a new string to the array to change the schema; never edit an applied one.
 */
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

export const MIGRATIONS: string[] = [
  `
  CREATE TABLE IF NOT EXISTS company_boards (
    token TEXT PRIMARY KEY,
    name TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    source TEXT,
    last_checked_at TEXT,
    job_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS jobs (
    board_token TEXT NOT NULL,
    job_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    location TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL DEFAULT '',
    content_hash TEXT NOT NULL,
    offices_json TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL,
    first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
    apply_url TEXT NOT NULL,
    PRIMARY KEY (board_token, job_id),
    FOREIGN KEY (board_token) REFERENCES company_boards(token) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_jobs_updated ON jobs(updated_at);

  CREATE TABLE IF NOT EXISTS job_evaluations (
    board_token TEXT NOT NULL,
    job_id INTEGER NOT NULL,
    filter_result TEXT NOT NULL, -- 'pass' | 'reject'
    filter_reason TEXT,
    triage_score INTEGER,
    remote_scope TEXT,
    sponsorship TEXT,
    resume_variant TEXT,
    reason TEXT,
    model TEXT,
    evaluated_at TEXT NOT NULL DEFAULT (datetime('now')),
    human_label TEXT,
    PRIMARY KEY (board_token, job_id),
    FOREIGN KEY (board_token, job_id) REFERENCES jobs(board_token, job_id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_eval_score ON job_evaluations(filter_result, triage_score);

  CREATE TABLE IF NOT EXISTS job_questions (
    board_token TEXT NOT NULL,
    job_id INTEGER NOT NULL,
    field_name TEXT NOT NULL,
    label TEXT NOT NULL,
    type TEXT NOT NULL,
    required INTEGER NOT NULL DEFAULT 0,
    options_json TEXT NOT NULL DEFAULT '[]',
    fingerprint TEXT NOT NULL,
    section TEXT NOT NULL DEFAULT 'questions',
    raw_json TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (board_token, job_id, field_name),
    FOREIGN KEY (board_token, job_id) REFERENCES jobs(board_token, job_id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_jq_fingerprint ON job_questions(fingerprint);

  CREATE TABLE IF NOT EXISTS question_aliases (
    fingerprint TEXT PRIMARY KEY,
    sample_question TEXT NOT NULL,
    canonical_key TEXT NOT NULL,
    option_rule TEXT,
    approved INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL, -- 'rule' | 'llm' | 'manual'
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS generated_answers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    fingerprint TEXT NOT NULL,
    board_token TEXT NOT NULL DEFAULT '',
    job_id INTEGER NOT NULL DEFAULT 0,
    profile_version INTEGER NOT NULL,
    prompt_version INTEGER NOT NULL DEFAULT 1,
    answer TEXT NOT NULL,
    approved INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT 'llm',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (fingerprint, board_token, job_id, profile_version, prompt_version)
  );

  CREATE TABLE IF NOT EXISTS applications (
    board_token TEXT NOT NULL,
    job_id INTEGER NOT NULL,
    status TEXT NOT NULL, -- 'ready' | 'in_progress' | 'submitted' | 'unconfirmed' | 'failed' | 'skipped:<reason>' | 'blocked_captcha'
    resume_variant TEXT,
    answers_json TEXT,
    missing_fields_json TEXT,
    screenshot_path TEXT,
    submitted_at TEXT,
    confirmation TEXT,
    error TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (board_token, job_id),
    FOREIGN KEY (board_token, job_id) REFERENCES jobs(board_token, job_id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_app_status ON applications(status);
  CREATE INDEX IF NOT EXISTS idx_app_company_submitted ON applications(board_token, status, submitted_at);

  CREATE TABLE IF NOT EXISTS llm_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    purpose TEXT NOT NULL, -- 'triage' | 'classify' | 'generate'
    model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cached_tokens INTEGER NOT NULL DEFAULT 0,
    cost REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  `,
  // v2: agent mode, sessions, closed jobs, attempt counting, unanswerable questions
  `
  ALTER TABLE applications ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE applications ADD COLUMN last_dry_run_at TEXT;
  ALTER TABLE jobs ADD COLUMN closed INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE job_evaluations ADD COLUMN content_hash TEXT;

  CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target INTEGER NOT NULL,
    dry_run INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL, -- ISO-8601 (JS) so it compares with submitted_at
    active INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS unanswerable (
    fingerprint TEXT NOT NULL,
    profile_version INTEGER NOT NULL,
    label TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (fingerprint, profile_version)
  );
  `,
  // v3: use the embeddable form URL (company career sites wrap the form differently)
  `
  UPDATE jobs SET apply_url = 'https://job-boards.greenhouse.io/embed/job_app?for=' || board_token || '&token=' || job_id;
  `,
  // v4: replies from employers (Gmail), matched to applications
  `
  CREATE TABLE IF NOT EXISTS application_replies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    board_token TEXT NOT NULL,
    job_id INTEGER NOT NULL,
    message_id TEXT NOT NULL UNIQUE,      -- RFC Message-ID, so a re-sync never duplicates
    from_addr TEXT NOT NULL,
    subject TEXT NOT NULL,
    received_at TEXT NOT NULL,            -- ISO-8601
    status TEXT NOT NULL,                 -- received | rejected | assessment | interview | offer | unclear | other
    classified_by TEXT NOT NULL,          -- rule | agent | user
    snippet TEXT NOT NULL DEFAULT '',     -- short excerpt only, never the full email
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (board_token, job_id) REFERENCES jobs(board_token, job_id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_replies_app ON application_replies(board_token, job_id);
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `,
];

export function openDatabase(dbPath: string): Database.Database {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  migrateDatabase(db);
  return db;
}

export function migrateDatabase(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  const applied = new Set<number>(
    (
      db.prepare("SELECT version FROM schema_migrations").all() as Array<{
        version: number;
      }>
    ).map((r) => r.version),
  );

  for (let i = 0; i < MIGRATIONS.length; i++) {
    const version = i + 1;
    if (applied.has(version)) continue;
    const tx = db.transaction(() => {
      db.exec(MIGRATIONS[i]);
      db.prepare("INSERT INTO schema_migrations (version) VALUES (?)").run(
        version,
      );
    });
    tx();
  }
}
