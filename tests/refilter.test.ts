import { describe, expect, it } from "vitest";
import { loadProfile } from "../src/config/loader.js";
import { GreenhouseRepo } from "../src/db/queries.js";
import { openDatabase } from "../src/db/schema.js";
import { runHardFilterPass } from "../src/matching/triage.js";

describe("Re-filtering after a preference change", () => {
  it("unlocks newly allowed titles, keeps scores, and never touches applied jobs", () => {
    const db = openDatabase(":memory:");
    const repo = new GreenhouseRepo(db);
    const profile = loadProfile("examples/profile.example.yaml"); // onsite: Bengaluru, Hyderabad
    repo.upsertBoard({ token: "acme", name: "Acme" });
    const job = (id: number, title: string) =>
      repo.upsertJob({ board_token: "acme", job_id: id, title, location: "Bengaluru, India", content: "", content_hash: `h${id}`, offices_json: "[]", updated_at: "2026-11-28T00:00:00Z", apply_url: "https://x" });
    job(1, "Software Engineer, Staff Platform");
    job(2, "Senior Software Engineer");

    runHardFilterPass(repo, profile);
    const result = (id: number) =>
      repo.db.prepare("SELECT filter_result, triage_score FROM job_evaluations WHERE job_id = ?").get(id) as { filter_result: string; triage_score: number | null };
    expect(result(1).filter_result).toBe("reject");
    expect(result(2).filter_result).toBe("pass");

    // Job 2 was scored and applied to.
    repo.recordTriage({ board_token: "acme", job_id: 2, triage_score: 88, remote_scope: "none", sponsorship: "unspecified", resume_variant: "default", reason: "fit", model: "agent" });
    repo.upsertApplication({ board_token: "acme", job_id: 2, status: "submitted", submitted_at: new Date().toISOString() });

    profile.preferences.excluded_title_terms = profile.preferences.excluded_title_terms.filter((t) => t !== "Staff");
    const res = runHardFilterPass(repo, profile);
    expect(res.refiltered).toBe(1);
    expect(result(1).filter_result).toBe("pass");
    expect(result(2)).toEqual({ filter_result: "pass", triage_score: 88 });
    db.close();
  });
});

describe("Company blacklist", () => {
  it("rejects excluded companies by name, board token or prefix, and nothing else", async () => {
    const { runHardFilters } = await import("../src/matching/hard-filters.js");
    const profile = loadProfile("examples/profile.example.yaml");
    profile.preferences.excluded_companies = ["Wipro", "HCL", "Consultancy"];
    const repo = { hasApplication: () => false } as never;
    const check = (name: string, token: string) =>
      runHardFilters({ board_token: token, company_name: name, title: "Senior Software Engineer", location: "Bengaluru, India", offices_json: "[]", content: "", content_hash: "h" } as never, profile, repo);
    expect(check("Wipro Digital", "wiprodigital").reason).toBe("excluded_company:Wipro");
    expect(check("HCLTech", "hcltech").reason).toBe("excluded_company:HCL");
    expect(check("Acme Consultancy", "acmeconsultancy").reason).toBe("excluded_company:Consultancy");
    expect(check("ChargePoint", "chargepoint").pass).toBe(true);
  });
});
