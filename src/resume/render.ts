import { execFileSync } from "node:child_process";
import { PDFDocument } from "pdf-lib";
import fs from "node:fs";
import path from "node:path";
import { Profile, Resume } from "../config/schemas.js";

/**
 * Renders a resume plan into the user's LaTeX template and compiles it with Tectonic.
 * The plan only references IDs / items from profile.yaml `resume:`, so every line
 * on a tailored resume is text the candidate wrote.
 */

export interface ResumePlan {
  summary: string;
  skills: Array<{ name: string; items: string[] }>;
  experience: Record<string, string[]>; // employer id -> bullet ids, in order
  projects: string[]; // project ids, in order
}

/** Escapes LaTeX specials; keeps -- / --- dashes the template already uses. */
export function escapeLatex(text: string): string {
  return text
    .replace(/\\/g, "\\textbackslash{}")
    .replace(/([&%$#_{}])/g, "\\$1")
    .replace(/~/g, "\\textasciitilde{}")
    .replace(/\^/g, "\\textasciicircum{}")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/—/g, "---")
    .replace(/–/g, "--");
}

function requireResume(profile: Profile): Resume {
  if (!profile.resume) throw new Error("profile.yaml has no `resume:` section");
  return profile.resume;
}

export function basePlan(profile: Profile): ResumePlan {
  const r = requireResume(profile);
  return {
    summary: r.summaries[r.base_summary],
    skills: r.base_skills,
    experience: Object.fromEntries(r.experience.map((e) => [e.id, e.base])),
    projects: r.projects.base,
  };
}

function yearOf(ym?: string | null): string {
  return ym ? ym.split("-")[0] : "Present";
}

export function renderResumeTex(profile: Profile, plan: ResumePlan): string {
  const r = requireResume(profile);
  const tpl = fs.readFileSync(path.resolve(r.template), "utf8");
  const pp = profile.personal;
  const e = escapeLatex;
  const sep = " \\enspace $\\cdot$ \\enspace ";
  const link = (url: string) => `\\href{${url}}{${e(url.replace(/^https?:\/\/(www\.)?/, ""))}}`;

  const contact = [e(pp.email), e(`${pp.phone.country_code} ${pp.phone.number}`), e(r.header_location)]
    .filter(Boolean)
    .join(sep);
  const links = [pp.linkedin, pp.github, pp.portfolio].filter(Boolean).map((u) => link(u!)).join(sep);

  const skills = plan.skills
    .map((g) => `\\textbf{${e(g.name)}:} ${g.items.map(e).join(", ")}`)
    .join(" \\\\[0.08em]\n");

  const experience = r.experience
    .filter((job) => (plan.experience[job.id] ?? []).length > 0)
    .map((job) => {
      const byId = new Map(job.bullets.map((b) => [b.id, b.text]));
      const items = plan.experience[job.id].map((id) => `  \\item ${e(byId.get(id)!)}`).join("\n");
      return `\\jobtitle{${e(job.title)}}{${e(job.dates)}}{${e(job.employer)}}{${e(job.location)}}\n\\begin{itemize}\n${items}\n\\end{itemize}\n\\vspace{0.2em}`;
    })
    .join("\n\n");

  const projById = new Map(r.projects.items.map((p) => [p.id, p]));
  const projects = plan.projects
    .map((id) => {
      const p = projById.get(id)!;
      const items = p.bullets.map((b) => `  \\item ${e(b)}`).join("\n");
      return `\\projecttitle{${e(p.name)}}{${e(p.tech)}}\n\\begin{itemize}\n${items}\n\\end{itemize}\n\\vspace{0.18em}`;
    })
    .join("\n\n");

  const education = profile.experience.education
    .map((ed) => {
      const degree = ed.degree.replace(/\s*\(.*\)\s*$/, "").replace(/^Bachelor of Science$/, "B.Sc.");
      return `\\edutitle{${e(`${degree} in ${ed.discipline}`)}}{${yearOf(ed.start)} -- ${yearOf(ed.end)}}{${e(ed.school)}}{${e(ed.location ?? "")}}`;
    })
    .join("\n");

  const fill: Record<string, string> = {
    NAME: e(`${pp.first_name} ${pp.last_name}`),
    CONTACT_LINE: contact,
    LINKS_LINE: links,
    SUMMARY: e(plan.summary),
    SKILLS: skills,
    EXPERIENCE: experience,
    PROJECTS: projects,
    EDUCATION: education,
  };
  // Function replacer: LaTeX contains "$" sequences that String.replace would interpret.
  return tpl.replace(/<<([A-Z_]+)>>/g, (m, key: string) => (key in fill ? fill[key] : m));
}

/** Number of pages in a PDF. */
export async function pdfPageCount(pdfPath: string): Promise<number> {
  const doc = await PDFDocument.load(fs.readFileSync(pdfPath), { updateMetadata: false });
  return doc.getPageCount();
}

/** Writes <outDir>/<name>.tex and compiles it; returns the PDF path and page count. */
export async function compileResume(
  tex: string,
  outDir: string,
  outputName: string,
): Promise<{ pdf: string; pages: number }> {
  fs.mkdirSync(outDir, { recursive: true });
  const base = outputName.replace(/\.pdf$/i, "");
  const texPath = path.join(outDir, `${base}.tex`);
  fs.writeFileSync(texPath, tex, "utf8");
  try {
    execFileSync("tectonic", ["--chatter", "minimal", "--outdir", outDir, texPath], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
    });
  } catch (err) {
    const e = err as { stderr?: Buffer; message: string };
    const detail = e.stderr?.toString().split("\n").filter((l) => /error/i.test(l)).slice(0, 3).join(" | ");
    throw new Error(`LaTeX compile failed: ${detail || e.message}`);
  }
  const pdf = path.join(outDir, `${base}.pdf`);
  return { pdf, pages: await pdfPageCount(pdf) };
}
