import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, Browser } from "playwright";
import { executeApplicationOnPage } from "../src/apply/runner.js";
import { matchStandardField } from "../src/answers/rules.js";
import { detectFormTemplate } from "../src/browser/template-detector.js";
import { loadProfile, loadSettings } from "../src/config/loader.js";
import {
  AshbyApiClient,
  ashbyJobId,
  ashbyLocation,
  ashbySite,
  ashbyToken,
  extractAshbyBoardName,
  extractAshbyJobUuid,
  isAshbyToken,
  parseAshbyApplicationForm,
} from "../src/discovery/ashby-api.js";
import { extractBoardTokens } from "../src/discovery/harvest.js";
import { RateLimitedHttpClient } from "../src/discovery/greenhouse-api.js";
import { ClaimedApplication, GreenhouseRepo } from "../src/db/queries.js";
import { openDatabase } from "../src/db/schema.js";

describe("Ashby ATS integration", () => {
  it("handles token helpers, UUID mapping, and harvest extraction", () => {
    expect(ashbyToken("Acme-Cloud")).toBe("ashby.acme-cloud");
    expect(isAshbyToken("ashby.acme-cloud")).toBe(true);
    expect(isAshbyToken("acme")).toBe(false);
    expect(ashbySite("ashby.acme-cloud")).toBe("acme-cloud");

    const uuid = "7458d4e9-da2e-47bd-98cb-adfda43d42b2";
    const id = ashbyJobId(uuid);
    expect(Number.isSafeInteger(id)).toBe(true);
    expect(id).toBe(ashbyJobId(uuid));
    expect(extractAshbyJobUuid(`https://jobs.ashbyhq.com/acme/${uuid}/application`)).toBe(uuid);

    const harvested = extractBoardTokens(
      "https://jobs.ashbyhq.com/AcmeCloud\nashby.otherco\nplainboard\n",
    );
    expect(harvested).toEqual(expect.arrayContaining(["ashby.acmecloud", "ashby.otherco", "plainboard"]));
  });

  it("formats Ashby locations for the shared location parser", () => {
    expect(
      ashbyLocation({
        location: "Bengaluru, India",
        secondaryLocations: [{ location: "Hyderabad, India" }, { location: "Bengaluru, India" }],
        isRemote: false,
        workplaceType: "Hybrid",
      }),
    ).toBe("Bengaluru, India / Hyderabad, India (Hybrid)");

    expect(
      ashbyLocation({
        location: "India",
        secondaryLocations: [],
        isRemote: true,
        workplaceType: "Remote",
      }),
    ).toBe("Remote - India");
  });

  it("extracts board display name and parses applicationForm + surveyForms", () => {
    const html = `<html><head><title>Acme Cloud Jobs</title></head><body><script>window.__appData = {"organization":{"name":"Acme Cloud"}};</script></body></html>`;
    expect(extractAshbyBoardName(html)).toBe("Acme Cloud");

    const parsed = parseAshbyApplicationForm({
      id: "7458d4e9-da2e-47bd-98cb-adfda43d42b2",
      title: "Software Engineer",
      applicationForm: {
        sections: [
          {
            title: "Info",
            fieldEntries: [
              {
                isRequired: true,
                field: { path: "_systemfield_name", title: "Name *", type: "String" },
              },
              {
                isRequired: true,
                field: { path: "q-sponsorship", title: "Need sponsorship?", type: "Boolean" },
              },
              {
                isRequired: false,
                field: {
                  path: "q-stack",
                  title: "Languages",
                  type: "MultiValueSelect",
                  selectableValues: [{ label: "TypeScript", value: "ts" }],
                },
              },
            ],
          },
        ],
      },
      surveyForms: [
        {
          id: "survey1",
          sections: [
            {
              fieldEntries: [
                {
                  isRequired: false,
                  field: {
                    path: "q-gender",
                    title: "Gender",
                    type: "ValueSelect",
                    selectableValues: [{ label: "Man", value: "opt_man" }],
                  },
                },
              ],
            },
          ],
        },
      ],
    });

    expect(parsed).not.toBeNull();
    expect(parsed!.questions).toHaveLength(3);
    expect(parsed!.questions[0]).toMatchObject({
      label: "Name",
      required: true,
      fields: [{ name: "_systemfield_name", type: "input_text" }],
    });
    expect(parsed!.questions[1].fields[0]).toMatchObject({
      name: "q-sponsorship",
      type: "multi_value_single_select",
      values: [
        { value: "true", label: "Yes" },
        { value: "false", label: "No" },
      ],
    });
    expect(parsed!.questions[2].fields[0].type).toBe("multi_value_multi_select");
    expect(parsed!.demographic_questions?.questions).toHaveLength(1);
  });

  it("matches Ashby _systemfield_* standard fields", () => {
    const profile = loadProfile("examples/profile.example.yaml");
    expect(matchStandardField("_systemfield_name", "Name", profile)?.canonicalKey).toBe("personal.full_name");
    expect(matchStandardField("_systemfield_email", "Email", profile)?.canonicalKey).toBe("personal.email");
    expect(matchStandardField("_systemfield_resume", "Resume", profile)?.value).toBe("__RESUME__");
    expect(matchStandardField("_systemfield_location", "Location", profile)?.canonicalKey).toBe("personal.location");
  });

  it("fetches board meta, jobs, and questions using fake fetch/postJson", async () => {
    const uuid = "7458d4e9-da2e-47bd-98cb-adfda43d42b2";
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/posting-api/job-board/missing")) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(
        JSON.stringify({
          jobs: [
            {
              id: uuid,
              title: "Backend Engineer",
              location: "Bengaluru, India",
              secondaryLocations: [],
              publishedAt: "2026-11-01T00:00:00Z",
              isRemote: false,
              workplaceType: "Hybrid",
              applyUrl: `https://jobs.ashbyhq.com/acme/${uuid}/application`,
              descriptionHtml: "<p>Build APIs</p>",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const client = new AshbyApiClient(
      new RateLimitedHttpClient({ minIntervalMs: 0, fetchFn: fakeFetch }),
      async () => ({
        status: 200,
        text: `<script>window.__appData = {"organization":{"name":"Acme Cloud"}};</script>`,
      }),
      async () => ({
        status: 200,
        data: {
          data: {
            jobPosting: {
              id: uuid,
              title: "Backend Engineer",
              applicationForm: {
                sections: [
                  {
                    fieldEntries: [
                      {
                        isRequired: true,
                        field: { path: "_systemfield_name", title: "Name", type: "String" },
                      },
                    ],
                  },
                ],
              },
              surveyForms: [],
            },
          },
        } as never,
      }),
    );

    expect(await client.fetchBoardMeta("ashby.missing")).toEqual({ exists: false, name: null });
    expect(await client.fetchBoardMeta("ashby.acme")).toEqual({ exists: true, name: "Acme Cloud" });

    const jobs = await client.fetchBoardJobs("ashby.acme");
    expect(jobs).toHaveLength(1);
    expect(jobs[0].id).toBe(ashbyJobId(uuid));
    expect(jobs[0].location.name).toBe("Bengaluru, India (Hybrid)");

    const detail = await client.fetchJobQuestions("ashby.acme", jobs[0].id, jobs[0].absolute_url);
    expect(detail?.questions).toHaveLength(1);
    expect(detail?.questions[0].fields[0].name).toBe("_systemfield_name");
  });
});

describe("Ashby form filler on local fixture", () => {
  let server: http.Server;
  let baseUrl: string;
  let browser: Browser;
  let tmpDir: string;
  let resumePath: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-ashby-"));
    resumePath = path.join(tmpDir, "resume.pdf");
    fs.writeFileSync(resumePath, "%PDF-1.4 test resume");
    const html = fs.readFileSync("tests/fixtures/ashby-form.html", "utf8");

    server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    await browser?.close();
    server?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeApp(url: string): ClaimedApplication {
    return {
      application_id: 1,
      board_token: "ashby.acme",
      job_id: 12345,
      company_name: "Acme Cloud",
      title: "Software Engineer",
      apply_url: url,
      resume_variant: "fullstack",
      cover_letter_text: null,
      answers_json: JSON.stringify([
        { field_name: "_systemfield_name", label: "Name", type: "input_text", value: "Aarav Sharma", source: "standard" },
        { field_name: "_systemfield_email", label: "Email", type: "input_text", value: "aarav@example.com", source: "standard" },
        { field_name: "_systemfield_resume", label: "Resume", type: "input_file", value: "__RESUME__", source: "standard" },
        { field_name: "_systemfield_location", label: "Location", type: "input_text", value: "Bengaluru, India", source: "standard" },
        { field_name: "q-sponsorship", label: "Will you require sponsorship?", type: "multi_value_single_select", value: "No", option_value: "false", source: "rule" },
        { field_name: "q-gender", label: "Gender", type: "multi_value_single_select", value: "Man", option_value: "opt_man", source: "rule" },
        { field_name: "q-stack", label: "Languages", type: "multi_value_multi_select", value: "TypeScript, Python", source: "rule" },
        { field_name: "q-why", label: "Why Acme Cloud?", type: "textarea", value: "Excited to build distributed systems.", source: "generated" },
      ]),
    };
  }

  function seedApp(repo: GreenhouseRepo, url: string): ClaimedApplication {
    repo.upsertBoard({ token: "ashby.acme", name: "Acme Cloud", enabled: true, source: "test" });
    repo.upsertJob({
      board_token: "ashby.acme",
      job_id: 12345,
      title: "Software Engineer",
      location: "Bengaluru, India",
      content: "Build things",
      content_hash: "abc",
      offices_json: "[]",
      updated_at: "2026-11-01T00:00:00Z",
      apply_url: url,
    });
    return makeApp(url);
  }

  it("detects ashby template, runs dry-run, and submits on fixture", async () => {
    const profile = loadProfile("examples/profile.example.yaml");
    profile.documents.resumes.fullstack = resumePath;
    const settings = loadSettings("settings.yaml");
    settings.artifacts_dir = tmpDir;
    const db = openDatabase(":memory:");
    const repo = new GreenhouseRepo(db);
    const app = seedApp(repo, baseUrl);

    const page = await browser.newPage();
    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    expect(await detectFormTemplate(page)).toBe("ashby");

    const dry = await executeApplicationOnPage(page, app, profile, settings, repo, {
      submit: false,
    });
    expect(dry.error).toBeUndefined();
    expect(dry.status).toBe("dry_run_ok");
    expect(dry.mismatches).toEqual([]);

    const real = await executeApplicationOnPage(page, app, profile, settings, repo, {
      submit: true,
    });
    expect(real.status).toBe("submitted");
    await page.close();
    db.close();
  });

  it("waits for a slow resume upload to finish before clicking Submit", async () => {
    const profile = loadProfile("examples/profile.example.yaml");
    profile.documents.resumes.fullstack = resumePath;
    const settings = loadSettings("settings.yaml");
    settings.artifacts_dir = tmpDir;
    const db = openDatabase(":memory:");
    const repo = new GreenhouseRepo(db);
    const app = seedApp(repo, `${baseUrl}/?uploadms=4000`);

    const page = await browser.newPage();
    await page.goto(app.apply_url, { waitUntil: "domcontentloaded" });
    const res = await executeApplicationOnPage(page, app, profile, settings, repo, { submit: true });
    expect(res.error).toBeUndefined();
    expect(res.status).toBe("submitted");
    await page.close();
    db.close();
  }, 30_000);

  it("hands a spam-flagged submit to the user: submitted if they resubmit, else unconfirmed", async () => {
    const profile = loadProfile("examples/profile.example.yaml");
    profile.documents.resumes.fullstack = resumePath;
    const settings = loadSettings("settings.yaml");
    settings.artifacts_dir = tmpDir;
    settings.work_dir = tmpDir;
    settings.apply.captcha_wait_ms = 3000;
    const db = openDatabase(":memory:");
    const repo = new GreenhouseRepo(db);
    const app = seedApp(repo, `${baseUrl}/?spamflag=1`);

    // 1) The user presses Submit again while the app waits → submitted.
    const page = await browser.newPage();
    const run = executeApplicationOnPage(page, app, profile, settings, repo, { submit: true });
    await page.getByText("flagged as possible spam").waitFor({ state: "visible", timeout: 20_000 });
    await page.locator(".ashby-application-form-submit-button").click();
    const res = await run;
    expect(res.status).toBe("submitted");
    await page.close();

    // 2) Nobody resubmits → unconfirmed (never retried automatically), with a clear reason.
    repo.upsertApplication({ board_token: app.board_token, job_id: app.job_id, status: "in_progress" });
    const page2 = await browser.newPage();
    const res2 = await executeApplicationOnPage(page2, app, profile, settings, repo, { submit: true });
    expect(res2.status).toBe("unconfirmed");
    expect(res2.error).toContain("possible spam");
    await page2.close();
    db.close();
  }, 60_000);

  it("reports unanswered required conditional fields", async () => {
    const profile = loadProfile("examples/profile.example.yaml");
    profile.documents.resumes.fullstack = resumePath;
    const settings = loadSettings("settings.yaml");
    settings.artifacts_dir = tmpDir;
    const db = openDatabase(":memory:");
    const repo = new GreenhouseRepo(db);
    const app = seedApp(repo, `${baseUrl}/?conditional=1`);

    const page = await browser.newPage();
    const res = await executeApplicationOnPage(
      page,
      app,
      profile,
      settings,
      repo,
      { submit: false },
    );
    expect(res.status).toBe("skipped:conditional_unresolved");
    expect(res.error).toContain("q-conditional");
    await page.close();
    db.close();
  });
});
