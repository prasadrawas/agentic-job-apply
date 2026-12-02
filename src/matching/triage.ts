/**
 * LLM triage hand-off. Builds batches of filtered jobs (compact descriptions) for the agent
 * to score 0–100 against the candidate, and imports the scores. Jobs at or above
 * triage.threshold are "qualified" and move on to question resolution.
 */
import type { PlatformId } from "../platforms.js";
import crypto from "node:crypto";
import { z } from "zod";
import { Profile, Settings } from "../config/schemas.js";
import { GreenhouseRepo } from "../db/queries.js";
import {
  buildCompactProfilePrefix,
  extractRelevantDescription,
  TRIAGE_INSTRUCTIONS,
  TRIAGE_OUTPUT_EXAMPLE,
} from "../llm/prompts.js";
import { companyDisplayName } from "../answers/resolver.js";
import { runHardFilters } from "./hard-filters.js";

export const TriageResultSchema = z.object({
  key: z.string(),
  score: z.number().min(0).max(100),
  remote_scope: z
    .enum(["global", "IN", "US", "EU", "none", "unclear"])
    .catch("unclear"),
  sponsorship: z
    .enum(["offered", "not_offered", "unspecified"])
    .catch("unspecified"),
  resume_variant: z.string().default(""),
  reason: z.string().default(""),
});

export const TriageOutputSchema = z.object({
  results: z.array(TriageResultSchema),
});

export type TriageOutput = z.infer<typeof TriageOutputSchema>;

export function jobKey(boardToken: string, jobId: number): string {
  return `${boardToken}:${jobId}`;
}

export function parseJobKey(key: string): { board_token: string; job_id: number } | null {
  const idx = key.lastIndexOf(":");
  if (idx <= 0) return null;
  const jobId = Number(key.slice(idx + 1));
  if (!Number.isInteger(jobId)) return null;
  return { board_token: key.slice(0, idx), job_id: jobId };
}

/** Deterministic, free. Runs on new or changed jobs only. */
/** Fingerprint of the profile fields the hard filters use; a change re-filters every open job. */
function filterProfileHash(profile: Profile): string {
  const relevant = {
    titles: profile.preferences.target_titles,
    excluded: profile.preferences.excluded_title_terms,
    companies: profile.preferences.excluded_companies,
    locations: profile.preferences.locations,
    auth: profile.work_authorization,
  };
  return crypto.createHash("sha256").update(JSON.stringify(relevant)).digest("hex").slice(0, 16);
}

export function runHardFilterPass(
  repo: GreenhouseRepo,
  profile: Profile,
): { evaluated: number; passed: number; rejected: number; refiltered?: number } {
  const hash = filterProfileHash(profile);
  const prev = repo.db.prepare("SELECT value FROM meta WHERE key = 'filter_profile_hash'").get() as { value: string } | undefined;
  let refiltered = 0;
  if (prev && prev.value !== hash) {
    // Preferences changed (e.g. new cities): re-check every open job, but only touch rows whose
    // result actually changes, so jobs already scored keep their triage score.
    const rows = repo.db
      .prepare(
        `SELECT j.*, b.name AS company_name, e.filter_result AS prev_result FROM jobs j
         JOIN company_boards b ON b.token = j.board_token
         JOIN job_evaluations e ON e.board_token = j.board_token AND e.job_id = j.job_id
         WHERE j.closed = 0
           AND NOT EXISTS (SELECT 1 FROM applications a
                           WHERE a.board_token = j.board_token AND a.job_id = j.job_id)`,
      )
      .all() as Array<Parameters<typeof runHardFilters>[0] & { prev_result: string; content_hash: string }>;
    repo.db.transaction(() => {
      for (const job of rows) {
        const res = runHardFilters(job, profile, repo);
        const now = res.pass ? "pass" : "reject";
        if (now === job.prev_result) continue;
        repo.recordFilterResult({
          board_token: job.board_token,
          job_id: job.job_id,
          content_hash: job.content_hash,
          filter_result: now,
          filter_reason: res.pass ? null : res.reason ?? "filtered",
        });
        refiltered++;
      }
    })();
  }
  repo.db
    .prepare("INSERT INTO meta (key, value) VALUES ('filter_profile_hash', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(hash);

  const toFilter = repo.getJobsNeedingEvaluation();
  let passed = 0;
  let rejected = 0;
  const tx = repo.db.transaction(() => {
    for (const job of toFilter) {
      const res = runHardFilters(job, profile, repo);
      repo.recordFilterResult({
        board_token: job.board_token,
        job_id: job.job_id,
        content_hash: job.content_hash,
        filter_result: res.pass ? "pass" : "reject",
        filter_reason: res.pass ? null : res.reason ?? "filtered",
      });
      if (res.pass) passed++;
      else rejected++;
    }
  });
  tx();
  return { evaluated: toFilter.length, passed, rejected, ...(refiltered ? { refiltered } : {}) };
}

export interface TriageTask {
  task: "triage";
  instructions: string;
  candidate: string;
  output_format: typeof TRIAGE_OUTPUT_EXAMPLE;
  jobs: Array<{
    key: string;
    company: string;
    title: string;
    location: string;
    description: string;
  }>;
}

/**
 * Builds the next triage batch. Jobs from companies already at the 30-day cap
 * are skipped (they'd never be claimable) to save tokens.
 */
export function buildTriageTask(
  repo: GreenhouseRepo,
  profile: Profile,
  settings: Settings,
  batchSize: number,
  /** Platform run: only that platform's jobs (Naukri: recommended ones first). */
  platform?: PlatformId,
): TriageTask | null {
  const cap = profile.preferences.max_apps_per_company_per_30d;
  const pool = repo.getJobsNeedingTriage(batchSize * 4, platform);
  const capCache = new Map<string, boolean>();
  const jobs: TriageTask["jobs"] = [];

  for (const job of pool) {
    if (jobs.length >= batchSize) break;
    let capped = capCache.get(job.board_token);
    if (capped === undefined) {
      capped = repo.getCompanyAppsLast30Days(job.board_token) >= cap;
      capCache.set(job.board_token, capped);
    }
    if (capped) continue;
    jobs.push({
      key: jobKey(job.board_token, job.job_id),
      company: companyDisplayName(job),
      title: job.title,
      location: job.location,
      description: extractRelevantDescription(
        job.content,
        settings.triage.max_description_chars,
      ),
    });
  }

  if (jobs.length === 0) return null;
  return {
    task: "triage",
    instructions: TRIAGE_INSTRUCTIONS,
    candidate: buildCompactProfilePrefix(profile),
    output_format: TRIAGE_OUTPUT_EXAMPLE,
    jobs,
  };
}

export function importTriageResults(
  repo: GreenhouseRepo,
  profile: Profile,
  settings: Settings,
  output: TriageOutput,
  model: string,
): { imported: number; qualified: number; unknownKeys: string[] } {
  const variants = Object.keys(profile.documents.resumes);
  let imported = 0;
  let qualified = 0;
  const unknownKeys: string[] = [];

  for (const r of output.results) {
    const parsed = parseJobKey(r.key);
    if (!parsed) {
      unknownKeys.push(r.key);
      continue;
    }
    const ok = repo.recordTriage({
      ...parsed,
      triage_score: Math.round(r.score),
      remote_scope: r.remote_scope,
      sponsorship: r.sponsorship,
      resume_variant: variants.includes(r.resume_variant) ? r.resume_variant : variants[0],
      reason: r.reason.slice(0, 200),
      model,
    });
    if (!ok) {
      unknownKeys.push(r.key);
      continue;
    }
    imported++;
    if (r.score >= settings.triage.threshold) qualified++;
  }
  return { imported, qualified, unknownKeys };
}
