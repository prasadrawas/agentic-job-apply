/**
 * All SQLite access (GreenhouseRepo). Tables: company_boards, jobs, job_evaluations
 * (filter + triage), job_questions, question_aliases (saved answers), generated_answers
 * (written answers, cover paragraphs, resume plans), applications (status, attempts,
 * confirmation), sessions, unanswerable, llm_usage.
 * Claiming the next ready job is a single transaction that also enforces the per-company
 * cap, so parallel workers never take the same job or exceed the cap.
 */
import type Database from "better-sqlite3";
import { PlatformId, platformSql } from "../platforms.js";

export interface BoardRow {
  token: string;
  name: string | null;
  enabled: number;
  source: string | null;
  last_checked_at: string | null;
  job_count: number;
}

export interface JobRow {
  board_token: string;
  job_id: number;
  title: string;
  location: string;
  content: string;
  content_hash: string;
  offices_json: string;
  updated_at: string;
  first_seen_at: string;
  apply_url: string;
  company_name?: string | null;
}

export interface JobEvaluationRow {
  board_token: string;
  job_id: number;
  filter_result: "pass" | "reject";
  filter_reason: string | null;
  triage_score: number | null;
  remote_scope: string | null;
  sponsorship: string | null;
  resume_variant: string | null;
  reason: string | null;
  model: string | null;
  evaluated_at: string;
  human_label: string | null;
}

export interface JobQuestionRow {
  board_token: string;
  job_id: number;
  field_name: string;
  label: string;
  type: string;
  required: number;
  options_json: string;
  fingerprint: string;
  section: string;
  raw_json: string;
}

export interface QuestionAliasRow {
  fingerprint: string;
  sample_question: string;
  canonical_key: string;
  option_rule: string | null;
  approved: number;
  source: string;
  created_at: string;
}

export interface GeneratedAnswerRow {
  id: number;
  fingerprint: string;
  board_token: string;
  job_id: number;
  profile_version: number;
  prompt_version: number;
  answer: string;
  approved: number;
  source: string;
}

export interface ApplicationRow {
  board_token: string;
  job_id: number;
  status: string;
  resume_variant: string | null;
  answers_json: string | null;
  missing_fields_json: string | null;
  screenshot_path: string | null;
  submitted_at: string | null;
  confirmation: string | null;
  error: string | null;
  updated_at: string;
  attempts: number;
  last_dry_run_at: string | null;
}

export interface SessionRow {
  id: number;
  target: number;
  dry_run: number;
  started_at: string;
  active: number;
  /** Platform run (`start --platform …`), else null for a run over every source. Kept in meta. */
  platform?: PlatformId | null;
}

const SESSION_SELECT = `SELECT s.*, (SELECT value FROM meta WHERE key = 'session-only:' || s.id) AS platform FROM sessions s`;

export type ClaimedApplication = ApplicationRow & {
  apply_url: string;
  title: string;
  company_name: string | null;
};

/** Statuses that mean "we have (or may have) applied" — never apply again. */
export const APPLIED_STATUSES = [
  "submitted",
  "unconfirmed",
  "in_progress",
  "submitting",
  "awaiting_email_code",
  "needs_email_code",
] as const;

const APPLIED_SQL = APPLIED_STATUSES.map((s) => `'${s}'`).join(", ");

/**
 * A job Naukri recommended to the user (its recommended tabs), tagged by `naukri sync` in the meta
 * table as `naukri-reco:<board>:<job>`. Used to put those jobs first in Naukri-only runs.
 */
const NAUKRI_RECO_SQL = (board: string, job: string) =>
  `EXISTS (SELECT 1 FROM meta m WHERE m.key = 'naukri-reco:' || ${board} || ':' || ${job})`;

/** Max automatic attempts for failed / captcha-blocked applications. */
export const MAX_ATTEMPTS = 2;

export function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();
}

export function isoStartOfLocalDay(now = new Date()): string {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

export class GreenhouseRepo {
  constructor(public readonly db: Database.Database) {}

  // ---------------------------------------------------------------- boards

  upsertBoard(board: {
    token: string;
    name?: string | null;
    enabled?: boolean;
    source?: string | null;
    jobCount?: number;
  }): void {
    this.db
      .prepare(
        `
      INSERT INTO company_boards (token, name, enabled, source, job_count)
      VALUES (@token, @name, @enabled, @source, @job_count)
      ON CONFLICT(token) DO UPDATE SET
        name = COALESCE(excluded.name, company_boards.name),
        enabled = COALESCE(excluded.enabled, company_boards.enabled),
        source = COALESCE(excluded.source, company_boards.source)
      `,
      )
      .run({
        token: board.token,
        name: board.name ?? null,
        enabled: board.enabled === false ? 0 : 1,
        source: board.source ?? null,
        job_count: board.jobCount ?? 0,
      });
  }

  boardExists(token: string): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM company_boards WHERE token = ?").get(token),
    );
  }

  markBoardChecked(token: string, jobCount: number, enabled = true): void {
    this.db
      .prepare(
        `UPDATE company_boards
         SET last_checked_at = datetime('now'), job_count = ?, enabled = ?
         WHERE token = ?`,
      )
      .run(jobCount, enabled ? 1 : 0, token);
  }

  getEnabledBoards(): BoardRow[] {
    return this.db
      .prepare("SELECT * FROM company_boards WHERE enabled = 1 ORDER BY token")
      .all() as BoardRow[];
  }

  getBoardsNeedingIngest(staleHours: number): BoardRow[] {
    return this.db
      .prepare(
        `SELECT * FROM company_boards
         WHERE enabled = 1
           AND (last_checked_at IS NULL OR last_checked_at < datetime('now', ?))
         ORDER BY token`,
      )
      .all(`-${staleHours} hours`) as BoardRow[];
  }

  countBoards(): { total: number; enabled: number } {
    return this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END), 0) AS enabled
         FROM company_boards`,
      )
      .get() as { total: number; enabled: number };
  }

  // ------------------------------------------------------------------ jobs

  upsertJob(job: {
    board_token: string;
    job_id: number;
    title: string;
    location: string;
    content: string;
    content_hash: string;
    offices_json: string;
    updated_at: string;
    apply_url: string;
  }): { changed: boolean } {
    const existing = this.db
      .prepare(
        "SELECT updated_at, content_hash, closed FROM jobs WHERE board_token = ? AND job_id = ?",
      )
      .get(job.board_token, job.job_id) as
      | { updated_at: string; content_hash: string; closed: number }
      | undefined;

    if (
      existing &&
      existing.updated_at === job.updated_at &&
      existing.content_hash === job.content_hash
    ) {
      if (existing.closed) {
        this.db
          .prepare("UPDATE jobs SET closed = 0 WHERE board_token = ? AND job_id = ?")
          .run(job.board_token, job.job_id);
      }
      return { changed: false };
    }

    this.db
      .prepare(
        `
      INSERT INTO jobs (board_token, job_id, title, location, content, content_hash, offices_json, updated_at, apply_url, closed)
      VALUES (@board_token, @job_id, @title, @location, @content, @content_hash, @offices_json, @updated_at, @apply_url, 0)
      ON CONFLICT(board_token, job_id) DO UPDATE SET
        title = excluded.title,
        location = excluded.location,
        content = excluded.content,
        content_hash = excluded.content_hash,
        offices_json = excluded.offices_json,
        updated_at = excluded.updated_at,
        apply_url = excluded.apply_url,
        closed = 0
      `,
      )
      .run(job);

    return { changed: true };
  }

  /** Marks jobs no longer listed on a board as closed. */
  markClosedJobs(boardToken: string, openJobIds: number[]): number {
    const placeholders = openJobIds.map(() => "?").join(", ");
    const sql =
      openJobIds.length > 0
        ? `UPDATE jobs SET closed = 1 WHERE board_token = ? AND closed = 0 AND job_id NOT IN (${placeholders})`
        : `UPDATE jobs SET closed = 1 WHERE board_token = ? AND closed = 0`;
    return this.db.prepare(sql).run(boardToken, ...openJobIds).changes;
  }

  markJobClosed(boardToken: string, jobId: number): void {
    this.db
      .prepare("UPDATE jobs SET closed = 1 WHERE board_token = ? AND job_id = ?")
      .run(boardToken, jobId);
  }

  getJob(boardToken: string, jobId: number): JobRow | undefined {
    return this.db
      .prepare(
        `SELECT j.*, b.name AS company_name FROM jobs j
         JOIN company_boards b ON b.token = j.board_token
         WHERE j.board_token = ? AND j.job_id = ?`,
      )
      .get(boardToken, jobId) as JobRow | undefined;
  }

  /** Jobs never evaluated, or whose content changed since evaluation. */
  getJobsNeedingEvaluation(): JobRow[] {
    return this.db
      .prepare(
        `SELECT j.*, b.name AS company_name FROM jobs j
         JOIN company_boards b ON b.token = j.board_token
         LEFT JOIN job_evaluations e ON e.board_token = j.board_token AND e.job_id = j.job_id
         WHERE j.closed = 0
           AND (e.job_id IS NULL OR e.content_hash IS NOT j.content_hash)`,
      )
      .all() as JobRow[];
  }

  getCompanyAppsLast30Days(boardToken: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM applications
         WHERE board_token = ?
           AND status IN (${APPLIED_SQL})
           AND (submitted_at IS NULL OR submitted_at >= ?)`,
      )
      .get(boardToken, isoDaysAgo(30)) as { cnt: number };
    return row.cnt;
  }

  hasApplication(boardToken: string, jobId: number): boolean {
    const row = this.db
      .prepare(
        `SELECT status FROM applications WHERE board_token = ? AND job_id = ?`,
      )
      .get(boardToken, jobId) as { status: string } | undefined;
    if (!row) return false;
    return (APPLIED_STATUSES as readonly string[]).includes(row.status);
  }

  // ----------------------------------------------------------- evaluations

  /** Records a fresh hard-filter result; clears any previous triage. */
  recordFilterResult(evalRow: {
    board_token: string;
    job_id: number;
    content_hash: string;
    filter_result: "pass" | "reject";
    filter_reason: string | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO job_evaluations (board_token, job_id, filter_result, filter_reason, content_hash, evaluated_at)
         VALUES (@board_token, @job_id, @filter_result, @filter_reason, @content_hash, datetime('now'))
         ON CONFLICT(board_token, job_id) DO UPDATE SET
           filter_result = excluded.filter_result,
           filter_reason = excluded.filter_reason,
           content_hash = excluded.content_hash,
           triage_score = NULL,
           remote_scope = NULL,
           sponsorship = NULL,
           resume_variant = NULL,
           reason = NULL,
           model = NULL,
           evaluated_at = datetime('now')`,
      )
      .run(evalRow);
  }

  recordTriage(t: {
    board_token: string;
    job_id: number;
    triage_score: number;
    remote_scope: string;
    sponsorship: string;
    resume_variant: string;
    reason: string;
    model: string;
  }): boolean {
    const res = this.db
      .prepare(
        `UPDATE job_evaluations SET
           triage_score = @triage_score,
           remote_scope = @remote_scope,
           sponsorship = @sponsorship,
           resume_variant = @resume_variant,
           reason = @reason,
           model = @model,
           evaluated_at = datetime('now')
         WHERE board_token = @board_token AND job_id = @job_id AND filter_result = 'pass'`,
      )
      .run(t);
    return res.changes > 0;
  }

  /** `platform`: only that platform's jobs (a platform run), Naukri-recommended jobs first. */
  getJobsNeedingTriage(limit?: number, platform?: PlatformId): JobRow[] {
    return this.db
      .prepare(
        `SELECT j.*, b.name AS company_name FROM jobs j
         JOIN company_boards b ON b.token = j.board_token
         JOIN job_evaluations e ON e.board_token = j.board_token AND e.job_id = j.job_id
         WHERE e.filter_result = 'pass' AND e.triage_score IS NULL AND j.closed = 0
           ${platform ? `AND ${platformSql("j.board_token", platform)}` : ""}
         ORDER BY ${platform ? `${NAUKRI_RECO_SQL("j.board_token", "j.job_id")} DESC, ` : ""}j.first_seen_at DESC
         LIMIT @limit`,
      )
      .all({ limit: limit ?? -1 }) as JobRow[];
  }

  countJobsNeedingTriage(): number {
    return (
      this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM job_evaluations e
           JOIN jobs j ON j.board_token = e.board_token AND j.job_id = e.job_id
           WHERE e.filter_result = 'pass' AND e.triage_score IS NULL AND j.closed = 0`,
        )
        .get() as { c: number }
    ).c;
  }

  /**
   * Qualified jobs that still need an application decision: not applied,
   * not exhausted on retries, not waiting on a conditional field.
   */
  getQualifiedJobs(minScore: number): Array<JobRow & JobEvaluationRow> {
    return this.db
      .prepare(
        `SELECT j.*, b.name AS company_name, e.filter_result, e.filter_reason, e.triage_score, e.remote_scope,
                e.sponsorship, e.resume_variant, e.reason, e.model, e.evaluated_at, e.human_label
         FROM jobs j
         JOIN company_boards b ON b.token = j.board_token
         JOIN job_evaluations e ON e.board_token = j.board_token AND e.job_id = j.job_id
         LEFT JOIN applications a ON a.board_token = j.board_token AND a.job_id = j.job_id
         WHERE e.filter_result = 'pass'
           AND e.triage_score >= ?
           AND j.closed = 0
           AND (
             a.status IS NULL
             OR a.status = 'ready'
             OR (a.status LIKE 'skipped:%' AND a.status != 'skipped:conditional_unresolved')
             OR (a.status IN ('failed', 'blocked_captcha') AND a.attempts < ${MAX_ATTEMPTS})
           )
         ORDER BY e.triage_score DESC`,
      )
      .all(minScore) as Array<JobRow & JobEvaluationRow>;
  }

  // ------------------------------------------------------------- questions

  replaceJobQuestions(
    boardToken: string,
    jobId: number,
    questions: Array<Omit<JobQuestionRow, "board_token" | "job_id">>,
  ): void {
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          "DELETE FROM job_questions WHERE board_token = ? AND job_id = ?",
        )
        .run(boardToken, jobId);

      const insert = this.db.prepare(
        `INSERT OR REPLACE INTO job_questions (
          board_token, job_id, field_name, label, type, required,
          options_json, fingerprint, section, raw_json
        ) VALUES (
          @board_token, @job_id, @field_name, @label, @type, @required,
          @options_json, @fingerprint, @section, @raw_json
        )`,
      );

      for (const q of questions) {
        insert.run({
          board_token: boardToken,
          job_id: jobId,
          ...q,
        });
      }
    });
    tx();
  }

  getJobQuestions(boardToken: string, jobId: number): JobQuestionRow[] {
    return this.db
      .prepare(
        "SELECT * FROM job_questions WHERE board_token = ? AND job_id = ?",
      )
      .all(boardToken, jobId) as JobQuestionRow[];
  }

  getAlias(fingerprint: string): QuestionAliasRow | undefined {
    return this.db
      .prepare("SELECT * FROM question_aliases WHERE fingerprint = ?")
      .get(fingerprint) as QuestionAliasRow | undefined;
  }

  upsertAlias(alias: {
    fingerprint: string;
    sample_question: string;
    canonical_key: string;
    option_rule?: string | null;
    approved: boolean;
    source: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO question_aliases (fingerprint, sample_question, canonical_key, option_rule, approved, source)
         VALUES (@fingerprint, @sample_question, @canonical_key, @option_rule, @approved, @source)
         ON CONFLICT(fingerprint) DO UPDATE SET
           canonical_key = excluded.canonical_key,
           option_rule = excluded.option_rule,
           approved = CASE WHEN excluded.approved = 1 THEN 1 ELSE question_aliases.approved END,
           source = excluded.source`,
      )
      .run({
        fingerprint: alias.fingerprint,
        sample_question: alias.sample_question,
        canonical_key: alias.canonical_key,
        option_rule: alias.option_rule ?? null,
        approved: alias.approved ? 1 : 0,
        source: alias.source,
      });
  }

  markUnanswerable(fingerprint: string, profileVersion: number, label: string): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO unanswerable (fingerprint, profile_version, label) VALUES (?, ?, ?)`,
      )
      .run(fingerprint, profileVersion, label);
  }

  isUnanswerable(fingerprint: string, profileVersion: number): boolean {
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM unanswerable WHERE fingerprint = ? AND profile_version = ?",
        )
        .get(fingerprint, profileVersion),
    );
  }

  // ------------------------------------------------------ generated answers

  getGeneratedAnswer(
    fingerprint: string,
    boardToken: string,
    jobId: number,
    profileVersion: number,
    promptVersion = 1,
  ): GeneratedAnswerRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM generated_answers
         WHERE fingerprint = ? AND board_token = ? AND job_id = ?
           AND profile_version = ? AND prompt_version = ?`,
      )
      .get(
        fingerprint,
        boardToken,
        jobId,
        profileVersion,
        promptVersion,
      ) as GeneratedAnswerRow | undefined;
  }

  /** Reusable (company-agnostic) generated answer, stored with board_token '' and job_id 0. */
  getReusableGeneratedAnswer(
    fingerprint: string,
    profileVersion: number,
  ): GeneratedAnswerRow | undefined {
    return this.getGeneratedAnswer(fingerprint, "", 0, profileVersion);
  }

  upsertGeneratedAnswer(entry: {
    fingerprint: string;
    board_token?: string;
    job_id?: number;
    profile_version: number;
    prompt_version?: number;
    answer: string;
    approved: boolean;
    source?: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO generated_answers (
           fingerprint, board_token, job_id, profile_version, prompt_version, answer, approved, source
         ) VALUES (
           @fingerprint, @board_token, @job_id, @profile_version, @prompt_version, @answer, @approved, @source
         )
         ON CONFLICT(fingerprint, board_token, job_id, profile_version, prompt_version) DO UPDATE SET
           answer = excluded.answer,
           approved = excluded.approved,
           source = excluded.source`,
      )
      .run({
        fingerprint: entry.fingerprint,
        board_token: entry.board_token ?? "",
        job_id: entry.job_id ?? 0,
        profile_version: entry.profile_version,
        prompt_version: entry.prompt_version ?? 1,
        answer: entry.answer,
        approved: entry.approved ? 1 : 0,
        source: entry.source ?? "llm",
      });
  }

  getPendingGeneratedAnswers(profileVersion: number): Array<
    GeneratedAnswerRow & { label: string | null; company_name: string | null; title: string | null }
  > {
    return this.db
      .prepare(
        `SELECT g.*,
                (SELECT q.label FROM job_questions q WHERE q.fingerprint = g.fingerprint LIMIT 1) AS label,
                b.name AS company_name,
                j.title AS title
         FROM generated_answers g
         LEFT JOIN company_boards b ON b.token = g.board_token
         LEFT JOIN jobs j ON j.board_token = g.board_token AND j.job_id = g.job_id
         WHERE g.approved = 0 AND g.profile_version = ?
         ORDER BY g.id`,
      )
      .all(profileVersion) as Array<
      GeneratedAnswerRow & { label: string | null; company_name: string | null; title: string | null }
    >;
  }

  setGeneratedApproval(ids: number[] | "all", profileVersion: number): number {
    if (ids === "all") {
      return this.db
        .prepare(
          "UPDATE generated_answers SET approved = 1 WHERE approved = 0 AND profile_version = ?",
        )
        .run(profileVersion).changes;
    }
    const stmt = this.db.prepare(
      "UPDATE generated_answers SET approved = 1 WHERE id = ?",
    );
    let n = 0;
    for (const id of ids) n += stmt.run(id).changes;
    return n;
  }

  editGeneratedAnswer(id: number, answer: string): number {
    return this.db
      .prepare("UPDATE generated_answers SET answer = ?, approved = 1 WHERE id = ?")
      .run(answer, id).changes;
  }

  /**
   * Rejects pending answers. Form answers are deleted (the question is asked again);
   * per-job cover paragraphs and resume plans are kept as rejected (-1) so the job
   * simply falls back to the base letter/resume instead of being re-requested.
   */
  deleteGeneratedAnswers(ids: number[]): number {
    const keep = this.db.prepare(
      `UPDATE generated_answers SET approved = -1
       WHERE id = ? AND approved = 0 AND fingerprint IN ('cover_letter_paragraph', 'resume_plan')`,
    );
    const del = this.db.prepare("DELETE FROM generated_answers WHERE id = ? AND approved = 0");
    let n = 0;
    for (const id of ids) n += keep.run(id).changes || del.run(id).changes;
    return n;
  }

  // ---------------------------------------------------------- applications

  upsertApplication(app: {
    board_token: string;
    job_id: number;
    status: string;
    resume_variant?: string | null;
    answers_json?: string | null;
    missing_fields_json?: string | null;
    screenshot_path?: string | null;
    submitted_at?: string | null;
    confirmation?: string | null;
    error?: string | null;
    last_dry_run_at?: string | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO applications (
           board_token, job_id, status, resume_variant, answers_json,
           missing_fields_json, screenshot_path, submitted_at, confirmation, error, last_dry_run_at, updated_at
         ) VALUES (
           @board_token, @job_id, @status, @resume_variant, @answers_json,
           @missing_fields_json, @screenshot_path, @submitted_at, @confirmation, @error, @last_dry_run_at, datetime('now')
         )
         ON CONFLICT(board_token, job_id) DO UPDATE SET
           status = excluded.status,
           resume_variant = COALESCE(excluded.resume_variant, applications.resume_variant),
           answers_json = COALESCE(excluded.answers_json, applications.answers_json),
           missing_fields_json = excluded.missing_fields_json,
           screenshot_path = COALESCE(excluded.screenshot_path, applications.screenshot_path),
           submitted_at = COALESCE(excluded.submitted_at, applications.submitted_at),
           confirmation = COALESCE(excluded.confirmation, applications.confirmation),
           last_dry_run_at = COALESCE(excluded.last_dry_run_at, applications.last_dry_run_at),
           error = excluded.error,
           updated_at = datetime('now')`,
      )
      .run({
        board_token: app.board_token,
        job_id: app.job_id,
        status: app.status,
        resume_variant: app.resume_variant ?? null,
        answers_json: app.answers_json ?? null,
        missing_fields_json: app.missing_fields_json ?? null,
        screenshot_path: app.screenshot_path ?? null,
        submitted_at: app.submitted_at ?? null,
        confirmation: app.confirmation ?? null,
        error: app.error ?? null,
        last_dry_run_at: app.last_dry_run_at ?? null,
      });
  }

  getApplication(boardToken: string, jobId: number): ApplicationRow | undefined {
    return this.db
      .prepare("SELECT * FROM applications WHERE board_token = ? AND job_id = ?")
      .get(boardToken, jobId) as ApplicationRow | undefined;
  }

  /**
   * Atomically claims the best ready application whose company is still under
   * the 30-day cap. Increments the attempt counter.
   */
  claimNextReadyApplication(filters?: {
    boardToken?: string;
    jobId?: number;
    companyCap?: number;
    excludeDryRunSince?: string;
    /** Dry runs don't consume retry attempts. */
    countAttempt?: boolean;
    /** Skip boards whose token starts with this prefix (e.g. "naukri."). */
    excludeBoardPrefix?: string;
    /** Only this platform's jobs (a platform run); Naukri-recommended jobs are claimed first. */
    platform?: PlatformId;
  }): ClaimedApplication | undefined {
    const whereParts = ["a.status = 'ready'", "j.closed = 0"];
    const params: Record<string, unknown> = {
      cutoff: isoDaysAgo(30),
      cap: filters?.companyCap ?? 1_000_000,
    };
    if (filters?.boardToken) {
      whereParts.push("a.board_token = @boardToken");
      params.boardToken = filters.boardToken;
    }
    if (filters?.jobId) {
      whereParts.push("a.job_id = @jobId");
      params.jobId = filters.jobId;
    }
    if (filters?.platform) whereParts.push(platformSql("a.board_token", filters.platform));
    if (filters?.excludeBoardPrefix) {
      whereParts.push("a.board_token NOT LIKE @excludePrefix");
      params.excludePrefix = `${filters.excludeBoardPrefix}%`;
    }
    if (filters?.excludeDryRunSince) {
      whereParts.push("(a.last_dry_run_at IS NULL OR a.last_dry_run_at < @drySince)");
      params.drySince = filters.excludeDryRunSince;
    }
    whereParts.push(
      `(SELECT COUNT(*) FROM applications a2
        WHERE a2.board_token = a.board_token
          AND a2.status IN (${APPLIED_SQL})
          AND (a2.submitted_at IS NULL OR a2.submitted_at >= @cutoff)) < @cap`,
    );

    const tx = this.db.transaction(() => {
      const candidate = this.db
        .prepare(
          `SELECT a.board_token, a.job_id FROM applications a
           JOIN jobs j ON j.board_token = a.board_token AND j.job_id = a.job_id
           LEFT JOIN job_evaluations e ON e.board_token = a.board_token AND e.job_id = a.job_id
           WHERE ${whereParts.join(" AND ")}
           ORDER BY ${filters?.platform ? `${NAUKRI_RECO_SQL("a.board_token", "a.job_id")} DESC, ` : ""}COALESCE(e.triage_score, 0) DESC, a.updated_at ASC
           LIMIT 1`,
        )
        .get(params) as { board_token: string; job_id: number } | undefined;

      if (!candidate) return undefined;

      this.db
        .prepare(
          `UPDATE applications
           SET status = 'in_progress', attempts = attempts + @inc, updated_at = datetime('now')
           WHERE board_token = @board_token AND job_id = @job_id AND status = 'ready'`,
        )
        .run({ ...candidate, inc: filters?.countAttempt === false ? 0 : 1 });

      return this.db
        .prepare(
          `SELECT a.*, j.apply_url, j.title, b.name AS company_name
           FROM applications a
           JOIN jobs j ON j.board_token = a.board_token AND j.job_id = a.job_id
           JOIN company_boards b ON b.token = a.board_token
           WHERE a.board_token = ? AND a.job_id = ?`,
        )
        .get(candidate.board_token, candidate.job_id) as
        | ClaimedApplication
        | undefined;
    });

    return tx();
  }

  /**
   * Recovers from a crashed run. Rows still 'in_progress' never reached the
   * submit click, so they are safe to retry. Rows in 'submitting' or
   * 'awaiting_email_code' may have been submitted, so they are never retried.
   */
  recoverStaleApplications(): { requeued: number; unconfirmed: number } {
    const requeued = this.db
      .prepare(
        "UPDATE applications SET status = 'ready', updated_at = datetime('now') WHERE status = 'in_progress'",
      )
      .run().changes;
    const unconfirmed = this.db
      .prepare(
        `UPDATE applications SET status = 'unconfirmed', error = 'Process ended during submission; verify manually', updated_at = datetime('now')
         WHERE status IN ('submitting', 'awaiting_email_code')`,
      )
      .run().changes;
    return { requeued, unconfirmed };
  }

  /** `platform`: only that platform's applications (per-platform progress and daily caps). */
  countSubmittedSince(iso: string, platform?: PlatformId): number {
    return (
      this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM applications
           WHERE status IN ('submitted', 'unconfirmed', 'needs_email_code', 'awaiting_email_code')
             AND submitted_at >= ?${platform ? ` AND ${platformSql("board_token", platform)}` : ""}`,
        )
        .get(iso) as { c: number }
    ).c;
  }

  countDryRunSince(iso: string, platform?: PlatformId): number {
    return (
      this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM applications WHERE last_dry_run_at >= ?${platform ? ` AND ${platformSql("board_token", platform)}` : ""}`,
        )
        .get(iso) as { c: number }
    ).c;
  }

  /** Ready applications that could be claimed now (respecting per-company caps). */
  countClaimableReady(companyCap: number, excludeDryRunSince?: string, platform?: PlatformId): number {
    const rows = this.db
      .prepare(
        `SELECT a.board_token, COUNT(*) AS ready_cnt,
                (SELECT COUNT(*) FROM applications a2
                  WHERE a2.board_token = a.board_token
                    AND a2.status IN (${APPLIED_SQL})
                    AND (a2.submitted_at IS NULL OR a2.submitted_at >= @cutoff)) AS used
         FROM applications a
         JOIN jobs j ON j.board_token = a.board_token AND j.job_id = a.job_id
         WHERE a.status = 'ready' AND j.closed = 0
           AND (@drySince IS NULL OR a.last_dry_run_at IS NULL OR a.last_dry_run_at < @drySince)
           ${platform ? `AND ${platformSql("a.board_token", platform)}` : ""}
         GROUP BY a.board_token`,
      )
      .all({ cutoff: isoDaysAgo(30), drySince: excludeDryRunSince ?? null }) as Array<{
      board_token: string;
      ready_cnt: number;
      used: number;
    }>;
    return rows.reduce(
      (sum, r) => sum + Math.max(0, Math.min(r.ready_cnt, companyCap - r.used)),
      0,
    );
  }

  getApplicationsByStatus(
    status: string,
  ): Array<ApplicationRow & { apply_url: string; title: string; company_name: string | null }> {
    return this.db
      .prepare(
        `SELECT a.*, j.apply_url, j.title, b.name AS company_name
         FROM applications a
         JOIN jobs j ON j.board_token = a.board_token AND j.job_id = a.job_id
         JOIN company_boards b ON b.token = a.board_token
         WHERE a.status = ?
         ORDER BY a.updated_at DESC`,
      )
      .all(status) as Array<ApplicationRow & { apply_url: string; title: string; company_name: string | null }>;
  }

  getApplicationsSince(iso: string, platform?: PlatformId): Array<
    Pick<ApplicationRow, "board_token" | "job_id" | "status" | "submitted_at" | "error"> & {
      title: string;
      company_name: string | null;
      apply_url: string;
    }
  > {
    return this.db
      .prepare(
        `SELECT a.board_token, a.job_id, a.status, a.submitted_at, a.error, j.title, j.apply_url, b.name AS company_name
         FROM applications a
         JOIN jobs j ON j.board_token = a.board_token AND j.job_id = a.job_id
         JOIN company_boards b ON b.token = a.board_token
         WHERE (a.submitted_at >= @iso OR a.last_dry_run_at >= @iso
                OR (a.status IN ('failed', 'blocked_captcha', 'needs_email_code', 'skipped:conditional_unresolved')
                    AND a.updated_at >= datetime(@iso)))
           ${platform ? `AND ${platformSql("a.board_token", platform)}` : ""}
         ORDER BY COALESCE(a.submitted_at, a.updated_at)`,
      )
      .all({ iso }) as Array<
      Pick<ApplicationRow, "board_token" | "job_id" | "status" | "submitted_at" | "error"> & {
        title: string;
        company_name: string | null;
        apply_url: string;
      }
    >;
  }

  // -------------------------------------------------------------- sessions

  /**
   * Starts a run. A platform run replaces only the active run of the same platform (and any run over
   * every source), so platforms run side by side; a run without a platform replaces every run.
   * `group` ties the runs of one "All" request together (shortfall top-up).
   */
  startSession(target: number, dryRun: boolean, opts: { platform?: PlatformId; group?: string } = {}): SessionRow {
    const tx = this.db.transaction(() => {
      for (const a of this.getActiveSessions()) {
        if (!opts.platform || !a.platform || a.platform === opts.platform) this.endSession(a.id);
      }
      const info = this.db
        .prepare("INSERT INTO sessions (target, dry_run, started_at, active) VALUES (?, ?, ?, 1)")
        .run(target, dryRun ? 1 : 0, new Date().toISOString());
      const id = Number(info.lastInsertRowid);
      if (opts.platform) this.setMeta(`session-only:${id}`, opts.platform);
      if (opts.group) this.setMeta(`session-group:${id}`, opts.group);
      return id;
    });
    return this.getSession(tx())!;
  }

  getSession(id: number): SessionRow | undefined {
    return this.db.prepare(`${SESSION_SELECT} WHERE s.id = ?`).get(id) as SessionRow | undefined;
  }

  /**
   * undefined: the newest active run of any kind (single-run callers); null: the newest run over every
   * source; a platform: that platform's active run.
   */
  getActiveSession(platform?: PlatformId | null): SessionRow | undefined {
    const rows = this.getActiveSessions();
    if (platform === undefined) return rows[0];
    return rows.find((r) => (r.platform ?? null) === platform);
  }

  /** Every active run, newest first. */
  getActiveSessions(): SessionRow[] {
    return this.db.prepare(`${SESSION_SELECT} WHERE s.active = 1 ORDER BY s.id DESC`).all() as SessionRow[];
  }

  /** The other runs started by the same "All" request (any state), for the shortfall top-up. */
  getGroupSessions(sessionId: number): Array<SessionRow & { exhausted: number }> {
    const group = this.getMeta(`session-group:${sessionId}`);
    if (!group) return [];
    return this.db
      .prepare(
        `${SESSION_SELECT.replace("AS platform", "AS platform, EXISTS (SELECT 1 FROM meta WHERE key = 'session-exhausted:' || s.id) AS exhausted")}
         WHERE s.id != ? AND s.id IN (SELECT CAST(substr(key, 15) AS INTEGER) FROM meta WHERE key LIKE 'session-group:%' AND value = ?)
         ORDER BY s.id`,
      )
      .all(sessionId, group) as Array<SessionRow & { exhausted: number }>;
  }

  /** Adds to a run's target and (re)activates it: the top-up of another platform's shortfall. */
  growSession(id: number, extra: number): void {
    this.db.prepare("UPDATE sessions SET target = target + ?, active = 1 WHERE id = ?").run(extra, id);
  }

  getMeta(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  endSession(id: number): void {
    this.db.prepare("UPDATE sessions SET active = 0 WHERE id = ?").run(id);
  }

  // ------------------------------------------------------------------- llm

  recordLlmUsage(entry: {
    run_id: string;
    purpose: string;
    model: string;
    input_tokens: number;
    output_tokens: number;
    cached_tokens?: number;
    cost?: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO llm_usage (run_id, purpose, model, input_tokens, output_tokens, cached_tokens, cost)
         VALUES (@run_id, @purpose, @model, @input_tokens, @output_tokens, @cached_tokens, @cost)`,
      )
      .run({
        run_id: entry.run_id,
        purpose: entry.purpose,
        model: entry.model,
        input_tokens: entry.input_tokens,
        output_tokens: entry.output_tokens,
        cached_tokens: entry.cached_tokens ?? 0,
        cost: entry.cost ?? 0,
      });
  }
}
