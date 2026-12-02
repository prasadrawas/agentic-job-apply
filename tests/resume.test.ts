import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadProfile, loadSettings } from "../src/config/loader.js";
import { basePlan, escapeLatex, renderResumeTex } from "../src/resume/render.js";
import { buildTailoredResume, getTailoredResume, validatePlan } from "../src/resume/plan.js";
import { buildCoverTask, importCoverParagraphs } from "../src/answers/cover-paragraph.js";
import { GreenhouseRepo } from "../src/db/queries.js";
import { openDatabase } from "../src/db/schema.js";

// Fictional example profile: tests never depend on anyone's personal data.
const profile = loadProfile("examples/profile.example.yaml");
const hasTectonic = (() => {
  try {
    execFileSync("tectonic", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe("Tailored resume", () => {
  it("escapes LaTeX specials but keeps dashes", () => {
    expect(escapeLatex("35% & $5 #1 a_b --- x")).toBe("35\\% \\& \\$5 \\#1 a\\_b --- x");
  });

  it("renders every placeholder from the base plan", () => {
    const tex = renderResumeTex(profile, basePlan(profile));
    expect(tex).not.toMatch(/<<[A-Z_]+>>/);
    expect(tex).toContain("\\section{Work Experience}");
    expect(tex).toContain("p95 API latency by 40\\%");
  });

  it("accepts the base plan and rejects invented content", () => {
    const base = { key: "x:1", ...basePlan(profile) };
    expect(validatePlan(profile, base)).toEqual([]);
    const bad = {
      ...base,
      summary: base.summary.replace("5 years", "9+ years") + " Cut costs by 77%.",
      skills: [...base.skills, { name: "Frontend", items: ["Svelte"] }],
      experience: { ...base.experience, current: ["platform", "made_up"] },
      projects: ["nope"],
    };
    const errs = validatePlan(profile, bad).join(" | ");
    expect(errs).toMatch(/"9\+"/);
    expect(errs).toMatch(/"77%"/);
    expect(errs).toMatch(/Svelte/);
    expect(errs).toMatch(/made_up/);
    expect(errs).toMatch(/nope/);
  });

  it.skipIf(!hasTectonic)("compiles a reordered plan within the page limit", async () => {
    const settings = loadSettings("settings.yaml");
    settings.artifacts_dir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-resume-"));
    const b = basePlan(profile);
    const plan = {
      key: "acme:1",
      ...b,
      experience: { ...b.experience, current: ["llm_feature", "platform", "caching"] },
      projects: ["side_project"],
    };
    const res = await buildTailoredResume(profile, settings, "acme", 1, plan);
    expect(res.errors).toEqual([]);
    expect(fs.existsSync(res.pdf!)).toBe(true);
  }, 120_000);

  it("lets the agent keep the base resume: no PDF, no approval, not asked again", async () => {
    const settings = loadSettings("settings.yaml");
    settings.apply.auto_approve_free_text = false;
    const db = openDatabase(":memory:");
    const repo = new GreenhouseRepo(db);
    repo.upsertBoard({ token: "acme", name: "Acme" });
    repo.upsertJob({
      board_token: "acme", job_id: 9, title: "Backend Engineer", location: "Pune, India",
      content: "Python FastAPI", content_hash: "h", offices_json: "[]",
      updated_at: "2026-11-28T00:00:00Z", apply_url: "https://example.test",
    });
    repo.recordFilterResult({ board_token: "acme", job_id: 9, content_hash: "h", filter_result: "pass", filter_reason: null });
    repo.recordTriage({ board_token: "acme", job_id: 9, triage_score: 90, remote_scope: "IN", sponsorship: "unspecified", resume_variant: "fullstack", reason: "fit", model: "agent" });
    repo.upsertApplication({ board_token: "acme", job_id: 9, status: "ready", answers_json: "[]" });

    const task = buildCoverTask(repo, profile, 5);
    expect(task?.jobs[0].write).toContain("resume");

    const res = await importCoverParagraphs(repo, profile, settings, {
      paragraphs: [],
      resumes: [{ key: "acme:9", use_base: true, reason: "Base already leads with Python/FastAPI" }],
    }, "agent");
    expect(res).toMatchObject({ baseKept: 1, resumesBuilt: 0, pendingApproval: 0, errors: [] });
    expect(await getTailoredResume(repo, profile, settings, "acme", 9)).toBeNull();
    expect(buildCoverTask(repo, profile, 5)).toBeNull();
    db.close();
  });
});
