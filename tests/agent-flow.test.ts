import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadAnswerBank, loadProfile, loadSettings } from "../src/config/loader.js";
import { GreenhouseRepo } from "../src/db/queries.js";
import { openDatabase } from "../src/db/schema.js";
import { GreenhouseApiClient } from "../src/discovery/greenhouse-api.js";
import { matchRule } from "../src/answers/rules.js";
import { matchAnswerBank } from "../src/answers/resolver.js";
import { valuesMatch } from "../src/browser/common.js";
import { computeNext } from "../src/agent/flow.js";
import { importAnswers } from "../src/answers/agent-questions.js";
import { importTriageResults } from "../src/matching/triage.js";
import { getApprovedCoverParagraph, importCoverParagraphs } from "../src/answers/cover-paragraph.js";

function baseQuestions(extra: unknown[]) {
  return {
    id: 0,
    title: "",
    updated_at: "2026-11-28T00:00:00Z",
    location: { name: "" },
    content: "",
    questions: [
      { label: "First Name", required: true, fields: [{ name: "first_name", type: "input_text", values: [] }] },
      { label: "Last Name", required: true, fields: [{ name: "last_name", type: "input_text", values: [] }] },
      { label: "Email", required: true, fields: [{ name: "email", type: "input_text", values: [] }] },
      { label: "Resume/CV", required: true, fields: [{ name: "resume", type: "input_file", values: [] }] },
      ...extra,
    ],
    location_questions: [],
    compliance: [],
  };
}

describe("Bug regressions", () => {
  const profile = loadProfile("tests/fixtures/profile.yaml");

  it("does not read 'us' (pronoun) as the United States in sponsorship questions", () => {
    const ctx = { boardToken: "acme", jobTitle: "SWE", jobLocation: "Remote - India" };
    const r = matchRule(
      "Will you now or in the future require visa sponsorship to work for us?",
      "questions",
      profile,
      ctx,
    );
    expect(r?.canonicalKey).toBe("sponsorship.IN");
    expect(r?.value).toBe("No");

    const us = matchRule("Will you require sponsorship to work in the US?", "questions", profile, ctx);
    expect(us?.canonicalKey).toBe("sponsorship.US");
    expect(us?.value).toBe("Yes");
  });

  it("answers current pay with current CTC, never the expected figure, and respects the asked currency", () => {
    const p = loadProfile("tests/fixtures/profile.yaml");
    p.compensation.current_INR = 1250000;
    p.compensation.currencies.INR = { expected: 2500000, max: 3000000, period: "year" };
    delete p.compensation.currencies.USD; // a USD question must not get an INR answer
    const ctx = { boardToken: "acme", jobTitle: "SWE", jobLocation: "Bengaluru, India" };
    expect(matchRule("Current Salary (Fixed + Variable/Bonus)", "questions", p, ctx)?.value).toBe("12.5 LPA");
    expect(matchRule("Current CTC (In Lakhs - INR)", "questions", p, ctx)?.value).toBe("12.5");
    expect(matchRule("Expected CTC (In Lakhs - INR)", "questions", p, ctx)?.value).toBe("25-30");
    expect(matchRule("What is your desired salary expectation?", "questions", p, ctx)?.value).toBe("25-30 LPA");
    expect(matchRule("What is your minimum required base salary in USD?", "questions", p, ctx)).toBeNull();
  });

  it("matches answer-bank patterns on word boundaries only", () => {
    const bank = loadAnswerBank("tests/fixtures/answer-bank.yaml");
    expect(matchAnswerBank("How do you leverage code reviews?", "Acme", bank)).toBeNull();
    expect(matchAnswerBank("Describe your RAG experience", "Acme", bank)?.key).toBe(
      "rag_agentic_experience",
    );
    expect(matchAnswerBank("Why do you want to work at Acme?", "Acme Corp", bank)?.answer).toContain(
      "Acme Corp",
    );
  });

  it("tolerates harmless read-back differences but not real ones", () => {
    const f = { field_name: "location", label: "Location", type: "input_text", required: true, section: "questions", value: "", source: "" };
    expect(valuesMatch("Bengaluru, India", "Bengaluru, Karnataka, India", f)).toBe(true);
    expect(valuesMatch("+91 9876543210", "+91 98765 43210", { ...f, field_name: "phone" })).toBe(true);
    expect(valuesMatch("No", "Yes", { ...f, field_name: "q1", type: "multi_value_single_select" })).toBe(false);
  });
});

describe("Agent flow (start → next → import → approve → apply)", () => {
  it("blocks a run while the profile is still placeholder data", async () => {
    const { checkSetup } = await import("../src/agent/flow.js");
    expect(checkSetup(loadProfile("tests/fixtures/profile.yaml")).join(" ")).toMatch(/placeholder/);
  });

  it("drives a run through triage, questions, approval and apply steps", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gh-flow-"));
    const profile = loadProfile("tests/fixtures/profile.yaml");
    const answerBank = loadAnswerBank("tests/fixtures/answer-bank.yaml");
    const settings = loadSettings("settings.yaml");
    settings.work_dir = path.join(tmp, "work");
    settings.review_dir = path.join(tmp, "review");
    settings.seed_boards_file = path.join(tmp, "none.txt");
    const resume = path.join(tmp, "resume.pdf");
    fs.writeFileSync(resume, "%PDF-1.4");
    profile.personal.email = "candidate@test.dev";
    for (const k of Object.keys(profile.documents.resumes)) profile.documents.resumes[k] = resume;

    const db = openDatabase(":memory:");
    const repo = new GreenhouseRepo(db);

    const jobs = [
      { id: 1, title: "Senior Full Stack Engineer", location: { name: "Remote - India" }, content: "<p>React Node</p>", updated_at: "2026-11-28T00:00:00Z", offices: [] },
      { id: 2, title: "Backend Engineer", location: { name: "Bengaluru, India" }, content: "<p>Node Postgres</p>", updated_at: "2026-11-28T00:00:00Z", offices: [] },
      { id: 3, title: "Sales Manager", location: { name: "Bengaluru, India" }, content: "<p>Sales</p>", updated_at: "2026-11-28T00:00:00Z", offices: [] },
    ];
    const hearAbout = {
      label: "How did you hear about this job?",
      required: true,
      fields: [{ name: "question_9", type: "multi_value_single_select", values: [
        { value: "a", label: "LinkedIn" }, { value: "b", label: "Referral" },
      ] }],
    };
    const mentoring = {
      label: "Describe a time you mentored a junior engineer.",
      required: true,
      fields: [{ name: "question_10", type: "textarea", values: [] }],
    };
    const clearance = {
      label: "Do you hold an active government clearance?",
      required: true,
      fields: [{ name: "question_11", type: "input_text", values: [] }],
    };

    const fakeApi = {
      fetchBoardMeta: async () => ({ exists: true, name: "Acme Corp" }),
      fetchBoardJobs: async () => jobs,
      fetchJobQuestions: async (_t: string, id: number) =>
        id === 1 ? baseQuestions([hearAbout, mentoring]) : baseQuestions([hearAbout, clearance]),
    } as unknown as GreenhouseApiClient;

    repo.upsertBoard({ token: "acme", name: "Acme Corp" });
    const deps = { repo, api: fakeApi, profile, answerBank, settings };

    repo.startSession(2, false);

    // 1. Ingest + filter happen inside next; Sales Manager is filtered out, 2 jobs need triage.
    let next = await computeNext(deps);
    expect(next.step).toBe("triage");
    if (next.step !== "triage") throw new Error();
    expect(next.jobs).toBe(2);
    const triageIn = JSON.parse(fs.readFileSync(next.input_file, "utf8"));
    expect(triageIn.jobs[0].company).toBe("Acme Corp");

    importTriageResults(repo, profile, settings, {
      results: triageIn.jobs.map((j: { key: string }) => ({
        key: j.key, score: 85, remote_scope: "IN", sponsorship: "unspecified", resume_variant: "fullstack", reason: "fit",
      })),
    }, "agent");

    // 2. Both jobs blocked on questions → one deduplicated batch.
    next = await computeNext(deps);
    expect(next.step).toBe("answer_questions");
    if (next.step !== "answer_questions") throw new Error();
    const qIn = JSON.parse(fs.readFileSync(next.input_file, "utf8"));
    const byLabel = Object.fromEntries(
      qIn.questions.map((q: { question: string; fingerprint: string; blocks_jobs: number }) => [q.question, q]),
    );
    expect(byLabel["How did you hear about this job?"].blocks_jobs).toBe(2);
    expect(qIn.canonical_keys).toContain("sponsorship.job_country");

    const imp = importAnswers(repo, profile, settings, {
      answers: [
        { fingerprint: byLabel["How did you hear about this job?"].fingerprint, value: "LinkedIn" },
        { fingerprint: byLabel["Describe a time you mentored a junior engineer."].fingerprint, reusable: true, answer: "At {{company}} I would ..." },
        { fingerprint: byLabel["Do you hold an active government clearance?"].fingerprint, unknown: true },
      ],
    }, "agent");
    expect(imp.errors).toEqual([]);
    expect(imp.freeTextPendingApproval).toBe(1);

    // 3. Free text waits for the user's bulk approval.
    next = await computeNext(deps);
    expect(next.step).toBe("approve_answers");
    if (next.step !== "approve_answers") throw new Error();
    expect(next.items).toHaveLength(1);
    repo.setGeneratedApproval("all", profile.version);

    // 4. Job 1 is ready (job 2 is unanswerable) → apply 1.
    next = await computeNext(deps);
    expect(next.step).toBe("apply");
    if (next.step !== "apply") throw new Error();
    expect(next.limit).toBe(1);
    const app = repo.getApplication("acme", 1)!;
    const answers = JSON.parse(app.answers_json!);
    expect(answers.find((a: { field_name: string }) => a.field_name === "question_10").value).toContain("Acme Corp");
    expect(repo.getApplication("acme", 2)?.status).toBe("skipped:unanswerable");

    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("asks for a job-specific cover paragraph before applying, then approval", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gh-cover-"));
    const profile = loadProfile("tests/fixtures/profile.yaml");
    const answerBank = loadAnswerBank("tests/fixtures/answer-bank.yaml");
    const settings = loadSettings("settings.yaml");
    settings.work_dir = path.join(tmp, "work");
    settings.seed_boards_file = path.join(tmp, "none.txt");
    settings.apply.auto_approve_free_text = false;
    const resume = path.join(tmp, "resume.pdf");
    fs.writeFileSync(resume, "%PDF-1.4");
    profile.personal.email = "candidate@test.dev";
    for (const k of Object.keys(profile.documents.resumes)) profile.documents.resumes[k] = resume;

    const db = openDatabase(":memory:");
    const repo = new GreenhouseRepo(db);
    const coverField = { label: "Cover Letter", required: false, fields: [{ name: "cover_letter", type: "input_file", values: [] }] };
    const fakeApi = {
      fetchBoardMeta: async () => ({ exists: true, name: "Acme Corp" }),
      fetchBoardJobs: async () => [
        { id: 7, title: "Senior Full Stack Engineer", location: { name: "Remote - India" }, content: "<p>Requirements: React, agent tooling</p>", updated_at: "2026-11-28T00:00:00Z", offices: [] },
      ],
      fetchJobQuestions: async () => baseQuestions([coverField]),
    } as unknown as GreenhouseApiClient;
    repo.upsertBoard({ token: "acme", name: "Acme Corp" });
    const deps = { repo, api: fakeApi, profile, answerBank, settings };
    repo.startSession(1, false);

    let next = await computeNext(deps);
    expect(next.step).toBe("triage");
    importTriageResults(repo, profile, settings, {
      results: [{ key: "acme:7", score: 90, remote_scope: "IN", sponsorship: "unspecified", resume_variant: "fullstack", reason: "fit" }],
    }, "agent");

    next = await computeNext(deps);
    expect(next.step).toBe("tailor_applications");
    if (next.step !== "tailor_applications") throw new Error();
    const coverIn = JSON.parse(fs.readFileSync(next.input_file, "utf8"));
    expect(coverIn.jobs).toHaveLength(1);
    expect(coverIn.jobs[0].description).toContain("agent tooling");

    const tooLong = await importCoverParagraphs(repo, profile, settings, {
      paragraphs: [{ key: "acme:7", paragraph: "word ".repeat(120) }], resumes: [],
    }, "agent");
    expect(tooLong.errors[0]).toMatch(/Shorten/);

    const imp = await importCoverParagraphs(repo, profile, settings, {
      paragraphs: [{ key: "acme:7", paragraph: "Your team builds agent tooling, which is what I build today." }], resumes: [],
    }, "agent");
    expect(imp).toMatchObject({ saved: 1, pendingApproval: 1, resumesBuilt: 0, errors: [] });
    expect(getApprovedCoverParagraph(repo, profile.version, "acme", 7)).toBe("");

    next = await computeNext(deps);
    expect(next.step).toBe("approve_answers");
    if (next.step !== "approve_answers") throw new Error();
    expect(next.items[0].question).toMatch(/Cover letter/);
    repo.setGeneratedApproval("all", profile.version);

    next = await computeNext(deps);
    expect(next.step).toBe("apply");
    expect(getApprovedCoverParagraph(repo, profile.version, "acme", 7)).toContain("agent tooling");

    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("enforces the per-company cap at claim time", () => {
    const profile = loadProfile("tests/fixtures/profile.yaml");
    const db = openDatabase(":memory:");
    const repo = new GreenhouseRepo(db);
    repo.upsertBoard({ token: "acme", name: "Acme" });
    for (let id = 1; id <= 5; id++) {
      repo.upsertJob({
        board_token: "acme", job_id: id, title: "SWE", location: "India", content: "", content_hash: `h${id}`,
        offices_json: "[]", updated_at: "x", apply_url: "u",
      });
      repo.upsertApplication({ board_token: "acme", job_id: id, status: "ready", answers_json: "[]" });
    }
    const cap = profile.preferences.max_apps_per_company_per_30d;
    expect(repo.countClaimableReady(cap)).toBe(cap);
    let claimed = 0;
    while (repo.claimNextReadyApplication({ companyCap: cap })) claimed++;
    expect(claimed).toBe(cap);
    db.close();
  });
});
