import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { Profile, Settings } from "../config/schemas.js";
import { GreenhouseRepo } from "../db/queries.js";
import { basePlan, compileResume, renderResumeTex, ResumePlan } from "./render.js";

/**
 * Per-job tailored resumes. The agent returns a plan that only references
 * content from profile.yaml `resume:`; the code validates it, renders the
 * user's LaTeX template and compiles it. Plans go through the same bulk
 * approval as other generated text.
 */

export const RESUME_FP = "resume_plan";

export const PlanInputSchema = z.object({
  key: z.string(),
  summary: z.string(),
  skills: z.array(z.object({ name: z.string(), items: z.array(z.string()) })),
  experience: z.record(z.string(), z.array(z.string())),
  projects: z.array(z.string()),
});
export type PlanInput = z.infer<typeof PlanInputSchema>;

/** "The base resume already fits this job" — no PDF is built, no approval needed. */
export const UseBaseSchema = z.object({
  key: z.string(),
  use_base: z.literal(true),
  reason: z.string().default(""),
});
export const ResumeEntrySchema = z.union([UseBaseSchema, PlanInputSchema]);
export type ResumeEntry = z.infer<typeof ResumeEntrySchema>;

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** Compact bank the agent chooses from (ids + text, no LaTeX). */
export function resumeBankForAgent(profile: Profile) {
  const r = profile.resume!;
  return {
    rules: [
      "FIRST decide if tailoring is worth it. Return {key, use_base: true, reason} when the base resume (see `base`) already puts the job's top requirements in its summary, first skill lines and first 3 bullets, or when no bank content would match the job better. Tailor only when reordering/choosing clearly brings the job's key requirements forward.",
      "Otherwise return a plan per job: summary (rewrite allowed, 40-90 words, ONLY facts and numbers that appear in this bank), skills (groups from skill_groups; items only from that group's list; put the job's key skills first), experience (bullet ids per employer, most relevant first), projects (2-4 ids, most relevant first).",
      `Keep it within ${r.max_pages} page(s): roughly ${r.experience.map((e) => `${e.id} ${e.base.length}`).join(", ")} bullets and ${r.projects.base.length} projects like the base.`,
      "Never invent skills, tools, metrics or employers. Never add a skill, tool or technology that is not in skill_groups, bullets or projects: not in skills, not in the summary, not implied (\"familiar with\", \"exposure to\"), even if the job requires it. Prefer reordering and choosing over rewriting.",
    ],
    base: basePlan(profile),
    summaries: r.summaries,
    skill_groups: r.skill_groups,
    experience: r.experience.map((e) => ({
      id: e.id,
      employer: e.employer,
      bullets: e.bullets.map((b) => ({ id: b.id, tags: b.tags, text: b.text })),
    })),
    projects: r.projects.items.map((p) => ({ id: p.id, name: p.name, tech: p.tech, tags: p.tags })),
  };
}

function factCorpus(profile: Profile): string {
  const r = profile.resume!;
  return [
    ...Object.values(r.summaries),
    ...r.experience.flatMap((e) => e.bullets.map((b) => b.text)),
    ...r.projects.items.flatMap((p) => [...p.bullets, p.tech, p.name]),
    String(profile.experience.total_years),
  ].join(" ");
}

/** Every rule a plan must satisfy before it can be rendered. */
export function validatePlan(profile: Profile, plan: PlanInput): string[] {
  const r = profile.resume!;
  const errors: string[] = [];

  const words = plan.summary.trim().split(/\s+/).filter(Boolean).length;
  if (words < 25 || words > 95) errors.push(`summary has ${words} words; use 40-90`);
  const corpus = factCorpus(profile);
  for (const num of plan.summary.match(/\d[\d.,]*\s*[%+]?/g) ?? []) {
    const n = num.replace(/\s+/g, "").replace(/[.,]$/, "");
    if (!corpus.includes(n)) errors.push(`summary uses "${n}", which is not in the resume bank`);
  }

  const groupItems = new Map(r.skill_groups.map((g) => [norm(g.name), new Set(g.items.map(norm))]));
  if (plan.skills.length < 3 || plan.skills.length > 8) errors.push("skills: use 3-8 groups");
  for (const g of plan.skills) {
    const allowed = groupItems.get(norm(g.name));
    if (!allowed) {
      errors.push(`skills: unknown group "${g.name}"`);
      continue;
    }
    if (g.items.length === 0) errors.push(`skills: group "${g.name}" is empty`);
    for (const it of g.items) if (!allowed.has(norm(it))) errors.push(`skills: "${it}" is not in group "${g.name}"`);
  }

  for (const job of r.experience) {
    const ids = plan.experience[job.id];
    if (!ids || ids.length === 0) {
      errors.push(`experience: ${job.id} needs at least 2 bullets`);
      continue;
    }
    const known = new Set(job.bullets.map((b) => b.id));
    for (const id of ids) if (!known.has(id)) errors.push(`experience: unknown bullet "${id}" for ${job.id}`);
    if (new Set(ids).size !== ids.length) errors.push(`experience: duplicate bullets for ${job.id}`);
    if (ids.length < 2) errors.push(`experience: ${job.id} needs at least 2 bullets`);
  }
  for (const id of Object.keys(plan.experience)) {
    if (!r.experience.some((e) => e.id === id)) errors.push(`experience: unknown employer "${id}"`);
  }

  const projectIds = new Set(r.projects.items.map((p) => p.id));
  if (plan.projects.length > 4) errors.push("projects: at most 4");
  for (const id of plan.projects) if (!projectIds.has(id)) errors.push(`projects: unknown project "${id}"`);
  if (new Set(plan.projects).size !== plan.projects.length) errors.push("projects: duplicates");
  return errors;
}

export function tailoredResumeDir(settings: Settings, boardToken: string, jobId: number): string {
  return path.resolve(settings.artifacts_dir, `${boardToken}-${jobId}`, "resume");
}

function toRenderPlan(plan: PlanInput): ResumePlan {
  return { summary: plan.summary, skills: plan.skills, experience: plan.experience, projects: plan.projects };
}

/** Validates, renders and compiles; returns the PDF path or the reasons it was refused. */
export async function buildTailoredResume(
  profile: Profile,
  settings: Settings,
  boardToken: string,
  jobId: number,
  plan: PlanInput,
): Promise<{ pdf?: string; errors: string[] }> {
  const errors = validatePlan(profile, plan);
  if (errors.length > 0) return { errors };
  const r = profile.resume!;
  const { pdf, pages } = await compileResume(
    renderResumeTex(profile, toRenderPlan(plan)),
    tailoredResumeDir(settings, boardToken, jobId),
    r.output_name,
  );
  if (pages > r.max_pages) {
    return { errors: [`renders to ${pages} pages (max ${r.max_pages}); drop 1-2 bullets or a project`] };
  }
  return { pdf, errors: [] };
}

/**
 * The resume to upload for a job: the approved tailored PDF if there is one
 * (rebuilt if the file went missing), otherwise null (use the base PDF).
 */
export async function getTailoredResume(
  repo: GreenhouseRepo,
  profile: Profile,
  settings: Settings,
  boardToken: string,
  jobId: number,
): Promise<string | null> {
  if (!profile.resume) return null;
  const row = repo.getGeneratedAnswer(RESUME_FP, boardToken, jobId, profile.version);
  if (!row || row.approved !== 1) return null;
  if ((JSON.parse(row.answer) as { use_base?: boolean }).use_base) return null;
  const pdf = path.join(tailoredResumeDir(settings, boardToken, jobId), profile.resume.output_name);
  if (fs.existsSync(pdf)) return pdf;
  const rebuilt = await buildTailoredResume(profile, settings, boardToken, jobId, JSON.parse(row.answer));
  return rebuilt.pdf ?? null;
}

/** One readable line for the approval list. */
export function describePlan(profile: Profile, planJson: string): string {
  const plan = JSON.parse(planJson) as PlanInput;
  const base = basePlan(profile);
  const parts = [`Summary: ${plan.summary}`];
  parts.push(`Skills lead with: ${plan.skills.slice(0, 2).map((g) => `${g.name} (${g.items.slice(0, 4).join(", ")})`).join("; ")}`);
  for (const [emp, ids] of Object.entries(plan.experience)) {
    const dropped = (base.experience[emp] ?? []).filter((id) => !ids.includes(id));
    parts.push(`${emp}: ${ids.join(", ")}${dropped.length ? ` (dropped: ${dropped.join(", ")})` : ""}`);
  }
  parts.push(`Projects: ${plan.projects.join(", ")}`);
  return parts.join(" | ");
}
