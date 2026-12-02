import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { EXAMPLE_CLAIMS, placeholderProblems, runDoctor } from "../src/agent/doctor.js";
import { loadProfile, loadSettings } from "../src/config/loader.js";

describe("Onboarding checks", () => {
  it("flags every example value left in a copied profile", () => {
    const problems = placeholderProblems(loadProfile("examples/profile.example.yaml")).join(" | ");
    expect(problems).toMatch(/email/);
    expect(problems).toMatch(/Alex Morgan/);
    expect(problems).toMatch(/current_company/);
    expect(problems).toMatch(/resume section/);
    expect(problems).toMatch(/experience\.skills are the example's/);
    expect(problems).toMatch(/compensation is the example's/);
  });

  it("knows the made-up claims that init copies into the cover letter and answer bank", () => {
    const flat = (f: string) => fs.readFileSync(f, "utf8").replace(/\s+/g, " ");
    for (const claim of EXAMPLE_CLAIMS) {
      expect(flat("examples/cover-letter.example.md")).toContain(claim);
      expect(flat("examples/answer-bank.example.yaml")).toContain(claim);
    }
  });

  it("is not ready while the example cover letter, answer bank, skills or pay are left in (regression)", async () => {
    // Real name, email, phone, employer and school, but everything else still from init.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-doctor-"));
    const raw = YAML.parse(fs.readFileSync("examples/profile.example.yaml", "utf8"));
    Object.assign(raw.personal, { first_name: "Riya", last_name: "Kapoor", email: "riya@mailbox.test" });
    raw.personal.phone.number = "9123456789";
    raw.experience.current_company = "Nimbus Labs";
    for (const h of raw.experience.history) h.employer = "Nimbus Labs";
    for (const e of raw.experience.education) e.school = "Pune University";
    delete raw.resume;
    const cover = path.join(dir, "cover-letter.md");
    fs.copyFileSync("examples/cover-letter.example.md", cover);
    raw.documents.cover_letter_template = cover;
    const settings = loadSettings("settings.yaml");
    settings.profile_path = path.join(dir, "profile.yaml");
    settings.answer_bank_path = path.join(dir, "answer-bank.yaml");
    fs.copyFileSync("examples/answer-bank.example.yaml", settings.answer_bank_path);
    fs.writeFileSync(settings.profile_path, YAML.stringify(raw));

    let res = await runDoctor(settings);
    let real = res.checks.find((c) => c.id === "real_details");
    expect(res.ready).toBe(false);
    expect(real?.status).toBe("missing");
    expect(real?.detail).toMatch(/cover letter .* made-up claims/);
    expect(real?.detail).toMatch(/answer bank .* made-up claims/);
    expect(real?.detail).toMatch(/experience\.skills/);
    expect(real?.detail).toMatch(/compensation/);

    // The user's own letter, answers, skills and pay pass.
    fs.writeFileSync(cover, "Dear Hiring Team at {{company}},\n\nI build React and FastAPI products.\n\n{{job_paragraph}}\n");
    fs.writeFileSync(settings.answer_bank_path, "entries: {}\n");
    raw.experience.skills = { python: 3, react: 2 };
    raw.compensation = { INR: { expected: 1800000, period: "year" } };
    fs.writeFileSync(settings.profile_path, YAML.stringify(raw));
    res = await runDoctor(settings);
    real = res.checks.find((c) => c.id === "real_details");
    expect(real?.status).toBe("ok");
  });

  it("says exactly what to do on a fresh clone and after init", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-doctor-"));
    const settings = loadSettings("settings.yaml");
    settings.profile_path = path.join(dir, "profile.yaml");

    let res = await runDoctor(settings);
    expect(res.ready).toBe(false);
    expect(res.checks.find((c) => c.id === "profile")?.fix).toMatch(/init/);

    fs.copyFileSync("examples/profile.example.yaml", settings.profile_path);
    res = await runDoctor(settings);
    expect(res.ready).toBe(false);
    expect(res.checks.find((c) => c.id === "real_details")?.status).toBe("missing");
    expect(res.checks.find((c) => c.id === "resume:default")?.status).toBe("missing");
    expect(res.next).toMatch(/SETUP-GUIDE/);
  });
});
