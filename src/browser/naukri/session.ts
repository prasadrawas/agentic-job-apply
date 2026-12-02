/**
 * Naukri login and job sync, in the tool's own persistent browser profile.
 *
 * Login: reuses the saved session when there is one; otherwise fills NAUKRI_EMAIL /
 * NAUKRI_PASSWORD from personal/.env when set, and in every case lets the user finish the
 * login (OTP, CAPTCHA) in the browser window. The tool never solves a CAPTCHA or OTP itself.
 *
 * Sync: opens Naukri search pages for the user's titles and locations at a human pace and
 * reads the JSON the page itself loads (falling back to the visible job cards), then stores
 * jobs per company as `naukri.<company>` boards for the shared pipeline.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Page } from "playwright";
import { Profile, Settings } from "../../config/schemas.js";
import { GreenhouseRepo } from "../../db/queries.js";
import { GreenhouseApiClient } from "../../discovery/greenhouse-api.js";
import { harvestBoards } from "../../discovery/harvest.js";
import { stripHtml } from "../../discovery/ingest.js";
import {
  NAUKRI_EXTERNAL_FILE,
  NAUKRI_ORIGIN,
  NaukriListing,
  markNaukriRecommended,
  markNaukriSyncAttempt,
  naukriJobId,
  naukriListingToJob,
  naukriSearchUrl,
  naukriToken,
  parseNaukriSearchJson,
} from "../../discovery/naukri.js";
import { logger } from "../../logger.js";
import { runPageScript, SEARCH_CARDS_JS } from "./page-scripts.js";

/** Selectors live in one place so a Naukri redesign is a one-file fix. */
export const NAUKRI_LOGIN = {
  url: `${NAUKRI_ORIGIN}/nlogin/login`,
  homepage: `${NAUKRI_ORIGIN}/mnjuser/homepage`,
  username: "#usernameField",
  password: "#passwordField",
  submit: 'button[type="submit"]',
};

/**
 * Naukri's recommended jobs (checked live 2026-12-02): /mnjuser/recommendedjobs with tabs
 * Handpicked / Profile / Preferences / You might like; each tab loads its jobs from
 * /jobapi/v2/search/recom-jobs in the same `jobDetails[]` shape as search.
 */
export const NAUKRI_RECOMMENDED = {
  url: `${NAUKRI_ORIGIN}/mnjuser/recommendedjobs`,
  tabs: [
    { id: "RecoCID_recommended", name: "Handpicked for you" },
    { id: "profile", name: "Profile" },
    { id: "preference", name: "Preferences" },
    { id: "similar_jobs", name: "You might like" },
  ],
  api: "/jobapi/v2/search/recom-jobs",
};

const pause = (min: number, max: number) =>
  new Promise((r) => setTimeout(r, min + Math.floor(Math.random() * Math.max(0, max - min))));

export function naukriCredentials(): { email: string; password: string } | null {
  const email = process.env.NAUKRI_EMAIL?.trim();
  const password = process.env.NAUKRI_PASSWORD;
  return email && password ? { email, password } : null;
}

/** True when the current page belongs to a logged-in Naukri session. */
export async function isNaukriLoginPage(page: Page): Promise<boolean> {
  if (/\/nlogin\/|\/login\b/i.test(page.url())) return true;
  return (await page.locator(NAUKRI_LOGIN.password).count().catch(() => 0)) > 0;
}

export async function naukriLoggedIn(page: Page): Promise<boolean> {
  await page.goto(NAUKRI_LOGIN.homepage, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => undefined);
  return !(await isNaukriLoginPage(page));
}

/**
 * Makes sure the browser profile is logged in to Naukri. Returns false if the user did not
 * finish logging in within `waitMs`.
 */
export async function ensureNaukriLogin(page: Page, waitMs: number): Promise<boolean> {
  if (await naukriLoggedIn(page)) return true;

  await page.goto(NAUKRI_LOGIN.url, { waitUntil: "domcontentloaded", timeout: 30000 });
  const creds = naukriCredentials();
  if (creds) {
    try {
      await page.locator(NAUKRI_LOGIN.username).first().fill(creds.email, { timeout: 10000 });
      await page.locator(NAUKRI_LOGIN.password).first().fill(creds.password, { timeout: 10000 });
      await page.locator(NAUKRI_LOGIN.submit).first().click({ timeout: 10000 });
      await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => undefined);
    } catch (err) {
      logger.warn({ err: String(err).split("\n")[0] }, "naukri: could not fill the login form; finish logging in in the browser");
    }
  } else {
    logger.warn("naukri: NAUKRI_EMAIL / NAUKRI_PASSWORD not set in personal/.env; log in in the browser window");
  }

  // OTP, CAPTCHA or a changed form: the user finishes in the open window.
  await page.bringToFront().catch(() => undefined);
  const deadline = Date.now() + waitMs;
  let told = false;
  while (Date.now() < deadline) {
    if (!(await isNaukriLoginPage(page))) {
      // Confirm on a page that needs a session.
      if (await naukriLoggedIn(page)) return true;
    }
    if (!told) {
      logger.warn({ wait_seconds: Math.round(waitMs / 1000) }, "naukri: finish logging in in the browser window (OTP/CAPTCHA if asked)");
      told = true;
    }
    await page.waitForTimeout(3000);
  }
  return false;
}

/** Visible job cards, for when the search JSON was not captured. */
export async function readSearchCards(page: Page): Promise<NaukriListing[]> {
  return runPageScript<NaukriListing[]>(page, SEARCH_CARDS_JS, null);
}

async function readSearchPage(page: Page, url: string): Promise<NaukriListing[]> {
  const json = page
    .waitForResponse((r) => r.url().includes("/jobapi/") && r.url().includes("search") && r.status() === 200, { timeout: 20000 })
    .then((r) => r.json())
    .catch(() => null);
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  const listings = parseNaukriSearchJson(await json);
  if (listings.length > 0) return listings;
  await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => undefined);
  return readSearchCards(page).catch(() => []);
}

/**
 * Opens the recommended-jobs page, clicks each tab, and reads the jobs each tab loads (the page's
 * own responses; the visible job cards when none was captured). Reads only — never applies.
 */
export async function readRecommendedJobs(page: Page, url = NAUKRI_RECOMMENDED.url, tabDelayMs = 2000): Promise<NaukriListing[]> {
  const found = new Map<string, NaukriListing>();
  let responses = 0;
  const pending: Array<Promise<void>> = [];
  const onResponse = (r: import("playwright").Response) => {
    if (!r.url().includes(NAUKRI_RECOMMENDED.api) || r.status() !== 200) return;
    responses++;
    pending.push(
      r.json().then(
        (data) => { for (const l of parseNaukriSearchJson(data)) found.set(l.jobId, l); },
        () => undefined,
      ),
    );
  };
  page.on("response", onResponse);
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => undefined);
    for (const tab of NAUKRI_RECOMMENDED.tabs) {
      const el = page
        .locator(`[id="${tab.id}"]`)
        .or(page.locator(".tab-list-item").filter({ hasText: tab.name }))
        .first();
      if (!(await el.count())) continue;
      const before = responses;
      const loaded = page.waitForResponse((r) => r.url().includes(NAUKRI_RECOMMENDED.api), { timeout: 10000 }).catch(() => null);
      await el.click({ timeout: 10000 }).catch(() => undefined);
      await loaded;
      if (responses === before) for (const l of await readSearchCards(page).catch(() => [])) found.set(l.jobId, l);
      await page.waitForTimeout(tabDelayMs);
    }
    await Promise.all(pending); // the last tab's data may still be arriving
  } finally {
    page.off("response", onResponse);
  }
  return [...found.values()];
}

export interface NaukriSyncResult {
  logged_in: boolean;
  recommended?: number;
  searches: number;
  jobs_found: number;
  jobs_new_or_changed: number;
  companies: number;
  company_site_boards?: { checked: number; live: number };
}

/** Stores listings as `naukri.<company>` boards and jobs. Returns how many jobs were new/changed. */
export function storeNaukriListings(repo: GreenhouseRepo, listings: NaukriListing[]): { changed: number; companies: Set<string> } {
  const companies = new Set<string>();
  let changed = 0;
  for (const l of listings) {
    const token = naukriToken(l.company);
    if (!companies.has(token)) {
      repo.upsertBoard({ token, name: l.company, enabled: true, source: "naukri" });
      companies.add(token);
    }
    const job = naukriListingToJob(l);
    const content = stripHtml(job.content);
    const res = repo.upsertJob({
      board_token: token,
      job_id: job.id,
      title: job.title,
      location: job.location.name,
      content,
      content_hash: crypto.createHash("sha256").update(`${job.title}\n${job.location.name}\n${content}`).digest("hex").slice(0, 16),
      offices_json: "[]",
      updated_at: job.updated_at,
      apply_url: job.absolute_url ?? "",
    });
    if (res.changed) changed++;
  }
  for (const token of companies) repo.markBoardChecked(token, listings.filter((l) => naukriToken(l.company) === token).length, true);
  return { changed, companies };
}

/**
 * Logs in (or waits for the user to), reads search pages for the user's titles × locations,
 * stores the jobs, and harvests any Greenhouse/Ashby boards found behind "Apply on company site".
 */
export async function syncNaukriJobs(
  page: Page,
  repo: GreenhouseRepo,
  api: GreenhouseApiClient,
  profile: Profile,
  settings: Settings,
): Promise<NaukriSyncResult> {
  const cfg = settings.naukri;
  markNaukriSyncAttempt(repo); // even on failure, so `next` does not ask again until it is stale
  const result: NaukriSyncResult = { logged_in: false, searches: 0, jobs_found: 0, jobs_new_or_changed: 0, companies: 0 };

  const external = path.resolve(settings.work_dir, NAUKRI_EXTERNAL_FILE);
  if (fs.existsSync(external) && fs.readFileSync(external, "utf8").trim()) {
    const h = await harvestBoards(repo, api, { file: external, source: "naukri-company-site" });
    result.company_site_boards = { checked: h.checked, live: h.live };
    fs.writeFileSync(external, "", "utf8");
  }

  result.logged_in = await ensureNaukriLogin(page, settings.apply.captcha_wait_ms);
  if (!result.logged_in) return result;

  const keywords = (cfg.keywords.length > 0 ? cfg.keywords : profile.preferences.target_titles).slice(0, 5);
  const locations = cfg.locations.length > 0 ? cfg.locations : [profile.personal.location.city];
  const experience = cfg.experience_years ?? Math.floor(profile.experience.total_years);
  const seen = new Map<string, NaukriListing>();
  const companies = new Set<string>();

  for (const keyword of keywords) {
    for (const location of locations) {
      for (let pageNo = 1; pageNo <= cfg.max_pages; pageNo++) {
        if (result.searches > 0) await pause(cfg.page_delay_ms, cfg.page_delay_ms * 2);
        const url = naukriSearchUrl({ keyword, location, experience, jobAgeDays: cfg.job_age_days, page: pageNo });
        result.searches++;
        let listings: NaukriListing[] = [];
        try {
          listings = await readSearchPage(page, url);
        } catch (err) {
          logger.warn({ url, err: String(err).split("\n")[0] }, "naukri: search page failed");
        }
        if (await isNaukriLoginPage(page)) {
          logger.warn("naukri: session ended during sync; run `naukri login` and sync again");
          result.logged_in = false;
          break;
        }
        const fresh = listings.filter((l) => !seen.has(l.jobId));
        for (const l of fresh) seen.set(l.jobId, l);
        const stored = storeNaukriListings(repo, fresh);
        result.jobs_new_or_changed += stored.changed;
        for (const c of stored.companies) companies.add(c);
        logger.info({ keyword, location, page: pageNo, jobs: listings.length }, "naukri: search page read");
        if (listings.length < 10) break; // last page
      }
    }
  }
  if (cfg.recommended && result.logged_in) {
    let listings: NaukriListing[] = [];
    try {
      listings = await readRecommendedJobs(page, NAUKRI_RECOMMENDED.url, cfg.page_delay_ms);
    } catch (err) {
      logger.warn({ err: String(err).split("\n")[0] }, "naukri: recommended jobs page failed");
    }
    result.recommended = listings.length;
    markNaukriRecommended(repo, listings.map((l) => ({ board_token: naukriToken(l.company), job_id: naukriJobId(l.jobId) })));
    const fresh = listings.filter((l) => !seen.has(l.jobId));
    for (const l of fresh) seen.set(l.jobId, l);
    const stored = storeNaukriListings(repo, fresh);
    result.jobs_new_or_changed += stored.changed;
    for (const c of stored.companies) companies.add(c);
    logger.info({ jobs: listings.length }, "naukri: recommended jobs read");
  }

  result.jobs_found = seen.size;
  result.companies = companies.size;
  return result;
}
