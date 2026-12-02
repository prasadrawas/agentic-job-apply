import fs from "node:fs";
import path from "node:path";
import { BrowserContext, chromium } from "playwright";
import { logger } from "../logger.js";

/**
 * Launches a dedicated, persistent browser profile (never your everyday
 * Chrome profile). No anti-detection flags: CAPTCHAs are respected, not evaded.
 */
export async function launchPersistentBrowser(options: {
  profileDir: string;
  headless?: boolean;
  channel?: "chrome" | "chromium";
}): Promise<BrowserContext> {
  const absDir = path.resolve(options.profileDir);
  fs.mkdirSync(absDir, { recursive: true });
  const base = {
    headless: options.headless ?? false,
    viewport: { width: 1280, height: 900 },
  };

  if (options.channel !== "chromium") {
    try {
      return await chromium.launchPersistentContext(absDir, { ...base, channel: "chrome" });
    } catch (err) {
      logger.warn({ err: String(err) }, "Google Chrome not available; falling back to bundled Chromium");
    }
  }
  return chromium.launchPersistentContext(absDir, base);
}
