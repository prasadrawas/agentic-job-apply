import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { placeFile, safeName, strayPersonalFiles } from "../src/setup/files.js";

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gh-files-"));
  fs.mkdirSync(path.join(root, "personal"));
  // A real-looking profile with comments, to prove they survive path updates.
  fs.copyFileSync("examples/profile.example.yaml", path.join(root, "personal", "profile.yaml"));
  const inbox = fs.mkdtempSync(path.join(os.tmpdir(), "gh-inbox-"));
  const file = (name: string, content: string | Buffer) => {
    const p = path.join(inbox, name);
    fs.writeFileSync(p, content);
    return p;
  };
  const profile = () => YAML.parse(fs.readFileSync(path.join(root, "personal", "profile.yaml"), "utf8"));
  return { root, file, profile };
}

describe("add-file: user files always land in the right place", () => {
  it("puts a resume in personal/documents/ with a safe name and updates the profile path", () => {
    const { root, file, profile } = setup();
    const res = placeFile("resume", file("Jane Doe CV (1).PDF", "%PDF-1.4"), { root });
    expect(res.copied_to).toBe("personal/documents/jane_doe_cv_1.pdf");
    expect(fs.existsSync(path.join(root, res.copied_to))).toBe(true);
    expect(profile().documents.resumes.default).toBe("personal/documents/jane_doe_cv_1.pdf");
    expect(fs.readFileSync(path.join(root, "personal", "profile.yaml"), "utf8")).toContain("# EXAMPLE PROFILE");
  });

  it("never overwrites a different file unless told to, and adds variants", () => {
    const { root, file, profile } = setup();
    placeFile("resume", file("resume.pdf", "%PDF-1.4 a"), { root });
    expect(() => placeFile("resume", file("resume.pdf", "%PDF-1.4 b"), { root })).toThrow(/--replace/);
    placeFile("resume", file("resume.pdf", "%PDF-1.4 b"), { root, replace: true });
    placeFile("resume", file("ai resume.pdf", "%PDF-1.4 c"), { root, variant: "ai" });
    expect(profile().documents.resumes).toMatchObject({
      default: "personal/documents/resume.pdf",
      ai: "personal/documents/ai_resume.pdf",
    });
  });

  it("validates content and refuses wrong file types", () => {
    const { root, file } = setup();
    expect(() => placeFile("resume", file("resume.docx", "x"), { root })).toThrow(/\.pdf/);
    expect(() => placeFile("answer-bank", file("bank.yaml", "entries: 5"), { root })).toThrow();
    expect(() => placeFile("resume-template", file("cv.tex", "\\documentclass{article}"), { root })).toThrow(/<<SUMMARY>>/);
  });

  it("places templates, cover letters and answer banks and records their paths", () => {
    const { root, file, profile } = setup();
    const tpl = fs.readFileSync("templates/resume-template.tex", "utf8");
    expect(placeFile("resume-template", file("My CV.tex", tpl), { root }).copied_to).toBe("personal/templates/my_cv.tex");
    expect(profile().resume.template).toBe("personal/templates/my_cv.tex");
    placeFile("cover-letter", file("letter.txt", "Dear {{company}}"), { root });
    expect(profile().documents.cover_letter_template).toBe("personal/documents/cover-letter.md");
    expect(placeFile("answer-bank", file("bank.yml", "entries: {}\n"), { root }).copied_to).toBe("personal/answer-bank.yaml");
  });

  it("names files safely and spots strays in the repo root", () => {
    expect(safeName("My Résumé – 2026 FINAL.PDF")).toBe("my_r_sum_2026_final.pdf");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gh-stray-"));
    fs.writeFileSync(path.join(root, "resume.pdf"), "x");
    fs.writeFileSync(path.join(root, "profile.yaml"), "x");
    fs.writeFileSync(path.join(root, "README.md"), "x");
    expect(strayPersonalFiles(root).sort()).toEqual(["profile.yaml", "resume.pdf"]);
  });
});
