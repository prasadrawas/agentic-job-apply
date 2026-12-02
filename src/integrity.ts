/**
 * Code integrity lock. The tested code and config are fingerprinted in
 * `integrity.json` (committed). Commands that touch real applications (start, next,
 * apply, autopilot) refuse to run if any protected file was changed, added or removed
 * — whichever AI agent made the change. `doctor` reports it too.
 *
 * Restore with `git checkout -- <files>`. Re-sealing (`npm run seal`) is the user's review
 * step and works only from an interactive terminal: no AI agent (they run commands without a
 * TTY) can accept its own edits. See docs/CODE-CHANGES.md.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const MANIFEST = "integrity.json";

/** What is protected: everything except personal data and generated output. */
const PROTECTED_DIRS = ["src", "tests", "templates", "examples", "docs", ".cursor", ".claude"];
const PROTECTED_FILES = [
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "vitest.config.ts",
  "settings.yaml",
  "boards/seed.txt",
  "AGENTS.md",
  "CLAUDE.md",
  "GEMINI.md",
  "README.md",
  "LICENSE",
  ".gitignore",
  ".cursorignore",
];

function walk(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".DS_Store") continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (entry.isFile()) out.push(p.split(path.sep).join("/"));
  }
}

export function protectedFiles(root = "."): string[] {
  const files: string[] = [];
  for (const d of PROTECTED_DIRS) walk(path.join(root, d), files);
  for (const f of PROTECTED_FILES) if (fs.existsSync(path.join(root, f))) files.push(path.join(root, f));
  return files.map((f) => path.relative(root, f).split(path.sep).join("/")).sort();
}

function hashFile(file: string): string {
  // Normalize line endings so a Windows checkout doesn't look modified.
  const text = fs.readFileSync(file).toString("utf8").replace(/\r\n/g, "\n");
  return crypto.createHash("sha256").update(text).digest("hex");
}

export interface IntegrityResult {
  ok: boolean;
  sealed: boolean; // false when integrity.json doesn't exist (dev checkout before first seal)
  modified: string[];
  added: string[];
  removed: string[];
}

export function verifyIntegrity(root = "."): IntegrityResult {
  const manifestPath = path.join(root, MANIFEST);
  if (!fs.existsSync(manifestPath)) {
    return { ok: true, sealed: false, modified: [], added: [], removed: [] };
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { files: Record<string, string> };
  const current = protectedFiles(root);
  const modified: string[] = [];
  const added: string[] = [];
  for (const f of current) {
    const expected = manifest.files[f];
    if (!expected) added.push(f);
    else if (expected !== hashFile(path.join(root, f))) modified.push(f);
  }
  const removed = Object.keys(manifest.files).filter((f) => !current.includes(f));
  return { ok: modified.length + added.length + removed.length === 0, sealed: true, modified, added, removed };
}

export function sealIntegrity(root = "."): number {
  const files = Object.fromEntries(protectedFiles(root).map((f) => [f, hashFile(path.join(root, f))]));
  fs.writeFileSync(
    path.join(root, MANIFEST),
    `${JSON.stringify({ note: "Fingerprints of the tested code. Do not edit; maintainers run `npm run seal` in a terminal.", files }, null, 2)}\n`,
    "utf8",
  );
  return Object.keys(files).length;
}

/** The JSON a blocked command prints, in the same shape as every agent step. */
export function blockedStep(r: IntegrityResult) {
  const changed = [...r.modified, ...r.added, ...r.removed];
  return {
    step: "blocked_code_modified",
    say:
      "The tested code or config changed since the last seal, so applying is blocked. Never re-seal it yourself. " +
      "If this is a change the user approved (docs/CODE-CHANGES.md), list the files and ask them to review and run " +
      "`npm run seal` in their terminal; otherwise tell them which files changed and suggest restoring them.",
    modified: r.modified,
    added: r.added,
    removed: r.removed,
    restore: `git checkout -- ${r.modified.concat(r.removed).join(" ") || "."}${r.added.length ? ` && rm ${r.added.join(" ")}` : ""}`,
    maintainer_only: "If the user changed the code on purpose, they run `npm run seal` themselves in a terminal.",
    files_changed: changed.length,
  };
}

// `npm run seal`: interactive terminals only (the user), for every AI tool alike.
if (process.argv[1] && process.argv[1].endsWith("integrity.ts") && process.argv[2] === "seal") {
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!interactive) {
    console.error(
      "Refusing to seal: run `npm run seal` yourself in an interactive terminal. " +
        "(The user accepts code changes by sealing them — see docs/CODE-CHANGES.md.)",
    );
    process.exit(1);
  }
  const n = sealIntegrity();
  console.log(`Sealed ${n} protected files into ${MANIFEST}. Commit it together with your code change.`);
}
