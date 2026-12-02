import { Profile } from "../config/schemas.js";

/**
 * Prompt text shared by both "brains":
 *  - agent mode: written into work/*.json for the chat agent to read
 *  - autopilot mode: sent to an OpenAI-compatible API
 * Keep these short: they are paid for on every batch.
 */

export function buildCompactProfilePrefix(profile: Profile): string {
  const skills = Object.entries(profile.experience.skills)
    .map(([k, v]) => `${k}:${v}y`)
    .join(", ");

  const auth = Object.entries(profile.work_authorization.countries)
    .map(([c, a]) => `${c}(authorized=${a.authorized},needs_sponsorship=${a.needs_sponsorship})`)
    .join("; ");

  const history = profile.experience.history
    .map(
      (h) =>
        `${h.title} @ ${h.employer} (${h.start}–${h.end ?? "present"}): ${h.highlights.join(" | ")}`,
    )
    .join("\n  ");

  const edu = profile.experience.education
    .map((e) => `${e.degree}, ${e.discipline} — ${e.school} (${e.end ?? "ongoing"})`)
    .join("; ");

  return [
    `CANDIDATE (profile v${profile.version}) — the ONLY facts you may use:`,
    `Experience: ${profile.experience.total_years}y total; current ${profile.experience.current_title} at ${profile.experience.current_company}; notice ${profile.experience.notice_period_days}d`,
    `Location: ${profile.personal.location.city}, ${profile.personal.location.country}; willing_to_relocate=${profile.work_authorization.willing_to_relocate}`,
    `Skills (years): ${skills}`,
    `Work auth: ${auth}`,
    `History:\n  ${history}`,
    `Education: ${edu}`,
    ...(Object.keys(profile.declarations).length
      ? [`Confirmed by candidate: ${Object.entries(profile.declarations).map(([k, v]) => `${k}=${v}`).join("; ")}`]
      : []),
    `Target titles: ${profile.preferences.target_titles.join(", ")}`,
    `Resume variants: ${Object.keys(profile.documents.resumes).join(", ")}`,
  ].join("\n");
}

export function extractRelevantDescription(content: string, maxChars = 1200): string {
  if (content.length <= maxChars) return content;
  const markers = [
    "requirements",
    "qualifications",
    "what you'll bring",
    "what we're looking for",
    "you have",
    "skills",
    "experience",
  ];
  const lower = content.toLowerCase();
  for (const m of markers) {
    const idx = lower.indexOf(m);
    if (idx !== -1 && idx + 200 < content.length) {
      const start = Math.max(0, idx - 100);
      return content.slice(start, start + maxChars);
    }
  }
  return content.slice(0, maxChars);
}

export const TRIAGE_INSTRUCTIONS = [
  "Score each job 0-100 for how well the CANDIDATE fits and would realistically be considered.",
  "Rubric (be consistent; only >= the threshold, usually 70, gets applied to):",
  "  85-100: core stack and domain match, seniority fits, location/remote works without a visa.",
  "  70-84: strong overlap with 1-2 gaps (a secondary language, slightly more years asked), location works.",
  "  50-69: partial match (main language/framework differs, e.g. Java/Go/.NET/Ruby required; 1-2+ years short; niche domain like compilers, kernels, data warehouses).",
  "  20-49: weak match, or onsite in a country where the candidate needs sponsorship and none is offered.",
  "  0-19: different field (sales, hardware, research science), far more senior (8-10+ years) or entry level, or a language requirement they lack.",
  "Read the requirements text, not just the title. Duplicate postings of the same role: score one normally, the rest 60.",
  "Weigh: title/seniority fit, required skills vs candidate skills, years required, location/remote eligibility for someone based in the candidate's country, visa needs.",
  "remote_scope: where remote hires are allowed (global|IN|US|EU|none|unclear). If remote is limited to a region the candidate can't work from, score <= 30.",
  "sponsorship: offered|not_offered|unspecified (from the text only).",
  "resume_variant: pick one of the candidate's resume variants.",
  "reason: <= 12 words. Do not invent facts.",
].join("\n");

export const TRIAGE_OUTPUT_EXAMPLE = {
  results: [
    {
      key: "acme:123",
      score: 82,
      remote_scope: "IN",
      sponsorship: "unspecified",
      resume_variant: "fullstack",
      reason: "React/Node match, 3-6y, India remote",
    },
  ],
};

export const QUESTIONS_INSTRUCTIONS = [
  "Answer each unique application question for the CANDIDATE. Return exactly one entry per fingerprint, using ONE of these forms:",
  '1. {"fingerprint", "canonical_key"}: the answer is a candidate fact. Use a key from canonical_keys (job-relative keys like sponsorship.job_country adapt per job). PREFER this form.',
  '2. {"fingerprint", "value"}: short answer or the exact option label to pick (e.g. "LinkedIn", "Yes"). For select questions, value MUST be one of the listed options.',
  '3. {"fingerprint", "unknown": true}: the facts do not support any truthful answer. Never guess.',
  '4. Free text (textarea): {"fingerprint", "reusable": true, "answer"} when one answer fits every company — you may use {{company}} and {{title}} placeholders; otherwise {"fingerprint", "per_job": [{"job_key", "answer"}]}.',
  "Free-text rules: <= 120 words, first person, specific, only facts from the CANDIDATE block, no invented metrics/employers/certifications.",
  "Respect max_chars when given (single-line input_text fields are usually limited to 255 characters).",
  "Yes/No about a skill or experience the candidate lacks → answer truthfully (No), do not mark unknown.",
  "similar_answered shows questions the candidate already answered. If one means the same thing, reuse its answer (or its canonical_key) so answers stay consistent across companies.",
].join("\n");

export const QUESTIONS_OUTPUT_EXAMPLE = {
  answers: [
    { fingerprint: "a1b2c3", canonical_key: "sponsorship.job_country" },
    { fingerprint: "d4e5f6", value: "LinkedIn" },
    { fingerprint: "0789ab", unknown: true },
    {
      fingerprint: "cdef01",
      reusable: true,
      answer: "I'm drawn to {{company}} because ...",
    },
  ],
};
