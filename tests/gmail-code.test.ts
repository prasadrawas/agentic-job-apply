import { describe, expect, it } from "vitest";
import { extractGreenhouseCode } from "../src/apply/gmail-code.js";

describe("extractGreenhouseCode", () => {
  it("reads the code from Greenhouse's HTML email", () => {
    const html = `<html><style>p{color:red}</style><body><p>Copy and paste this code into the security code field on your application:</p>
      <h1 style="x">57986258</h1><p>After you enter the code, resubmit your application.</p><p>© 2026 Greenhouse 18 West 18th Street</p></body></html>`;
    expect(extractGreenhouseCode(html)).toBe("57986258");
  });
  it("handles alphanumeric codes in plain text", () => {
    expect(extractGreenhouseCode("Your security code: aB3xK9qZ\nThanks")).toBe("aB3xK9qZ");
  });
  it("returns null when there is no code", () => {
    expect(extractGreenhouseCode("Thanks for applying to Toast!")).toBeNull();
  });
});
