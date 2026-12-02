import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Browser, BrowserContext, chromium } from "playwright";
import { computeNext } from "../src/agent/flow.js";
import { computeQuestionFingerprint } from "../src/answers/fingerprint.js";
import { matchRule } from "../src/answers/rules.js";
import { companyDisplayName } from "../src/answers/resolver.js";
import { executeApplicationOnPage } from "../src/apply/runner.js";
import { provideChatAnswer, readStatus, writeStatus } from "../src/apply/status.js";
import { readRecommendedJobs, storeNaukriListings } from "../src/browser/naukri/session.js";
import { loadAnswerBank, loadProfile, loadSettings } from "../src/config/loader.js";
import { ClaimedApplication, GreenhouseRepo } from "../src/db/queries.js";
import { openDatabase } from "../src/db/schema.js";
import { GreenhouseApiClient } from "../src/discovery/greenhouse-api.js";
import { ingestBoards } from "../src/discovery/ingest.js";
import {
  extractNaukriJobId,
  isNaukriToken,
  markNaukriRecommended,
  markNaukriSyncAttempt,
  NAUKRI_CHAT_PREFIX,
  NAUKRI_EXTERNAL_FILE,
  NAUKRI_PLACEHOLDER_FIELD,
  naukriJobId,
  naukriListingToJob,
  naukriLocation,
  naukriSearchUrl,
  naukriSite,
  naukriToken,
  parseNaukriSearchJson,
} from "../src/discovery/naukri.js";

const SEARCH_JSON = {
  noOfJobs: 2,
  jobDetails: [
    {
      title: "Senior Software Engineer",
      jobId: "061124500123",
      companyName: "Acme Cloud Pvt. Ltd.",
      jdURL: "/job-listings-senior-software-engineer-acme-cloud-bengaluru-5-to-8-years-061124500123",
      tagsAndSkills: "TypeScript,Node.js,AWS",
      placeholders: [
        { type: "experience", label: "5-8 Yrs" },
        { type: "salary", label: "Not disclosed" },
        { type: "location", label: "Hybrid - Bengaluru, Pune" },
      ],
      jobDescription: "<p>Build <b>distributed</b> systems.</p>",
      createdDate: Date.UTC(2026, 10, 25),
    },
    { title: "No company", jobId: "1" }, // incomplete → ignored
  ],
};

describe("Naukri job source", () => {
  it("builds tokens, ids, locations and search URLs", () => {
    expect(naukriToken("Acme Cloud Pvt. Ltd.")).toBe("naukri.acme-cloud-pvt-ltd");
    expect(isNaukriToken("naukri.acme")).toBe(true);
    expect(isNaukriToken("ashby.acme")).toBe(false);
    expect(naukriSite("naukri.acme-cloud")).toBe("acme-cloud");
    expect(naukriJobId("061124500123")).toBe(61124500123);
    expect(Number.isSafeInteger(naukriJobId("not-a-number"))).toBe(true);
    expect(extractNaukriJobId("https://www.naukri.com/job-listings-sde-acme-bengaluru-3-to-5-years-061124500123?src=x")).toBe("061124500123");
    expect(naukriLocation("Hybrid - Bengaluru, Pune")).toBe("Bengaluru / Pune (Hybrid)");
    expect(naukriLocation("Remote")).toBe("Remote - India");
    expect(naukriLocation("Hyderabad")).toBe("Hyderabad");
    expect(naukriSearchUrl({ keyword: "Software Engineer", location: "Bengaluru", experience: 5, jobAgeDays: 7, page: 2 })).toBe(
      "https://www.naukri.com/software-engineer-jobs-in-bengaluru-2?k=Software+Engineer&l=Bengaluru&experience=5&jobAge=7",
    );
    expect(companyDisplayName({ board_token: "naukri.acme-cloud", company_name: null })).toBe("Acme Cloud");
  });

  it("parses the search JSON and maps it to the shared job shape", () => {
    const listings = parseNaukriSearchJson(SEARCH_JSON);
    expect(listings).toHaveLength(1);
    expect(listings[0].url).toMatch(/^https:\/\/www\.naukri\.com\/job-listings-/);
    const job = naukriListingToJob(listings[0]);
    expect(job.id).toBe(61124500123);
    expect(job.location.name).toBe("Bengaluru / Pune (Hybrid)");
    expect(job.content).toContain("Skills: TypeScript,Node.js,AWS");
    expect(job.updated_at).toBe("2026-11-25T00:00:00.000Z");
    expect(parseNaukriSearchJson(null)).toEqual([]);
  });

  it("stores listings per company, is skipped by HTTP ingest, and resolves to ready with no known questions", async () => {
    const repo = new GreenhouseRepo(openDatabase(":memory:"));
    const { changed, companies } = storeNaukriListings(repo, parseNaukriSearchJson(SEARCH_JSON));
    expect(changed).toBe(1);
    expect([...companies]).toEqual(["naukri.acme-cloud-pvt-ltd"]);
    const job = repo.getJob("naukri.acme-cloud-pvt-ltd", 61124500123);
    expect(job?.company_name).toBe("Acme Cloud Pvt. Ltd.");
    expect(job?.content).toContain("Build distributed systems.");

    const api = new GreenhouseApiClient();
    const ingest = await ingestBoards(repo, api, {});
    expect(ingest.boardsChecked).toBe(0); // never closes Naukri jobs via the HTTP path
    expect(repo.getJob("naukri.acme-cloud-pvt-ltd", 61124500123)?.closed).toBe(0);

    const detail = await api.fetchJobQuestions("naukri.acme-cloud-pvt-ltd", 61124500123, job?.apply_url);
    expect(detail?.questions[0].fields[0]).toMatchObject({ name: NAUKRI_PLACEHOLDER_FIELD, type: "input_hidden" });
  });

  it("asks the agent to run `naukri sync` only when enabled and stale", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gh-naukri-flow-"));
    const profile = loadProfile("tests/fixtures/profile.yaml");
    const resume = path.join(tmp, "resume.pdf");
    fs.writeFileSync(resume, "%PDF-1.4");
    profile.documents.resumes = { fullstack: resume };
    profile.personal.email = "dev.candidate@mailbox.test"; // not the example placeholder
    const settings = loadSettings("settings.yaml");
    settings.work_dir = tmp;
    const repo = new GreenhouseRepo(openDatabase(":memory:"));
    const fakeApi = {
      fetchBoardMeta: async () => ({ exists: false, name: null }),
      fetchBoardJobs: async () => [],
      fetchJobQuestions: async () => null,
    } as unknown as GreenhouseApiClient;
    const deps = { repo, api: fakeApi, profile, answerBank: loadAnswerBank("tests/fixtures/answer-bank.yaml"), settings };
    repo.startSession(1, true);

    settings.naukri.enabled = false;
    expect((await computeNext(deps)).step).not.toBe("naukri_sync");

    settings.naukri.enabled = true;
    const next = await computeNext(deps);
    expect(next.step).toBe("naukri_sync");
    if (next.step === "naukri_sync") expect(next.run).toContain("naukri sync");

    markNaukriSyncAttempt(repo);
    expect((await computeNext(deps)).step).not.toBe("naukri_sync");

    // A running apply waiting on a chatbot question → the agent is asked to answer it now.
    repo.startSession(1, false);
    writeStatus(tmp, {
      state: "awaiting_chat_answer",
      pid: process.pid,
      current: { job_key: "naukri.acme:1", company: "Acme Cloud", title: "SWE" },
      question: { fingerprint: "abc123", question: "Willing to relocate to Pune?", type: "multi_value_single_select", options: ["Yes", "No"] },
    });
    const ask = await computeNext(deps);
    expect(ask.step).toBe("chat_question");
    if (ask.step === "chat_question") {
      expect(ask.options).toEqual(["Yes", "No"]);
      expect(ask.answer).toContain("chat-answer --fp abc123");
      expect(ask.candidate).toContain("CANDIDATE");
    }
    writeStatus(tmp, { state: "idle" });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("never lets a second tab or a blocked batch claim Naukri jobs", () => {
    const repo = new GreenhouseRepo(openDatabase(":memory:"));
    storeNaukriListings(repo, parseNaukriSearchJson(SEARCH_JSON));
    repo.upsertApplication({ board_token: "naukri.acme-cloud-pvt-ltd", job_id: 61124500123, status: "ready" });
    expect(repo.claimNextReadyApplication({ excludeBoardPrefix: "naukri." })).toBeUndefined();
    expect(repo.claimNextReadyApplication({})?.board_token).toBe("naukri.acme-cloud-pvt-ltd");
  });
});

describe("Naukri-only runs put recommended jobs first", () => {
  function seed() {
    const repo = new GreenhouseRepo(openDatabase(":memory:"));
    const add = (token: string, id: number, title: string, score?: number) => {
      repo.upsertBoard({ token, name: token, enabled: true });
      repo.upsertJob({ board_token: token, job_id: id, title, location: "Pune", content: "x", content_hash: `h${id}`, offices_json: "[]", updated_at: "2026-12-01", apply_url: `https://example.test/${id}` });
      repo.recordFilterResult({ board_token: token, job_id: id, content_hash: `h${id}`, filter_result: "pass", filter_reason: null });
      if (score !== undefined) {
        repo.recordTriage({ board_token: token, job_id: id, triage_score: score, remote_scope: "IN", sponsorship: "unspecified", resume_variant: "fullstack", reason: "r", model: "test" });
        repo.upsertApplication({ board_token: token, job_id: id, status: "ready" });
      }
    };
    return { repo, add };
  }

  it("triages and claims recommended Naukri jobs before higher-scored search jobs, and nothing outside Naukri", () => {
    const { repo, add } = seed();
    add("acme", 1, "Greenhouse job", 99); // Greenhouse: never in a Naukri-only run
    add("naukri.search-co", 2, "Search job", 90);
    add("naukri.reco-co", 3, "Recommended job", 75);
    add("naukri.search-co", 4, "Untriaged search job");
    add("naukri.reco-co", 5, "Untriaged recommended job");
    markNaukriRecommended(repo, [{ board_token: "naukri.reco-co", job_id: 3 }, { board_token: "naukri.reco-co", job_id: 5 }]);

    expect(repo.getJobsNeedingTriage(10, "naukri").map((j) => j.job_id)).toEqual([5, 4]);
    expect(repo.countClaimableReady(5, undefined, "naukri")).toBe(2);
    expect(repo.claimNextReadyApplication({ platform: "naukri" })?.job_id).toBe(3);
    expect(repo.claimNextReadyApplication({ platform: "naukri" })?.job_id).toBe(2);
    expect(repo.claimNextReadyApplication({ platform: "naukri" })).toBeUndefined();
    // A plain run keeps best-score-first across all sources.
    expect(repo.claimNextReadyApplication({})?.board_token).toBe("acme");
  });

  it("a Naukri platform run applies with --platform naukri and never asks for Greenhouse boards", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gh-naukri-only-"));
    const profile = loadProfile("tests/fixtures/profile.yaml");
    const resume = path.join(tmp, "resume.pdf");
    fs.writeFileSync(resume, "%PDF-1.4");
    profile.documents.resumes = { fullstack: resume };
    profile.personal.email = "dev.candidate@mailbox.test";
    const settings = loadSettings("settings.yaml");
    settings.work_dir = tmp;
    settings.naukri.enabled = false;
    const { repo, add } = seed();
    add("naukri.reco-co", 3, "Recommended job", 80);
    const fakeApi = {
      fetchBoardMeta: async () => ({ exists: false, name: null }),
      fetchBoardJobs: async () => [],
      fetchJobQuestions: async (_t: string, id: number) => ({ ...(await new GreenhouseApiClient().fetchJobQuestions("naukri.x", id)) }),
    } as unknown as GreenhouseApiClient;
    const deps = { repo, api: fakeApi, profile, answerBank: loadAnswerBank("tests/fixtures/answer-bank.yaml"), settings };
    repo.startSession(2, false, { platform: "naukri" });
    const next = await computeNext({ ...deps, platform: "naukri" });
    expect(next.step).toBe("apply");
    if (next.step === "apply") expect(next.run).toContain("--platform naukri");

    // Out of Naukri jobs: the run ends; it does not go looking for Greenhouse/Ashby boards.
    repo.upsertApplication({ board_token: "naukri.reco-co", job_id: 3, status: "submitted", submitted_at: new Date().toISOString() });
    repo.startSession(5, false, { platform: "naukri" });
    const out = await computeNext({ ...deps, platform: "naukri" });
    expect(out.step).toBe("done");
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});

describe("Answer rules seen in Naukri chatbots", () => {
  it("never answers years in a skill the profile lacks with the total years (regression: MongoDB → 5.3)", () => {
    const profile = loadProfile("tests/fixtures/profile.yaml");
    const ctx = { boardToken: "naukri.acme", jobTitle: "SWE", jobLocation: "Pune" };
    const total = String(profile.experience.total_years);
    expect(matchRule("How many years of experience do you have in MongoDB?", "questions", profile, ctx)).toBeNull();
    expect(matchRule("Years of experience using Kafka", "questions", profile, ctx)).toBeNull();
    // Regression (CRISIL): a role or "this role" is not the total either.
    expect(matchRule("How many years of experience do you have as Machine Learning Engineer ?", "questions", profile, ctx)).toBeNull();
    expect(matchRule("How many years of experience do you have for this role?", "questions", profile, ctx)).toBeNull();
    expect(matchRule("How many years of professional experience do you have?", "questions", profile, ctx)?.value).toBe(total);
    expect(matchRule("How many years of experience do you have?", "questions", profile, ctx)?.value).toBe(total);
    expect(matchRule("Total years of experience in software development", "questions", profile, ctx)?.value).toBe(total);
    expect(matchRule("Years of experience in the IT industry", "questions", profile, ctx)?.value).toBe(total);
  });
});

describe("Skill yes/no rule", () => {
  it("answers Yes only to plain 'have you used X' questions (regression: Knowledge Foundry LLM-evaluation / AWS Bedrock)", () => {
    const profile = loadProfile("tests/fixtures/profile.yaml");
    profile.experience.skills = { ...profile.experience.skills, llm: 2, aws: 3, react: 4 };
    const ctx = { boardToken: "naukri.acme", jobTitle: "AI Engineer", jobLocation: "Pune" };
    const ask = (q: string) => matchRule(q, "questions", profile, ctx)?.value ?? null;
    // Narrower than "has the skill": left to the agent/user.
    expect(ask("Have you implemented LLM evaluation, hallucination reduction and quality testing frameworks?")).toBeNull();
    expect(ask("Have you deployed GenAI applications on AWS or AWS Bedrock?")).toBeNull();
    // Plain questions about a listed skill: still answered.
    expect(ask("Have you worked with React?")).toBe("Yes");
    expect(ask("Have you worked with React.js?")).toBe("Yes");
    expect(ask("Do you have AWS experience?")).toBe("Yes");
    expect(ask("Do you have hands-on experience in AWS?")).toBe("Yes");
    // A different skill that contains a listed one: not answered by the rule.
    expect(ask("Have you worked with React Native?")).toBeNull();
  });
});

describe("Naukri in-page scripts under the CLI's compiler (tsx)", () => {
  it("run in the browser without tsx's __name helper (regression: 'ReferenceError: __name is not defined')", () => {
    // vitest compiles without keeping function names, so only a real tsx run catches this.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-naukri-tsx-"));
    const script = path.join(dir, "probe.mts");
    const src = (f: string) => JSON.stringify(path.resolve(f));
    fs.writeFileSync(
      script,
      `import fs from "node:fs";
import { chromium } from ${src("node_modules/playwright/index.mjs")};
import { jobPageState, readChatQuestion } from ${src("src/browser/naukri/applier.ts")};
import { readSearchCards } from ${src("src/browser/naukri/session.ts")};
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
await page.setContent(fs.readFileSync(${src("tests/fixtures/naukri-job.html")}, "utf8"));
const state = await jobPageState(page);
await page.click("#apply-button");
const duringGreeting = await readChatQuestion(page);
await page.waitForTimeout(3000);
const question = await readChatQuestion(page);
await page.setContent('<div data-job-id="123456"><a class="title" href="https://www.naukri.com/job-listings-x-123456">SDE</a><a class="comp-name">Acme Cloud</a></div>');
const cards = await readSearchCards(page);
await browser.close();
console.log(JSON.stringify({ state, duringGreeting: duringGreeting?.label, question: question?.label, cards: cards.map((c) => c.company) }));
`,
      "utf8",
    );
    try {
      const out = execFileSync(path.resolve("node_modules/.bin/tsx"), [script], { encoding: "utf8", timeout: 60_000 });
      expect(JSON.parse(out.trim().split("\n").pop()!)).toEqual({
        state: "apply",
        duringGreeting: "", // the greeting and the typing bubble are not questions
        question: "Have you worked with event-driven systems?",
        cards: ["Acme Cloud"],
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});

describe("Naukri recommended jobs page on a local fixture", () => {
  it("clicks Handpicked, Profile, Preferences and You might like and collects each tab's jobs once", async () => {
    const job = (id: string, title: string, company: string) => ({
      jobId: id, title, companyName: company, jdURL: `/job-listings-${id}`,
      placeholders: [{ type: "location", label: "Pune" }, { type: "experience", label: "3-6 Yrs" }],
    });
    const byTab: Record<string, unknown[]> = {
      apply: [job("100000001", "Backend Engineer", "Applies Co")],
      RecoCID_recommended: [job("100000002", "Full Stack Engineer", "Hand Co"), job("100000003", "React Developer", "Shared Co")],
      profile: [job("100000003", "React Developer", "Shared Co")], // same job on two tabs → kept once
      preference: [job("100000004", "Python Developer", "Pref Co")],
      similar_jobs: [job("100000005", "AI Engineer", "Like Co")],
    };
    const tabsCalled: string[] = [];
    const html = fs.readFileSync("tests/fixtures/naukri-recommended.html", "utf8");
    const server = http.createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://x");
      if (u.pathname === "/jobapi/v2/search/recom-jobs") {
        const tab = u.searchParams.get("tab") ?? "";
        tabsCalled.push(tab);
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ noOfJobs: 1, jobDetails: byTab[tab] ?? [] }));
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const listings = await readRecommendedJobs(page, `${base}/mnjuser/recommendedjobs`, 0);
      expect(tabsCalled).toEqual(expect.arrayContaining(["RecoCID_recommended", "profile", "preference", "similar_jobs"]));
      expect(listings.map((l) => l.jobId).sort()).toEqual(["100000001", "100000002", "100000003", "100000004", "100000005"]);
      expect(listings.find((l) => l.jobId === "100000005")).toMatchObject({ title: "AI Engineer", company: "Like Co", location: "Pune" });
    } finally {
      await browser.close();
      server.close();
    }
  }, 60_000);
});

describe("Naukri applier on a local fixture", () => {
  let server: http.Server;
  let baseUrl: string;
  let browser: Browser;
  let context: BrowserContext;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-naukri-"));
    const html = fs.readFileSync("tests/fixtures/naukri-job.html", "utf8");
    server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext();
    // "Apply on company site" opens an employer page: serve it locally instead of the internet.
    await context.route("https://job-boards.greenhouse.io/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<h1>Acme Cloud careers</h1>" }));
  });

  afterAll(async () => {
    await browser?.close();
    server?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function setup(query: string) {
    const profile = loadProfile("examples/profile.example.yaml");
    const resume = path.join(tmpDir, "resume.pdf");
    fs.writeFileSync(resume, "%PDF-1.4");
    profile.documents.resumes = { fullstack: resume };
    const settings = loadSettings("settings.yaml");
    settings.artifacts_dir = tmpDir;
    settings.work_dir = tmpDir;
    settings.answer_bank_path = "tests/fixtures/answer-bank.yaml";
    settings.naukri.min_delay_ms = 0;
    settings.naukri.max_delay_ms = 0;
    settings.naukri.answer_wait_ms = 1500; // tests that answer live raise this
    const repo = new GreenhouseRepo(openDatabase(":memory:"));
    const token = "naukri.acme-cloud";
    const url = `${baseUrl}/job-listings-software-engineer-acme-cloud-4000001?${query}`;
    repo.upsertBoard({ token, name: "Acme Cloud", enabled: true, source: "naukri" });
    repo.upsertJob({
      board_token: token, job_id: 4000001, title: "Software Engineer", location: "Bengaluru", content: "Build things",
      content_hash: "h", offices_json: "[]", updated_at: "2026-11-25", apply_url: url,
    });
    repo.upsertApplication({ board_token: token, job_id: 4000001, status: "in_progress", answers_json: "[]" });
    const app = {
      board_token: token, job_id: 4000001, company_name: "Acme Cloud", title: "Software Engineer", apply_url: url,
      resume_variant: "fullstack", answers_json: "[]", status: "in_progress", attempts: 1,
    } as unknown as ClaimedApplication;
    return { profile, settings, repo, app };
  }

  function fp(label: string, type: string, options: string[]) {
    return computeQuestionFingerprint({ label, type, options: options.map((o) => ({ label: o })), companyName: "Acme Cloud" });
  }

  it("dry run stops at the Apply button; a real run answers the chatbot from saved answers and confirms", async () => {
    const { profile, settings, repo, app } = setup("state=apply");
    repo.upsertAlias({
      fingerprint: fp("Have you worked with event-driven systems?", "multi_value_single_select", ["Yes", "No"]),
      sample_question: "Have you worked with event-driven systems?",
      canonical_key: "direct",
      option_rule: "Yes",
      approved: true,
      source: "test",
    });
    repo.upsertGeneratedAnswer({
      fingerprint: fp("Describe your largest TypeScript project in one line.", "input_text", []),
      profile_version: profile.version,
      answer: "A multi-tenant billing service in TypeScript",
      approved: true,
      source: "test",
    });
    const page = await context.newPage();

    const dry = await executeApplicationOnPage(page, app, profile, settings, repo, { submit: false });
    expect(dry.status).toBe("dry_run_ok");
    expect(await page.evaluate(() => (window as unknown as { __applied: boolean }).__applied)).toBe(false);

    const real = await executeApplicationOnPage(page, app, profile, settings, repo, { submit: true });
    expect(real.error).toBeUndefined();
    expect(real.status).toBe("submitted");
    // Confirmed by the job page showing "Applied" after the chatbot's closing message.
    expect(repo.getApplication(app.board_token, app.job_id)?.confirmation).toMatch(/shows Applied/);
    expect(await page.evaluate(() => (window as unknown as { __applied: boolean }).__applied)).toBe(true);
    const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, "naukri.acme-cloud-4000001", "answers.json"), "utf8"));
    expect(saved.chat.map((c: { answer: string }) => c.answer)).toEqual(["Yes", "A multi-tenant billing service in TypeScript"]);
    expect(repo.getApplication(app.board_token, app.job_id)?.status).toBe("submitted");
    await page.close();
  }, 60_000);

  it("keeps the chat open on a new question and continues with the agent's live answer", async () => {
    const { profile, settings, repo, app } = setup("state=apply&q=unknown");
    settings.naukri.answer_wait_ms = 30_000;
    const page = await context.newPage();
    // The agent: sees the waiting question in the run status and answers it.
    let asked: string | undefined;
    const agent = (async () => {
      for (let i = 0; i < 300; i++) {
        const st = readStatus(settings.work_dir);
        if (st?.state === "awaiting_chat_answer" && st.question) {
          asked = st.question.question;
          provideChatAnswer(settings.work_dir, { fingerprint: st.question.fingerprint, value: "Blue" });
          return;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    })();
    const res = await executeApplicationOnPage(page, app, profile, settings, repo, { submit: true });
    await agent;
    expect(asked).toBe("What is your favourite colour?");
    expect(res.error).toBeUndefined();
    expect(res.status).toBe("submitted");
    const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, "naukri.acme-cloud-4000001", "answers.json"), "utf8"));
    expect(saved.chat).toEqual([expect.objectContaining({ question: "What is your favourite colour?", answer: "Blue", echoed: "Blue" })]);
    await page.close();
  }, 60_000);

  /** The agent answers whatever written question the run waits on with `value`. */
  function liveAgent(settings: { work_dir: string }, value: string, approved: boolean) {
    return (async () => {
      for (let i = 0; i < 300; i++) {
        const st = readStatus(settings.work_dir);
        if (st?.state === "awaiting_chat_answer" && st.question) {
          provideChatAnswer(settings.work_dir, { fingerprint: st.question.fingerprint, value, ...(approved ? { approved: true } : {}) });
          return;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    })();
  }

  const LONG_ANSWER =
    "A multi-tenant billing service in TypeScript and Node that handles invoicing, usage metering and retries for thousands of tenants.";

  it("sends a written answer the user approved in chat right away (regression: a job was skipped after approval)", async () => {
    const { profile, settings, repo, app } = setup("state=apply");
    settings.naukri.answer_wait_ms = 30_000;
    repo.upsertAlias({ fingerprint: fp("Have you worked with event-driven systems?", "multi_value_single_select", ["Yes", "No"]), sample_question: "EDA", canonical_key: "direct", option_rule: "Yes", approved: true, source: "test" });
    const page = await context.newPage();
    const agent = liveAgent(settings, LONG_ANSWER, true);
    const res = await executeApplicationOnPage(page, app, profile, settings, repo, { submit: true });
    await agent;
    expect(res.error).toBeUndefined();
    expect(res.status).toBe("submitted");
    const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, "naukri.acme-cloud-4000001", "answers.json"), "utf8"));
    expect(saved.chat[1]).toMatchObject({ answer: LONG_ANSWER, echoed: LONG_ANSWER });
    expect(repo.getPendingGeneratedAnswers(profile.version)).toEqual([]);
    await page.close();
  }, 60_000);

  it("without --approved a written live answer waits for approval and nothing is sent", async () => {
    const { profile, settings, repo, app } = setup("state=apply");
    settings.naukri.answer_wait_ms = 30_000;
    repo.upsertAlias({ fingerprint: fp("Have you worked with event-driven systems?", "multi_value_single_select", ["Yes", "No"]), sample_question: "EDA", canonical_key: "direct", option_rule: "Yes", approved: true, source: "test" });
    const page = await context.newPage();
    const agent = liveAgent(settings, LONG_ANSWER, false);
    const res = await executeApplicationOnPage(page, app, profile, settings, repo, { submit: true });
    await agent;
    expect(res.status).toBe("skipped:missing_required_answers");
    expect(await page.evaluate(() => (window as unknown as { __applied: boolean }).__applied)).toBe(false);
    expect(repo.getPendingGeneratedAnswers(profile.version).map((g) => g.answer)).toEqual([LONG_ANSWER]);
    await page.close();
  }, 60_000);

  it("skips an optional question it can't answer (Skip button) and still applies (regression: Fulcrum F2F)", async () => {
    const { profile, settings, repo, app } = setup("state=apply&q=skippable");
    repo.upsertAlias({
      fingerprint: fp("Have you worked with event-driven systems?", "multi_value_single_select", ["Yes", "No"]),
      sample_question: "Have you worked with event-driven systems?",
      canonical_key: "direct",
      option_rule: "Yes",
      approved: true,
      source: "test",
    });
    const page = await context.newPage();
    // Nobody answers within answer_wait_ms (1.5 s in tests): the optional question is skipped.
    const res = await executeApplicationOnPage(page, app, profile, settings, repo, { submit: true });
    expect(res.error).toBeUndefined();
    expect(res.status).toBe("submitted");
    const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, "naukri.acme-cloud-4000001", "answers.json"), "utf8"));
    expect(saved.chat.map((c: { answer: string }) => c.answer)).toEqual(["(skipped)", "Yes"]);
    // Stored as optional: it can never block this job later.
    const optional = repo.getJobQuestions(app.board_token, app.job_id).find((q) => q.label.startsWith("Are you comfortable"));
    expect(optional).toMatchObject({ type: "input_text", required: 0, options_json: "[]" });
    await page.close();
  }, 60_000);

  it("types an answer into a text question that also has a Skip button", async () => {
    const { profile, settings, repo, app } = setup("state=apply&q=skippable");
    repo.upsertAlias({ fingerprint: fp("Are you comfortable with one round of F2F interview?", "input_text", []), sample_question: "F2F", canonical_key: "direct", option_rule: "Yes", approved: true, source: "test" });
    repo.upsertAlias({ fingerprint: fp("Have you worked with event-driven systems?", "multi_value_single_select", ["Yes", "No"]), sample_question: "EDA", canonical_key: "direct", option_rule: "No", approved: true, source: "test" });
    const page = await context.newPage();
    const res = await executeApplicationOnPage(page, app, profile, settings, repo, { submit: true });
    expect(res.status).toBe("submitted");
    const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, "naukri.acme-cloud-4000001", "answers.json"), "utf8"));
    expect(saved.chat).toEqual([
      expect.objectContaining({ answer: "Yes", echoed: "Yes", kind: "text" }),
      expect.objectContaining({ answer: "No", echoed: "No" }),
    ]);
    await page.close();
  }, 60_000);

  it("unattended mode answers a new question in-process (autopilot's LLM answerer)", async () => {
    const { profile, settings, repo, app } = setup("state=apply&q=unknown");
    const page = await context.newPage();
    const seen: string[] = [];
    const res = await executeApplicationOnPage(page, app, profile, settings, repo, {
      submit: true,
      chatAnswerer: async (q) => {
        seen.push(`${q.question} [${q.options.join("|")}]`);
        return { value: "Green" };
      },
    });
    expect(seen).toEqual(["What is your favourite colour? [Blue|Green]"]);
    expect(res.status).toBe("submitted");
    await page.close();
  }, 60_000);

  it("never guesses a new chatbot question: with no answer in time it stores it, sends nothing, and waits", async () => {
    const { profile, settings, repo, app } = setup("state=apply&q=unknown");
    settings.naukri.answer_wait_ms = 1500;
    const page = await context.newPage();
    const res = await executeApplicationOnPage(page, app, profile, settings, repo, { submit: true });
    expect(res.status).toBe("skipped:missing_required_answers");
    expect(await page.evaluate(() => (window as unknown as { __applied: boolean }).__applied)).toBe(false);
    const questions = repo.getJobQuestions(app.board_token, app.job_id);
    const chat = questions.find((q) => q.field_name.startsWith(NAUKRI_CHAT_PREFIX));
    expect(chat?.label).toBe("What is your favourite colour?");
    expect(JSON.parse(chat!.options_json).map((o: { label: string }) => o.label)).toEqual(["Blue", "Green"]);
    const row = repo.getApplication(app.board_token, app.job_id);
    expect(row?.status).toBe("skipped:missing_required_answers");
    expect(JSON.parse(row!.missing_fields_json!)[0].reason).toBe("unresolved_required");
    await page.close();
  }, 60_000);

  it("records a one-click Apply (no chatbot, redirect to the homepage) as submitted once the job page shows Applied", async () => {
    const { profile, settings, repo, app } = setup("state=oneclick");
    const page = await context.newPage();
    const res = await executeApplicationOnPage(page, app, profile, settings, repo, { submit: true });
    expect(res.error).toBeUndefined();
    expect(res.status).toBe("submitted");
    expect(repo.getApplication(app.board_token, app.job_id)?.confirmation).toMatch(/redirected away.*shows Applied/);
    await page.close();
  }, 60_000);

  it("handles company-site, already-applied, closed and logged-out job pages without applying", async () => {
    const ext = setup("state=external");
    let page = await context.newPage();
    const external = await executeApplicationOnPage(page, ext.app, ext.profile, ext.settings, ext.repo, { submit: true });
    expect(external.status).toBe("external_apply");
    expect(fs.readFileSync(path.join(tmpDir, NAUKRI_EXTERNAL_FILE), "utf8")).toContain("job-boards.greenhouse.io/acmecloud");
    await page.close();

    const applied = setup("state=applied");
    page = await context.newPage();
    expect((await executeApplicationOnPage(page, applied.app, applied.profile, applied.settings, applied.repo, { submit: true })).status).toBe("already_applied");
    await page.close();

    const closed = setup("state=closed");
    page = await context.newPage();
    expect((await executeApplicationOnPage(page, closed.app, closed.profile, closed.settings, closed.repo, { submit: true })).status).toBe("skipped:closed");
    expect(closed.repo.getJob(closed.app.board_token, closed.app.job_id)?.closed).toBe(1);
    await page.close();

    // Regression: expired jobs were "failed" (no Apply button) and retried 3 times.
    const expired = setup("state=expired");
    page = await context.newPage();
    expect((await executeApplicationOnPage(page, expired.app, expired.profile, expired.settings, expired.repo, { submit: true })).status).toBe("skipped:closed");
    expect(expired.repo.getJob(expired.app.board_token, expired.app.job_id)?.closed).toBe(1);
    await page.close();

    const login = setup("state=login");
    page = await context.newPage();
    const res = await executeApplicationOnPage(page, login.app, login.profile, login.settings, login.repo, { submit: true });
    expect(res.status).toBe("ready");
    expect(res.error).toMatch(/^naukri_login_required/);
    await page.close();
  }, 60_000);
});
