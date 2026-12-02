/**
 * Filler for Ashby hosted application forms (jobs.ashbyhq.com/<site>/<id>/application).
 */
import path from "node:path";
import { Locator, Page } from "playwright";
import { ResolvedField } from "../../answers/resolver.js";
import { detectSubmitOutcome, uploadResumeFile } from "../common.js";
import { SPAM_FLAG, SubmitOutcome, TemplateFiller } from "../types.js";

function escapeAttr(val: string): string {
  return val.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

async function findFieldContainer(page: Page, fieldName: string): Promise<Locator | null> {
  const esc = escapeAttr(fieldName);
  const byLabel = page.locator(
    `.ashby-application-form-field-entry:has(label[for="${esc}"]), fieldset:has(label[for="${esc}"])`,
  );
  if ((await byLabel.count()) > 0) return byLabel.first();
  return null;
}

async function findDirectInput(page: Page, field: ResolvedField): Promise<Locator | null> {
  const esc = escapeAttr(field.field_name);
  const candidates = [
    `[name="${esc}"]`,
    `[id="${esc}"]`,
    `[name$="_${esc}"]`,
  ];
  for (const sel of candidates) {
    const loc = page.locator(sel);
    if ((await loc.count()) > 0) return loc.first();
  }
  const container = await findFieldContainer(page, field.field_name);
  if (container) {
    const inner = container.locator("input, textarea, select");
    if ((await inner.count()) > 0) return inner.first();
  }
  return null;
}

/**
 * Ashby uploads a file as soon as it is picked. Until the upload finishes, the file row shows a
 * spinner (`svg.loadingSvg`) instead of its delete button; clicking Submit before that left the
 * real Submit button spinning and the application unconfirmed. The shared `waitForUpload` only
 * looks for progress bars, so it can't see this spinner.
 */
async function ashbyUploadsDone(page: Page, timeoutMs = 60_000): Promise<boolean> {
  await page.waitForTimeout(300); // the spinner row appears a moment after the file is set
  return page
    .waitForFunction(
      () => document.querySelectorAll(".ashby-application-form-input-file-item .loadingSvg").length === 0,
      undefined,
      { timeout: timeoutMs, polling: 250 },
    )
    .then(
      () => true,
      () => false,
    );
}

export class AshbyFormFiller implements TemplateFiller {
  readonly template = "ashby" as const;

  async uploadResume(page: Page, resumePath: string): Promise<boolean> {
    const abs = path.resolve(resumePath);
    await page
      .locator('input[type="file"]#_systemfield_resume, input[type="file"]')
      .first()
      .waitFor({ state: "attached", timeout: 5000 })
      .catch(() => {});
    const resumeInput = page.locator('input[type="file"]#_systemfield_resume');
    if ((await resumeInput.count()) > 0) {
      await resumeInput.first().setInputFiles(abs);
    } else {
      const ok = await uploadResumeFile(page, resumePath);
      if (!ok) return false;
    }
    if (!(await ashbyUploadsDone(page))) {
      throw new Error("resume_upload_incomplete: the resume was still uploading after 60 s; nothing was submitted");
    }

    // Wait briefly if Ashby shows a resume-parsing indicator (Lesson L4).
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const busy = await page
        .evaluate(() => {
          const entry = document.querySelector('#_systemfield_resume')?.closest(".ashby-application-form-field-entry");
          const scope = entry ?? document.body;
          const text = (scope.textContent ?? "").toLowerCase();
          const hasBar = Array.from(scope.querySelectorAll('[role="progressbar"], progress')).some(
            (el) => (el as HTMLElement).offsetParent !== null,
          );
          return hasBar || text.includes("parsing") || text.includes("analyzing");
        })
        .catch(() => false);
      if (!busy) break;
      await page.waitForTimeout(400);
    }
    return true;
  }

  async fillField(page: Page, field: ResolvedField): Promise<boolean> {
    if (field.type === "input_file") {
      if (field.value === "__RESUME__") return true;
      const container = await findFieldContainer(page, field.field_name);
      const fileLoc = container
        ? container.locator('input[type="file"]').first()
        : page.locator(`input[type="file"][id="${escapeAttr(field.field_name)}"]`).first();
      if ((await fileLoc.count()) === 0) return false;
      await fileLoc.setInputFiles(path.resolve(field.value));
      return ashbyUploadsDone(page);
    }

    const container = await findFieldContainer(page, field.field_name);

    // 1. Boolean Yes/No widget (.ashby-application-form-input-yesno)
    if (container && (await container.locator(".ashby-application-form-input-yesno").count()) > 0) {
      const wantYes = ["yes", "true", "1"].includes(field.value.toLowerCase()) ||
        field.option_value?.toLowerCase() === "true";
      const btnText = wantYes ? /^yes$/i : /^no$/i;
      const btn = container.locator(".ashby-application-form-input-yesno button").filter({ hasText: btnText }).first();
      if ((await btn.count()) > 0) {
        await btn.click();
        return true;
      }
    }

    // 2. Autocomplete / Location combobox (Lessons L2, L3)
    const combo = container
      ? container.locator('input.ashby-application-form-input-autocomplete, input[role="combobox"]')
      : page.locator(`[id="${escapeAttr(field.field_name)}"][role="combobox"]`);
    if ((await combo.count()) > 0) {
      const input = combo.first();
      const city = field.value.split(",")[0].trim() || field.value;
      for (let attempt = 0; attempt < 2; attempt++) {
        await page.bringToFront().catch(() => {});
        await input.click();
        await input.fill("");
        await input.pressSequentially(city, { delay: 30 });
        const option = page.locator('[role="option"], [role="listbox"] li').first();
        try {
          await option.waitFor({ state: "visible", timeout: 4000 });
          const matching = page
            .locator('[role="option"], [role="listbox"] li')
            .filter({ hasText: new RegExp(city.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") })
            .first();
          if ((await matching.count()) > 0) {
            await matching.click();
          } else {
            await option.click();
          }
          return true;
        } catch {
          // Retry once in case the dropdown didn't open on first attempt
        }
      }
      // Fallback: leave typed value if no dropdown options appeared (e.g. offline/static fixture)
      await input.fill(field.value);
      return true;
    }

    // 3. Radio group
    const esc = escapeAttr(field.field_name);
    if (field.type === "multi_value_single_select") {
      const radios = container
        ? container.locator('input[type="radio"]')
        : page.locator(`input[type="radio"][name$="${esc}"]`);
      if ((await radios.count()) > 0) {
        const count = await radios.count();
        for (let i = 0; i < count; i++) {
          const r = radios.nth(i);
          const val = (await r.getAttribute("value")) ?? "";
          const id = await r.getAttribute("id");
          const labelText = id
            ? (await page.locator(`label[for="${escapeAttr(id)}"]`).first().textContent().catch(() => "")) ?? ""
            : "";
          if (
            (field.option_value && val === field.option_value) ||
            labelText.trim().toLowerCase() === field.value.trim().toLowerCase() ||
            val.trim().toLowerCase() === field.value.trim().toLowerCase()
          ) {
            await r.check({ force: true });
            return true;
          }
        }
        return false;
      }
    }

    // 4. Checkbox group (including single-option multi_value_multi_select)
    if (field.type === "multi_value_multi_select") {
      const checkboxes = container
        ? container.locator('input[type="checkbox"]')
        : page.locator(`input[type="checkbox"][name$="${esc}"]`);
      if ((await checkboxes.count()) > 0) {
        const wanted = field.value.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
        const count = await checkboxes.count();
        let matchedAny = false;
        for (let i = 0; i < count; i++) {
          const cb = checkboxes.nth(i);
          const val = ((await cb.getAttribute("value")) ?? "").trim().toLowerCase();
          const id = await cb.getAttribute("id");
          const labelText = (id
            ? (await page.locator(`label[for="${escapeAttr(id)}"]`).first().textContent().catch(() => "")) ?? ""
            : ""
          ).trim().toLowerCase();
          if (wanted.includes(val) || wanted.includes(labelText)) {
            await cb.check({ force: true });
            matchedAny = true;
          }
        }
        return matchedAny;
      }
    }

    // 5. Direct input / textarea / select / single checkbox
    const loc = await findDirectInput(page, field);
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
      const shouldCheck = ["yes", "true", "1"].includes(field.value.toLowerCase());
      if (shouldCheck) await loc.check({ force: true });
      else await loc.uncheck({ force: true });
      return true;
    }

    const maxLength = Number((await loc.getAttribute("maxlength")) ?? 0);
    if (maxLength > 0 && field.value.length > maxLength) {
      throw new Error(
        `answer_too_long: ${field.field_name} allows ${maxLength} chars, answer has ${field.value.length}`,
      );
    }
    await loc.fill(field.value);
    return true;
  }

  async readBackField(page: Page, field: ResolvedField): Promise<string | null> {
    if (field.type === "input_file") return field.value;
    const container = await findFieldContainer(page, field.field_name);

    if (container && (await container.locator(".ashby-application-form-input-yesno").count()) > 0) {
      return container.evaluate((el) => {
        const buttons = Array.from(el.querySelectorAll(".ashby-application-form-input-yesno button"));
        for (const b of buttons) {
          const pressed = b.getAttribute("aria-pressed") === "true" ||
            b.getAttribute("data-selected") === "true" ||
            /active|selected/i.test(b.className);
          if (pressed) return b.textContent?.trim() ?? null;
        }
        const cb = el.querySelector<HTMLInputElement>('input[type="checkbox"]');
        if (cb) return cb.checked ? "Yes" : "No";
        return null;
      });
    }

    const esc = escapeAttr(field.field_name);
    if (field.type === "multi_value_single_select") {
      const radios = container
        ? container.locator('input[type="radio"]')
        : page.locator(`input[type="radio"][name$="${esc}"]`);
      if ((await radios.count()) > 0) {
        const count = await radios.count();
        for (let i = 0; i < count; i++) {
          const r = radios.nth(i);
          if (await r.isChecked()) {
            const id = await r.getAttribute("id");
            if (id) {
              const lbl = await page.locator(`label[for="${escapeAttr(id)}"]`).first().textContent().catch(() => null);
              if (lbl?.trim()) return lbl.trim();
            }
            return (await r.getAttribute("value")) ?? null;
          }
        }
        return null;
      }
    }

    if (field.type === "multi_value_multi_select") {
      const checkboxes = container
        ? container.locator('input[type="checkbox"]')
        : page.locator(`input[type="checkbox"][name$="${esc}"]`);
      if ((await checkboxes.count()) > 0) {
        const checked: string[] = [];
        const count = await checkboxes.count();
        for (let i = 0; i < count; i++) {
          const cb = checkboxes.nth(i);
          if (await cb.isChecked()) {
            const id = await cb.getAttribute("id");
            const lbl = id
              ? await page.locator(`label[for="${escapeAttr(id)}"]`).first().textContent().catch(() => null)
              : null;
            checked.push((lbl?.trim() || (await cb.getAttribute("value")) || "").trim());
          }
        }
        return checked.length > 0 ? checked.join(", ") : null;
      }
    }

    const combo = container
      ? container.locator('input.ashby-application-form-input-autocomplete, input[role="combobox"]')
      : page.locator(`[id="${esc}"][role="combobox"]`);
    if ((await combo.count()) > 0) {
      return combo.first().inputValue();
    }

    const loc = await findDirectInput(page, field);
    if (!loc) return null;

    const tag = await loc.evaluate((el) => el.tagName.toLowerCase());
    if (tag === "select") {
      return loc.evaluate((el) => {
        const sel = el as HTMLSelectElement;
        return sel.selectedOptions[0]?.text ?? sel.value;
      });
    }

    const inputType = (await loc.getAttribute("type"))?.toLowerCase();
    if (inputType === "checkbox") {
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
      const entries = document.querySelectorAll(
        ".ashby-application-form-field-entry, fieldset",
      );

      for (const entry of entries) {
        const rect = entry.getBoundingClientRect();
        const style = window.getComputedStyle(entry);
        if (
          rect.width === 0 ||
          rect.height === 0 ||
          style.display === "none" ||
          style.visibility === "hidden"
        ) {
          continue;
        }

        const label = entry.querySelector("label.ashby-application-form-question-title, label");
        const labelFor = label?.getAttribute("for") ?? "";
        const labelText = (label?.textContent ?? "").trim();
        const hasReqAttr = entry.querySelector("[required]") !== null;
        const hasReqClass = label ? /required/i.test(label.className) : false;
        const hasReqStar = /\*\s*$/.test(labelText);
        if (!hasReqAttr && !hasReqClass && !hasReqStar) continue;

        const firstInput = entry.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
          "input, textarea, select",
        );
        const rawName = labelFor || firstInput?.getAttribute("name") || firstInput?.getAttribute("id") || "";
        if (!rawName) continue;
        const stripped = rawName.includes("_") && !rawName.startsWith("_systemfield_")
          ? rawName.split("_").pop()!
          : rawName;
        if (knownSet.has(rawName) || knownSet.has(stripped)) continue;

        const radios = entry.querySelectorAll<HTMLInputElement>('input[type="radio"]');
        if (radios.length > 0) {
          if (!Array.from(radios).some((r) => r.checked)) missing.push(rawName);
          continue;
        }

        const yesno = entry.querySelector(".ashby-application-form-input-yesno");
        if (yesno) {
          const selected = Array.from(yesno.querySelectorAll("button")).some(
            (b) =>
              b.getAttribute("aria-pressed") === "true" ||
              b.getAttribute("data-selected") === "true" ||
              /active|selected/i.test(b.className),
          );
          const cb = yesno.querySelector<HTMLInputElement>('input[type="checkbox"]');
          if (!selected && !cb?.checked) missing.push(rawName);
          continue;
        }

        const checkboxes = entry.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
        if (checkboxes.length > 0) {
          if (!Array.from(checkboxes).some((c) => c.checked)) missing.push(rawName);
          continue;
        }

        const fileInput = entry.querySelector<HTMLInputElement>('input[type="file"]');
        if (fileInput) {
          if ((fileInput.files?.length ?? 0) === 0) missing.push(rawName);
          continue;
        }

        if (firstInput && "value" in firstInput && !firstInput.value.trim()) {
          missing.push(rawName);
        }
      }
      return missing;
    }, [...resolvedSet]);
  }

  async submit(page: Page): Promise<void> {
    await page.keyboard.press("Escape").catch(() => {});
    // Last guard: never click Submit while any file (resume, cover letter) is still uploading.
    if (!(await ashbyUploadsDone(page))) {
      throw new Error("upload_incomplete: a file was still uploading after 60 s; Submit was not clicked");
    }
    const submitBtn = page
      .locator("button.ashby-application-form-submit-button, button[type='submit']")
      .first();
    await submitBtn.scrollIntoViewIfNeeded();
    await submitBtn.click({ timeout: 15_000 });
  }

  async detectOutcome(page: Page, timeoutMs = 15000): Promise<SubmitOutcome> {
    const outcome = await detectSubmitOutcome(
      page,
      timeoutMs,
      '.ashby-application-form-error, [role="alert"], [class*="error"]',
      { visibleOnly: true },
    );
    // Ashby's hidden bot check can reject a real submit as "possible spam". Never resubmit
    // automatically (that would be getting past an anti-bot check): hand it to the user like a
    // CAPTCHA after Submit, so they review the form and press Submit themselves.
    if (outcome.outcome === "validation_error" && /flagged as possible spam/i.test(outcome.details ?? "")) {
      return { outcome: "captcha", details: `${SPAM_FLAG} Ashby flagged the submission as possible spam` };
    }
    return outcome;
  }
}
