/**
 * Filler for the older boards.greenhouse.io form template (plain inputs and <select>s).
 */
import path from "node:path";
import { Locator, Page } from "playwright";
import { ResolvedField } from "../../answers/resolver.js";
import { detectSubmitOutcome, uploadResumeFile } from "../common.js";
import { SubmitOutcome, TemplateFiller } from "../types.js";

async function findLegacyLocator(
  page: Page,
  field: ResolvedField,
): Promise<Locator | null> {
  const candidates = [
    `[name="job_application[${field.field_name}]"]`,
    `[id="${field.field_name}"]`,
    `[id="job_application_${field.field_name}"]`,
    `[name="${field.field_name}"]`,
  ];

  for (const sel of candidates) {
    const loc = page.locator(sel);
    if ((await loc.count()) > 0) return loc.first();
  }

  const byLabel = page.getByLabel(field.label, { exact: false });
  if ((await byLabel.count()) > 0) return byLabel.first();

  return null;
}

export class LegacyFormFiller implements TemplateFiller {
  readonly template = "legacy" as const;

  async uploadResume(page: Page, resumePath: string): Promise<boolean> {
    return uploadResumeFile(page, resumePath);
  }

  async fillField(page: Page, field: ResolvedField): Promise<boolean> {
    if (field.type === "input_file") {
      if (field.value === "__RESUME__") {
        return true;
      }
      const loc = await findLegacyLocator(page, field);
      if (!loc) return false;
      await loc.setInputFiles(path.resolve(field.value));
      return true;
    }

    const loc = await findLegacyLocator(page, field);
    if (!loc) return false;

    const tag = await loc.evaluate((el) => el.tagName.toLowerCase());
    if (tag === "select") {
      await loc.selectOption({ label: field.value }).catch(async () => {
        if (field.option_value) await loc.selectOption(field.option_value);
      });
      return true;
    }

    const inputType = (await loc.getAttribute("type"))?.toLowerCase();
    if (inputType === "checkbox") {
      const shouldCheck = ["yes", "true", "1"].includes(
        field.value.toLowerCase(),
      );
      if (shouldCheck) await loc.check();
      else await loc.uncheck();
      return true;
    }

    if (inputType === "radio") {
      const radioByLabel = page.getByLabel(field.value, { exact: false }).first();
      if ((await radioByLabel.count()) > 0) {
        await radioByLabel.check();
        return true;
      }
      await loc.check();
      return true;
    }

    // Never let the browser silently truncate an answer.
    const maxLength = Number((await loc.getAttribute("maxlength")) ?? 0);
    if (maxLength > 0 && field.value.length > maxLength) {
      throw new Error(`answer_too_long: ${field.field_name} allows ${maxLength} chars, answer has ${field.value.length}`);
    }
    await loc.fill(field.value);
    return true;
  }

  async readBackField(page: Page, field: ResolvedField): Promise<string | null> {
    if (field.type === "input_file") return field.value;
    const loc = await findLegacyLocator(page, field);
    if (!loc) return null;

    const tag = await loc.evaluate((el) => el.tagName.toLowerCase());
    if (tag === "select") {
      return loc.evaluate((el) => {
        const sel = el as HTMLSelectElement;
        return sel.selectedOptions[0]?.text ?? sel.value;
      });
    }

    const inputType = (await loc.getAttribute("type"))?.toLowerCase();
    if (inputType === "checkbox" || inputType === "radio") {
      return (await loc.isChecked()) ? "Yes" : "No";
    }

    return loc.inputValue();
  }

  async findUnresolvedRequiredFields(
    page: Page,
    resolved: ResolvedField[],
  ): Promise<string[]> {
    const resolvedSet = new Set(resolved.map((r) => r.field_name));
    return page.evaluate((known) => {
      const knownSet = new Set(known);
      const missing: string[] = [];
      const els = document.querySelectorAll<
        HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
      >("input[required], textarea[required], select[required]");

      for (const el of els) {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        if (
          rect.width === 0 ||
          rect.height === 0 ||
          style.display === "none" ||
          style.visibility === "hidden"
        ) {
          continue;
        }
        const rawName = el.name || el.id;
        const normalized = rawName.replace(/^job_application\[(.*)\]$/, "$1");
        if (!normalized || knownSet.has(normalized) || knownSet.has(rawName)) {
          continue;
        }
        if ("value" in el && !el.value) {
          missing.push(normalized);
        }
      }
      return missing;
    }, [...resolvedSet]);
  }

  async submit(page: Page): Promise<void> {
    const submitBtn = page
      .locator('#submit_app, input[type="submit"], button[type="submit"]')
      .first();
    await submitBtn.click();
  }

  async detectOutcome(page: Page, timeoutMs = 15000): Promise<SubmitOutcome> {
    return detectSubmitOutcome(page, timeoutMs, ".field_with_errors .error, #error_explanation, .error");
  }
}
