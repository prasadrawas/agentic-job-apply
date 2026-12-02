/**
 * Filler for the current job-boards.greenhouse.io React form: react-select comboboxes
 * (static and async search), checkbox groups, file inputs, and the read-back used to verify
 * every value before submitting.
 */
import path from "node:path";
import { Locator, Page } from "playwright";
import { ResolvedField } from "../../answers/resolver.js";
import { detectSubmitOutcome, uploadResumeFile } from "../common.js";
import { SubmitOutcome, TemplateFiller } from "../types.js";

/** API field names whose DOM id differs on the job-boards (React) form. */
const ID_ALIASES: Record<string, string> = {
  location: "candidate-location",
};

function cssId(id: string): string {
  return `[id="${id.replace(/"/g, '\\"')}"]`;
}

async function findFieldLocator(page: Page, field: ResolvedField): Promise<Locator | null> {
  const ids = [ID_ALIASES[field.field_name], field.field_name].filter(Boolean) as string[];
  for (const id of ids) {
    const byId = page.locator(cssId(id));
    if ((await byId.count()) > 0) return byId.first();
  }
  const byName = page.locator(`[name="${field.field_name}"]`);
  if ((await byName.count()) > 0) return byName.first();

  // Only accept label matches that resolve to a real form control.
  const byLabel = page
    .getByLabel(field.label, { exact: false })
    .and(page.locator("input, textarea, select, [role='combobox']"));
  if ((await byLabel.count()) > 0) return byLabel.first();
  return null;
}

function optionScore(text: string, value: string): number {
  const t = text.toLowerCase().replace(/\s+/g, " ").trim();
  const v = value.toLowerCase().replace(/\s+/g, " ").trim();
  const head = v.split(",")[0].trim();
  if (t === v) return 100;
  if (t.startsWith(`${v} `) || t.startsWith(`${v},`) || t.startsWith(`${v}+`)) return 90;
  if (t === head || t.startsWith(`${head},`) || t.startsWith(`${head} `) || t.startsWith(`${head}+`)) return 80;
  const escaped = v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`(^|[^a-z])${escaped}([^a-z]|$)`).test(t)) return 50;
  return 0;
}

async function clickBestVisibleOption(page: Page, value: string, waitMs: number): Promise<boolean> {
  // Only visible options: some widgets (phone country picker) keep hidden role=option lists.
  const options = page.locator('[role="option"]:visible');
  await options.first().waitFor({ state: "visible", timeout: waitMs }).catch(() => undefined);
  const texts = await options.allInnerTexts().catch(() => [] as string[]);
  let best = -1;
  let bestScore = 0;
  texts.forEach((t, i) => {
    const sc = optionScore(t, value);
    if (sc > bestScore) {
      bestScore = sc;
      best = i;
    }
  });
  if (best < 0) return false;
  await options.nth(best).click();
  return true;
}

/** Picks an option in a react-select style combobox (static list or async search). */
export async function selectComboboxOption(page: Page, loc: Locator, value: string): Promise<boolean> {
  await loc.click();
  if (await clickBestVisibleOption(page, value, 1500)) return true;
  // Async search widgets (e.g. location) only react to real keystrokes.
  const query = value.length > 30 ? value.split(",")[0].trim() : value;
  await loc.fill("");
  await loc.pressSequentially(query, { delay: 80 });
  if (await clickBestVisibleOption(page, value, 5000)) return true;
  // Retry with just the first segment ("Pune, India" → "Pune").
  const head = value.split(",")[0].trim();
  if (head !== query) {
    await loc.fill("");
    await loc.pressSequentially(head, { delay: 80 });
    if (await clickBestVisibleOption(page, head, 5000)) return true;
  }
  await page.keyboard.press("Escape").catch(() => undefined);
  return false;
}

/** Text shown for a combobox's selected value (react-select keeps the input empty). */
async function comboboxDisplayText(loc: Locator): Promise<string | null> {
  const val = await loc.inputValue().catch(() => "");
  if (val) return val;
  return loc
    .evaluate((el) => {
      let node: HTMLElement | null = el as HTMLElement;
      for (let i = 0; i < 5 && node; i++) {
        node = node.parentElement;
        const single = node?.querySelector('[class*="single-value"], [class*="singleValue"]');
        if (single?.textContent?.trim()) return single.textContent.trim();
        const multi = node?.querySelectorAll('[class*="multi-value__label"], [class*="multiValue"]');
        if (multi && multi.length > 0) {
          return Array.from(multi).map((m) => m.textContent?.trim()).join(", ");
        }
      }
      return null;
    })
    .catch(() => null);
}

export class NewFormFiller implements TemplateFiller {
  readonly template = "new" as const;

  async uploadResume(page: Page, resumePath: string): Promise<boolean> {
    return uploadResumeFile(page, resumePath);
  }

  async fillField(page: Page, field: ResolvedField): Promise<boolean> {
    if (field.type === "input_file") {
      if (field.value === "__RESUME__") return true; // uploaded separately
      const loc = await findFieldLocator(page, field);
      if (!loc) return false;
      await loc.setInputFiles(path.resolve(field.value));
      return true;
    }

    // Checkbox group (multi-select rendered as checkboxes: id="question_X[]_<optionId>").
    if (field.type === "multi_value_multi_select") {
      const base = field.field_name.replace(/\[\]$/, "");
      const group = page.locator(`input[type="checkbox"][name="${base}[]"]`);
      if ((await group.count()) > 0) {
        const byValue = field.option_value
          ? page.locator(cssId(`${base}[]_${field.option_value}`))
          : null;
        if (byValue && (await byValue.count()) > 0) {
          await byValue.first().check({ force: true });
          return true;
        }
        const byLabel = page.getByRole("checkbox", { name: field.value, exact: false }).first();
        if ((await byLabel.count()) > 0) {
          await byLabel.check({ force: true });
          return true;
        }
        return false;
      }
    }

    const loc = await findFieldLocator(page, field);
    if (!loc) return false;

    const tag = await loc.evaluate((el) => el.tagName.toLowerCase());
    const role = await loc.getAttribute("role");

    if (tag === "select") {
      await loc.selectOption({ label: field.value }).catch(async () => {
        if (field.option_value) await loc.selectOption(field.option_value);
      });
      return true;
    }

    if (role === "combobox" || field.type.startsWith("multi_value")) {
      return selectComboboxOption(page, loc, field.value);
    }

    const inputType = (await loc.getAttribute("type"))?.toLowerCase();
    if (inputType === "checkbox") {
      const shouldCheck = ["yes", "true", "1"].includes(field.value.toLowerCase()) || field.value.length > 3;
      if (shouldCheck) await loc.check({ force: true });
      else await loc.uncheck({ force: true });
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

    if (field.type === "multi_value_multi_select") {
      const base = field.field_name.replace(/\[\]$/, "");
      const group = page.locator(`input[type="checkbox"][name="${base}[]"]`);
      if ((await group.count()) > 0) {
        if (field.option_value) {
          const box = page.locator(cssId(`${base}[]_${field.option_value}`));
          if ((await box.count()) > 0) return (await box.first().isChecked()) ? field.value : "";
        }
        const anyChecked = await group.evaluateAll((els) =>
          els.some((e) => (e as HTMLInputElement).checked),
        );
        return anyChecked ? field.value : "";
      }
    }

    const loc = await findFieldLocator(page, field);
    if (!loc) return null;

    const tag = await loc.evaluate((el) => el.tagName.toLowerCase());
    const role = await loc.getAttribute("role");

    if (tag === "select") {
      return loc.evaluate((el) => {
        const sel = el as HTMLSelectElement;
        return sel.selectedOptions[0]?.text ?? sel.value;
      });
    }
    if (role === "combobox") return comboboxDisplayText(loc);

    const inputType = (await loc.getAttribute("type"))?.toLowerCase();
    if (inputType === "checkbox" || inputType === "radio") {
      return (await loc.isChecked()) ? field.value : "No";
    }
    return loc.inputValue();
  }

  async findUnresolvedRequiredFields(page: Page, resolved: ResolvedField[]): Promise<string[]> {
    const known = new Set<string>();
    for (const r of resolved) {
      known.add(r.field_name.replace(/\[\]$/, ""));
      if (ID_ALIASES[r.field_name]) known.add(ID_ALIASES[r.field_name]);
    }
    return page.evaluate((knownIds) => {
      const knownSet = new Set(knownIds);
      const missing: string[] = [];
      const els = document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
        "input[required], textarea[required], select[required], [aria-required='true']",
      );
      for (const el of els) {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        if (rect.width === 0 || rect.height === 0 || style.display === "none" || style.visibility === "hidden") {
          continue;
        }
        if ((el as HTMLInputElement).disabled || el.getAttribute("aria-disabled") === "true") continue;
        const raw = el.id || el.name;
        if (!raw) continue; // react-select's internal mirror inputs
        const key = raw.replace(/\[\]_.*$/, "").replace(/\[\]$/, "");
        if (knownSet.has(key)) continue;
        if (el instanceof HTMLInputElement && el.type === "checkbox") {
          const group = document.querySelectorAll<HTMLInputElement>(`input[name="${el.name}"]`);
          if (Array.from(group).some((g) => g.checked)) continue;
          missing.push(key);
          continue;
        }
        if (el.getAttribute("role") === "combobox") {
          // A selected react-select value is rendered beside the (empty) input.
          let node: HTMLElement | null = el;
          let selected = false;
          for (let i = 0; i < 5 && node && !selected; i++) {
            node = node.parentElement;
            selected = Boolean(node?.querySelector('[class*="single-value"], [class*="multi-value"]'));
          }
          if (selected) continue;
        }
        if ("value" in el && !el.value) missing.push(key);
      }
      return [...new Set(missing)];
    }, [...known]);
  }

  async submit(page: Page): Promise<void> {
    // An open dropdown menu (e.g. Discipline) can sit over the button and swallow the click.
    await page.keyboard.press("Escape").catch(() => undefined);
    await page.locator("body").click({ position: { x: 5, y: 5 } }).catch(() => undefined);
    const submitBtn = page.locator('button[type="submit"], input[type="submit"]').first();
    await submitBtn.scrollIntoViewIfNeeded().catch(() => undefined);
    await submitBtn.click({ timeout: 15_000 });
  }

  async detectOutcome(page: Page, timeoutMs = 15000): Promise<SubmitOutcome> {
    return detectSubmitOutcome(page, timeoutMs, '[role="alert"], .field-error, .error-message, .helper-text--error');
  }
}
