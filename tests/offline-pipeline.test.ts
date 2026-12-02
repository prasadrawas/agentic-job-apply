import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { computeQuestionFingerprint } from "../src/answers/fingerprint.js";
import { matchOption } from "../src/answers/option-matcher.js";
import { resolveQualifiedJobs } from "../src/answers/resolver.js";
import {
  importApprovedReviews,
  writePendingReviewFile,
} from "../src/answers/review-io.js";
import { loadAnswerBank, loadProfile, loadSettings } from "../src/config/loader.js";
import { GreenhouseRepo } from "../src/db/queries.js";
import { openDatabase } from "../src/db/schema.js";
import { extractBoardTokens } from "../src/discovery/harvest.js";
import { GreenhouseApiClient } from "../src/discovery/greenhouse-api.js";
import { runHardFilters } from "../src/matching/hard-filters.js";
import { evaluateLocation } from "../src/matching/location-parser.js";
import { importTriageResults, runHardFilterPass } from "../src/matching/triage.js";
import { generateReport } from "../src/report/metrics.js";

describe("Offline pipeline (M1-M4)", () => {
  it("loads and validates profile.yaml, answer-bank.yaml, and settings.yaml", () => {
    const profile = loadProfile("tests/fixtures/profile.yaml");
    const bank = loadAnswerBank("tests/fixtures/answer-bank.yaml");
    const settings = loadSettings("settings.yaml");

    expect(profile.version).toBe(3);
    expect(profile.work_authorization.countries.IN.authorized).toBe(true);
    expect(profile.work_authorization.countries.DE.needs_sponsorship).toBe(true);
    expect(bank.entries.short_intro.reusable).toBe(true);
    expect(settings.triage.threshold).toBe(70);
  });

  it("extracts board tokens from URLs, embeds, and bare lines", () => {
    const tokens = extractBoardTokens(`
      https://job-boards.greenhouse.io/stripe/jobs/123
      https://boards.greenhouse.io/airbnb
      https://boards.greenhouse.io/embed/job_board?for=figma
      openai
      # comment
    `);
    expect(tokens.sort()).toEqual(["airbnb", "figma", "openai", "stripe"]);
  });

  it("handles location parsing including ambiguous bare Remote", () => {
    const profile = loadProfile("tests/fixtures/profile.yaml");

    expect(
      evaluateLocation("Remote", [], "Great role", profile).status,
    ).toBe("ambiguous");

    expect(
      evaluateLocation("Bengaluru, India", [], "Onsite", profile).status,
    ).toBe("pass");

    expect(
      evaluateLocation("Remote - Global", [], "Anywhere", profile).status,
    ).toBe("pass");

    expect(
      evaluateLocation("San Francisco, CA, US", [], "Onsite", profile).status,
    ).toBe("reject");
  });

  it("enforces hard filters: duplicates, excluded titles, dealbreakers", () => {
    const profile = loadProfile("tests/fixtures/profile.yaml");
    const db = openDatabase(":memory:");
    const repo = new GreenhouseRepo(db);
    repo.upsertBoard({ token: "acme", name: "Acme" });

    const baseJob = {
      board_token: "acme",
      job_id: 1,
      title: "Senior Full Stack Engineer",
      location: "Bengaluru, India",
      content: "React, Node.js, PostgreSQL",
      content_hash: "abc",
      offices_json: "[]",
      updated_at: "2026-11-28T00:00:00Z",
      first_seen_at: "2026-11-28T00:00:00Z",
      apply_url: "https://job-boards.greenhouse.io/acme/jobs/1",
    };

    expect(runHardFilters(baseJob, profile, repo).pass).toBe(true);

    expect(
      runHardFilters({ ...baseJob, title: "Staff Software Engineer" }, profile, repo),
    ).toEqual({ pass: false, reason: "excluded_title:Staff" });

    expect(
      runHardFilters(
        { ...baseJob, content: "Must have active security clearance" },
        profile,
        repo,
      ),
    ).toEqual({ pass: false, reason: "dealbreaker:security_clearance" });

    repo.upsertJob(baseJob);
    repo.upsertApplication({
      board_token: "acme",
      job_id: 1,
      status: "submitted",
      submitted_at: new Date().toISOString(),
    });
    expect(runHardFilters(baseJob, profile, repo)).toEqual({
      pass: false,
      reason: "already_applied",
    });

    db.close();
  });

  it("fingerprints questions normalizing company names and matches options", () => {
    const fp1 = computeQuestionFingerprint({
      label: "Why do you want to work at Acme?",
      type: "textarea",
      options: [],
      companyName: "Acme",
    });
    const fp2 = computeQuestionFingerprint({
      label: "Why do you want to work at Beta?",
      type: "textarea",
      options: [],
      companyName: "Beta",
    });
    expect(fp1).toBe(fp2);

    const opts = [
      { value: "1", label: "0-2 years" },
      { value: "2", label: "3-5 years" },
      { value: "3", label: "6+ years" },
    ];
    expect(matchOption("4", opts)?.value).toBe("2");
    expect(matchOption("yes", [{ value: "y", label: "Yes, I am authorized" }])?.value).toBe("y");
  });

  it("resolves questions=true fixture offline into ready queue and supports review loop", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-test-"));
    const profile = loadProfile("tests/fixtures/profile.yaml");
    const bank = loadAnswerBank("tests/fixtures/answer-bank.yaml");
    const settings = loadSettings("settings.yaml");
    settings.review_dir = path.join(tmpDir, "review");

    const db = openDatabase(":memory:");
    const repo = new GreenhouseRepo(db);
    repo.upsertBoard({ token: "acme", name: "Acme" });

    const fixturePath = path.resolve("tests/fixtures/job-questions.json");
    const jobFixture = JSON.parse(fs.readFileSync(fixturePath, "utf8"));

    repo.upsertJob({
      board_token: "acme",
      job_id: jobFixture.id,
      title: jobFixture.title,
      location: jobFixture.location.name,
      content: "React, Node.js, PostgreSQL",
      content_hash: "h1",
      offices_json: JSON.stringify(jobFixture.offices),
      updated_at: jobFixture.updated_at,
      apply_url: GreenhouseApiClient.buildApplyUrl("acme", jobFixture.id),
    });

    expect(runHardFilterPass(repo, profile).passed).toBe(1);
    const triageRes = importTriageResults(
      repo,
      profile,
      settings,
      {
        results: [
          {
            key: `acme:${jobFixture.id}`,
            score: 85,
            remote_scope: "IN",
            sponsorship: "unspecified",
            resume_variant: "fullstack",
            reason: "match",
          },
        ],
      },
      "test",
    );
    expect(triageRes.qualified).toBe(1);

    const fakeApi = {
      fetchJobQuestions: async () => jobFixture,
    } as unknown as GreenhouseApiClient;

    const resolveRes = await resolveQualifiedJobs(
      repo,
      fakeApi,
      profile,
      bank,
      settings,
    );
    expect(resolveRes.ready).toBe(1);
    expect(resolveRes.skipped).toBe(0);

    const claimed = repo.claimNextReadyApplication();
    expect(claimed).toBeDefined();
    expect(claimed?.status).toBe("in_progress");
    const answers = JSON.parse(claimed!.answers_json!);
    const reactQ = answers.find((a: { field_name: string }) => a.field_name === "question_102");
    expect(reactQ.value).toBe("3-5 years");

    // Review YAML round-trip
    const reviewFile = writePendingReviewFile(settings.review_dir, [
      {
        kind: "alias",
        fingerprint: "fp_k8s",
        question: "Do you have Kubernetes experience?",
        proposed: { canonical_key: "skill_bool.kubernetes" },
        seen_in_jobs: 5,
        approve: false,
      },
    ]);
    expect(reviewFile).not.toBeNull();
    const parsed = YAML.parse(fs.readFileSync(reviewFile!, "utf8"));
    parsed[0].approve = true;
    fs.writeFileSync(reviewFile!, YAML.stringify(parsed), "utf8");

    const imported = importApprovedReviews(settings.review_dir, repo);
    expect(imported.approvedAliases).toBe(1);
    expect(repo.getAlias("fp_k8s")?.approved).toBe(1);

    const report = generateReport(db);
    expect(report.boards.enabled).toBe(1);
    expect(report.jobs.total).toBe(1);

    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
