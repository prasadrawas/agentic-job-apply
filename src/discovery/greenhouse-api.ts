/**
 * Client for the public Greenhouse Job Board API (no login needed):
 *   /boards/{token}, /boards/{token}/jobs?content=true, /jobs/{id}?questions=true.
 * Applications go through the embeddable form URL, which works even when a company's
 * job links redirect to its own careers site.
 */
import { z } from "zod";
import { logger } from "../logger.js";
import { AshbyApiClient, isAshbyToken } from "./ashby-api.js";
import { isNaukriToken, NaukriApiClient } from "./naukri.js";

export const GreenhouseOfficeSchema = z.object({
  id: z.number().optional(),
  name: z.string(),
  location: z.string().nullable().optional(),
});

export const GreenhouseJobSchema = z.object({
  id: z.number(),
  title: z.string(),
  updated_at: z.string(),
  location: z
    .object({
      name: z.string().default(""),
    })
    .default({ name: "" }),
  content: z.string().default(""),
  offices: z.array(GreenhouseOfficeSchema).default([]),
  absolute_url: z.string().optional(),
});

export type GreenhouseJob = z.infer<typeof GreenhouseJobSchema>;

export const GreenhouseFieldValueSchema = z.object({
  value: z.union([z.string(), z.number()]).transform(String),
  label: z.string(),
});

export const GreenhouseQuestionFieldSchema = z.object({
  name: z.string(),
  type: z.string(),
  values: z
    .array(GreenhouseFieldValueSchema)
    .nullish()
    .transform((v) => v ?? []),
});

export const GreenhouseQuestionSchema = z.object({
  label: z.string(),
  required: z.boolean().default(false),
  description: z.string().nullable().optional(),
  fields: z
    .array(GreenhouseQuestionFieldSchema)
    .nullish()
    .transform((v) => v ?? []),
});

export type GreenhouseQuestion = z.infer<typeof GreenhouseQuestionSchema>;

export const GreenhouseComplianceSchema = z.object({
  type: z.string().optional(),
  description: z.string().nullable().optional(),
  questions: z.array(GreenhouseQuestionSchema).default([]),
});

/** Greenhouse returns null (not []) for absent sections on many boards. */
const arrayOrEmpty = <T extends z.ZodTypeAny>(item: T) =>
  z
    .array(item)
    .nullish()
    .transform((v) => v ?? []);

export const GreenhouseJobDetailSchema = GreenhouseJobSchema.extend({
  questions: arrayOrEmpty(GreenhouseQuestionSchema),
  location_questions: arrayOrEmpty(GreenhouseQuestionSchema),
  compliance: arrayOrEmpty(GreenhouseComplianceSchema),
  demographic_questions: z
    .object({
      questions: z.array(GreenhouseQuestionSchema).default([]),
    })
    .nullable()
    .optional(),
});

export type GreenhouseJobDetail = z.infer<typeof GreenhouseJobDetailSchema>;

export const GreenhouseBoardMetaSchema = z.object({
  name: z.string().optional(),
  content: z.string().nullable().optional(),
});

export class RateLimitedHttpClient {
  private lastRequestByHost = new Map<string, number>();

  constructor(
    private readonly opts: {
      minIntervalMs?: number;
      maxRetries?: number;
      timeoutMs?: number;
      fetchFn?: typeof fetch;
    } = {},
  ) {}

  private async throttle(host: string): Promise<void> {
    const minInterval = this.opts.minIntervalMs ?? 250;
    const now = Date.now();
    const last = this.lastRequestByHost.get(host) ?? 0;
    const wait = last + minInterval - now;
    if (wait > 0) {
      await new Promise((r) => setTimeout(r, wait));
    }
    this.lastRequestByHost.set(host, Date.now());
  }

  async getJson<T>(url: string): Promise<{ status: number; data: T | null }> {
    const parsed = new URL(url);
    const maxRetries = this.opts.maxRetries ?? 3;
    const timeoutMs = this.opts.timeoutMs ?? 15000;
    const fetchFn = this.opts.fetchFn ?? fetch;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      await this.throttle(parsed.host);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchFn(url, {
          headers: {
            Accept: "application/json",
            "User-Agent": "GreenhouseAutoApply/0.1",
          },
          signal: controller.signal,
        });
        clearTimeout(timer);

        if (res.status === 404) {
          return { status: 404, data: null };
        }
        if (res.status === 429 || res.status >= 500) {
          if (attempt < maxRetries) {
            const delay = Math.min(8000, 500 * 2 ** attempt);
            logger.warn({ url, status: res.status, delay }, "Retrying HTTP request");
            await new Promise((r) => setTimeout(r, delay));
            continue;
          }
          throw new Error(`HTTP ${res.status} for ${url}`);
        }
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} for ${url}`);
        }
        const data = (await res.json()) as T;
        return { status: res.status, data };
      } catch (err) {
        clearTimeout(timer);
        if (attempt < maxRetries) {
          const delay = Math.min(8000, 500 * 2 ** attempt);
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        throw err;
      }
    }
    throw new Error(`Exhausted retries for ${url}`);
  }
}

export class GreenhouseApiClient {
  private readonly baseUrl = "https://boards-api.greenhouse.io/v1/boards";
  private readonly ashby: AshbyApiClient;
  private readonly naukri = new NaukriApiClient();

  constructor(private readonly http = new RateLimitedHttpClient()) {
    this.ashby = new AshbyApiClient(http);
  }

  /**
   * The embeddable application form. Unlike job-boards.greenhouse.io/<token>/jobs/<id>,
   * it never redirects to the company's own careers site, so the DOM is always
   * Greenhouse's standard form.
   */
  static buildApplyUrl(token: string, jobId: number): string {
    return `https://job-boards.greenhouse.io/embed/job_app?for=${encodeURIComponent(token)}&token=${jobId}`;
  }

  async fetchBoardMeta(
    token: string,
  ): Promise<{ exists: boolean; name: string | null }> {
    if (isAshbyToken(token)) return this.ashby.fetchBoardMeta(token);
    if (isNaukriToken(token)) return this.naukri.fetchBoardMeta(token);
    const url = `${this.baseUrl}/${encodeURIComponent(token)}`;
    const { status, data } = await this.http.getJson<unknown>(url);
    if (status === 404 || !data) {
      return { exists: false, name: null };
    }
    const parsed = GreenhouseBoardMetaSchema.parse(data);
    return { exists: true, name: parsed.name ?? null };
  }

  async fetchBoardJobs(token: string): Promise<GreenhouseJob[]> {
    if (isAshbyToken(token)) return this.ashby.fetchBoardJobs(token);
    if (isNaukriToken(token)) return this.naukri.fetchBoardJobs(token);
    const url = `${this.baseUrl}/${encodeURIComponent(token)}/jobs?content=true`;
    const { status, data } = await this.http.getJson<{ jobs?: unknown[] }>(url);
    if (status === 404 || !data?.jobs) {
      return [];
    }
    return z.array(GreenhouseJobSchema).parse(data.jobs);
  }

  async fetchJobQuestions(
    token: string,
    jobId: number,
    applyUrl?: string,
  ): Promise<GreenhouseJobDetail | null> {
    if (isAshbyToken(token)) return this.ashby.fetchJobQuestions(token, jobId, applyUrl);
    if (isNaukriToken(token)) return this.naukri.fetchJobQuestions(token, jobId, applyUrl);
    const url = `${this.baseUrl}/${encodeURIComponent(token)}/jobs/${jobId}?questions=true`;
    const { status, data } = await this.http.getJson<unknown>(url);
    if (status === 404 || !data) {
      return null;
    }
    return GreenhouseJobDetailSchema.parse(data);
  }
}
