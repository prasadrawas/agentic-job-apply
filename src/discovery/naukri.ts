/**
 * Naukri (naukri.com) as a job source. Unlike an ATS, Naukri is a job platform: there is no
 * public per-company API and applying needs the user's own logged-in account. So:
 *   - jobs come from Naukri search pages read in the user's logged-in browser
 *     (src/browser/naukri/session.ts), grouped per company as `naukri.<company-slug>` boards;
 *   - questions are not known before applying (Naukri asks them in a chatbot after "Apply"),
 *     so `fetchJobQuestions` returns one hidden placeholder and the applier
 *     (src/browser/naukri/applier.ts) records each chatbot question as it appears.
 * Everything in between (filters, triage, answers, approvals, caps, dashboard) is shared.
 * Pure helpers only here: no browser, no network.
 */
import crypto from "node:crypto";
import type { Settings } from "../config/schemas.js";
import type { GreenhouseRepo } from "../db/queries.js";
import type { GreenhouseJob, GreenhouseJobDetail } from "./greenhouse-api.js";

export const NAUKRI_PREFIX = "naukri.";
export const NAUKRI_ORIGIN = "https://www.naukri.com";
/** Field name of the placeholder question that makes a Naukri job resolvable before applying. */
export const NAUKRI_PLACEHOLDER_FIELD = "__naukri_apply";
/** Field-name prefix for questions learned from Naukri's apply chatbot. */
export const NAUKRI_CHAT_PREFIX = "naukri_chat:";
/** File (in work_dir) where the applier lists "Apply on company site" URLs for `harvest`. */
export const NAUKRI_EXTERNAL_FILE = "naukri-external.txt";

export const isNaukriToken = (t: string): boolean => t.startsWith(NAUKRI_PREFIX);

export function naukriSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

/** One board per company: `naukri.<company-slug>` (no ":" — see docs/ADDING-AN-ATS.md §3). */
export const naukriToken = (company: string): string => NAUKRI_PREFIX + (naukriSlug(company) || "unknown");
export const naukriSite = (t: string): string => (isNaukriToken(t) ? t.slice(NAUKRI_PREFIX.length) : t);

/** Naukri job ids are digit strings (e.g. "061124500123"); keep them as integers, else hash. */
export function naukriJobId(id: string | number): number {
  const digits = String(id).replace(/\D/g, "");
  if (digits && digits.length <= 15) {
    const n = Number(digits);
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  const hex = crypto.createHash("sha256").update(String(id)).digest("hex");
  return Number.parseInt(hex.slice(0, 12), 16);
}

/** Job id from a Naukri job URL (`/job-listings-<slug>-<digits>`), or null. */
export function extractNaukriJobId(url?: string | null): string | null {
  if (!url) return null;
  const q = url.match(/[?&]jobId=(\d{6,})/i);
  if (q) return q[1];
  const m = url.match(/job-listings-[^?#]*?-(\d{6,})(?:[/?#]|$)/i);
  return m ? m[1] : null;
}

export function absoluteNaukriUrl(url: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  return `${NAUKRI_ORIGIN}${url.startsWith("/") ? "" : "/"}${url}`;
}

/**
 * Location text for the shared location parser: "Remote - <places>", "<places> (Hybrid)",
 * "<places>" joined with " / ". Naukri labels look like "Bengaluru, Hyderabad",
 * "Hybrid - Pune" or "Remote".
 */
export function naukriLocation(label: string | null | undefined): string {
  let text = (label ?? "").replace(/\s+/g, " ").trim();
  let hybrid = false;
  let remote = false;
  text = text.replace(/\bhybrid\s*-\s*/gi, () => ((hybrid = true), ""));
  if (/\b(remote|work from home|wfh)\b/i.test(text)) remote = true;
  const places = [
    ...new Set(
      text
        .replace(/\(.*?\)/g, " ")
        .split(/[,/]/)
        .map((p) => p.trim())
        .filter((p) => p && !/^(remote|work from home|wfh|hybrid)$/i.test(p)),
    ),
  ];
  const joined = places.join(" / ");
  if (remote) return `Remote - ${joined || "India"}`;
  if (hybrid && joined) return `${joined} (Hybrid)`;
  return joined;
}

/** Naukri search page URL, e.g. /software-engineer-jobs-in-bengaluru-2?k=…&l=…&experience=5 */
export function naukriSearchUrl(params: {
  keyword: string;
  location?: string;
  experience?: number;
  jobAgeDays?: number;
  page?: number;
}): string {
  const kw = naukriSlug(params.keyword) || "jobs";
  const loc = params.location ? naukriSlug(params.location) : "";
  const page = params.page && params.page > 1 ? `-${params.page}` : "";
  const pathPart = loc ? `${kw}-jobs-in-${loc}${page}` : `${kw}-jobs${page}`;
  const q = new URLSearchParams({ k: params.keyword });
  if (params.location) q.set("l", params.location);
  if (params.experience !== undefined) q.set("experience", String(params.experience));
  if (params.jobAgeDays) q.set("jobAge", String(params.jobAgeDays));
  return `${NAUKRI_ORIGIN}/${pathPart}?${q.toString()}`;
}

/** One job card from a Naukri search result (JSON or DOM). */
export interface NaukriListing {
  jobId: string;
  title: string;
  company: string;
  url: string;
  location: string;
  experience: string;
  salary: string;
  skills: string;
  descriptionHtml: string;
  postedAt: string;
}

type RawPlaceholder = { type?: string; label?: string };
interface RawJobDetail {
  jobId?: string | number;
  title?: string;
  companyName?: string;
  jdURL?: string;
  staticUrl?: string;
  placeholders?: RawPlaceholder[];
  tagsAndSkills?: string;
  jobDescription?: string;
  createdDate?: number | string;
}

/**
 * Parses the JSON the search page itself loads (`/jobapi/v3/search` → `jobDetails[]`).
 * Read from the page's own network response, so no extra requests are made.
 */
export function parseNaukriSearchJson(data: unknown): NaukriListing[] {
  const details = (data as { jobDetails?: RawJobDetail[] } | null)?.jobDetails;
  if (!Array.isArray(details)) return [];
  const out: NaukriListing[] = [];
  for (const d of details) {
    if (!d?.jobId || !d.title || !d.companyName) continue;
    const ph = (type: string) => d.placeholders?.find((p) => p.type === type)?.label?.trim() ?? "";
    const url = d.jdURL || d.staticUrl;
    if (!url) continue;
    const created = typeof d.createdDate === "number" ? new Date(d.createdDate) : d.createdDate ? new Date(d.createdDate) : null;
    out.push({
      jobId: String(d.jobId),
      title: d.title.trim(),
      company: d.companyName.trim(),
      url: absoluteNaukriUrl(url),
      location: ph("location"),
      experience: ph("experience"),
      salary: ph("salary"),
      skills: d.tagsAndSkills ?? "",
      descriptionHtml: d.jobDescription ?? "",
      postedAt: created && !Number.isNaN(created.getTime()) ? created.toISOString() : "",
    });
  }
  return out;
}

/** A listing in Greenhouse's job shape (absolute_url = the Naukri job page, where Apply lives). */
export function naukriListingToJob(l: NaukriListing): GreenhouseJob {
  const facts = [
    l.experience && `Experience: ${l.experience}`,
    l.salary && `Salary: ${l.salary}`,
    l.skills && `Skills: ${l.skills}`,
  ]
    .filter(Boolean)
    .join(". ");
  return {
    id: naukriJobId(l.jobId),
    title: l.title,
    updated_at: l.postedAt || new Date().toISOString().slice(0, 10),
    location: { name: naukriLocation(l.location) },
    content: `${facts ? `<p>${facts}.</p>` : ""}${l.descriptionHtml}`,
    offices: [],
    absolute_url: l.url,
  };
}

/** Job detail for the resolver: no questions are known before Apply, only a hidden placeholder. */
export function naukriPlaceholderDetail(jobId: number, applyUrl?: string): GreenhouseJobDetail {
  return {
    id: jobId,
    title: "",
    updated_at: new Date().toISOString(),
    location: { name: "" },
    content: "",
    offices: [],
    absolute_url: applyUrl,
    questions: [
      {
        label: "Naukri apply (questions are asked in Naukri's chatbot after Apply)",
        required: false,
        description: null,
        fields: [{ name: NAUKRI_PLACEHOLDER_FIELD, type: "input_hidden", values: [] }],
      },
    ],
    location_questions: [],
    compliance: [],
    demographic_questions: null,
  };
}

const SYNC_META_KEY = "naukri_sync_attempt_at";

/** Tags jobs that came from Naukri's recommended tabs (read by the claim/triage order in queries.ts). */
export function markNaukriRecommended(repo: GreenhouseRepo, jobs: Array<{ board_token: string; job_id: number }>): void {
  const put = repo.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  const now = new Date().toISOString();
  repo.db.transaction(() => {
    for (const j of jobs) put.run(`naukri-reco:${j.board_token}:${j.job_id}`, now);
  })();
}

/** True when Naukri is enabled and the last sync attempt is older than naukri.sync_stale_hours. */
export function naukriSyncDue(repo: GreenhouseRepo, settings: Settings): boolean {
  if (!settings.naukri.enabled) return false;
  const row = repo.db.prepare("SELECT value FROM meta WHERE key = ?").get(SYNC_META_KEY) as { value: string } | undefined;
  if (!row) return true;
  return Date.now() - new Date(row.value).getTime() >= settings.naukri.sync_stale_hours * 3600_000;
}

export function markNaukriSyncAttempt(repo: GreenhouseRepo): void {
  repo.db
    .prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(SYNC_META_KEY, new Date().toISOString());
}

/**
 * Delegate of GreenhouseApiClient for `naukri.*` tokens. Naukri boards are created and filled
 * by `naukri sync` (a logged-in browser), never by the HTTP ingest.
 */
export class NaukriApiClient {
  async fetchBoardMeta(token: string): Promise<{ exists: boolean; name: string | null }> {
    return { exists: isNaukriToken(token), name: null };
  }

  async fetchBoardJobs(_token: string): Promise<GreenhouseJob[]> {
    return [];
  }

  async fetchJobQuestions(_token: string, jobId: number, applyUrl?: string): Promise<GreenhouseJobDetail | null> {
    return naukriPlaceholderDetail(jobId, applyUrl);
  }
}
