/**
 * `doctor`: one JSON checklist of everything a new user needs before applying,
 * with the exact fix for each item. Agents run it during onboarding
 * (docs/SETUP-GUIDE.md) and after editing the profile, until `ready` is true.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { ZodError } from "zod";
import { loadProfile } from "../config/loader.js";
import { Profile, Settings } from "../config/schemas.js";
import { verifyIntegrity } from "../integrity.js";
import { strayPersonalFiles } from "../setup/files.js";

export type CheckStatus = "ok" | "missing" | "warn";

export interface Check {
  id: string;
  status: CheckStatus; // missing = must fix before applying; warn = optional / recommended
  detail: string;
  fix?: string;
}

/**
 * Made-up claims in examples/cover-letter.example.md and examples/answer-bank.example.yaml
 * (copied by `init`). Left in place, they would be sent as the user's own facts.
 * tests/doctor.test.ts keeps this list in sync with the example files.
 */
export const EXAMPLE_CLAIMS = ["200+ internal users", "p95 API latency by 40%"];

let exampleProfile: Profile | null | undefined;
function loadExampleProfile(): Profile | null {
  if (exampleProfile === undefined) {
    try {
      exampleProfile = loadProfile(fileURLToPath(new URL("../../examples/profile.example.yaml", import.meta.url)));
    } catch {
      exampleProfile = null;
    }
  }
  return exampleProfile;
}

/** JSON with object keys sorted, so the same values in another key order compare equal. */
const stableJson = (v: unknown) =>
  JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort()) : x));
const sameJson = (a: unknown, b: unknown) => stableJson(a) === stableJson(b);

/** The example claims found in a text file, or [] when it doesn't exist. */
function exampleClaimsIn(file: string | undefined): string[] {
  if (!file || !fs.existsSync(path.resolve(file))) return [];
  const text = fs.readFileSync(path.resolve(file), "utf8").replace(/\s+/g, " ");
  return EXAMPLE_CLAIMS.filter((c) => text.includes(c));
}

/**
 * Values copied from the examples (profile, cover letter, answer bank) that were never replaced.
 * Pass the answer bank path to check it too.
 */
export function placeholderProblems(profile: Profile, files: { answerBankPath?: string } = {}): string[] {
  const p = profile.personal;
  const found: string[] = [];
  if (/example\.(com|org)$/i.test(p.email)) found.push(`personal.email is still a placeholder (${p.email})`);
  if (p.first_name === "Alex" && p.last_name === "Morgan") found.push("personal.first_name/last_name are the example's (Alex Morgan)");
  if (/^9000000000$/.test(p.phone.number)) found.push("personal.phone.number is the example's");
  if (/example|sample/i.test(profile.experience.current_company)) found.push("experience.current_company is the example's");
  for (const h of profile.experience.history) {
    if (/example|sample/i.test(h.employer)) found.push(`experience.history employer "${h.employer}" is the example's`);
  }
  for (const e of profile.experience.education) {
    if (/example/i.test(e.school)) found.push(`experience.education school "${e.school}" is the example's`);
  }
  if (profile.resume && /example|alex_morgan/i.test(JSON.stringify(profile.resume))) {
    found.push("resume section still contains example content (Example Tech / Alex_Morgan) — replace it or delete the section");
  }
  const example = loadExampleProfile();
  if (example && Object.keys(profile.experience.skills).length > 0 && sameJson(profile.experience.skills, example.experience.skills)) {
    found.push("experience.skills are the example's — replace them with the user's skills and years from the resume");
  }
  if (example && Object.keys(profile.compensation.currencies).length > 0 && sameJson(profile.compensation, example.compensation)) {
    found.push("compensation is the example's — ask the user for their current and expected pay, or remove it");
  }
  const cover = profile.documents.cover_letter_template;
  const coverClaims = exampleClaimsIn(cover);
  if (coverClaims.length > 0) {
    found.push(`cover letter ${cover} still has the example's made-up claims ("${coverClaims.join('", "')}") — rewrite it from the user's resume`);
  }
  const bankClaims = exampleClaimsIn(files.answerBankPath);
  if (bankClaims.length > 0) {
    found.push(`answer bank ${files.answerBankPath} still has the example's made-up claims ("${bankClaims.join('", "')}") — rewrite those answers from the user's resume, or delete them`);
  }
  return found;
}

function zodIssues(err: ZodError): string[] {
  return err.issues.slice(0, 15).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
}

export async function runDoctor(settings: Settings): Promise<{ ready: boolean; checks: Check[]; next: string }> {
  const checks: Check[] = [];
  const add = (c: Check) => checks.push(c);

  // Environment
  const [major, minor] = process.versions.node.split(".").map(Number);
  add(
    major > 20 || (major === 20 && minor >= 12)
      ? { id: "node", status: "ok", detail: `Node ${process.versions.node}` }
      : { id: "node", status: "missing", detail: `Node ${process.versions.node}`, fix: "Install Node.js 20.12 or newer" },
  );
  let browserOk = false;
  try {
    browserOk = fs.existsSync(chromium.executablePath());
  } catch {
    browserOk = false;
  }
  add(
    browserOk
      ? { id: "browser", status: "ok", detail: "Playwright Chromium installed" }
      : { id: "browser", status: "missing", detail: "Playwright browser not installed", fix: "npx playwright install chromium" },
  );

  const integrity = verifyIntegrity();
  if (integrity.sealed) {
    const changed = [...integrity.modified, ...integrity.added, ...integrity.removed];
    add(
      integrity.ok
        ? { id: "code_integrity", status: "ok", detail: "Tested code unchanged" }
        : {
            id: "code_integrity",
            status: "missing",
            detail: `Protected files changed: ${changed.slice(0, 10).join(", ")}${changed.length > 10 ? " …" : ""}`,
            fix: "Restore them with git (git checkout -- <files>). Agents must not edit code; maintainers re-seal with `npm run seal` in a terminal.",
          },
    );
  }

  // Layout: personal files must live under personal/ (docs/FILE-LAYOUT.md)
  const stray = strayPersonalFiles();
  if (stray.length > 0) {
    add({
      id: "file_layout",
      status: "warn",
      detail: `Personal-looking files outside personal/: ${stray.join(", ")}`,
      fix: "Move each into place with `npm run -s gh -- add-file <kind> <file>` (docs/FILE-LAYOUT.md), then delete the stray copy",
    });
  }
  const outside = (
    [
      ["profile_path", settings.profile_path],
      ["answer_bank_path", settings.answer_bank_path],
      ["db_path", settings.db_path],
      ["chrome_profile_dir", settings.chrome_profile_dir],
      ["artifacts_dir", settings.artifacts_dir],
    ] as Array<[string, string]>
  ).filter(([, p]) => !path.normalize(p).startsWith(`personal${path.sep}`));
  if (outside.length > 0) {
    add({
      id: "settings_paths",
      status: "missing",
      detail: `Settings point personal data outside personal/: ${outside.map(([k, p]) => `${k}=${p}`).join(", ")}`,
      fix: "Remove those keys from personal/settings.yaml so the defaults (inside personal/) apply",
    });
  }

  // Profile
  const profilePath = settings.profile_path;
  if (!fs.existsSync(path.resolve(profilePath))) {
    add({
      id: "profile",
      status: "missing",
      detail: `${profilePath} does not exist`,
      fix: "npm run -s gh -- init   (then fill it in — see docs/SETUP-GUIDE.md)",
    });
    return finish(checks);
  }
  let profile: Profile;
  try {
    profile = loadProfile(profilePath);
    add({ id: "profile", status: "ok", detail: `${profilePath} is valid` });
  } catch (err) {
    add({
      id: "profile",
      status: "missing",
      detail: err instanceof ZodError ? `Invalid fields: ${zodIssues(err).join("; ")}` : String(err),
      fix: `Fix those fields in ${profilePath} (field docs: examples/profile.example.yaml)`,
    });
    return finish(checks);
  }

  const placeholders = placeholderProblems(profile, { answerBankPath: settings.answer_bank_path });
  add(
    placeholders.length === 0
      ? { id: "real_details", status: "ok", detail: "No example values left" }
      : { id: "real_details", status: "missing", detail: placeholders.join("; "), fix: "Replace them with the user's real details (docs/SETUP-GUIDE.md)" },
  );

  const docPaths: Array<[string, string | undefined]> = [
    ...Object.entries(profile.documents.resumes).map(([k, v]) => [`documents.resumes.${k}`, v] as [string, string]),
    ["documents.cover_letter_template", profile.documents.cover_letter_template],
  ];
  const outsidePersonal = docPaths.filter(([, p]) => p && !path.normalize(p).startsWith(`personal${path.sep}`));
  if (outsidePersonal.length > 0) {
    add({
      id: "document_paths",
      status: "missing",
      detail: `Profile points to files outside personal/: ${outsidePersonal.map(([k, p]) => `${k}=${p}`).join(", ")}`,
      fix: "Re-add each with `npm run -s gh -- add-file <kind> <file>` — it copies the file into personal/ and fixes the path",
    });
  }
  for (const [variant, file] of Object.entries(profile.documents.resumes)) {
    const exists = fs.existsSync(path.resolve(file));
    add(
      exists && file.toLowerCase().endsWith(".pdf")
        ? { id: `resume:${variant}`, status: "ok", detail: file }
        : {
            id: `resume:${variant}`,
            status: "missing",
            detail: exists ? `${file} is not a PDF` : `${file} not found`,
            fix: "Copy the resume PDF into personal/documents/ and set documents.resumes in the profile",
          },
    );
  }
  const cover = profile.documents.cover_letter_template;
  add(
    cover && fs.existsSync(path.resolve(cover))
      ? { id: "cover_letter", status: "ok", detail: cover }
      : { id: "cover_letter", status: "warn", detail: "No cover-letter template; forms that require one will be skipped", fix: "Edit personal/documents/cover-letter.md (created by init)" },
  );

  if (Object.keys(profile.experience.skills).length === 0) {
    add({ id: "skills", status: "warn", detail: "experience.skills is empty: 'years of X' questions can't be answered", fix: "Add skills with years from the resume" });
  }
  if (Object.keys(profile.compensation.currencies).length === 0) {
    add({ id: "salary", status: "warn", detail: "No expected salary: jobs with a required salary question are skipped", fix: "Add compensation.<CURRENCY>.expected" });
  }
  if (Object.keys(profile.work_authorization.countries).length === 0) {
    add({ id: "work_authorization", status: "missing", detail: "No countries in work_authorization", fix: "Add at least the country the user lives in" });
  }

  // Optional features
  add(
    process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD
      ? { id: "gmail_codes", status: "ok", detail: "Security codes will be read from Gmail automatically" }
      : { id: "gmail_codes", status: "warn", detail: "Security codes will be asked for in chat", fix: "Optional: add GMAIL_USER and GMAIL_APP_PASSWORD to personal/.env (docs/SETUP-GUIDE.md §5)" },
  );
  if (profile.resume) {
    let tectonic = false;
    try {
      execFileSync("tectonic", ["--version"], { stdio: "ignore" });
      tectonic = true;
    } catch {
      tectonic = false;
    }
    add(
      tectonic
        ? { id: "tailored_resumes", status: "ok", detail: "Tectonic found: tailored resumes enabled" }
        : { id: "tailored_resumes", status: "warn", detail: "Tectonic not installed: the base resume is always used", fix: "brew install tectonic (or see tectonic-typesetting.github.io)" },
    );
  }
  add(
    fs.existsSync(path.resolve(settings.seed_boards_file))
      ? { id: "boards", status: "ok", detail: settings.seed_boards_file }
      : { id: "boards", status: "warn", detail: "No seed board list; the agent will search the web for boards", fix: `Create ${settings.seed_boards_file}` },
  );
  return finish(checks);
}

function finish(checks: Check[]) {
  const ready = checks.every((c) => c.status !== "missing");
  return {
    ready,
    checks,
    next: ready
      ? 'Ready. Suggest a test run to the user: "apply 5 relevant jobs, dry run".'
      : "Not ready. Fix every `missing` item; to guide the user through it, follow docs/SETUP-GUIDE.md.",
  };
}
