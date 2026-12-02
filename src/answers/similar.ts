import { Profile } from "../config/schemas.js";
import { GreenhouseRepo } from "../db/queries.js";
import { normalizeQuestionLabel } from "./fingerprint.js";
import { JobContext, resolveCanonicalKey } from "./rules.js";

/**
 * Answer memory for reworded questions. Exact matches are handled by the
 * fingerprint; this finds previously answered questions that mean the same
 * thing ("How did you hear about this job?" ~ "...about this opportunity?").
 */

const STOP = new Set(
  "a an the and or of to in on at for with by from as is are was were be been being do does did you your yours we our us this that these those it its if any have has had will would can could should may please what which who whom how when where why i me my".split(" "),
);

// Words that mean the same thing in application forms.
const SYNONYMS: Record<string, string> = {
  opportunity: "job", position: "job", role: "job", posting: "job", vacancy: "job", opening: "job",
  learn: "hear", learned: "hear", heard: "hear", find: "hear", found: "hear",
  organisation: "company", organization: "company",
  authorised: "authorized", authorisation: "authorization",
  programme: "program", years: "year", yrs: "year",
};

export function questionTokens(label: string): Set<string> {
  const words = normalizeQuestionLabel(label)
    .replace(/[{}]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => SYNONYMS[w] ?? w)
    .map((w) => (w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w))
    .filter((w) => !STOP.has(w));
  return new Set(words);
}

/** Dice coefficient over meaningful words (0..1). */
export function questionSimilarity(a: string, b: string): number {
  const A = questionTokens(a);
  const B = questionTokens(b);
  if (A.size === 0 || B.size === 0) return 0;
  let common = 0;
  for (const t of A) if (B.has(t)) common++;
  return (2 * common) / (A.size + B.size);
}

const TEXT_TYPES = new Set(["input_text", "textarea"]);
function sameFamily(a: string, b: string): boolean {
  if (a === b) return true;
  if (TEXT_TYPES.has(a) && TEXT_TYPES.has(b)) return true;
  return a.startsWith("multi_value") && b.startsWith("multi_value");
}

export interface MemoryEntry {
  fingerprint: string;
  label: string;
  type: string;
  kind: "alias" | "free_text";
  canonical_key?: string;
  option_rule?: string | null;
  answer?: string;
}

export interface SimilarHit {
  entry: MemoryEntry;
  score: number;
}

/** Words whose difference changes the meaning ("current" vs "expected", "React" vs "Python"). */
const CRITICAL = new Set(
  ("current expected previous past future fixed variable base total minimum maximum gross net monthly annual " +
    "india indian us usa america united kingdom uk germany ireland netherlands europe eu canada remote onsite office hybrid " +
    "relocate relocation sponsor sponsorship visa citizen not never no without first last highest lowest").split(" "),
);

function vocabulary(profile?: Profile): Set<string> {
  const v = new Set(CRITICAL);
  if (!profile) return v;
  const add = (text: string) => questionTokens(text).forEach((t) => v.add(t));
  Object.keys(profile.experience.skills).forEach(add);
  profile.resume?.skill_groups.forEach((g) => g.items.forEach(add));
  Object.keys(profile.work_authorization.countries).forEach(add);
  for (const l of profile.preferences.locations) {
    if ("cities" in l && l.cities) l.cities.forEach(add);
  }
  return v;
}

export class AnswerMemory {
  private constructor(
    private readonly entries: MemoryEntry[],
    private readonly critical: Set<string> = new Set(CRITICAL),
  ) {}

  /** True when the questions differ only in harmless words (no skill, place, or current/expected-type word). */
  safeToReuse(a: string, b: string): boolean {
    const A = questionTokens(a);
    const B = questionTokens(b);
    for (const t of A) if (!B.has(t) && (this.critical.has(t) || /\d/.test(t))) return false;
    for (const t of B) if (!A.has(t) && (this.critical.has(t) || /\d/.test(t))) return false;
    return true;
  }

  /** Snapshot of every approved answer (aliases + reusable free text for this profile version). */
  static load(repo: GreenhouseRepo, profileVersion: number, profile?: Profile): AnswerMemory {
    const typeOf = repo.db.prepare("SELECT type, label FROM job_questions WHERE fingerprint = ? LIMIT 1");
    const entries: MemoryEntry[] = [];
    const aliases = repo.db
      .prepare("SELECT fingerprint, sample_question, canonical_key, option_rule FROM question_aliases WHERE approved = 1")
      .all() as Array<{ fingerprint: string; sample_question: string; canonical_key: string; option_rule: string | null }>;
    for (const a of aliases) {
      const q = typeOf.get(a.fingerprint) as { type: string; label: string } | undefined;
      entries.push({
        fingerprint: a.fingerprint,
        label: a.sample_question,
        type: q?.type ?? "input_text",
        kind: "alias",
        canonical_key: a.canonical_key,
        option_rule: a.option_rule,
      });
    }
    const gens = repo.db
      .prepare(
        `SELECT fingerprint, answer FROM generated_answers
         WHERE board_token = '' AND job_id = 0 AND approved = 1 AND profile_version = ?`,
      )
      .all(profileVersion) as Array<{ fingerprint: string; answer: string }>;
    for (const g of gens) {
      const q = typeOf.get(g.fingerprint) as { type: string; label: string } | undefined;
      if (!q) continue;
      entries.push({ fingerprint: g.fingerprint, label: q.label, type: q.type, kind: "free_text", answer: g.answer });
    }
    return new AnswerMemory(entries, vocabulary(profile));
  }

  get size(): number {
    return this.entries.length;
  }

  findSimilar(label: string, type: string, opts: { limit?: number; minScore?: number; exclude?: string } = {}): SimilarHit[] {
    const { limit = 3, minScore = 0.5, exclude } = opts;
    return this.entries
      .filter((e) => e.fingerprint !== exclude && sameFamily(e.type, type))
      .map((entry) => ({ entry, score: questionSimilarity(label, entry.label) }))
      .filter((h) => h.score >= minScore)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  /** The concrete answer an entry gives for this job (canonical keys resolve per job). */
  static valueOf(entry: MemoryEntry, profile: Profile, ctx: JobContext): string | null {
    if (entry.kind === "free_text") return entry.answer ?? null;
    if (entry.canonical_key === "direct") return entry.option_rule ?? null;
    return resolveCanonicalKey(entry.canonical_key!, profile, ctx) ?? entry.option_rule ?? null;
  }
}

/** Minimum similarity to reuse an answer without asking (by question type). */
export function autoReuseThreshold(type: string): number {
  if (type === "textarea") return 0.9;
  if (type === "input_text") return 0.85;
  return 0.8; // selects: the answer must also match one of the new options
}
