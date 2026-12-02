import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadProfile } from "../src/config/loader.js";
import { GreenhouseRepo } from "../src/db/queries.js";
import { openDatabase } from "../src/db/schema.js";
import { AnswerMemory, questionSimilarity } from "../src/answers/similar.js";
import { exportLibrary, importLibrary, listLibrary } from "../src/answers/library.js";
import { resolveJobFields } from "../src/answers/resolver.js";
import { loadAnswerBank } from "../src/config/loader.js";

const profile = loadProfile("tests/fixtures/profile.yaml");
const bank = loadAnswerBank("tests/fixtures/answer-bank.yaml");

function setup() {
  const db = openDatabase(":memory:");
  const repo = new GreenhouseRepo(db);
  repo.upsertBoard({ token: "acme", name: "Acme" });
  repo.upsertJob({
    board_token: "acme", job_id: 1, title: "SWE", location: "Pune, India", content: "", content_hash: "h",
    offices_json: "[]", updated_at: "2026-11-28T00:00:00Z", apply_url: "https://example.test",
  });
  const q = (fp: string, field: string, label: string, type: string, options: string[] = []) =>
    repo.db
      .prepare(
        `INSERT INTO job_questions (board_token, job_id, field_name, label, type, required, options_json, fingerprint)
         VALUES ('acme', 1, ?, ?, ?, 1, ?, ?)`,
      )
      .run(field, label, type, JSON.stringify(options.map((o, i) => ({ value: String(i), label: o }))), fp);
  return { db, repo, q };
}

describe("Answer memory (reworded questions)", () => {
  it("scores rewordings high and different meanings low", () => {
    expect(questionSimilarity("How did you hear about this job?", "How did you hear about this opportunity?")).toBe(1);
    expect(questionSimilarity("Current CTC (Fixed)", "Expected CTC (Fixed)")).toBeLessThan(0.8);
    expect(questionSimilarity("Are you based in Bengaluru?", "Are you based in Hyderabad?")).toBeLessThan(0.8);
  });

  it("reuses a saved answer for a reworded question and remembers it", () => {
    const { db, repo, q } = setup();
    q("old", "question_1", "How did you hear about this job?", "multi_value_single_select", ["LinkedIn", "Company Website"]);
    repo.upsertAlias({ fingerprint: "old", sample_question: "How did you hear about this job?", canonical_key: "direct", option_rule: "Company Website", approved: true, source: "agent" });
    q("new", "question_2", "How did you learn about this opportunity?", "multi_value_single_select", ["Company website", "Referral"]);

    const memory = AnswerMemory.load(repo, profile.version, profile);
    const questions = repo.getJobQuestions("acme", 1).filter((x) => x.fingerprint === "new");
    const job = { board_token: "acme", job_id: 1, title: "SWE", location: "Pune, India", company_name: "Acme" } as never;
    const { resolved, missing } = resolveJobFields(repo, job, questions, profile, bank, memory);
    expect(missing).toEqual([]);
    expect(resolved[0].value).toBe("Company website");
    expect(resolved[0].source).toBe("similar:old");
    expect(repo.getAlias("new")?.option_rule).toBe("Company website");
    db.close();
  });

  it("never auto-reuses when a skill or current/expected word differs", () => {
    const { db, repo } = setup();
    const memory = AnswerMemory.load(repo, profile.version, profile);
    expect(memory.safeToReuse(
      "How many years of professional hands-on experience do you have with React?",
      "How many years of professional hands-on experience do you have with Python?",
    )).toBe(false);
    expect(memory.safeToReuse("What is your current CTC?", "What is your expected CTC?")).toBe(false);
    expect(memory.safeToReuse("How did you hear about this job?", "How did you learn about this opportunity?")).toBe(true);
    db.close();
  });

  it("exports the library, applies edits, and un-skips questions on import", () => {
    const { db, repo, q } = setup();
    q("a1", "question_1", "Notice period?", "input_text");
    repo.upsertAlias({ fingerprint: "a1", sample_question: "Notice period?", canonical_key: "direct", option_rule: "30 days", approved: true, source: "agent" });
    q("s1", "question_2", "Do you speak French?", "multi_value_single_select", ["Yes", "No"]);
    repo.markUnanswerable("s1", profile.version, "Do you speak French?");

    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gh-lib-")), "lib.yaml");
    expect(exportLibrary(repo, profile, file)).toBe(2);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("answer: 30 days", "answer: 60 days").replace(/(Do you speak French\?\n\s+kind: skipped\n\s+answer: )""/, '$1"No"'));
    const res = importLibrary(repo, profile, file);
    expect(res.errors).toEqual([]);
    expect(res.updated).toBe(2);
    const lib = listLibrary(repo, profile);
    expect(lib.find((e) => e.id === "a1")?.answer).toBe("60 days");
    expect(lib.find((e) => e.id === "s1")).toMatchObject({ kind: "choice", answer: "No" });
    db.close();
  });
});
