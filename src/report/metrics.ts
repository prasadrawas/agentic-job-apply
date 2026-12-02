/**
 * `report` command: pipeline counts, LLM usage (autopilot only) and the fact-gap report
 * (which missing profile facts block the most jobs).
 */
import type Database from "better-sqlite3";

export interface FactGapItem {
  fingerprint: string;
  label: string;
  jobsUnlocked: number;
}

export interface PipelineReport {
  boards: { total: number; enabled: number };
  jobs: { total: number };
  evaluations: { passed: number; rejected: number; triaged: number };
  applicationsByStatus: Record<string, number>;
  llm: {
    totalInputTokens: number;
    totalOutputTokens: number;
    totalCachedTokens: number;
    totalCostUsd: number;
    tokensPerSubmittedApp: number | null;
  };
  factGaps: FactGapItem[];
}

export function generateReport(db: Database.Database): PipelineReport {
  const boards = db
    .prepare(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END), 0) AS enabled
       FROM company_boards`,
    )
    .get() as { total: number; enabled: number };

  const jobs = db
    .prepare("SELECT COUNT(*) AS total FROM jobs")
    .get() as { total: number };

  const evals = db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN filter_result = 'pass' THEN 1 ELSE 0 END), 0) AS passed,
              COALESCE(SUM(CASE WHEN filter_result = 'reject' THEN 1 ELSE 0 END), 0) AS rejected,
              COALESCE(SUM(CASE WHEN triage_score IS NOT NULL THEN 1 ELSE 0 END), 0) AS triaged
       FROM job_evaluations`,
    )
    .get() as { passed: number; rejected: number; triaged: number };

  const appRows = db
    .prepare(
      "SELECT status, COUNT(*) AS cnt FROM applications GROUP BY status",
    )
    .all() as Array<{ status: string; cnt: number }>;

  const applicationsByStatus: Record<string, number> = {};
  for (const r of appRows) {
    applicationsByStatus[r.status] = r.cnt;
  }

  const llm = db
    .prepare(
      `SELECT COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
              COALESCE(SUM(cost), 0) AS cost
       FROM llm_usage`,
    )
    .get() as {
    input_tokens: number;
    output_tokens: number;
    cached_tokens: number;
    cost: number;
  };

  const submittedCount = applicationsByStatus["submitted"] ?? 0;
  const totalTokens = llm.input_tokens + llm.output_tokens;
  const tokensPerSubmittedApp =
    submittedCount > 0 ? Math.round(totalTokens / submittedCount) : null;

  // Fact-gap report: count how many skipped jobs each missing fingerprint blocks
  const skippedRows = db
    .prepare(
      `SELECT missing_fields_json FROM applications
       WHERE status LIKE 'skipped:%' AND missing_fields_json IS NOT NULL`,
    )
    .all() as Array<{ missing_fields_json: string }>;

  const gapMap = new Map<string, FactGapItem>();
  for (const row of skippedRows) {
    try {
      const items = JSON.parse(row.missing_fields_json) as Array<
        string | { fingerprint?: string; label?: string; field_name?: string }
      >;
      const seenInJob = new Set<string>();
      for (const item of items) {
        const fp =
          typeof item === "string"
            ? item
            : item.fingerprint ?? item.field_name ?? "unknown";
        const label =
          typeof item === "string" ? item : item.label ?? item.field_name ?? fp;
        if (seenInJob.has(fp)) continue;
        seenInJob.add(fp);

        const existing = gapMap.get(fp);
        if (existing) {
          existing.jobsUnlocked++;
        } else {
          gapMap.set(fp, { fingerprint: fp, label, jobsUnlocked: 1 });
        }
      }
    } catch {
      // ignore malformed JSON
    }
  }

  const factGaps = [...gapMap.values()]
    .sort((a, b) => b.jobsUnlocked - a.jobsUnlocked)
    .slice(0, 20);

  return {
    boards,
    jobs,
    evaluations: evals,
    applicationsByStatus,
    llm: {
      totalInputTokens: llm.input_tokens,
      totalOutputTokens: llm.output_tokens,
      totalCachedTokens: llm.cached_tokens,
      totalCostUsd: Number(llm.cost.toFixed(4)),
      tokensPerSubmittedApp,
    },
    factGaps,
  };
}
