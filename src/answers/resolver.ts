/**
 * Deterministic answer resolution — no LLM. For each form field the first valid answer wins:
 *   1. standard fields (name, email, phone, links, resume, cover letter)
 *   2. rules over the profile (sponsorship, notice period, salary, years of X, ...)
 *   3. saved answers for this exact question (aliases)
 *   4. the answer bank (reusable written answers)
 *   5. approved generated answers (job-specific, then reusable)
 *   6. a saved answer to a reworded version of the question (answers/similar.ts)
 * Jobs with every required field answered become `ready`; others are skipped with the
 * missing fields recorded, so the agent answers each unique question once.
 */
import { AnswerBank, Profile, Settings } from "../config/schemas.js";
import { GreenhouseRepo, JobQuestionRow } from "../db/queries.js";
import {
  GreenhouseApiClient,
  GreenhouseQuestion,
} from "../discovery/greenhouse-api.js";
import { ashbySite } from "../discovery/ashby-api.js";
import { naukriSite } from "../discovery/naukri.js";
import { computeQuestionFingerprint } from "./fingerprint.js";
import { AnswerMemory, autoReuseThreshold } from "./similar.js";
import { matchOption, SelectOption } from "./option-matcher.js";
import { importApprovedReviews } from "./review-io.js";
import { matchRule, matchStandardField, resolveCanonicalKey } from "./rules.js";
import { logger } from "../logger.js";

export const SUPPORTED_FIELD_TYPES = new Set([
  "input_text",
  "textarea",
  "input_file",
  "multi_value_single_select",
  "multi_value_multi_select",
  "input_hidden",
  "select",
  "radio",
  "checkbox",
]);

export interface ResolvedField {
  field_name: string;
  label: string;
  type: string;
  required: boolean;
  section: string;
  value: string;
  option_value?: string;
  source: string;
}

export interface MissingField {
  field_name: string;
  label: string;
  fingerprint: string;
  /** unresolved_required (agent can answer) | unanswerable | awaiting_approval | unsupported_field_type:<t> */
  reason: string;
}

export interface ResolveRunResult {
  jobsChecked: number;
  questionsFetched: number;
  ready: number;
  skipped: number;
  approvedImported: { approvedAliases: number; approvedGenerated: number };
}

export function companyDisplayName(job: {
  company_name?: string | null;
  board_token: string;
}): string {
  if (job.company_name && job.company_name.trim()) return job.company_name.trim();
  return naukriSite(ashbySite(job.board_token))
    .split(/[-_]/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

export function fillTemplate(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, key: string) => vars[key] ?? m);
}

function flattenApiQuestions(
  detail: NonNullable<Awaited<ReturnType<GreenhouseApiClient["fetchJobQuestions"]>>>,
  companyName?: string | null,
): Array<Omit<JobQuestionRow, "board_token" | "job_id">> {
  const rows: Array<Omit<JobQuestionRow, "board_token" | "job_id">> = [];

  const pushGroup = (questions: GreenhouseQuestion[], section: string) => {
    for (const q of questions) {
      for (const field of q.fields) {
        const options = field.values.map((v) => ({
          value: v.value,
          label: v.label,
        }));
        rows.push({
          field_name: field.name,
          label: q.label,
          type: field.type,
          required: q.required ? 1 : 0,
          options_json: JSON.stringify(options),
          fingerprint: computeQuestionFingerprint({
            label: q.label,
            type: field.type,
            options,
            companyName,
          }),
          section,
          raw_json: JSON.stringify(q),
        });
      }
    }
  };

  pushGroup(detail.questions, "questions");
  pushGroup(detail.location_questions, "location_questions");
  for (const c of detail.compliance) {
    pushGroup(c.questions, "compliance");
  }
  if (detail.demographic_questions?.questions) {
    pushGroup(detail.demographic_questions.questions, "demographic_questions");
  }

  return rows;
}

/** Word-boundary pattern match, so "rag" does not match "leverage". */
export function matchAnswerBank(
  label: string,
  company: string,
  bank: AnswerBank,
): { key: string; answer: string } | null {
  for (const [key, entry] of Object.entries(bank.entries)) {
    const hit = entry.patterns.some((p) => {
      const escaped = p.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(^|[^\\w])${escaped}([^\\w]|$)`, "i").test(label);
    });
    if (hit) {
      return { key, answer: fillTemplate(entry.answer, { company }) };
    }
  }
  return null;
}

export interface JobForResolution {
  board_token: string;
  job_id: number;
  title: string;
  location: string;
  company_name?: string | null;
}

/** Deterministically resolves every field of one job. No LLM involved. */
export function resolveJobFields(
  repo: GreenhouseRepo,
  job: JobForResolution,
  questions: JobQuestionRow[],
  profile: Profile,
  answerBank: AnswerBank,
  memory?: AnswerMemory,
): { resolved: ResolvedField[]; missing: MissingField[] } {
  const resolved: ResolvedField[] = [];
  const missing: MissingField[] = [];
  const company = companyDisplayName(job);

  const ctx = {
    boardToken: job.board_token,
    companyName: company,
    jobTitle: job.title,
    jobLocation: job.location,
  };

  for (const q of questions) {
    if (q.type === "input_hidden") continue;

    if (!SUPPORTED_FIELD_TYPES.has(q.type)) {
      if (q.required) {
        missing.push({
          field_name: q.field_name,
          label: q.label,
          fingerprint: q.fingerprint,
          reason: `unsupported_field_type:${q.type}`,
        });
      }
      continue;
    }

    const optionsList: SelectOption[] = JSON.parse(q.options_json);
    const candidates: Array<{ value: string; source: string }> = [];

    // Layer 1: standard fields
    const std = matchStandardField(q.field_name, q.label, profile);
    // "Resume/CV" and "Cover Letter" questions also carry a paste-text alternative
    // (resume_text, cover_letter_text). The file upload satisfies them.
    if (std?.value?.startsWith("__") && q.type !== "input_file") continue;
    if (std?.value) candidates.push({ value: std.value, source: "standard" });

    // Layer 2: deterministic rules -> profile
    const rule = matchRule(q.label, q.section, profile, ctx);
    if (rule) candidates.push({ value: rule.value, source: "rule" });

    // Layer 3: approved alias (agent/LLM classification, auto-approved)
    const alias = repo.getAlias(q.fingerprint);
    if (alias && alias.approved === 1) {
      const val =
        alias.canonical_key === "direct"
          ? alias.option_rule
          : resolveCanonicalKey(alias.canonical_key, profile, { ...ctx, label: q.label }) ?? alias.option_rule;
      if (val) candidates.push({ value: val, source: "alias" });
    }

    // Layer 4: answer bank (free text)
    if (q.type === "textarea") {
      const bankMatch = matchAnswerBank(q.label, company, answerBank);
      if (bankMatch) {
        candidates.push({ value: bankMatch.answer, source: `answer_bank:${bankMatch.key}` });
      }
    }

    // Layer 5: approved generated answers (job-specific first, then reusable)
    let awaitingApproval = false;
    const jobGen = repo.getGeneratedAnswer(q.fingerprint, job.board_token, job.job_id, profile.version);
    const reusableGen = repo.getReusableGeneratedAnswer(q.fingerprint, profile.version);
    for (const gen of [jobGen, reusableGen]) {
      if (!gen) continue;
      if (gen.approved === 1) {
        candidates.push({
          value: fillTemplate(gen.answer, { company, title: job.title }),
          source: gen.job_id ? "generated_job" : "generated_reusable",
        });
      } else {
        awaitingApproval = true;
      }
    }

    // Pick the first candidate that is valid for this field (option match for selects)
    let chosen: ResolvedField | null = null;
    for (const c of candidates) {
      if (optionsList.length > 0) {
        const matched = matchOption(c.value, optionsList);
        if (!matched) continue;
        chosen = {
          field_name: q.field_name,
          label: q.label,
          type: q.type,
          required: q.required === 1,
          section: q.section,
          value: matched.label,
          option_value: matched.value,
          source: c.source,
        };
      } else {
        chosen = {
          field_name: q.field_name,
          label: q.label,
          type: q.type,
          required: q.required === 1,
          section: q.section,
          value: c.value,
          source: c.source,
        };
      }
      break;
    }

    // Layer 6: a reworded version of a question answered before (only when nothing else fits).
    if (!chosen && !awaitingApproval && memory) {
      const hits = memory.findSimilar(q.label, q.type, {
        limit: 3,
        minScore: autoReuseThreshold(q.type),
        exclude: q.fingerprint,
      });
      for (const hit of hits) {
        if (!memory.safeToReuse(q.label, hit.entry.label)) continue;
        const raw = AnswerMemory.valueOf(hit.entry, profile, { ...ctx, label: q.label });
        if (!raw) continue;
        const value = hit.entry.kind === "free_text" ? fillTemplate(raw, { company, title: job.title }) : raw;
        const matched = optionsList.length > 0 ? matchOption(value, optionsList) : null;
        if (optionsList.length > 0 && !matched) continue;
        chosen = {
          field_name: q.field_name,
          label: q.label,
          type: q.type,
          required: q.required === 1,
          section: q.section,
          value: matched ? matched.label : value,
          ...(matched ? { option_value: matched.value } : {}),
          source: `similar:${hit.entry.fingerprint}`,
        };
        // Remember it under this wording too, so it shows up in the answer library.
        if (hit.entry.kind === "free_text") {
          repo.upsertGeneratedAnswer({
            fingerprint: q.fingerprint,
            profile_version: profile.version,
            answer: raw,
            approved: true,
            source: `similar:${hit.entry.fingerprint}`,
          });
        } else {
          const direct = hit.entry.canonical_key === "direct" || matched;
          repo.upsertAlias({
            fingerprint: q.fingerprint,
            sample_question: q.label,
            canonical_key: direct ? "direct" : hit.entry.canonical_key!,
            option_rule: direct ? (matched ? matched.label : value) : null,
            approved: true,
            source: `similar:${hit.entry.fingerprint}`,
          });
        }
        break;
      }
    }

    if (chosen) {
      resolved.push(chosen);
    } else if (q.required === 1) {
      const reason = awaitingApproval
        ? "awaiting_approval"
        : repo.isUnanswerable(q.fingerprint, profile.version)
          ? "unanswerable"
          : "unresolved_required";
      missing.push({
        field_name: q.field_name,
        label: q.label,
        fingerprint: q.fingerprint,
        reason,
      });
    }
  }

  return { resolved, missing };
}

/**
 * Fetches questions=true for qualified jobs (once per job) and resolves them
 * deterministically. Jobs with every required field answered become `ready`;
 * the rest are `skipped:*` with their missing fields recorded so the agent
 * can answer the unique unresolved questions in one batch.
 */
export async function resolveQualifiedJobs(
  repo: GreenhouseRepo,
  api: GreenhouseApiClient,
  profile: Profile,
  answerBank: AnswerBank,
  settings: Settings,
  options: { limit?: number; maxFetch?: number } = {},
): Promise<ResolveRunResult> {
  // Legacy YAML review loop still supported.
  const approvedImported = importApprovedReviews(settings.review_dir, repo);

  const memory = AnswerMemory.load(repo, profile.version, profile);
  const qualified = repo.getQualifiedJobs(settings.triage.threshold);
  const jobs = options.limit ? qualified.slice(0, options.limit) : qualified;

  let questionsFetched = 0;
  let ready = 0;
  let skipped = 0;
  let checked = 0;
  const defaultVariant = Object.keys(profile.documents.resumes)[0];

  for (const job of jobs) {
    let questions = repo.getJobQuestions(job.board_token, job.job_id);
    if (questions.length === 0) {
      if (options.maxFetch !== undefined && questionsFetched >= options.maxFetch) {
        continue;
      }
      try {
        const detail = await api.fetchJobQuestions(job.board_token, job.job_id, job.apply_url);
        questionsFetched++;
        if (!detail) {
          repo.markJobClosed(job.board_token, job.job_id); // 404: posting removed
          continue;
        }
        repo.replaceJobQuestions(
          job.board_token,
          job.job_id,
          flattenApiQuestions(detail, companyDisplayName(job)),
        );
        questions = repo.getJobQuestions(job.board_token, job.job_id);
      } catch (err) {
        logger.warn({ board_token: job.board_token, job_id: job.job_id, err: String(err).slice(0, 300) }, "Failed to fetch questions");
        continue;
      }
    }

    checked++;
    const { resolved, missing } = resolveJobFields(repo, job, questions, profile, answerBank, memory);
    const variant = job.resume_variant ?? defaultVariant;

    if (missing.length === 0) {
      ready++;
      repo.upsertApplication({
        board_token: job.board_token,
        job_id: job.job_id,
        status: "ready",
        resume_variant: variant,
        answers_json: JSON.stringify(resolved),
        missing_fields_json: null,
        error: null,
      });
    } else {
      skipped++;
      const status = missing.some((m) => m.reason.startsWith("unsupported_field_type"))
        ? "skipped:unsupported_field"
        : missing.some((m) => m.reason === "unanswerable")
          ? "skipped:unanswerable"
          : "skipped:missing_required_answers";
      repo.upsertApplication({
        board_token: job.board_token,
        job_id: job.job_id,
        status,
        resume_variant: variant,
        answers_json: JSON.stringify(resolved),
        missing_fields_json: JSON.stringify(missing),
        error: null,
      });
    }
  }

  return { jobsChecked: checked, questionsFetched, ready, skipped, approvedImported };
}
