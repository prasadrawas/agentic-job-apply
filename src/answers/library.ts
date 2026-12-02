import fs from "node:fs";
import YAML from "yaml";
import { Profile } from "../config/schemas.js";
import { GreenhouseRepo } from "../db/queries.js";
import { matchOption, SelectOption } from "./option-matcher.js";
import { resolveCanonicalKey } from "./rules.js";

/**
 * The answer library: every saved answer in one readable list. Export it to a
 * YAML file, edit answers there, and import it back to update future forms.
 */

export type LibraryKind = "choice" | "from_profile" | "free_text" | "skipped";

export interface LibraryEntry {
  id: string; // fingerprint
  question: string;
  kind: LibraryKind;
  answer: string; // for "skipped": empty
  options?: string[];
  profile_key?: string; // from_profile: which profile.yaml fact it comes from
  source: string;
}

interface QuestionInfo {
  label: string;
  type: string;
  options_json: string;
  board_token: string;
}

function questionInfo(repo: GreenhouseRepo, fp: string): QuestionInfo | undefined {
  return repo.db
    .prepare("SELECT label, type, options_json, board_token FROM job_questions WHERE fingerprint = ? LIMIT 1")
    .get(fp) as QuestionInfo | undefined;
}

function optionLabels(q?: QuestionInfo): SelectOption[] {
  return q ? (JSON.parse(q.options_json) as SelectOption[]) : [];
}

export function listLibrary(repo: GreenhouseRepo, profile: Profile): LibraryEntry[] {
  const out: LibraryEntry[] = [];
  const aliases = repo.db
    .prepare(
      "SELECT fingerprint, sample_question, canonical_key, option_rule, source FROM question_aliases WHERE approved = 1 ORDER BY sample_question",
    )
    .all() as Array<{ fingerprint: string; sample_question: string; canonical_key: string; option_rule: string | null; source: string }>;
  for (const a of aliases) {
    const q = questionInfo(repo, a.fingerprint);
    const options = optionLabels(q).map((o) => o.label);
    const fromProfile = a.canonical_key !== "direct";
    const answer = fromProfile
      ? resolveCanonicalKey(a.canonical_key, profile, { boardToken: q?.board_token ?? "", jobTitle: "", jobLocation: "", label: a.sample_question }) ??
        a.option_rule ??
        ""
      : a.option_rule ?? "";
    out.push({
      id: a.fingerprint,
      question: a.sample_question.trim(),
      kind: fromProfile ? "from_profile" : "choice",
      answer,
      ...(options.length > 0 && options.length <= 30 ? { options } : {}),
      ...(fromProfile ? { profile_key: a.canonical_key } : {}),
      source: a.source,
    });
  }

  const gens = repo.db
    .prepare(
      `SELECT fingerprint, answer, source FROM generated_answers
       WHERE board_token = '' AND job_id = 0 AND approved = 1 AND profile_version = ?`,
    )
    .all(profile.version) as Array<{ fingerprint: string; answer: string; source: string }>;
  for (const g of gens) {
    const q = questionInfo(repo, g.fingerprint);
    out.push({ id: g.fingerprint, question: (q?.label ?? g.fingerprint).trim(), kind: "free_text", answer: g.answer, source: g.source });
  }

  const skipped = repo.db
    .prepare("SELECT fingerprint, label FROM unanswerable WHERE profile_version = ?")
    .all(profile.version) as Array<{ fingerprint: string; label: string | null }>;
  for (const u of skipped) {
    const q = questionInfo(repo, u.fingerprint);
    const options = optionLabels(q).map((o) => o.label);
    out.push({
      id: u.fingerprint,
      question: (u.label ?? q?.label ?? u.fingerprint).trim(),
      kind: "skipped",
      answer: "",
      ...(options.length > 0 && options.length <= 30 ? { options } : {}),
      source: "unanswerable",
    });
  }
  return out;
}

const HEADER = `# Answer library — every answer saved from past application forms.
# Edit the "answer" of any entry, then run:  npm run -s gh -- answers import
#   kind: choice        a fixed answer (for dropdowns it must be one of "options")
#   kind: from_profile  comes from profile.yaml (profile_key); editing it here pins this
#                       question to your new text instead of following the profile
#   kind: free_text     an approved written answer ({{company}} / {{title}} allowed)
#   kind: skipped       jobs asking this are skipped; give an answer to stop skipping them
# To start skipping a question instead, set:  answer: SKIP
`;

export function exportLibrary(repo: GreenhouseRepo, profile: Profile, file: string): number {
  const entries = listLibrary(repo, profile);
  fs.writeFileSync(file, HEADER + YAML.stringify({ answers: entries }, { lineWidth: 0 }), "utf8");
  return entries.length;
}

export interface ImportLibraryResult {
  updated: number;
  unchanged: number;
  skippedNow: number;
  errors: string[];
}

export function importLibrary(repo: GreenhouseRepo, profile: Profile, file: string): ImportLibraryResult {
  const parsed = YAML.parse(fs.readFileSync(file, "utf8")) as { answers?: LibraryEntry[] };
  const current = new Map(listLibrary(repo, profile).map((e) => [`${e.kind}:${e.id}`, e]));
  const res: ImportLibraryResult = { updated: 0, unchanged: 0, skippedNow: 0, errors: [] };

  const tx = repo.db.transaction(() => {
    for (const e of parsed.answers ?? []) {
      const before = current.get(`${e.kind}:${e.id}`);
      const answer = String(e.answer ?? "").trim();
      if (!before) {
        res.errors.push(`${e.id}: not in the library (was it renamed?)`);
        continue;
      }
      if (answer === before.answer.trim()) {
        res.unchanged++;
        continue;
      }

      if (answer.toUpperCase() === "SKIP") {
        repo.db.prepare("DELETE FROM question_aliases WHERE fingerprint = ?").run(e.id);
        repo.db
          .prepare("DELETE FROM generated_answers WHERE fingerprint = ? AND board_token = '' AND job_id = 0")
          .run(e.id);
        repo.markUnanswerable(e.id, profile.version, before.question);
        res.skippedNow++;
        continue;
      }

      if (before.kind === "free_text") {
        repo.db
          .prepare(
            `UPDATE generated_answers SET answer = ?, approved = 1, source = 'library'
             WHERE fingerprint = ? AND board_token = '' AND job_id = 0 AND profile_version = ?`,
          )
          .run(answer, e.id, profile.version);
        res.updated++;
        continue;
      }

      // choice / from_profile / skipped → a fixed answer for this question.
      const q = questionInfo(repo, e.id);
      const options = optionLabels(q);
      let value = answer;
      if (options.length > 0) {
        const m = matchOption(answer, options);
        if (!m) {
          res.errors.push(`${e.id}: "${answer}" is not one of the options for "${before.question}"`);
          continue;
        }
        value = m.label;
      }
      repo.upsertAlias({
        fingerprint: e.id,
        sample_question: before.question,
        canonical_key: "direct",
        option_rule: value,
        approved: true,
        source: "library",
      });
      if (before.kind === "skipped") {
        repo.db.prepare("DELETE FROM unanswerable WHERE fingerprint = ?").run(e.id);
        // Jobs skipped only for this question get resolved again on the next run.
        repo.db
          .prepare(
            `DELETE FROM applications WHERE status LIKE 'skipped:%' AND missing_fields_json LIKE ?`,
          )
          .run(`%${e.id}%`);
      }
      res.updated++;
    }
  });
  tx();
  return res;
}
