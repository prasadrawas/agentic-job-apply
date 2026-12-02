import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, Browser } from "playwright";
import { executeApplicationOnPage, runApplyBatch } from "../src/apply/runner.js";
import { provideEmailCode } from "../src/apply/status.js";
import { loadProfile, loadSettings } from "../src/config/loader.js";
import { GreenhouseRepo } from "../src/db/queries.js";
import { openDatabase } from "../src/db/schema.js";

describe("Browser execution on local HTML fixtures (M5-M6)", () => {
  let server: http.Server;
  let baseUrl: string;
  let browser: Browser;
  let tmpDir: string;
  let resumePath: string;

  function withResume<T extends { documents: { resumes: Record<string, string> } }>(p: T): T {
    p.documents.resumes.fullstack = resumePath;
    return p;
  }

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-browser-"));
    resumePath = path.join(tmpDir, "resume.pdf");
    fs.writeFileSync(resumePath, "%PDF-1.4 test resume");
    const newHtml = fs.readFileSync("tests/fixtures/new-form.html", "utf8");
    const legacyHtml = fs.readFileSync("tests/fixtures/legacy-form.html", "utf8");

    server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      res.writeHead(200, { "content-type": "text/html" });
      if (reqUrl.pathname === "/legacy") {
        res.end(legacyHtml);
      } else {
        res.end(newHtml);
      }
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;

    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    await browser?.close();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function setupJob(
    repo: GreenhouseRepo,
    jobId: number,
    applyUrl: string,
  ) {
    repo.upsertBoard({ token: "acme", name: "Acme" });
    repo.upsertJob({
      board_token: "acme",
      job_id: jobId,
      title: "Senior Full Stack Engineer",
      location: "Bengaluru, India",
      content: "React, Node.js",
      content_hash: "h",
      offices_json: "[]",
      updated_at: "2026-11-28T00:00:00Z",
      apply_url: applyUrl,
    });

    const answers = [
      { field_name: "first_name", label: "First Name", type: "input_text", required: true, section: "questions", value: "Aarav", source: "standard" },
      { field_name: "last_name", label: "Last Name", type: "input_text", required: true, section: "questions", value: "Sharma", source: "standard" },
      { field_name: "email", label: "Email", type: "input_text", required: true, section: "questions", value: "aarav.sharma@example.com", source: "standard" },
      { field_name: "question_102", label: "How many years of experience do you have with React?", type: "multi_value_single_select", required: true, section: "questions", value: "3-5 years", option_value: "2", source: "rule" },
      { field_name: "question_103", label: "Will you now or in the future require visa sponsorship?", type: "multi_value_single_select", required: true, section: "questions", value: "No", option_value: "no", source: "rule" },
      { field_name: "question_104", label: "Why do you want to work at Acme?", type: "textarea", required: true, section: "questions", value: "Excited by Acme.", source: "answer_bank" },
    ];

    repo.upsertApplication({
      board_token: "acme",
      job_id: jobId,
      status: "ready",
      resume_variant: "fullstack",
      answers_json: JSON.stringify(answers),
    });

    return repo.claimNextReadyApplication({ boardToken: "acme", jobId })!;
  }

  it("fills in parallel tabs but submits one at a time, spaced apart", async () => {
    const dbFile = path.join(tmpDir, "parallel.db");
    const db = openDatabase(dbFile);
    const repo = new GreenhouseRepo(db);
    const profile = withResume(loadProfile("tests/fixtures/profile.yaml"));
    const settings = loadSettings("settings.yaml");
    settings.db_path = dbFile;
    settings.dashboard_file = path.join(tmpDir, "generated", "dashboard", "index.html");
    settings.artifacts_dir = path.join(tmpDir, "artifacts-parallel");
    settings.work_dir = path.join(tmpDir, "work-parallel");
    settings.apply.min_delay_ms = 400;
    settings.apply.max_delay_ms = 400;
    for (const id of [301, 302, 303]) {
      setupJob(repo, id, `${baseUrl}/new`);
      repo.upsertApplication({ board_token: "acme", job_id: id, status: "ready" });
    }

    const context = await browser.newContext();
    const pages = [await context.newPage(), await context.newPage()];
    const results = await runApplyBatch(pages, repo, profile, settings, { submit: true, limit: 3 });
    await context.close();

    expect(results.map((r) => r.status)).toEqual(["submitted", "submitted", "submitted"]);
    const times = [301, 302, 303]
      .map((id) => Date.parse(repo.getApplication("acme", id)!.submitted_at!))
      .sort((a, b) => a - b);
    // Each submit starts only after the previous one finished plus the pacing gap.
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(400);
    expect(times[2] - times[1]).toBeGreaterThanOrEqual(400);
    // The report is rebuilt automatically, with every application in it.
    const report = fs.readFileSync(settings.dashboard_file, "utf8");
    expect(report).toContain("window.__DASHBOARD__");
    expect((report.match(/"status":"submitted"/g) ?? []).length).toBe(3);
    db.close();
  });

  it("handles dry-run and real submit on the new form template", async () => {
    const db = openDatabase(":memory:");
    const repo = new GreenhouseRepo(db);
    const profile = withResume(loadProfile("tests/fixtures/profile.yaml"));
    const settings = loadSettings("settings.yaml");
    settings.artifacts_dir = path.join(tmpDir, "artifacts-new");

    const app = setupJob(repo, 101, `${baseUrl}/new`);
    const page = await browser.newPage();

    // Dry run
    const dryRes = await executeApplicationOnPage(page, app, profile, settings, repo, {
      submit: false,
    });
    expect(dryRes.status).toBe("dry_run_ok");
    expect(dryRes.mismatches).toEqual([]);
    expect(fs.existsSync(dryRes.screenshot_path!)).toBe(true);

    // Real submit
    const claimedAgain = repo.claimNextReadyApplication({ boardToken: "acme", jobId: 101 })!;
    const subRes = await executeApplicationOnPage(page, claimedAgain, profile, settings, repo, {
      submit: true,
      confirmTimeoutMs: 3000,
    });
    expect(subRes.status).toBe("submitted");

    await page.close();
    db.close();
  });

  it("handles real submit on the legacy form template", async () => {
    const db = openDatabase(":memory:");
    const repo = new GreenhouseRepo(db);
    const profile = withResume(loadProfile("tests/fixtures/profile.yaml"));
    const settings = loadSettings("settings.yaml");
    settings.artifacts_dir = path.join(tmpDir, "artifacts-legacy");

    repo.upsertBoard({ token: "acme", name: "Acme" });
    repo.upsertJob({
      board_token: "acme",
      job_id: 102,
      title: "Senior Full Stack Engineer",
      location: "Bengaluru, India",
      content: "React, Node.js",
      content_hash: "h",
      offices_json: "[]",
      updated_at: "2026-11-28T00:00:00Z",
      apply_url: `${baseUrl}/legacy`,
    });
    repo.upsertApplication({
      board_token: "acme",
      job_id: 102,
      status: "ready",
      resume_variant: "fullstack",
      answers_json: JSON.stringify([
        { field_name: "first_name", label: "First Name", type: "input_text", required: true, section: "questions", value: "Aarav", source: "standard" },
        { field_name: "last_name", label: "Last Name", type: "input_text", required: true, section: "questions", value: "Sharma", source: "standard" },
        { field_name: "email", label: "Email", type: "input_text", required: true, section: "questions", value: "aarav.sharma@example.com", source: "standard" },
        { field_name: "question_103", label: "Will you now or in the future require visa sponsorship?", type: "select", required: true, section: "questions", value: "No", option_value: "no", source: "rule" },
        { field_name: "question_104", label: "Why do you want to work at Acme?", type: "textarea", required: true, section: "questions", value: "Excited by Acme.", source: "answer_bank" },
      ]),
    });
    const app = repo.claimNextReadyApplication({ boardToken: "acme", jobId: 102 })!;
    const page = await browser.newPage();

    const subRes = await executeApplicationOnPage(page, app, profile, settings, repo, {
      submit: true,
      confirmTimeoutMs: 3000,
    });
    expect(subRes.status).toBe("submitted");

    await page.close();
    db.close();
  });

  it("stops on visible CAPTCHA, aborts on conditional unresolved field, and marks timeout as unconfirmed", async () => {
    const db = openDatabase(":memory:");
    const repo = new GreenhouseRepo(db);
    const profile = withResume(loadProfile("tests/fixtures/profile.yaml"));
    const settings = loadSettings("settings.yaml");
    settings.artifacts_dir = path.join(tmpDir, "artifacts-safety");

    const page = await browser.newPage();

    // 1. CAPTCHA
    const appCaptcha = setupJob(repo, 201, `${baseUrl}/new?captcha=1`);
    const resCaptcha = await executeApplicationOnPage(page, appCaptcha, profile, settings, repo, {
      submit: true,
    });
    expect(resCaptcha.status).toBe("blocked_captcha");

    // 2. Conditional unresolved required field
    const appCond = setupJob(repo, 202, `${baseUrl}/new?conditional=1`);
    const resCond = await executeApplicationOnPage(page, appCond, profile, settings, repo, {
      submit: true,
    });
    expect(resCond.status).toBe("skipped:conditional_unresolved");

    // 3. Timeout after submit -> unconfirmed
    const appTimeout = setupJob(repo, 203, `${baseUrl}/new?timeout=1`);
    const resTimeout = await executeApplicationOnPage(page, appTimeout, profile, settings, repo, {
      submit: true,
      confirmTimeoutMs: 600,
    });
    expect(resTimeout.status).toBe("unconfirmed");

    await page.close();
    db.close();
  });

  it("waits for the user to solve a CAPTCHA after Submit, and gives up after captcha_wait_ms", async () => {
    const db = openDatabase(":memory:");
    const repo = new GreenhouseRepo(db);
    const profile = withResume(loadProfile("tests/fixtures/profile.yaml"));
    const settings = loadSettings("settings.yaml");
    settings.artifacts_dir = path.join(tmpDir, "artifacts-aftercaptcha");
    settings.work_dir = path.join(tmpDir, "work-aftercaptcha");
    settings.apply.captcha_wait_ms = 20_000;
    const { readStatus } = await import("../src/apply/status.js");

    // 1. The user solves it: the app only watches, then records the confirmation.
    const page = await browser.newPage();
    const app = setupJob(repo, 401, `${baseUrl}/new?aftercaptcha=1`);
    const human = (async () => {
      await page.waitForSelector("#cap", { timeout: 30_000 });
      await page.waitForTimeout(1500);
      expect(readStatus(settings.work_dir)?.state).toBe("awaiting_captcha");
      expect(repo.getApplication("acme", 401)?.status).toBe("awaiting_captcha");
      await page.evaluate(() => {
        document.getElementById("cap")!.remove();
        document.getElementById("new-greenhouse-form")!.style.display = "none";
        document.getElementById("confirmation")!.style.display = "block";
      });
    })();
    const res = await executeApplicationOnPage(page, app, profile, settings, repo, { submit: true, confirmTimeoutMs: 3000 });
    await human;
    expect(res.status).toBe("submitted");

    // 2. Nobody solves it: unconfirmed after the wait, never retried automatically.
    settings.apply.captcha_wait_ms = 2000;
    const app2 = setupJob(repo, 402, `${baseUrl}/new?aftercaptcha=1`);
    const res2 = await executeApplicationOnPage(page, app2, profile, settings, repo, { submit: true, confirmTimeoutMs: 3000 });
    expect(res2.status).toBe("unconfirmed");
    expect(res2.error).toContain("not solved in time");

    await page.close();
    db.close();
  });

  it("waits for an emailed security code and submits it", async () => {
    const db = openDatabase(":memory:");
    const repo = new GreenhouseRepo(db);
    const profile = withResume(loadProfile("tests/fixtures/profile.yaml"));
    const settings = loadSettings("settings.yaml");
    settings.artifacts_dir = path.join(tmpDir, "artifacts-code");
    settings.work_dir = path.join(tmpDir, "work-code");
    settings.apply.email_code_wait_ms = 15000;

    const page = await browser.newPage();
    const app = setupJob(repo, 301, `${baseUrl}/new?emailcode=1`);
    // Simulate the agent relaying the user's code a moment later.
    setTimeout(() => provideEmailCode(settings.work_dir, "ABCD1234"), 1500);
    const res = await executeApplicationOnPage(page, app, profile, settings, repo, {
      submit: true,
      confirmTimeoutMs: 3000,
    });
    expect(res.status).toBe("submitted");
    expect(repo.getApplication("acme", 301)?.status).toBe("submitted");

    await page.close();
    db.close();
  });

  it("refuses to submit when the resume file is missing", async () => {
    const db = openDatabase(":memory:");
    const repo = new GreenhouseRepo(db);
    const profile = loadProfile("tests/fixtures/profile.yaml");
    profile.documents.resumes.fullstack = path.join(tmpDir, "does-not-exist.pdf");
    const settings = loadSettings("settings.yaml");
    settings.artifacts_dir = path.join(tmpDir, "artifacts-noresume");

    const page = await browser.newPage();
    const app = setupJob(repo, 302, `${baseUrl}/new`);
    const res = await executeApplicationOnPage(page, app, profile, settings, repo, { submit: true });
    expect(res.status).toBe("failed");
    expect(res.error).toMatch(/resume_missing/);

    await page.close();
    db.close();
  });
});
