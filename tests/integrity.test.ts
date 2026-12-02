import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { blockedStep, sealIntegrity, verifyIntegrity } from "../src/integrity.js";

function fakeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gh-integrity-"));
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(root, "settings.yaml"), "daily_cap: 50\n");
  fs.mkdirSync(path.join(root, "personal"));
  fs.writeFileSync(path.join(root, "personal", "profile.yaml"), "x: 1\n");
  return root;
}

describe("Code integrity lock", () => {
  it("passes when nothing changed and ignores personal/", () => {
    const root = fakeRepo();
    sealIntegrity(root);
    fs.writeFileSync(path.join(root, "personal", "profile.yaml"), "x: 2\n");
    expect(verifyIntegrity(root)).toMatchObject({ ok: true, sealed: true });
  });

  it("detects edited, added and deleted protected files", () => {
    const root = fakeRepo();
    sealIntegrity(root);
    fs.writeFileSync(path.join(root, "src", "a.ts"), "export const a = 2; // 'fixed' by an agent\n");
    fs.writeFileSync(path.join(root, "src", "new.ts"), "export {};\n");
    fs.rmSync(path.join(root, "settings.yaml"));
    const r = verifyIntegrity(root);
    expect(r.ok).toBe(false);
    expect(r).toMatchObject({ modified: ["src/a.ts"], added: ["src/new.ts"], removed: ["settings.yaml"] });
    const step = blockedStep(r);
    expect(step.step).toBe("blocked_code_modified");
    expect(step.restore).toContain("git checkout -- src/a.ts settings.yaml");
  });

  it("refuses to seal from a non-interactive shell (how agents run commands)", () => {
    let failed = false;
    try {
      // An agent's shell has no TTY; no AI tool is exempt (CLAUDECODE is ignored).
      execFileSync("npx", ["tsx", "src/integrity.ts", "seal"], {
        stdio: "pipe",
        env: { ...process.env, CLAUDECODE: "1" },
      });
    } catch (err) {
      failed = true;
      expect(String((err as { stderr?: Buffer }).stderr)).toMatch(/Refusing to seal/);
    }
    expect(failed).toBe(true);
  }, 60_000);

  it("the repo itself matches its seal", () => {
    expect(verifyIntegrity(".").ok).toBe(true);
  });
});
