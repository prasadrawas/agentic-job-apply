import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { computeNext, topUpShortfall } from "../src/agent/flow.js";
import { loadAnswerBank, loadProfile, loadSettings } from "../src/config/loader.js";
import { GreenhouseRepo } from "../src/db/queries.js";
import { openDatabase } from "../src/db/schema.js";
import { GreenhouseApiClient } from "../src/discovery/greenhouse-api.js";
import { platformOf, platformSettings, platformSql } from "../src/platforms.js";

function seed() {
  const repo = new GreenhouseRepo(openDatabase(":memory:"));
  const add = (token: string, id: number, score: number, status = "ready", submittedAt?: string) => {
    repo.upsertBoard({ token, name: token, enabled: true });
    repo.upsertJob({ board_token: token, job_id: id, title: "Software Engineer", location: "Bengaluru, India", content: "x", content_hash: `h${id}`, offices_json: "[]", updated_at: "2026-12-01", apply_url: `https://example.test/${id}` });
    repo.recordFilterResult({ board_token: token, job_id: id, content_hash: `h${id}`, filter_result: "pass", filter_reason: null });
    repo.recordTriage({ board_token: token, job_id: id, triage_score: score, remote_scope: "IN", sponsorship: "unspecified", resume_variant: "fullstack", reason: "r", model: "test" });
    repo.upsertApplication({ board_token: token, job_id: id, status, ...(submittedAt ? { submitted_at: submittedAt } : {}) });
  };
  return { repo, add };
}

describe("Platforms", () => {
  it("knows which platform a job belongs to and filters each one exactly", () => {
    expect(platformOf("acme")).toBe("greenhouse");
    expect(platformOf("ashby.acme")).toBe("ashby");
    expect(platformOf("naukri.acme")).toBe("naukri");
    const { repo, add } = seed();
    add("acme", 1, 90);
    add("ashby.acme", 2, 85);
    add("naukri.acme", 3, 80);
    const tokens = (p: "greenhouse" | "ashby" | "naukri") =>
      (repo.db.prepare(`SELECT board_token FROM applications WHERE ${platformSql("board_token", p)}`).all() as Array<{ board_token: string }>).map((r) => r.board_token);
    expect(tokens("greenhouse")).toEqual(["acme"]);
    expect(tokens("ashby")).toEqual(["ashby.acme"]);
    expect(tokens("naukri")).toEqual(["naukri.acme"]);
    expect(repo.claimNextReadyApplication({ platform: "ashby" })?.board_token).toBe("ashby.acme");
    expect(repo.claimNextReadyApplication({ platform: "ashby" })).toBeUndefined();
  });

  it("gives each platform its own work folder, browser profile and daily cap (Naukri keeps the logged-in profile)", () => {
    const settings = loadSettings("settings.yaml");
    settings.platforms.greenhouse.daily_cap = 30;
    const gh = platformSettings(settings, "greenhouse");
    const nk = platformSettings(settings, "naukri");
    expect(gh.work_dir).toBe(path.join(settings.work_dir, "greenhouse"));
    expect(nk.work_dir).toBe(path.join(settings.work_dir, "naukri"));
    expect(gh.chrome_profile_dir).not.toBe(settings.chrome_profile_dir);
    expect(platformSettings(settings, "ashby").chrome_profile_dir).not.toBe(gh.chrome_profile_dir);
    expect(nk.chrome_profile_dir).toBe(settings.chrome_profile_dir);
    expect(gh.apply.daily_cap).toBe(30);
    expect(nk.apply.daily_cap).toBe(50);
  });

  it("runs platforms side by side: one active run each, progress counted per platform", () => {
    const { repo, add } = seed();
    const gh = repo.startSession(5, false, { platform: "greenhouse" });
    const nk = repo.startSession(5, false, { platform: "naukri" });
    expect(repo.getActiveSessions().map((s) => s.platform).sort()).toEqual(["greenhouse", "naukri"]);
    expect(repo.getActiveSession("naukri")?.id).toBe(nk.id);
    // A new Greenhouse run replaces only the Greenhouse one.
    const gh2 = repo.startSession(3, false, { platform: "greenhouse" });
    expect(repo.getActiveSession("greenhouse")?.id).toBe(gh2.id);
    expect(repo.getSession(gh.id)?.active).toBe(0);
    expect(repo.getActiveSession("naukri")?.id).toBe(nk.id);
    const now = new Date().toISOString();
    add("naukri.acme", 7, 80, "submitted", now);
    add("acme", 8, 80, "submitted", now);
    add("ashby.acme", 9, 80, "submitted", now);
    const since = new Date(Date.now() - 60_000).toISOString();
    expect(repo.countSubmittedSince(since, "naukri")).toBe(1);
    expect(repo.countSubmittedSince(since)).toBe(3);
    // A run over every source replaces them all.
    repo.startSession(2, false);
    expect(repo.getActiveSessions().map((s) => s.platform ?? null)).toEqual([null]);
  });

  it("'All': a platform that runs out hands its shortfall to the others, re-opening finished ones", () => {
    const { repo } = seed();
    const gh = repo.startSession(5, false, { platform: "greenhouse", group: "g1" });
    const ashby = repo.startSession(5, false, { platform: "ashby", group: "g1" });
    const nk = repo.startSession(5, false, { platform: "naukri", group: "g1" });
    repo.startSession(5, false, { platform: "greenhouse", group: "other" }); // a different request: untouched
    repo.endSession(nk.id); // Naukri already reached its 5
    const moved = topUpShortfall(repo, ashby, 3); // Ashby found only 2 of 5
    expect(moved).toEqual(["Greenhouse (+2)", "Naukri (+1)"]);
    expect(repo.getSession(gh.id)?.target).toBe(7);
    expect(repo.getSession(nk.id)).toMatchObject({ target: 6, active: 1 });
    // A platform that also ran out gets nothing more.
    expect(topUpShortfall(repo, repo.getSession(gh.id)!, 4)).toEqual(["Naukri (+4)"]);
  });

  it("a platform run's steps carry --platform and only see that platform's jobs", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gh-platforms-"));
    const profile = loadProfile("tests/fixtures/profile.yaml");
    const resume = path.join(tmp, "resume.pdf");
    fs.writeFileSync(resume, "%PDF-1.4");
    profile.documents.resumes = { fullstack: resume };
    profile.personal.email = "dev.candidate@mailbox.test";
    profile.resume = undefined; // no tailoring step in this test
    const base = loadSettings("settings.yaml");
    base.work_dir = tmp;
    base.naukri.enabled = false;
    const { repo, add } = seed();
    add("naukri.acme", 3, 95); // ready, but not Ashby's
    add("ashby.acme", 4, 80);
    const open = (id: number) => ({ id, title: "", updated_at: "2026-12-01", location: { name: "" }, content: "", offices: [], questions: [], location_questions: [], compliance: [] });
    const fakeApi = { fetchBoardMeta: async () => ({ exists: false, name: null }), fetchBoardJobs: async () => [], fetchJobQuestions: async (_t: string, id: number) => open(id) } as unknown as GreenhouseApiClient;
    for (const t of ["ashby.acme", "naukri.acme"]) repo.markBoardChecked(t, 1, true); // fresh: no refresh
    repo.startSession(1, false, { platform: "ashby" });
    const next = await computeNext({ repo, api: fakeApi, profile, answerBank: loadAnswerBank("tests/fixtures/answer-bank.yaml"), settings: platformSettings(base, "ashby"), platform: "ashby" });
    expect(next.step).toBe("apply");
    if (next.step === "apply") {
      expect(next.run).toContain("--platform ashby");
      expect(next.progress.ready_now).toBe(1);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
