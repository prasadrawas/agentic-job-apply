import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GreenhouseRepo } from "../src/db/queries.js";
import { openDatabase } from "../src/db/schema.js";
import { GreenhouseApiClient } from "../src/discovery/greenhouse-api.js";
import { ashbyTokenVariants, discoverBoards, pendingCandidates, tokenVariants } from "../src/discovery/discover.js";

describe("Board discovery from company names", () => {
  it("tries the common Greenhouse token shapes", () => {
    expect(tokenVariants("Door Dash")).toEqual(["doordash", "doordashindia", "doordashinc", "doordashhq", "doordashcareers", "doordashjobs"]);
  });

  it("keeps the first live token, remembers misses, and doesn't retry them", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-disc-"));
    const file = path.join(dir, "candidates.txt");
    fs.writeFileSync(file, "# comment\nacme\nnobody\n");
    const db = openDatabase(":memory:");
    const repo = new GreenhouseRepo(db);
    const calls: string[] = [];
    const api = {
      fetchBoardMeta: async (t: string) => {
        calls.push(t);
        return t === "acmeindia" ? { exists: true, name: "Acme" } : { exists: false, name: null };
      },
    } as unknown as GreenhouseApiClient;

    const res = await discoverBoards(repo, api, { file });
    expect(res.found).toEqual([{ name: "acme", token: "acmeindia", board: "Acme" }]);
    expect(calls).toEqual([
      "acme",
      "acmeindia",
      ...ashbyTokenVariants("acme"),
      ...tokenVariants("nobody"),
      ...ashbyTokenVariants("nobody"),
    ]);
    expect(pendingCandidates(repo, file)).toEqual([]);

    calls.length = 0;
    expect((await discoverBoards(repo, api, { file })).names_checked).toBe(0);
    expect(calls).toEqual([]);
    db.close();
  });

});
