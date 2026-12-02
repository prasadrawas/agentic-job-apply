/**
 * The one place that decides where a user's files live (see docs/FILE-LAYOUT.md).
 *
 * `npm run -s gh -- add-file <kind> <path>` copies a file the user gave to the agent into
 * its correct location under personal/, validates it, and updates the matching path in
 * personal/profile.yaml (comments preserved). Agents never choose paths themselves, so
 * nothing ends up in the wrong folder and no path the app relies on gets broken.
 */
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { AnswerBankSchema, ProfileSchema } from "../config/schemas.js";

/** Canonical layout. Every other module and doc refers to these locations. */
export const LAYOUT = {
  personalDir: "personal",
  profile: "personal/profile.yaml",
  answerBank: "personal/answer-bank.yaml",
  settingsOverride: "personal/settings.yaml",
  env: "personal/.env",
  documentsDir: "personal/documents",
  coverLetter: "personal/documents/cover-letter.md",
  masterResumeDir: "personal/documents",
  personalTemplatesDir: "personal/templates",
} as const;

export const FILE_KINDS = [
  "resume", // base or variant resume PDF
  "cover-letter", // cover-letter template (.md/.txt) with {{placeholders}}
  "answer-bank", // reusable written answers (.yaml)
  "profile", // a complete profile.yaml
  "resume-template", // the user's own LaTeX layout with <<PLACEHOLDERS>>
  "master-resume", // reference data (JSON Resume, notes) used to build the resume bank
  "settings", // personal setting overrides (.yaml)
  "document", // anything else personal (certificates, portfolio PDFs)
] as const;
export type FileKind = (typeof FILE_KINDS)[number];

export const TEMPLATE_PLACEHOLDERS = [
  "<<NAME>>", "<<CONTACT_LINE>>", "<<LINKS_LINE>>", "<<SUMMARY>>",
  "<<SKILLS>>", "<<EXPERIENCE>>", "<<PROJECTS>>", "<<EDUCATION>>",
];

export interface PlaceResult {
  kind: FileKind;
  copied_to: string;
  profile_updated?: string; // dotted key that now points at the file
  note?: string;
}

/** Lowercase, safe file names: "Jane Doe CV (1).PDF" → "jane_doe_cv_1.pdf". */
export function safeName(file: string): string {
  const ext = path.extname(file).toLowerCase();
  const base = path
    .basename(file, path.extname(file))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `${base || "file"}${ext}`;
}

function sameContent(a: string, b: string): boolean {
  return fs.existsSync(b) && fs.readFileSync(a).equals(fs.readFileSync(b));
}

function copyInto(src: string, relDest: string, replace: boolean, root: string): void {
  const dest = path.join(root, relDest);
  if (fs.existsSync(dest) && !sameContent(src, dest) && !replace) {
    throw new Error(
      `${relDest} already exists with different content. Ask the user whether to replace it, then re-run with --replace.`,
    );
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (path.resolve(src) !== path.resolve(dest)) fs.copyFileSync(src, dest);
}

/** Sets a value in personal/profile.yaml without losing comments or formatting. */
export function setProfilePath(keyPath: Array<string | number>, value: string, profileFile: string = LAYOUT.profile): void {
  if (!fs.existsSync(profileFile)) {
    throw new Error(`${profileFile} not found. Run \`npm run -s gh -- init\` first.`);
  }
  const doc = YAML.parseDocument(fs.readFileSync(profileFile, "utf8"));
  doc.setIn(keyPath, value);
  fs.writeFileSync(profileFile, String(doc), "utf8");
}

export function placeFile(
  kind: FileKind,
  src: string,
  opts: { variant?: string; replace?: boolean; profileFile?: string; root?: string } = {},
): PlaceResult {
  const root = opts.root ?? ".";
  if (!fs.existsSync(src)) throw new Error(`File not found: ${src}`);
  const ext = path.extname(src).toLowerCase();
  const replace = Boolean(opts.replace);
  const profileFile = path.join(root, opts.profileFile ?? LAYOUT.profile);
  const need = (exts: string[]) => {
    if (!exts.includes(ext)) throw new Error(`A ${kind} must be ${exts.join(" or ")} (got "${ext || "no extension"}")`);
  };

  switch (kind) {
    case "resume": {
      need([".pdf"]);
      const dest = path.join(LAYOUT.documentsDir, safeName(src));
      const variant = opts.variant ?? currentBaseVariant(profileFile) ?? "default";
      copyInto(src, dest, replace, root);
      setProfilePath(["documents", "resumes", variant], dest, profileFile);
      return { kind, copied_to: dest, profile_updated: `documents.resumes.${variant}` };
    }
    case "cover-letter": {
      need([".md", ".txt"]);
      copyInto(src, LAYOUT.coverLetter, replace, root);
      setProfilePath(["documents", "cover_letter_template"], LAYOUT.coverLetter, profileFile);
      const text = fs.readFileSync(path.join(root, LAYOUT.coverLetter), "utf8");
      return {
        kind,
        copied_to: LAYOUT.coverLetter,
        profile_updated: "documents.cover_letter_template",
        ...(text.includes("{{company}}") ? {} : { note: "No {{company}} placeholder found — every letter will be identical. Consider adding {{company}}, {{title}} and {{job_paragraph}}." }),
      };
    }
    case "answer-bank": {
      need([".yaml", ".yml"]);
      AnswerBankSchema.parse(YAML.parse(fs.readFileSync(src, "utf8")) ?? {});
      copyInto(src, LAYOUT.answerBank, replace, root);
      return { kind, copied_to: LAYOUT.answerBank };
    }
    case "profile": {
      need([".yaml", ".yml"]);
      ProfileSchema.parse(YAML.parse(fs.readFileSync(src, "utf8")));
      copyInto(src, path.relative(root, profileFile), replace, root);
      return { kind, copied_to: path.relative(root, profileFile), note: "Run `npm run -s gh -- doctor` to check the document paths inside it." };
    }
    case "resume-template": {
      need([".tex"]);
      const tex = fs.readFileSync(src, "utf8");
      const missing = TEMPLATE_PLACEHOLDERS.filter((p) => !tex.includes(p));
      if (missing.length > 0) {
        throw new Error(
          `This LaTeX file has no ${missing.join(", ")} placeholders, so it can't be filled per job. ` +
            "Keep the user's preamble and layout but replace each section's content with its placeholder " +
            "(compare templates/resume-template.tex), then add it again. If it's just their current resume, add it with kind master-resume instead.",
        );
      }
      const dest = path.join(LAYOUT.personalTemplatesDir, safeName(src));
      copyInto(src, dest, replace, root);
      setProfilePath(["resume", "template"], dest, profileFile);
      return { kind, copied_to: dest, profile_updated: "resume.template" };
    }
    case "master-resume": {
      const dest = path.join(LAYOUT.masterResumeDir, `master_resume${ext || ".txt"}`);
      copyInto(src, dest, replace, root);
      return {
        kind,
        copied_to: dest,
        note: "Reference only — the app reads the `resume:` section of personal/profile.yaml. Build or update that section from this file (docs/SETUP-GUIDE.md §5).",
      };
    }
    case "settings": {
      need([".yaml", ".yml"]);
      YAML.parse(fs.readFileSync(src, "utf8"));
      copyInto(src, LAYOUT.settingsOverride, replace, root);
      return { kind, copied_to: LAYOUT.settingsOverride, note: "Only put keys that differ from settings.yaml; paths must stay inside personal/." };
    }
    case "document": {
      const dest = path.join(LAYOUT.documentsDir, safeName(src));
      copyInto(src, dest, replace, root);
      return { kind, copied_to: dest };
    }
  }
}

function currentBaseVariant(profileFile: string): string | null {
  if (!fs.existsSync(profileFile)) return null;
  const parsed = YAML.parse(fs.readFileSync(profileFile, "utf8")) as { documents?: { resumes?: Record<string, string> } };
  const keys = Object.keys(parsed?.documents?.resumes ?? {});
  return keys[0] ?? null;
}

/** Personal-looking files that ended up outside personal/ (e.g. a resume dropped in the repo root). */
export function strayPersonalFiles(root = "."): string[] {
  const out: string[] = [];
  const looksPersonal = /\.(pdf|docx?|odt|rtf|tex)$|^(profile|answer-bank|answers-library|master-resume).*\.(ya?ml|json)$|^\.env$/i;
  for (const name of fs.readdirSync(root)) {
    if (looksPersonal.test(name) && fs.statSync(path.join(root, name)).isFile()) out.push(name);
  }
  for (const dir of ["documents", "data", "artifacts"]) {
    if (fs.existsSync(path.join(root, dir))) out.push(`${dir}/`);
  }
  return out;
}
