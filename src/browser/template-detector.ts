/**
 * Tells the new React form from the legacy form, and detects visible CAPTCHA challenges
 * (which are never bypassed).
 */
import { Page } from "playwright";
import { FormTemplate } from "./types.js";

export async function detectFormTemplate(page: Page): Promise<FormTemplate> {
  if (page.url().toLowerCase().includes("ashbyhq.com")) return "ashby";
  return page.evaluate(() => {
    if (
      document.querySelector(
        ".ashby-application-form-field-entry, .ashby-application-form-submit-button",
      )
    ) {
      return "ashby";
    }
    if (document.querySelector("form#application_form")) return "legacy";
    if (document.querySelector('input[name^="job_application["]')) return "legacy";
    if (document.querySelector('select[name^="job_application["]')) return "legacy";
    return "new";
  });
}

export async function detectVisibleCaptcha(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    // Check for visible reCAPTCHA challenge modal (bframe) or Turnstile / hCaptcha
    const iframes = Array.from(document.querySelectorAll("iframe"));
    for (const iframe of iframes) {
      const src = iframe.getAttribute("src") ?? "";
      const title = (iframe.getAttribute("title") ?? "").toLowerCase();
      const isChallenge =
        src.includes("recaptcha/api2/bframe") ||
        src.includes("challenges.cloudflare.com") ||
        src.includes("hcaptcha.com/captcha") ||
        title.includes("recaptcha challenge");
      if (isChallenge) {
        const rect = iframe.getBoundingClientRect();
        const style = window.getComputedStyle(iframe);
        // Invisible captchas keep a hidden, transparent or off-screen challenge frame: not a challenge yet.
        if (
          rect.width > 0 &&
          rect.height > 0 &&
          rect.bottom > 0 &&
          rect.right > 0 &&
          style.visibility !== "hidden" &&
          style.display !== "none" &&
          style.opacity !== "0"
        ) {
          return true;
        }
      }
    }
    const text = document.body?.innerText?.toLowerCase() ?? "";
    if (
      text.includes("verify you are human") ||
      text.includes("please complete the security check")
    ) {
      return true;
    }
    return false;
  });
}
