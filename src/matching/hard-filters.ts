/**
 * Free, deterministic pre-filter before any LLM triage: title must match a target and no
 * excluded term, location must fit the profile's remote/onsite/relocation preferences,
 * not already applied, and no sponsorship dealbreaker for a known country.
 */
import { Profile } from "../config/schemas.js";
import { GreenhouseRepo, JobRow } from "../db/queries.js";
import { evaluateLocation } from "./location-parser.js";

export interface HardFilterResult {
  pass: boolean;
  reason?: string;
  countryCode?: string;
}

const HARD_DEALBREAKERS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\bus citizens?\s+only\b/i, reason: "dealbreaker:us_citizens_only" },
  { pattern: /\bu\.?s\.?\s+citizen(?:ship)?\s+required\b/i, reason: "dealbreaker:us_citizen_required" },
  { pattern: /\bsecurity\s+clearance\b/i, reason: "dealbreaker:security_clearance" },
  { pattern: /\bactive\s+(?:ts\/sci|secret)\s+clearance\b/i, reason: "dealbreaker:security_clearance" },
  { pattern: /\bno\s+visa\s+sponsorship\b/i, reason: "dealbreaker:no_sponsorship" },
  { pattern: /\bwithout\s+(?:visa\s+)?sponsorship\b/i, reason: "dealbreaker:no_sponsorship" },
  { pattern: /\bunable\s+to\s+sponsor\b/i, reason: "dealbreaker:no_sponsorship" },
  { pattern: /\bdoes\s+not\s+sponsor\b/i, reason: "dealbreaker:no_sponsorship" },
];

export function checkTitleMatch(
  title: string,
  profile: Profile,
): { pass: boolean; reason?: string } {
  const lower = title.toLowerCase();

  for (const excluded of profile.preferences.excluded_title_terms) {
    const escaped = excluded.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`\\b${escaped}\\b`, "i");
    if (re.test(lower)) {
      return { pass: false, reason: `excluded_title:${excluded}` };
    }
  }

  const matched = profile.preferences.target_titles.some((target) =>
    lower.includes(target.toLowerCase()),
  );
  if (!matched) {
    return { pass: false, reason: "title_not_in_target_titles" };
  }

  return { pass: true };
}

export function checkMaxRequiredYears(
  description: string,
  candidateYears: number,
): { pass: boolean; reason?: string } {
  // Match patterns like "10+ years of experience", "minimum 8 years"
  const matches = description.matchAll(
    /\b(\d{1,2})\s*\+?\s*(?:to\s*\d{1,2}\s*)?years?\s+(?:of\s+)?(?:relevant\s+|software\s+|industry\s+|professional\s+)?experience\b/gi,
  );
  const maxAllowed = candidateYears + 2.5;
  for (const m of matches) {
    const reqYears = Number(m[1]);
    if (reqYears >= 8 && reqYears > maxAllowed) {
      return { pass: false, reason: `dealbreaker:requires_${reqYears}_years` };
    }
  }
  return { pass: true };
}

export function runHardFilters(
  job: JobRow,
  profile: Profile,
  repo: GreenhouseRepo,
): HardFilterResult {
  // 1. Already applied. (The per-company cap is enforced at claim time, not
  // here, so jobs aren't permanently rejected while a company is capped.)
  if (repo.hasApplication(job.board_token, job.job_id)) {
    return { pass: false, reason: "already_applied" };
  }

  // 2. Company blacklist (e.g. consultancies the candidate doesn't want)
  const company = `${(job as JobRow & { company_name?: string | null }).company_name ?? ""} ${job.board_token}`.toLowerCase();
  for (const term of profile.preferences.excluded_companies) {
    const t = term.toLowerCase().trim();
    if (!t) continue;
    const compact = t.replace(/[^a-z0-9]/g, "");
    if (new RegExp(`(^|[^a-z0-9])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`).test(company) || (compact.length >= 5 && job.board_token.toLowerCase().includes(compact)) || (compact.length >= 3 && job.board_token.toLowerCase().startsWith(compact))) {
      return { pass: false, reason: `excluded_company:${term}` };
    }
  }

  // 3. Title match
  const titleCheck = checkTitleMatch(job.title, profile);
  if (!titleCheck.pass) {
    return titleCheck;
  }

  // 4. Location check
  let offices: Array<{ name: string; location?: string | null }> = [];
  try {
    offices = JSON.parse(job.offices_json);
  } catch {
    offices = [];
  }
  const loc = evaluateLocation(job.location, offices, job.content, profile);
  if (loc.status === "reject") {
    return { pass: false, reason: loc.reason, countryCode: loc.countryCode };
  }

  // 4. Explicit dealbreakers in description
  for (const db of HARD_DEALBREAKERS) {
    if (db.pattern.test(job.content)) {
      // If "no visa sponsorship" appears, only reject if the job is in a country where we need sponsorship
      if (db.reason === "dealbreaker:no_sponsorship") {
        // Only a dealbreaker when the job is in a known country where we
        // need sponsorship. Remote/unknown-country jobs go to triage.
        const country = loc.countryCode;
        const auth = country
          ? profile.work_authorization.countries[country]
          : undefined;
        if (!auth || !auth.needs_sponsorship) {
          continue;
        }
      }
      return { pass: false, reason: db.reason };
    }
  }

  const yearsCheck = checkMaxRequiredYears(
    job.content,
    profile.experience.total_years,
  );
  if (!yearsCheck.pass) {
    return yearsCheck;
  }

  return { pass: true, countryCode: loc.countryCode };
}
