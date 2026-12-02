import { Locator, Page } from "playwright";
import { Profile } from "../../config/schemas.js";
import { logger } from "../../logger.js";
import { selectComboboxOption } from "./filler.js";

/**
 * Greenhouse's built-in Employment / Education blocks (ids like company-name-0, school--0).
 * They are not in the job API's question list, so they're filled straight from the profile.
 */

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

function monthName(ym: string): string | null {
  const m = Number(ym.split("-")[1]);
  return m >= 1 && m <= 12 ? MONTHS[m - 1] : null;
}

function yearOf(ym: string): string {
  return ym.split("-")[0];
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Maps a free-form degree to Greenhouse's generic degree list. */
export function mapDegree(degree: string): string {
  const d = degree.toLowerCase();
  if (/ph\.?\s?d|doctor of philosophy/.test(d)) return "Doctor of Philosophy (Ph.D.)";
  if (/m\.?b\.?a/.test(d)) return "Master of Business Administration (M.B.A.)";
  if (/master|m\.?sc|m\.?tech|m\.?s\b|m\.?e\b|m\.?a\b/.test(d)) return "Master's Degree";
  if (/bachelor|b\.?sc|b\.?tech|b\.?e\b|b\.?a\b|b\.?s\b|b\.?c\.?a/.test(d)) return "Bachelor's Degree";
  if (/associate/.test(d)) return "Associate's Degree";
  if (/high school|12th|hsc/.test(d)) return "High School";
  return "Other";
}

/** "Computer Science & Technology" → "Computer Science" (the list's closest generic entry). */
export function disciplineQuery(discipline: string): string {
  return discipline.split(/\s*(?:&|\band\b|,|\/)\s*/i)[0].trim();
}

async function exists(page: Page, id: string): Promise<Locator | null> {
  const loc = page.locator(`[id="${id}"]`);
  return (await loc.count()) > 0 && (await loc.first().isVisible().catch(() => false)) ? loc.first() : null;
}

async function isEmpty(loc: Locator): Promise<boolean> {
  if (await loc.inputValue().catch(() => "")) return false;
  const hasSelection = await loc
    .evaluate((el) => {
      let node: HTMLElement | null = el as HTMLElement;
      for (let i = 0; i < 3 && node; i++) {
        node = node.parentElement;
        if (node?.querySelector('[class*="single-value"]')) return true;
      }
      return false;
    })
    .catch(() => false);
  return !hasSelection;
}

/** Index of the "Add another" button that belongs to the block containing `idPrefix` inputs. */
async function clickAddAnother(page: Page, idPrefix: string): Promise<boolean> {
  const idx = await page.evaluate((prefix) => {
    const buttons = Array.from(document.querySelectorAll("button")).filter((b) =>
      /add another/i.test(b.textContent ?? ""),
    );
    return buttons.findIndex((b) => {
      let node: HTMLElement | null = b;
      for (let i = 0; i < 6 && node; i++) {
        node = node.parentElement;
        if (node?.querySelector(`input[id^="${prefix}"]`)) return true;
      }
      return false;
    });
  }, idPrefix);
  if (idx < 0) return false;
  await page.getByRole("button", { name: /add another/i }).nth(idx).click();
  await page.waitForTimeout(400);
  return true;
}

/** Picks an option only on an exact (normalized) name match; otherwise the list's "Other". */
async function selectSchool(page: Page, loc: Locator, school: string): Promise<boolean> {
  const candidates = [school, school.split(/[(,]/)[0].trim()].filter(Boolean);
  const options = page.locator('[role="option"]:visible');
  for (const q of [...new Set(candidates)]) {
    await loc.click();
    await loc.fill("");
    await loc.pressSequentially(q.slice(0, 40), { delay: 60 });
    await options.first().waitFor({ state: "visible", timeout: 4000 }).catch(() => undefined);
    const texts = await options.allInnerTexts().catch(() => [] as string[]);
    const i = texts.findIndex((t) => candidates.some((c) => norm(t) === norm(c)));
    if (i >= 0) {
      await options.nth(i).click();
      return true;
    }
  }
  await loc.fill("");
  await loc.pressSequentially("Other", { delay: 60 });
  await options.first().waitFor({ state: "visible", timeout: 4000 }).catch(() => undefined);
  const texts = await options.allInnerTexts().catch(() => [] as string[]);
  const other = texts.findIndex((t) => /^(\d+\s*-\s*)?other$/i.test(t.trim()));
  if (other >= 0) {
    await options.nth(other).click();
    return true;
  }
  await page.keyboard.press("Escape").catch(() => undefined);
  return false;
}

async function fillText(loc: Locator | null, value: string): Promise<void> {
  // Plain inputs: only their own value counts (neighbouring dropdowns share ancestors).
  if (loc && !(await loc.inputValue().catch(() => ""))) await loc.fill(value);
}

async function fillCombo(page: Page, loc: Locator | null, value: string | null): Promise<void> {
  if (loc && value && (await isEmpty(loc))) await selectComboboxOption(page, loc, value);
}

export async function fillEmploymentHistory(page: Page, profile: Profile): Promise<void> {
  if (!(await exists(page, "company-name-0"))) return;
  const history = profile.experience.history;
  for (let i = 0; i < history.length; i++) {
    const job = history[i];
    try {
      if (!(await exists(page, `company-name-${i}`))) {
        if (!(await clickAddAnother(page, "company-name-"))) break;
        if (!(await exists(page, `company-name-${i}`))) break;
      }
      await fillText(await exists(page, `company-name-${i}`), job.employer);
      await fillText(await exists(page, `title-${i}`), job.title);
      await fillCombo(page, await exists(page, `start-date-month-${i}`), monthName(job.start));
      await fillText(await exists(page, `start-date-year-${i}`), yearOf(job.start));
      if (job.end) {
        await fillCombo(page, await exists(page, `end-date-month-${i}`), monthName(job.end));
        await fillText(await exists(page, `end-date-year-${i}`), yearOf(job.end));
      } else {
        const current = page.locator(`input[type="checkbox"][name="current-role-${i}"]`);
        if ((await current.count()) > 0) await current.first().check({ force: true });
      }
      logger.info({ entry: i, employer: job.employer }, "Filled employment entry");
    } catch (err) {
      logger.warn({ entry: i, err: String(err).split("\n")[0] }, "Employment entry fill error");
    }
  }
}

export async function fillEducationHistory(page: Page, profile: Profile): Promise<void> {
  if (!(await exists(page, "school--0")) && !(await exists(page, "degree--0"))) return;
  const education = profile.experience.education;
  for (let i = 0; i < education.length; i++) {
    const ed = education[i];
    try {
      if (!(await exists(page, `degree--${i}`)) && !(await exists(page, `school--${i}`))) {
        if (!(await clickAddAnother(page, "school--"))) break;
      }
      const school = await exists(page, `school--${i}`);
      if (school && (await isEmpty(school))) await selectSchool(page, school, ed.school);
      await fillCombo(page, await exists(page, `degree--${i}`), mapDegree(ed.degree));
      await fillCombo(page, await exists(page, `discipline--${i}`), disciplineQuery(ed.discipline));
      // Education dates (ids like start-month--0 / start-year--0); month may be a dropdown.
      const dates: Array<[string, string | null]> = [
        [`start-month--${i}`, ed.start ? monthName(ed.start) : null],
        [`start-year--${i}`, ed.start ? yearOf(ed.start) : null],
        [`end-month--${i}`, ed.end ? monthName(ed.end) : null],
        [`end-year--${i}`, ed.end ? yearOf(ed.end) : null],
      ];
      for (const [id, value] of dates) {
        const loc = await exists(page, id);
        if (!loc || !value) continue;
        if ((await loc.getAttribute("role")) === "combobox") await fillCombo(page, loc, value);
        else await fillText(loc, value);
      }
      logger.info({ entry: i, school: ed.school }, "Filled education entry");
    } catch (err) {
      logger.warn({ entry: i, err: String(err).split("\n")[0] }, "Education entry fill error");
    }
  }
}
