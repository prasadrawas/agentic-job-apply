/**
 * Unanswered form questions ↔ the agent.
 *
 * buildQuestionsTask: collects the unique required questions that block jobs (deduplicated
 * by fingerprint, most-blocking first) into one JSON task, with the candidate facts, the
 * allowed canonical keys and the closest already-answered questions.
 * importAnswers: validates the agent's answers (option must exist, ≤255 chars for one-line
 * inputs, canonical keys must resolve) and stores them as reusable aliases, written answers
 * awaiting approval, or "unknown" (the job is skipped instead of guessing).
 */
import { PlatformId, platformSql } from "../platforms.js";
import { z } from "zod";
import { Profile, Settings } from "../config/schemas.js";
import { GreenhouseRepo, JobQuestionRow } from "../db/queries.js";
import {
  buildCompactProfilePrefix,
  QUESTIONS_INSTRUCTIONS,
  QUESTIONS_OUTPUT_EXAMPLE,
} from "../llm/prompts.js";
import { parseJobKey, jobKey } from "../matching/triage.js";
import { matchOption, SelectOption } from "./option-matcher.js";
import { companyDisplayName, MissingField } from "./resolver.js";
import { describePlan, RESUME_FP } from "../resume/plan.js";
import { AnswerMemory } from "./similar.js";
import { KNOWN_CANONICAL_KEYS, resolveCanonicalKey } from "./rules.js";

/** Short typed values up to this length are auto-approved; longer ones need user approval. */
const MAX_AUTO_APPROVE_TEXT = 80;
/** Greenhouse single-line inputs are capped at 255 characters. */
export const INPUT_TEXT_MAX_CHARS = 255;

export function allCanonicalKeys(profile: Profile): string[] {
  const skills = Object.keys(profile.experience.skills);
  const countries = Object.keys(profile.work_authorization.countries);
  return [
    ...KNOWN_CANONICAL_KEYS,
    ...skills.map((s) => `skill.${s}`),
    ...skills.map((s) => `skill_bool.${s}`),
    ...countries.map((c) => `auth.${c}`),
    ...countries.map((c) => `sponsorship.${c}`),
    ...Object.keys(profile.compensation.currencies).map((c) => `salary.${c}`),
  ];
}

export interface QuestionsTask {
  task: "answer_questions";
  instructions: string;
  candidate: string;
  canonical_keys: string[];
  output_format: typeof QUESTIONS_OUTPUT_EXAMPLE;
  questions: Array<{
    fingerprint: string;
    question: string;
    type: string;
    options?: string[];
    max_chars?: number;
    blocks_jobs: number;
    /** Closest questions already answered: reuse for consistency when they mean the same. */
    similar_answered?: Array<{ question: string; answer: string; canonical_key?: string; similarity: number }>;
    jobs?: Array<{ job_key: string; company: string; title: string }>;
  }>;
}

interface Blocked {
  board_token: string;
  job_id: number;
  title: string;
  company_name: string | null;
  missing_fields_json: string;
}

/** Unique unresolved required questions across all blocked jobs, most impactful first. */
export function buildQuestionsTask(
  repo: GreenhouseRepo,
  profile: Profile,
  batchSize: number,
  /** Platform run: only questions blocking that platform's jobs. */
  platform?: PlatformId,
): QuestionsTask | null {
  const rows = repo.db
    .prepare(
      `SELECT a.board_token, a.job_id, a.missing_fields_json, j.title, b.name AS company_name
       FROM applications a
       JOIN jobs j ON j.board_token = a.board_token AND j.job_id = a.job_id
       JOIN company_boards b ON b.token = a.board_token
       WHERE a.status IN ('skipped:missing_required_answers', 'skipped:unanswerable')
         AND a.missing_fields_json IS NOT NULL AND j.closed = 0
         ${platform ? `AND ${platformSql("a.board_token", platform)}` : ""}`,
    )
    .all() as Blocked[];

  const byFp = new Map<
    string,
    { q: JobQuestionRow; jobs: Array<{ job_key: string; company: string; title: string }> }
  >();
  const getQ = repo.db.prepare(
    "SELECT * FROM job_questions WHERE board_token = ? AND job_id = ? AND field_name = ?",
  );

  for (const row of rows) {
    const missing = JSON.parse(row.missing_fields_json) as MissingField[];
    // A job with an unanswerable field can't be unlocked by more answers.
    if (missing.some((m) => m.reason !== "unresolved_required" && m.reason !== "awaiting_approval")) {
      continue;
    }
    for (const m of missing) {
      if (m.reason !== "unresolved_required") continue;
      const entry = byFp.get(m.fingerprint);
      const jobRef = {
        job_key: jobKey(row.board_token, row.job_id),
        company: companyDisplayName(row),
        title: row.title,
      };
      if (entry) {
        entry.jobs.push(jobRef);
      } else {
        const q = getQ.get(row.board_token, row.job_id, m.field_name) as JobQuestionRow | undefined;
        if (q) byFp.set(m.fingerprint, { q, jobs: [jobRef] });
      }
    }
  }

  if (byFp.size === 0) return null;
  const memory = AnswerMemory.load(repo, profile.version, profile);

  const questions = [...byFp.entries()]
    .sort((a, b) => b[1].jobs.length - a[1].jobs.length)
    .slice(0, batchSize)
    .map(([fp, { q, jobs }]) => {
      const options = (JSON.parse(q.options_json) as SelectOption[]).map((o) => o.label);
      return {
        fingerprint: fp,
        question: q.label,
        type: q.type,
        ...(options.length > 0 ? { options } : {}),
        ...(q.type === "input_text" ? { max_chars: INPUT_TEXT_MAX_CHARS } : {}),
        blocks_jobs: jobs.length,
        ...similarFor(memory, profile, q, fp),
        // Job context only matters for free text; cap it to keep tokens low.
        ...(q.type === "textarea" ? { jobs: jobs.slice(0, 8) } : {}),
      };
    });

  return {
    task: "answer_questions",
    instructions: QUESTIONS_INSTRUCTIONS,
    candidate: buildCompactProfilePrefix(profile),
    canonical_keys: allCanonicalKeys(profile),
    output_format: QUESTIONS_OUTPUT_EXAMPLE,
    questions,
  };
}

function similarFor(memory: AnswerMemory, profile: Profile, q: JobQuestionRow, fp: string) {
  const ctx = { boardToken: q.board_token, jobTitle: "", jobLocation: "", label: q.label };
  const hits = memory
    .findSimilar(q.label, q.type, { limit: 2, minScore: 0.45, exclude: fp })
    .map((h) => {
      const answer = AnswerMemory.valueOf(h.entry, profile, ctx);
      if (!answer) return null;
      return {
        question: h.entry.label,
        answer: answer.length > 300 ? `${answer.slice(0, 300)}…` : answer,
        ...(h.entry.canonical_key && h.entry.canonical_key !== "direct" ? { canonical_key: h.entry.canonical_key } : {}),
        similarity: Math.round(h.score * 100) / 100,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);
  return hits.length > 0 ? { similar_answered: hits } : {};
}

export const AnswerEntrySchema = z.object({
  fingerprint: z.string(),
  canonical_key: z.string().optional(),
  value: z.string().optional(),
  unknown: z.boolean().optional(),
  reusable: z.boolean().optional(),
  answer: z.string().optional(),
  per_job: z
    .array(z.object({ job_key: z.string(), answer: z.string() }))
    .optional(),
});

export const AnswersOutputSchema = z.object({
  answers: z.array(AnswerEntrySchema),
});

export type AnswersOutput = z.infer<typeof AnswersOutputSchema>;

export interface ImportAnswersResult {
  aliasesSaved: number;
  freeTextPendingApproval: number;
  freeTextAutoApproved: number;
  markedUnknown: number;
  errors: string[];
}

export function importAnswers(
  repo: GreenhouseRepo,
  profile: Profile,
  settings: Settings,
  output: AnswersOutput,
  source: string,
  /** approveFreeText: written answers the user already approved word for word (live Naukri chat). */
  opts: { approveFreeText?: boolean } = {},
): ImportAnswersResult {
  const res: ImportAnswersResult = {
    aliasesSaved: 0,
    freeTextPendingApproval: 0,
    freeTextAutoApproved: 0,
    markedUnknown: 0,
    errors: [],
  };
  const autoApproveFreeText = settings.apply.auto_approve_free_text || Boolean(opts.approveFreeText);
  const sampleQ = repo.db.prepare(
    `SELECT q.*, j.title, j.location, b.name AS company_name
     FROM job_questions q
     JOIN jobs j ON j.board_token = q.board_token AND j.job_id = q.job_id
     JOIN company_boards b ON b.token = q.board_token
     WHERE q.fingerprint = ? LIMIT 1`,
  );

  const saveFreeText = (fp: string, answer: string, boardToken = "", jobId = 0, type = "") => {
    if (type === "input_text" && answer.trim().length > INPUT_TEXT_MAX_CHARS) {
      res.errors.push(`${fp}: answer is ${answer.trim().length} chars; this field allows ${INPUT_TEXT_MAX_CHARS}. Shorten it.`);
      return;
    }
    repo.upsertGeneratedAnswer({
      fingerprint: fp,
      board_token: boardToken,
      job_id: jobId,
      profile_version: profile.version,
      answer: answer.trim(),
      approved: autoApproveFreeText,
      source,
    });
    if (autoApproveFreeText) res.freeTextAutoApproved++;
    else res.freeTextPendingApproval++;
  };

  const tx = repo.db.transaction(() => {
    for (const a of output.answers) {
      const q = sampleQ.get(a.fingerprint) as
        | (JobQuestionRow & { title: string; location: string; company_name: string | null })
        | undefined;
      if (!q) {
        res.errors.push(`${a.fingerprint}: unknown fingerprint`);
        continue;
      }
      const options = JSON.parse(q.options_json) as SelectOption[];

      if (a.unknown) {
        repo.markUnanswerable(a.fingerprint, profile.version, q.label);
        res.markedUnknown++;
        continue;
      }

      if (a.canonical_key) {
        const ctx = {
          boardToken: q.board_token,
          companyName: q.company_name,
          jobTitle: q.title,
          jobLocation: q.location,
        };
        const val = resolveCanonicalKey(a.canonical_key, profile, ctx);
        if (val === null) {
          res.errors.push(`${a.fingerprint}: canonical_key "${a.canonical_key}" has no value in profile`);
          continue;
        }
        if (options.length > 0 && !matchOption(val, options)) {
          res.errors.push(
            `${a.fingerprint}: "${a.canonical_key}" = "${val}" matches none of the options; answer with "value" instead`,
          );
          continue;
        }
        repo.upsertAlias({
          fingerprint: a.fingerprint,
          sample_question: q.label,
          canonical_key: a.canonical_key,
          option_rule: null,
          approved: true,
          source,
        });
        res.aliasesSaved++;
        continue;
      }

      if (a.per_job && a.per_job.length > 0) {
        for (const pj of a.per_job) {
          const parsed = parseJobKey(pj.job_key);
          if (!parsed) {
            res.errors.push(`${a.fingerprint}: bad job_key ${pj.job_key}`);
            continue;
          }
          saveFreeText(a.fingerprint, pj.answer, parsed.board_token, parsed.job_id, q.type);
        }
        continue;
      }

      const text = a.answer ?? a.value;
      if (!text) {
        res.errors.push(`${a.fingerprint}: no answer given`);
        continue;
      }

      if (options.length > 0) {
        const matched = matchOption(text, options);
        if (!matched) {
          res.errors.push(`${a.fingerprint}: "${text}" is not one of the options`);
          continue;
        }
        repo.upsertAlias({
          fingerprint: a.fingerprint,
          sample_question: q.label,
          canonical_key: "direct",
          option_rule: matched.label,
          approved: true,
          source,
        });
        res.aliasesSaved++;
        continue;
      }

      if (q.type === "textarea" || text.length > MAX_AUTO_APPROVE_TEXT || a.reusable) {
        saveFreeText(a.fingerprint, text, "", 0, q.type);
        continue;
      }

      repo.upsertAlias({
        fingerprint: a.fingerprint,
        sample_question: q.label,
        canonical_key: "direct",
        option_rule: text,
        approved: true,
        source,
      });
      res.aliasesSaved++;
    }
  });
  tx();
  return res;
}

export interface PendingApproval {
  id: number;
  scope: string;
  question: string;
  answer: string;
}

export function listPendingApprovals(repo: GreenhouseRepo, profile: Profile): PendingApproval[] {
  return repo.getPendingGeneratedAnswers(profile.version).map((g) => ({
    id: g.id,
    scope: g.job_id
      ? `${g.company_name ?? g.board_token} — ${g.title ?? g.job_id}`
      : "reusable (all companies)",
    question:
      g.fingerprint === "cover_letter_paragraph"
        ? "Cover letter: job-specific paragraph"
        : g.fingerprint === RESUME_FP
          ? "Tailored resume"
          : g.label ?? g.fingerprint,
    answer: g.fingerprint === RESUME_FP ? describePlan(profile, g.answer) : g.answer,
  }));
}
