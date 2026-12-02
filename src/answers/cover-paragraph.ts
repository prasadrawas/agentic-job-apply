import { PlatformId, platformSql } from "../platforms.js";
import { z } from "zod";
import { Profile, Settings } from "../config/schemas.js";
import { APPLIED_STATUSES, GreenhouseRepo, isoDaysAgo } from "../db/queries.js";
import { buildCompactProfilePrefix, extractRelevantDescription } from "../llm/prompts.js";
import { jobKey, parseJobKey } from "../matching/triage.js";
import { companyDisplayName } from "./resolver.js";
import { buildTailoredResume, RESUME_FP, ResumeEntrySchema, resumeBankForAgent } from "../resume/plan.js";

/**
 * One short, job-specific paragraph per cover letter. Stored as a per-job generated
 * answer under a fixed fingerprint, so it reuses the bulk-approval flow, and rendered
 * into the template's {{job_paragraph}} placeholder.
 */

export const COVER_FP = "cover_letter_paragraph";
export const COVER_MAX_WORDS = 80;

const COVER_INSTRUCTIONS = [
  "Each job lists what to write in `write`: cover_paragraph and/or resume.",
  "COVER PARAGRAPH: write ONE paragraph per job for the CANDIDATE's cover letter. It is inserted between a generic intro and a generic summary of their two main achievements, so do not repeat those.",
  `2-3 sentences, <= ${COVER_MAX_WORDS} words, first person, no greeting or sign-off.`,
  "Name 1-2 concrete requirements or focus areas from the job text and connect each to a specific, matching fact from the CANDIDATE block.",
  "Truth only: use only facts in the CANDIDATE block. Never claim skills, domains, years or metrics that are not there. If the job needs something the candidate lacks, don't mention it.",
  "No clichés (\"I am excited\", \"passionate\", \"perfect fit\"). Plain, specific, confident.",
  "RESUME: follow resume_bank.rules. First decide whether the base resume is already fine (then return use_base); only tailor when it clearly brings the job's key requirements forward.",
].join("\n");

const COVER_OUTPUT_EXAMPLE = {
  paragraphs: [
    {
      key: "acme:123",
      paragraph:
        "Your team is building agent tooling for internal developers, which is the work I do today: ...",
    },
  ],
  resumes: [
    { key: "beta:456", use_base: true, reason: "Base already leads with Python/FastAPI backend work this role asks for" },
    {
      key: "acme:123",
      summary: "40-90 words built only from bank facts ...",
      skills: [{ name: "AI & Agentic Systems", items: ["Agentic AI", "RAG Architecture"] }],
      experience: { current: ["llm_feature", "platform", "cicd"], previous: ["web_apps", "testing"] },
      projects: ["side_project"],
    },
  ],
};

export const CoverOutputSchema = z.object({
  paragraphs: z.array(z.object({ key: z.string(), paragraph: z.string() })).default([]),
  resumes: z.array(ResumeEntrySchema).default([]),
});
export type CoverOutput = z.infer<typeof CoverOutputSchema>;

export interface CoverTask {
  task: "tailor_applications";
  instructions: string;
  candidate: string;
  output_format: typeof COVER_OUTPUT_EXAMPLE;
  resume_bank?: ReturnType<typeof resumeBankForAgent>;
  jobs: Array<{
    key: string;
    company: string;
    title: string;
    location: string;
    write: Array<"cover_paragraph" | "resume">;
    description: string;
  }>;
}

interface ReadyRow {
  board_token: string;
  job_id: number;
  title: string;
  location: string;
  content: string;
  company_name: string | null;
  has_cover: number;
  has_paragraph: number;
  has_resume_plan: number;
  score: number | null;
}

/**
 * The next `limit` jobs the apply run will claim (same order and company cap),
 * restricted to forms that accept a cover letter.
 */
function upcomingJobs(
  repo: GreenhouseRepo,
  profile: Profile,
  limit: number,
  drySince?: string,
  platform?: PlatformId,
): ReadyRow[] {
  const applied = APPLIED_STATUSES.map((s) => `'${s}'`).join(", ");
  const rows = repo.db
    .prepare(
      `SELECT a.board_token, a.job_id, j.title, j.location, j.content, b.name AS company_name,
              EXISTS (SELECT 1 FROM job_questions q WHERE q.board_token = a.board_token
                        AND q.job_id = a.job_id AND q.field_name = 'cover_letter') AS has_cover,
              EXISTS (SELECT 1 FROM generated_answers g WHERE g.fingerprint = @fp
                        AND g.board_token = a.board_token AND g.job_id = a.job_id
                        AND g.profile_version = @pv) AS has_paragraph,
              EXISTS (SELECT 1 FROM generated_answers g WHERE g.fingerprint = @rfp
                        AND g.board_token = a.board_token AND g.job_id = a.job_id
                        AND g.profile_version = @pv) AS has_resume_plan,
              e.triage_score AS score,
              (SELECT COUNT(*) FROM applications a2 WHERE a2.board_token = a.board_token
                 AND a2.status IN (${applied})
                 AND (a2.submitted_at IS NULL OR a2.submitted_at >= @cutoff)) AS used
       FROM applications a
       JOIN jobs j ON j.board_token = a.board_token AND j.job_id = a.job_id
       JOIN company_boards b ON b.token = a.board_token
       LEFT JOIN job_evaluations e ON e.board_token = a.board_token AND e.job_id = a.job_id
       WHERE a.status = 'ready' AND j.closed = 0
         -- Naukri sends the resume saved on the user's Naukri profile: nothing to tailor.
         AND a.board_token NOT LIKE 'naukri.%'
         ${platform ? `AND ${platformSql("a.board_token", platform)}` : ""}
         AND (@drySince IS NULL OR a.last_dry_run_at IS NULL OR a.last_dry_run_at < @drySince)
       ORDER BY COALESCE(e.triage_score, 0) DESC, a.updated_at ASC`,
    )
    .all({
      fp: COVER_FP,
      rfp: RESUME_FP,
      pv: profile.version,
      cutoff: isoDaysAgo(30),
      drySince: drySince ?? null,
    }) as Array<ReadyRow & { used: number }>;

  const cap = profile.preferences.max_apps_per_company_per_30d;
  const taken = new Map<string, number>();
  const out: ReadyRow[] = [];
  for (const r of rows) {
    const t = taken.get(r.board_token) ?? 0;
    if (r.used + t >= cap) continue;
    taken.set(r.board_token, t + 1);
    out.push(r);
    if (out.length >= limit) break;
  }
  return out;
}

/** Jobs about to be applied to that still need a paragraph, or null when all have one. */
export function buildCoverTask(
  repo: GreenhouseRepo,
  profile: Profile,
  limit: number,
  drySince?: string,
  /** Platform run: only that platform's upcoming jobs. */
  platform?: PlatformId,
): CoverTask | null {
  const minScore = profile.resume?.tailor_min_score ?? 101;
  const jobs = upcomingJobs(repo, profile, limit, drySince, platform)
    .map((r) => {
      const write: Array<"cover_paragraph" | "resume"> = [];
      if (r.has_cover && !r.has_paragraph) write.push("cover_paragraph");
      if (profile.resume && !r.has_resume_plan && (r.score ?? 0) >= minScore) write.push("resume");
      return { r, write };
    })
    .filter((x) => x.write.length > 0);
  if (jobs.length === 0) return null;
  const needsResume = jobs.some((x) => x.write.includes("resume"));
  return {
    task: "tailor_applications",
    instructions: COVER_INSTRUCTIONS,
    candidate: buildCompactProfilePrefix(profile),
    output_format: COVER_OUTPUT_EXAMPLE,
    ...(needsResume ? { resume_bank: resumeBankForAgent(profile) } : {}),
    jobs: jobs.map(({ r, write }) => ({
      key: jobKey(r.board_token, r.job_id),
      company: companyDisplayName(r),
      title: r.title,
      location: r.location,
      write,
      description: extractRelevantDescription(r.content.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "), 1500),
    })),
  };
}

export interface ImportCoverResult {
  saved: number;
  pendingApproval: number;
  resumesBuilt: number;
  baseKept: number;
  errors: string[];
}

export async function importCoverParagraphs(
  repo: GreenhouseRepo,
  profile: Profile,
  settings: Settings,
  output: CoverOutput,
  source: string,
): Promise<ImportCoverResult> {
  const res: ImportCoverResult = { saved: 0, pendingApproval: 0, resumesBuilt: 0, baseKept: 0, errors: [] };
  const approved = settings.apply.auto_approve_free_text;
  for (const p of output.paragraphs) {
    const parsed = parseJobKey(p.key);
    if (!parsed || !repo.getJob(parsed.board_token, parsed.job_id)) {
      res.errors.push(`${p.key}: unknown job key`);
      continue;
    }
    const text = p.paragraph.replace(/\s+/g, " ").trim();
    const words = text.split(" ").filter(Boolean).length;
    if (words === 0) {
      res.errors.push(`${p.key}: empty paragraph`);
      continue;
    }
    if (words > COVER_MAX_WORDS + 10) {
      res.errors.push(`${p.key}: ${words} words; keep it under ${COVER_MAX_WORDS}. Shorten it.`);
      continue;
    }
    repo.upsertGeneratedAnswer({
      fingerprint: COVER_FP,
      board_token: parsed.board_token,
      job_id: parsed.job_id,
      profile_version: profile.version,
      answer: text,
      approved,
      source,
    });
    res.saved++;
    if (!approved) res.pendingApproval++;
  }
  for (const plan of output.resumes) {
    const parsed = parseJobKey(plan.key);
    if (!parsed || !repo.getJob(parsed.board_token, parsed.job_id)) {
      res.errors.push(`${plan.key}: unknown job key`);
      continue;
    }
    if (!profile.resume) {
      res.errors.push(`${plan.key}: profile.yaml has no resume section`);
      continue;
    }
    if ("use_base" in plan) {
      // Nothing to build or approve: the base PDF is used, and the job isn't asked about again.
      repo.upsertGeneratedAnswer({
        fingerprint: RESUME_FP,
        board_token: parsed.board_token,
        job_id: parsed.job_id,
        profile_version: profile.version,
        answer: JSON.stringify({ use_base: true, reason: plan.reason }),
        approved: true,
        source,
      });
      res.baseKept++;
      continue;
    }
    const built = await buildTailoredResume(profile, settings, parsed.board_token, parsed.job_id, plan);
    if (built.errors.length > 0) {
      res.errors.push(...built.errors.map((e) => `${plan.key} resume: ${e}`));
      continue;
    }
    repo.upsertGeneratedAnswer({
      fingerprint: RESUME_FP,
      board_token: parsed.board_token,
      job_id: parsed.job_id,
      profile_version: profile.version,
      answer: JSON.stringify(plan),
      approved,
      source,
    });
    res.resumesBuilt++;
    if (!approved) res.pendingApproval++;
  }
  return res;
}

/** The approved paragraph for a job, or "" (the letter then reads fine without it). */
export function getApprovedCoverParagraph(
  repo: GreenhouseRepo,
  profileVersion: number,
  boardToken: string,
  jobId: number,
): string {
  const row = repo.db
    .prepare(
      `SELECT answer FROM generated_answers
       WHERE fingerprint = ? AND board_token = ? AND job_id = ? AND profile_version = ? AND approved = 1
       ORDER BY id DESC LIMIT 1`,
    )
    .get(COVER_FP, boardToken, jobId, profileVersion) as { answer: string } | undefined;
  return row?.answer ?? "";
}
