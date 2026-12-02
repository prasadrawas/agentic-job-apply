/**
 * Detects Greenhouse's "enter the security code we emailed you" step and types a code
 * into it (single input or one box per character).
 */
import { Locator, Page } from "playwright";

const CODE_TEXT =
  /(security code|verification code|enter the code|code (?:was|has been) sent|sent a code|check your email for a code)/i;

async function visibleCodeInputs(page: Page): Promise<Locator[]> {
  const candidates = page.locator(
    [
      'input[autocomplete="one-time-code"]',
      'input[name*="code" i]',
      'input[id*="code" i]',
      'input[aria-label*="code" i]',
      'input[maxlength="1"]',
    ].join(", "),
  );
  const n = await candidates.count();
  const out: Locator[] = [];
  for (let i = 0; i < n; i++) {
    const loc = candidates.nth(i);
    if (await loc.isVisible().catch(() => false)) out.push(loc);
  }
  return out;
}

/** True when the page is asking for a code that was emailed to the applicant. */
export async function detectEmailCodePrompt(page: Page): Promise<boolean> {
  const text = await page
    .evaluate(() => document.body?.innerText ?? "")
    .catch(() => "");
  if (!CODE_TEXT.test(text)) return false;
  return (await visibleCodeInputs(page)).length > 0;
}

/** Types the code (single field or one-character boxes) and submits it. */
export async function enterEmailCode(page: Page, code: string): Promise<void> {
  const clean = code.replace(/\s+/g, "");
  const inputs = await visibleCodeInputs(page);
  if (inputs.length === 0) throw new Error("Security code input not found");

  if (inputs.length > 1 && inputs.length >= clean.length) {
    for (let i = 0; i < clean.length; i++) {
      await inputs[i].fill(clean[i]);
    }
  } else {
    await inputs[0].fill(clean);
  }

  const button = page
    .getByRole("button", { name: /submit|verify|confirm|continue/i })
    .first();
  if ((await button.count()) > 0) {
    await button.click();
  } else {
    await inputs[inputs.length - 1].press("Enter");
  }
}
