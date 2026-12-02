import path from "node:path";
import { Locator, Page } from "playwright";
import { ResolvedField } from "../answers/resolver.js";
import { detectEmailCodePrompt } from "./email-code.js";
import { detectVisibleCaptcha } from "./template-detector.js";
import { SubmitOutcome } from "./types.js";

/**
 * Finds the resume file input. Never falls back to an arbitrary file input
 * when there are several (that could upload the resume as a cover letter).
 */
export async function findResumeInput(page: Page): Promise<Locator | null> {
  const specific = page.locator(
    'input[type="file"][id*="resume" i], input[type="file"][name*="resume" i]',
  );
  if ((await specific.count()) > 0) return specific.first();

  const all = page.locator('input[type="file"]');
  const n = await all.count();
  if (n === 1) return all.first();

  for (let i = 0; i < n; i++) {
    const loc = all.nth(i);
    const context = await loc
      .evaluate((el) => {
        const container = el.closest("fieldset, .field, [class*='upload'], div");
        return (container?.textContent ?? "").toLowerCase();
      })
      .catch(() => "");
    if (/resume|\bcv\b/.test(context) && !/cover letter/.test(context)) return loc;
  }
  return null;
}

export async function uploadResumeFile(page: Page, resumePath: string): Promise<boolean> {
  const input = await findResumeInput(page);
  if (!input) return false;
  await input.setInputFiles(path.resolve(resumePath));
  return true;
}

/**
 * True once the page shows the uploaded file (its name is listed) and no upload progress
 * bar is visible. Greenhouse uploads in the background; submitting earlier fails with
 * "Resume/CV is required".
 */
export async function waitForUpload(page: Page, filePath: string, timeoutMs = 30_000): Promise<boolean> {
  const name = path.basename(filePath).toLowerCase();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await page
      .evaluate((n) => {
        const text = (document.body?.innerText ?? "").toLowerCase();
        // Look for a progress indicator only around the resume field, not the whole page.
        const input = (document.querySelector('input[type="file"]#resume') ??
          document.querySelector('input[type="file"]#_systemfield_resume') ??
          document.querySelector('input[type="file"]')) as HTMLElement | null;
        let scope: HTMLElement | null = input;
        for (let i = 0; i < 4 && scope?.parentElement; i++) scope = scope.parentElement;
        const uploading =
          Array.from(
            (scope ?? document.body).querySelectorAll('[role="progressbar"], progress, [class*="progress"], [class*="upload"][class*="bar"]'),
          ).some((el) => (el as HTMLElement).offsetParent !== null);
        // Attached = the page lists the file name, or the file input holds the file.
        const held = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="file"]')).some((f) =>
          Array.from(f.files ?? []).some((x) => x.name.toLowerCase() === n),
        );
        return { listed: text.includes(n) || held, uploading };
      }, name)
      .catch(() => ({ listed: false, uploading: true }));
    if (state.listed && !state.uploading) return true;
    await page.waitForTimeout(500);
  }
  return false;
}

function norm(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Compares the intended value with what the page shows. Tolerates harmless
 * differences: phone formatting, and autocomplete expansions such as
 * "Bengaluru, India" → "Bengaluru, Karnataka, India".
 */
export function valuesMatch(expected: string, actual: string | null, field: ResolvedField): boolean {
  if (actual === null) return false;
  const e = norm(expected);
  const a = norm(actual);
  if (e === a) return true;

  const eDigits = expected.replace(/\D/g, "");
  if (eDigits.length >= 7 && eDigits === actual.replace(/\D/g, "")) return true;
  if (eDigits.length >= 7 && actual.replace(/\D/g, "").endsWith(eDigits.slice(-10))) return true;

  const isChoice =
    field.type.includes("select") ||
    field.field_name === "location" ||
    field.field_name === "_systemfield_location" ||
    field.section === "location_questions";
  if (isChoice && a.length >= 2) {
    if (a.includes(e) || e.includes(a)) return true;
    const firstPart = e.split(",")[0].trim();
    if (firstPart.length >= 3 && a.includes(firstPart)) return true;
  }
  return false;
}

export async function detectSubmitOutcome(
  page: Page,
  timeoutMs: number,
  validationSelector: string,
  /** visibleOnly: ignore hidden error templates some ATS forms keep in the page. */
  opts: { visibleOnly?: boolean } = {},
): Promise<SubmitOutcome> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await detectVisibleCaptcha(page)) {
      return { outcome: "captcha" };
    }

    const url = page.url().toLowerCase();
    const bodyText = await page
      .evaluate(() => document.body?.innerText?.toLowerCase() ?? "")
      .catch(() => "");

    if (
      url.includes("confirmation") ||
      bodyText.includes("application has been submitted") ||
      bodyText.includes("thank you for applying") ||
      bodyText.includes("application was submitted") ||
      bodyText.includes("application was successfully submitted") ||
      bodyText.includes("we've received your application") ||
      bodyText.includes("we have received your application")
    ) {
      return { outcome: "submitted", details: page.url() };
    }

    if (await detectEmailCodePrompt(page)) {
      return { outcome: "email_code" };
    }

    const errorText = await page
      .evaluate(([sel, visibleOnly]) => {
        for (const el of Array.from(document.querySelectorAll<HTMLElement>(sel as string))) {
          if (visibleOnly && el.offsetParent === null) continue;
          const t = el.textContent?.trim();
          if (t) return t;
        }
        return null;
      }, [validationSelector, Boolean(opts.visibleOnly)] as const)
      .catch(() => null);
    if (errorText) {
      return { outcome: "validation_error", details: errorText.slice(0, 300) };
    }

    await page.waitForTimeout(300);
  }

  return { outcome: "timeout", details: "Timed out waiting for confirmation" };
}
