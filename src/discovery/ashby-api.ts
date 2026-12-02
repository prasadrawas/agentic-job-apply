/**
 * Client for Ashby's public Job Board API + unauthenticated GraphQL form endpoint:
 *   - Board jobs: GET https://api.ashbyhq.com/posting-api/job-board/<site>
 *   - Board name: GET https://jobs.ashbyhq.com/<site> (window.__appData.organization.name)
 *   - Application form: POST https://jobs.ashbyhq.com/api/non-user-graphql?op=ApiJobPosting
 *
 * Returns the same TypeScript shapes as GreenhouseApiClient so the entire
 * downstream pipeline (ingest, filter, triage, resolve, approvals) stays shared.
 */
import type {
  GreenhouseJob,
  GreenhouseJobDetail,
  GreenhouseQuestion,
  RateLimitedHttpClient,
} from "./greenhouse-api.js";
import { logger } from "../logger.js";

export const ASHBY_PREFIX = "ashby.";
export const isAshbyToken = (t: string): boolean => t.startsWith(ASHBY_PREFIX);
export const ashbyToken = (site: string): string =>
  ASHBY_PREFIX + site.toLowerCase().replace(/[^a-z0-9_-]/g, "");
export const ashbySite = (t: string): string =>
  isAshbyToken(t) ? t.slice(ASHBY_PREFIX.length) : t;

/** Map an Ashby UUID string to a stable 48-bit integer (exact in JS, fits SQLite INTEGER). */
export function ashbyJobId(uuid: string): number {
  const hex = uuid.replace(/-/g, "").toLowerCase();
  if (!/^[0-9a-f]{12,}/.test(hex)) {
    throw new Error(`Invalid Ashby job UUID: ${uuid}`);
  }
  return Number.parseInt(hex.slice(0, 12), 16);
}

/** Extract the Ashby job UUID from a hosted apply or job URL. */
export function extractAshbyJobUuid(url?: string | null): string | null {
  if (!url) return null;
  const m = url.match(
    /\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$|\?)/i,
  );
  return m ? m[1] : null;
}

export interface AshbyRawJob {
  id: string;
  title: string;
  location?: string | null;
  secondaryLocations?: Array<{ location?: string | null }> | null;
  publishedAt?: string | null;
  isRemote?: boolean | null;
  workplaceType?: string | null;
  jobUrl?: string | null;
  applyUrl?: string | null;
  descriptionHtml?: string | null;
  descriptionPlain?: string | null;
}

export interface AshbyFormField {
  id?: string;
  path: string;
  title: string;
  type: string;
  isDeactivated?: boolean;
  selectableValues?: Array<{ label: string; value: string }>;
}

export interface AshbyFormSection {
  title?: string | null;
  fieldEntries?: Array<{
    isRequired?: boolean;
    descriptionHtml?: string | null;
    field?: AshbyFormField | null;
  }>;
}

export interface AshbyJobPostingGraphQL {
  id: string;
  title: string;
  applicationForm?: { sections?: AshbyFormSection[] | null } | null;
  surveyForms?: Array<{ id?: string; sections?: AshbyFormSection[] | null }> | null;
}

/** Build a location string compatible with the shared location filter. */
export function ashbyLocation(job: Pick<AshbyRawJob, "location" | "secondaryLocations" | "isRemote" | "workplaceType">): string {
  const places: string[] = [];
  const seen = new Set<string>();
  const add = (loc?: string | null) => {
    const trimmed = loc?.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      places.push(trimmed);
    }
  };
  add(job.location);
  for (const sec of job.secondaryLocations ?? []) {
    add(sec.location);
  }
  const joined = places.join(" / ");
  const hasRemote = /\bremote\b/i.test(joined);
  const hasHybrid = /\bhybrid\b/i.test(joined);
  if ((job.isRemote || job.workplaceType === "Remote") && !hasRemote) {
    return joined ? `Remote - ${joined}` : "Remote";
  }
  if (job.workplaceType === "Hybrid" && !hasHybrid && joined) {
    return `${joined} (Hybrid)`;
  }
  return joined;
}

function mapAshbyFieldType(
  field: AshbyFormField,
): { type: string; values: Array<{ value: string; label: string }> } | null {
  switch (field.type) {
    case "File":
      return { type: "input_file", values: [] };
    case "LongText":
      return { type: "textarea", values: [] };
    case "Boolean":
      return {
        type: "multi_value_single_select",
        values: [
          { value: "true", label: "Yes" },
          { value: "false", label: "No" },
        ],
      };
    case "ValueSelect":
      return {
        type: "multi_value_single_select",
        values: (field.selectableValues ?? []).map((v) => ({
          value: String(v.value),
          label: String(v.label),
        })),
      };
    case "MultiValueSelect":
      return {
        type: "multi_value_multi_select",
        values: (field.selectableValues ?? []).map((v) => ({
          value: String(v.value),
          label: String(v.label),
        })),
      };
    case "EducationHistory":
      // Complex multi-entry widget not represented as a single flat question.
      return null;
    default:
      // String, Email, Phone, Location, Number, Date, Url, etc.
      return { type: "input_text", values: [] };
  }
}

function convertSections(sections: AshbyFormSection[] | null | undefined): GreenhouseQuestion[] {
  const out: GreenhouseQuestion[] = [];
  for (const section of sections ?? []) {
    for (const entry of section.fieldEntries ?? []) {
      const field = entry.field;
      if (!field || field.isDeactivated || !field.path) continue;
      const mapped = mapAshbyFieldType(field);
      if (!mapped) continue;
      const label = field.title.replace(/\s*\*+$/, "").trim();
      out.push({
        label,
        required: Boolean(entry.isRequired),
        description: entry.descriptionHtml ?? null,
        fields: [
          {
            name: field.path,
            type: mapped.type,
            values: mapped.values,
          },
        ],
      });
    }
  }
  return out;
}

/** Convert Ashby's GraphQL jobPosting payload into Greenhouse's question sections. */
export function parseAshbyApplicationForm(
  posting: AshbyJobPostingGraphQL | null | undefined,
): Pick<GreenhouseJobDetail, "questions" | "demographic_questions"> | null {
  if (!posting || !posting.applicationForm) return null;
  const questions = convertSections(posting.applicationForm.sections);
  const surveyQuestions = (posting.surveyForms ?? []).flatMap((sf) =>
    convertSections(sf.sections),
  );
  return {
    questions,
    demographic_questions:
      surveyQuestions.length > 0 ? { questions: surveyQuestions } : null,
  };
}

/** Extract company display name from an Ashby hosted board page HTML. */
export function extractAshbyBoardName(html: string): string | null {
  const appDataMatch = html.match(/window\.__appData\s*=\s*(\{[\s\S]*?\});\s*<\/script>/);
  if (appDataMatch) {
    try {
      const parsed = JSON.parse(appDataMatch[1]) as {
        organization?: { name?: string };
      };
      if (parsed.organization?.name?.trim()) {
        return parsed.organization.name.trim();
      }
    } catch {
      // Fall through to <title>
    }
  }
  const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  if (titleMatch) {
    const title = titleMatch[1]
      .replace(/\s*[-|–—]\s*Jobs.*$/i, "")
      .replace(/\s*Jobs\s*$/i, "")
      .trim();
    if (title && title.toLowerCase() !== "ashby") return title;
  }
  return null;
}

export type FetchTextFn = (url: string) => Promise<{ status: number; text: string }>;
export type PostJsonFn = <T>(url: string, body: unknown) => Promise<{ status: number; data: T | null }>;

async function defaultFetchText(url: string): Promise<{ status: number; text: string }> {
  const res = await fetch(url, {
    headers: { "User-Agent": "GreenhouseAutoApply/0.1" },
    signal: AbortSignal.timeout(15000),
  });
  return { status: res.status, text: await res.text() };
}

async function defaultPostJson<T>(
  url: string,
  body: unknown,
): Promise<{ status: number; data: T | null }> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": "GreenhouseAutoApply/0.1",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (res.status === 404) return { status: 404, data: null };
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return { status: res.status, data: (await res.json()) as T };
}

const API_JOB_POSTING_QUERY = `query ApiJobPosting($organizationHostedJobsPageName: String!, $jobPostingId: String!) {
  jobPosting(organizationHostedJobsPageName: $organizationHostedJobsPageName, jobPostingId: $jobPostingId) {
    id
    title
    applicationForm {
      sections {
        title
        fieldEntries {
          isRequired
          descriptionHtml
          field
        }
      }
    }
    surveyForms {
      id
      sections {
        title
        fieldEntries {
          isRequired
          descriptionHtml
          field
        }
      }
    }
  }
}`;

export class AshbyApiClient {
  private readonly postingBaseUrl = "https://api.ashbyhq.com/posting-api/job-board";
  private readonly boardBaseUrl = "https://jobs.ashbyhq.com";
  private readonly graphqlUrl =
    "https://jobs.ashbyhq.com/api/non-user-graphql?op=ApiJobPosting";

  constructor(
    private readonly http: RateLimitedHttpClient,
    private readonly fetchText: FetchTextFn = defaultFetchText,
    private readonly postJson: PostJsonFn = defaultPostJson,
  ) {}

  async fetchBoardMeta(
    token: string,
  ): Promise<{ exists: boolean; name: string | null }> {
    const site = ashbySite(token);
    const url = `${this.postingBaseUrl}/${encodeURIComponent(site)}`;
    const { status, data } = await this.http.getJson<{ jobs?: unknown[] }>(url);
    if (status === 404 || !data) {
      return { exists: false, name: null };
    }
    let name: string | null = null;
    try {
      const page = await this.fetchText(`${this.boardBaseUrl}/${encodeURIComponent(site)}`);
      if (page.status === 200) {
        name = extractAshbyBoardName(page.text);
      }
    } catch (err) {
      logger.debug({ token, err: String(err) }, "Could not fetch Ashby board display name");
    }
    return { exists: true, name: name ?? site };
  }

  async fetchBoardJobs(token: string): Promise<GreenhouseJob[]> {
    const site = ashbySite(token);
    const url = `${this.postingBaseUrl}/${encodeURIComponent(site)}`;
    const { status, data } = await this.http.getJson<{ jobs?: AshbyRawJob[] }>(url);
    if (status === 404 || !data?.jobs) {
      return [];
    }
    return data.jobs.map((j) => ({
      id: ashbyJobId(j.id),
      title: j.title,
      updated_at: j.publishedAt ?? new Date().toISOString(),
      location: { name: ashbyLocation(j) },
      content: j.descriptionHtml ?? j.descriptionPlain ?? "",
      offices: [],
      absolute_url:
        j.applyUrl ??
        `${this.boardBaseUrl}/${encodeURIComponent(site)}/${encodeURIComponent(j.id)}/application`,
    }));
  }

  async fetchJobQuestions(
    token: string,
    jobId: number,
    applyUrl?: string,
  ): Promise<GreenhouseJobDetail | null> {
    const site = ashbySite(token);
    let uuid = extractAshbyJobUuid(applyUrl);
    let matchedJob: GreenhouseJob | undefined;

    if (!uuid) {
      const jobs = await this.fetchBoardJobs(token);
      matchedJob = jobs.find((j) => j.id === jobId);
      uuid = extractAshbyJobUuid(matchedJob?.absolute_url);
    }
    if (!uuid) return null;

    const { status, data } = await this.postJson<{
      data?: { jobPosting?: AshbyJobPostingGraphQL | null };
    }>(this.graphqlUrl, {
      operationName: "ApiJobPosting",
      variables: {
        organizationHostedJobsPageName: site,
        jobPostingId: uuid,
      },
      query: API_JOB_POSTING_QUERY,
    });

    if (status === 404 || !data?.data?.jobPosting) {
      return null;
    }

    const posting = data.data.jobPosting;
    const parsed = parseAshbyApplicationForm(posting);
    if (!parsed) return null;

    return {
      id: jobId,
      title: matchedJob?.title ?? posting.title,
      updated_at: matchedJob?.updated_at ?? new Date().toISOString(),
      location: matchedJob?.location ?? { name: "" },
      content: matchedJob?.content ?? "",
      offices: [],
      absolute_url:
        applyUrl ??
        `${this.boardBaseUrl}/${encodeURIComponent(site)}/${encodeURIComponent(uuid)}/application`,
      questions: parsed.questions,
      location_questions: [],
      compliance: [],
      demographic_questions: parsed.demographic_questions,
    };
  }
}
