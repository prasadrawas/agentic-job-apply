/**
 * Rule-based answers straight from profile.yaml ("canonical keys" like sponsorship.IN,
 * salary.INR, skill.react). Job-relative keys (auth.job_country, salary.job_currency)
 * resolve against each job's location, so one saved answer works for an India-remote and a
 * Germany-onsite job. Salary questions never mix currencies or current vs expected pay.
 */
import { Profile } from "../config/schemas.js";
import { detectCountryCode } from "../matching/location-parser.js";

export interface JobContext {
  boardToken: string;
  companyName?: string | null;
  jobTitle: string;
  jobLocation: string;
  /** The question text, when known (formats salary as lakhs vs LPA). */
  label?: string;
}

const COUNTRY_TO_CURRENCY: Record<string, string> = {
  IN: "INR",
  DE: "EUR",
  IE: "EUR",
  NL: "EUR",
  US: "USD",
};

export function inferJobCountry(
  questionLabel: string,
  jobLocation: string,
): string | undefined {
  return detectCountryCode(questionLabel) ?? detectCountryCode(jobLocation);
}

export function resolveCanonicalKey(
  canonicalKey: string,
  profile: Profile,
  ctx: JobContext,
): string | null {
  const k = canonicalKey.trim().toLowerCase();

  switch (k) {
    case "personal.first_name":
      return profile.personal.first_name;
    case "personal.last_name":
      return profile.personal.last_name;
    case "personal.full_name":
      return `${profile.personal.first_name} ${profile.personal.last_name}`;
    case "personal.email":
      return profile.personal.email;
    case "personal.phone":
      return `${profile.personal.phone.country_code}${profile.personal.phone.number}`;
    case "personal.phone_number":
      return profile.personal.phone.number;
    case "personal.phone_country_code":
      return profile.personal.phone.country_code;
    case "personal.city":
      return profile.personal.location.city;
    case "personal.country":
      return profile.personal.location.country;
    case "personal.state":
      return profile.personal.location.state ?? null;
    case "personal.postal_code":
      return profile.personal.location.postal_code ?? null;
    case "personal.address_line1":
      return profile.personal.location.address_line1 ?? null;
    case "personal.location":
      return `${profile.personal.location.city}, ${profile.personal.location.country}`;
    case "personal.linkedin":
      return profile.personal.linkedin ?? null;
    case "personal.github":
      return profile.personal.github ?? null;
    case "personal.portfolio":
      return profile.personal.portfolio ?? null;

    case "experience.total_years":
      return String(profile.experience.total_years);
    case "experience.current_company":
      return profile.experience.current_company;
    case "experience.current_title":
      return profile.experience.current_title;
    case "experience.notice_period_days":
      return String(profile.experience.notice_period_days);

    case "work_authorization.willing_to_relocate":
      return profile.work_authorization.willing_to_relocate ? "Yes" : "No";

    case "demographics.default":
      return profile.demographics.default;

    case "education.highest_degree":
      return profile.experience.education[0]?.degree ?? null;
    case "education.school":
      return profile.experience.education[0]?.school ?? null;
    case "education.discipline":
      return profile.experience.education[0]?.discipline ?? null;

    // Job-dependent keys: resolved against the job's country, so one alias
    // works for every job (India-remote vs Germany-onsite get different answers).
    case "auth.job_country":
    case "sponsorship.job_country":
    case "salary.job_currency": {
      const country = inferJobCountry("", ctx.jobLocation) ?? "IN";
      if (k === "salary.job_currency") {
        const currency = COUNTRY_TO_CURRENCY[country] ?? "USD";
        const comp = profile.compensation.currencies[currency];
        return comp ? formatAmount(comp.expected, comp.max, currency, comp.period, ctx.label ?? "") : null;
      }
      const auth = profile.work_authorization.countries[country];
      if (!auth) return null;
      if (k === "auth.job_country") return auth.authorized ? "Yes" : "No";
      return auth.needs_sponsorship ? "Yes" : "No";
    }
  }

  if (k.startsWith("skill.")) {
    const skillName = k.slice("skill.".length);
    const years = profile.experience.skills[skillName];
    if (years !== undefined) return String(years);
    return null;
  }

  if (k.startsWith("skill_bool.")) {
    const skillName = k.slice("skill_bool.".length);
    const years = profile.experience.skills[skillName];
    if (years !== undefined) return years > 0 ? "Yes" : "No";
    return null;
  }

  if (k.startsWith("auth.")) {
    const country = k.slice("auth.".length).toUpperCase();
    const entry = profile.work_authorization.countries[country];
    if (entry) return entry.authorized ? "Yes" : "No";
    return null;
  }

  if (k.startsWith("sponsorship.")) {
    const country = k.slice("sponsorship.".length).toUpperCase();
    const entry = profile.work_authorization.countries[country];
    if (entry) return entry.needs_sponsorship ? "Yes" : "No";
    return null;
  }

  if (k.startsWith("salary.")) {
    const currency = k.slice("salary.".length).toUpperCase();
    const entry = profile.compensation.currencies[currency];
    if (entry) return formatAmount(entry.expected, entry.max, currency, entry.period, ctx.label ?? "");
    return null;
  }

  if (k === "compensation.current_inr") {
    const cur = profile.compensation.current_INR;
    return cur ? formatAmount(cur, undefined, "INR", "year", ctx.label ?? "") : null;
  }

  return null;
}

export function matchStandardField(
  fieldName: string,
  label: string,
  profile: Profile,
): { canonicalKey: string; value: string | null } | null {
  const fn = fieldName.toLowerCase();
  const lbl = label.toLowerCase();

  if (fn === "_systemfield_name" || fn === "name" || lbl === "full name" || lbl === "legal name") {
    return {
      canonicalKey: "personal.full_name",
      value: `${profile.personal.first_name} ${profile.personal.last_name}`.trim(),
    };
  }
  if (fn === "first_name" || lbl === "first name") {
    return { canonicalKey: "personal.first_name", value: profile.personal.first_name };
  }
  if (fn === "last_name" || lbl === "last name") {
    return { canonicalKey: "personal.last_name", value: profile.personal.last_name };
  }
  if (fn === "_systemfield_email" || fn === "email" || lbl === "email" || lbl === "email address") {
    return { canonicalKey: "personal.email", value: profile.personal.email };
  }
  if (fn === "phone" || lbl === "phone" || lbl === "phone number") {
    return {
      canonicalKey: "personal.phone",
      value: `${profile.personal.phone.country_code} ${profile.personal.phone.number}`,
    };
  }
  if (fn === "_systemfield_resume" || fn === "resume" || lbl.includes("resume/cv") || lbl === "resume") {
    return { canonicalKey: "document.resume", value: "__RESUME__" };
  }
  if (fn === "cover_letter" || lbl === "cover letter") {
    return { canonicalKey: "document.cover_letter", value: "__COVER_LETTER__" };
  }
  if (fn === "_systemfield_location" || fn === "location" || lbl === "location (city)" || lbl === "city") {
    return {
      canonicalKey: "personal.location",
      value: `${profile.personal.location.city}, ${profile.personal.location.country}`,
    };
  }
  if (lbl === "preferred first name" || lbl === "preferred name") {
    return { canonicalKey: "personal.first_name", value: profile.personal.first_name };
  }
  if (lbl === "country" || lbl === "country of residence") {
    return { canonicalKey: "personal.country", value: profile.personal.location.country };
  }
  if (/^(province\/state|state\/province|state|province)$/.test(lbl)) {
    return { canonicalKey: "personal.state", value: profile.personal.location.state ?? null };
  }
  if (/postal|zip code|pin ?code/.test(lbl)) {
    return { canonicalKey: "personal.postal_code", value: profile.personal.location.postal_code ?? null };
  }
  if (/^(street )?address( line 1)?$/.test(lbl)) {
    return { canonicalKey: "personal.address_line1", value: profile.personal.location.address_line1 ?? null };
  }
  if (/most recent employer|current (firm|employer|company)|name of your current (firm|employer|company)/.test(lbl)) {
    return { canonicalKey: "experience.current_company", value: profile.experience.current_company };
  }
  if (/most recent (job )?title|current (job )?title/.test(lbl)) {
    return { canonicalKey: "experience.current_title", value: profile.experience.current_title };
  }
  if (lbl.includes("linkedin")) {
    return { canonicalKey: "personal.linkedin", value: profile.personal.linkedin ?? null };
  }
  if (lbl.includes("github")) {
    return { canonicalKey: "personal.github", value: profile.personal.github ?? null };
  }
  if (lbl.includes("portfolio") || lbl.includes("personal website") || lbl === "website") {
    return { canonicalKey: "personal.portfolio", value: profile.personal.portfolio ?? null };
  }

  return null;
}

/** "25-30 LPA" style for INR, "60000-70000 EUR per year" otherwise; lakh-only when the label asks for lakhs. */
export function formatAmount(
  amount: number,
  max: number | undefined,
  currency: string,
  period: string,
  label = "",
): string {
  const lakhLabel = /lakh|lpa/i.test(label);
  if (currency === "INR" && period === "year") {
    const l = (n: number) => String(Math.round((n / 100000) * 100) / 100);
    const v = max && max > amount ? `${l(amount)}-${l(max)}` : l(amount);
    return lakhLabel && /in lakhs?\b|\(.*lakh/i.test(label) ? v : `${v} LPA`;
  }
  const v = max && max > amount ? `${amount}-${max}` : String(amount);
  return `${v} ${currency} per ${period}`;
}

const CURRENCY_IN_LABEL: Array<[RegExp, string]> = [
  [/\busd\b|\$|us dollars?/i, "USD"],
  [/\beur\b|€|euros?/i, "EUR"],
  [/\bgbp\b|£|pounds? sterling/i, "GBP"],
  [/\binr\b|₹|rupees?|lakh|lpa|ctc/i, "INR"],
];

function currencyInLabel(label: string): string | null {
  for (const [re, cur] of CURRENCY_IN_LABEL) if (re.test(label)) return cur;
  return null;
}

const CURRENT_PAY = /\b(current|present|existing|last drawn)\b[^?]{0,40}\b(salary|ctc|compensation|package|pay)\b|\b(salary|ctc|compensation)\b[^?]{0,15}\bcurrent\b/i;

export function matchRule(
  label: string,
  section: string,
  profile: Profile,
  ctx: JobContext,
): { canonicalKey: string; value: string } | null {
  const lower = label.toLowerCase();

  // Demographics / EEOC
  if (section === "demographic_questions" || section === "compliance") {
    return {
      canonicalKey: "demographics.default",
      value: profile.demographics.default,
    };
  }

  // Visa sponsorship
  if (
    lower.includes("sponsorship") ||
    lower.includes("sponsor") ||
    lower.includes("visa")
  ) {
    const country = inferJobCountry(label, ctx.jobLocation) ?? "IN";
    const auth = profile.work_authorization.countries[country];
    if (auth) {
      return {
        canonicalKey: `sponsorship.${country}`,
        value: auth.needs_sponsorship ? "Yes" : "No",
      };
    }
  }

  // Legal work authorization
  if (
    lower.includes("authorized to work") ||
    lower.includes("legally authorized") ||
    lower.includes("eligible to work") ||
    lower.includes("right to work")
  ) {
    const country = inferJobCountry(label, ctx.jobLocation) ?? "IN";
    const auth = profile.work_authorization.countries[country];
    if (auth) {
      return {
        canonicalKey: `auth.${country}`,
        value: auth.authorized ? "Yes" : "No",
      };
    }
  }

  // Age confirmation (the candidate has 5+ years of professional experience).
  if (/\b(at least|over|older than)\s*18\b|\b18 years of age\b|\b18\+/.test(lower) && profile.experience.total_years >= 1) {
    return { canonicalKey: "fact.adult", value: "Yes" };
  }

  // "Have you previously worked for <company>?" — answered from work history.
  if (
    ctx.companyName &&
    /(previously|ever|before)\b.*\b(employed|worked)|(employed|worked)\b.*\b(previously|before)/.test(lower) &&
    /(by|for|at)\s/.test(lower)
  ) {
    const company = ctx.companyName.toLowerCase();
    const worked = profile.experience.history.some(
      (h) => h.employer.toLowerCase().includes(company) || company.includes(h.employer.toLowerCase()),
    );
    return { canonicalKey: "fact.previously_employed_here", value: worked ? "Yes" : "No" };
  }

  // Willing to relocate
  if (lower.includes("willing to relocate") || lower.includes("open to relocation")) {
    return {
      canonicalKey: "work_authorization.willing_to_relocate",
      value: profile.work_authorization.willing_to_relocate ? "Yes" : "No",
    };
  }

  // Notice period
  if (lower.includes("notice period")) {
    return {
      canonicalKey: "experience.notice_period_days",
      value: `${profile.experience.notice_period_days} days`,
    };
  }

  // Current pay (must come before expectations: "current salary" is not "expected salary")
  if (CURRENT_PAY.test(label)) {
    const current = profile.compensation.current_INR;
    const asked = currencyInLabel(label);
    if (current && (!asked || asked === "INR")) {
      return { canonicalKey: "compensation.current_INR", value: formatAmount(current, undefined, "INR", "year", label) };
    }
    return null; // unknown or other currency: let the agent decide / mark unknown
  }

  // Salary expectation
  if (
    lower.includes("salary") ||
    lower.includes("compensation") ||
    lower.includes("expected ctc") ||
    lower.includes("pay expectation")
  ) {
    const country = inferJobCountry(label, ctx.jobLocation) ?? "IN";
    // A currency named in the question wins over the job's country.
    const currency = currencyInLabel(label) ?? COUNTRY_TO_CURRENCY[country] ?? "USD";
    const comp = profile.compensation.currencies[currency];
    if (comp) {
      return {
        canonicalKey: `salary.${currency}`,
        value: formatAmount(comp.expected, comp.max, currency, comp.period, label),
      };
    }
    return null; // no figure in that currency: never answer USD questions with INR
  }

  // Current company / title
  if (lower.includes("current company") || lower.includes("current employer")) {
    return {
      canonicalKey: "experience.current_company",
      value: profile.experience.current_company,
    };
  }
  if (lower.includes("current title") || lower.includes("current role")) {
    return {
      canonicalKey: "experience.current_title",
      value: profile.experience.current_title,
    };
  }

  // Years of experience with specific skill
  for (const [skill, years] of Object.entries(profile.experience.skills)) {
    const escaped = skill.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(^|[^\\w])${escaped}([^\\w]|$)`, "i");
    // "React Native" is a different skill from React.
    if (skill === "react" && /react native/.test(lower)) continue;
    if (re.test(lower)) {
      if (lower.includes("how many years") || lower.includes("years of experience")) {
        return { canonicalKey: `skill.${skill}`, value: String(years) };
      }
      // Yes/No only for a plain "have you used X?" question. Anything narrower ("Have you implemented
      // LLM evaluation and hallucination reduction frameworks?") is more than having the skill: leave it
      // to the agent/user (truth only).
      const plain = lower.replace(/[?!:*()]+/g, " ").replace(/\s+/g, " ").replace(/\.$/, "").trim();
      const PLAIN_SKILL_QUESTION = new RegExp(
        `^(?:do you have|have you)(?: (?:any|hands-on|hands on|prior|professional|practical|working|real-world|production))*` +
          `(?: (?:experience|knowledge|exposure|worked|used|built|developed|programmed|coded|working))?` +
          `(?: (?:in|with|of|on|using|working with))? ${escaped}(?:\\.?js)?` +
          `(?: (?:experience|skills?|knowledge|development|programming|before))?$`,
      );
      if (PLAIN_SKILL_QUESTION.test(plain)) {
        return {
          canonicalKey: `skill_bool.${skill}`,
          value: years > 0 ? "Yes" : "No",
        };
      }
    }
  }

  // Total years of experience — only when the question is generic. Anything more specific
  // ("in MongoDB", "as Machine Learning Engineer", "for this role", "with Kafka") is not the
  // total: leave it to the agent/user (truth only).
  const generic = lower.replace(/[?.:*()]+/g, " ").replace(/\s+/g, " ").trim();
  const GENERIC_TOTAL =
    /^(?:how many |what (?:is|are) your |please (?:enter|mention|specify) (?:your )?|enter (?:your )?)?(?:total |overall |professional |relevant |work |industry )?years? of (?:total |overall |professional |relevant |work |industry )?(?:work )?experience(?: in years)?(?: do you have| you have)?(?: in (?:the )?(?:software(?: development| engineering| industry)?|it(?: industry)?|tech(?:nology)?(?: industry)?|industry|engineering|development|programming))?(?: in total| overall| in years)?$/;
  if (GENERIC_TOTAL.test(generic)) {
    return {
      canonicalKey: "experience.total_years",
      value: String(profile.experience.total_years),
    };
  }

  return null;
}

export const KNOWN_CANONICAL_KEYS = [
  "compensation.current_INR",
  "personal.full_name",
  "personal.city",
  "personal.country",
  "personal.phone_number",
  "personal.phone_country_code",
  "personal.state",
  "personal.postal_code",
  "personal.address_line1",
  "auth.job_country",
  "sponsorship.job_country",
  "salary.job_currency",
  "education.highest_degree",
  "education.school",
  "education.discipline",
  "personal.first_name",
  "personal.last_name",
  "personal.email",
  "personal.phone",
  "personal.location",
  "personal.linkedin",
  "personal.github",
  "personal.portfolio",
  "experience.total_years",
  "experience.current_company",
  "experience.current_title",
  "experience.notice_period_days",
  "work_authorization.willing_to_relocate",
  "demographics.default",
];
