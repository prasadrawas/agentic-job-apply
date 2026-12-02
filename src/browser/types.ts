/**
 * Shared browser types: the filler interface each form template implements and the
 * submit outcomes (submitted, email_code, captcha, validation_error, timeout).
 */
import { Page } from "playwright";
import { ResolvedField } from "../answers/resolver.js";

export type FormTemplate = "new" | "legacy" | "ashby";

/**
 * `details` prefix for a "captcha" outcome that is really the ATS's bot check rejecting the
 * submit as spam (Ashby). Handled like a CAPTCHA after Submit: the user resubmits by hand.
 */
export const SPAM_FLAG = "spam_flag:";

export interface SubmitOutcome {
  outcome: "submitted" | "validation_error" | "captcha" | "timeout" | "email_code";
  details?: string;
}

export interface TemplateFiller {
  readonly template: FormTemplate;
  uploadResume(page: Page, resumePath: string): Promise<boolean>;
  fillField(page: Page, field: ResolvedField): Promise<boolean>;
  readBackField(page: Page, field: ResolvedField): Promise<string | null>;
  findUnresolvedRequiredFields(
    page: Page,
    resolved: ResolvedField[],
  ): Promise<string[]>;
  submit(page: Page): Promise<void>;
  detectOutcome(page: Page, timeoutMs?: number): Promise<SubmitOutcome>;
}
