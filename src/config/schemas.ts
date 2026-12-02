/**
 * Zod schemas for every config file. These are the contract for profile.yaml: each field
 * here is documented in examples/profile.example.yaml.
 */
import { z } from "zod";

export const PhoneSchema = z.object({
  country_code: z.string().min(1),
  number: z.string().min(1),
});

export const LocationSchema = z.object({
  city: z.string().min(1),
  country: z.string().min(1),
  state: z.string().optional(),
  postal_code: z.string().optional(),
  address_line1: z.string().optional(),
});

export const WorkHistoryItemSchema = z.object({
  employer: z.string().min(1),
  title: z.string().min(1),
  start: z.string().min(1),
  end: z.string().nullable().optional(),
  highlights: z.array(z.string()).default([]),
});

export const EducationItemSchema = z.object({
  school: z.string().min(1),
  degree: z.string().min(1),
  discipline: z.string().min(1),
  start: z.string().min(1),
  end: z.string().nullable().optional(),
  location: z.string().optional(),
});

const SkillGroupSchema = z.object({ name: z.string().min(1), items: z.array(z.string().min(1)).min(1) });

/** Master resume: the only content a tailored resume may contain. */
export const ResumeSchema = z.object({
  template: z.string().min(1),
  tailor_min_score: z.number().int().min(0).max(100).default(75),
  max_pages: z.number().int().min(1).max(3).default(2),
  output_name: z.string().default("Resume.pdf"),
  header_location: z.string().default(""),
  summaries: z.record(z.string(), z.string().min(1)),
  base_summary: z.string().min(1),
  skill_groups: z.array(SkillGroupSchema).min(1),
  base_skills: z.array(SkillGroupSchema).min(1),
  experience: z
    .array(
      z.object({
        id: z.string().min(1),
        employer: z.string().min(1),
        title: z.string().min(1),
        dates: z.string().min(1),
        location: z.string().default(""),
        base: z.array(z.string()).min(1),
        bullets: z
          .array(z.object({ id: z.string().min(1), text: z.string().min(1), tags: z.array(z.string()).default([]) }))
          .min(1),
      }),
    )
    .min(1),
  projects: z.object({
    base: z.array(z.string()),
    items: z.array(
      z.object({
        id: z.string().min(1),
        name: z.string().min(1),
        tech: z.string().default(""),
        tags: z.array(z.string()).default([]),
        bullets: z.array(z.string().min(1)).min(1),
      }),
    ),
  }),
});
export type Resume = z.infer<typeof ResumeSchema>;

export const CountryAuthSchema = z.object({
  authorized: z.boolean(),
  needs_sponsorship: z.boolean(),
});

export const WorkAuthorizationSchema = z
  .object({
    willing_to_relocate: z.boolean(),
  })
  .catchall(z.union([z.boolean(), CountryAuthSchema]))
  .transform((val) => {
    const countries: Record<string, z.infer<typeof CountryAuthSchema>> = {};
    for (const [k, v] of Object.entries(val)) {
      if (k === "willing_to_relocate") continue;
      if (typeof v === "object" && v !== null) {
        countries[k.toUpperCase()] = v;
      }
    }
    return {
      willing_to_relocate: val.willing_to_relocate,
      countries,
    };
  });

export const SalaryExpectationSchema = z.object({
  expected: z.number().nonnegative(),
  /** Optional top of the expected range (e.g. expected 2500000, max 3000000 → "25-30 LPA"). */
  max: z.number().nonnegative().optional(),
  period: z.enum(["year", "month", "hour"]).default("year"),
});

export const CompensationSchema = z
  .object({
    current_INR: z.number().nonnegative().optional(),
  })
  .catchall(z.union([z.number().nonnegative(), SalaryExpectationSchema]))
  .transform((val) => {
    const currencies: Record<string, z.infer<typeof SalaryExpectationSchema>> = {};
    for (const [k, v] of Object.entries(val)) {
      if (k === "current_INR") continue;
      if (typeof v === "object" && v !== null) {
        currencies[k.toUpperCase()] = v;
      }
    }
    return {
      current_INR: val.current_INR,
      currencies,
    };
  });

export const LocationPreferenceSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("remote"),
    countries: z.array(z.string().min(1)),
  }),
  z.object({
    type: z.literal("onsite_or_hybrid"),
    cities: z.array(z.string().min(1)),
  }),
  z.object({
    type: z.literal("relocation"),
    countries: z.array(z.string().min(1)),
  }),
]);

export const ProfileSchema = z.object({
  version: z.number().int().positive(),
  personal: z.object({
    first_name: z.string().min(1),
    last_name: z.string().min(1),
    email: z.string().email(),
    phone: PhoneSchema,
    location: LocationSchema,
    linkedin: z.string().optional(),
    github: z.string().optional(),
    portfolio: z.string().optional(),
  }),
  experience: z.object({
    total_years: z.number().nonnegative(),
    current_company: z.string().min(1),
    current_title: z.string().min(1),
    notice_period_days: z.number().int().nonnegative(),
    skills: z.record(z.string(), z.number().nonnegative()),
    history: z.array(WorkHistoryItemSchema).default([]),
    education: z.array(EducationItemSchema).default([]),
  }),
  work_authorization: WorkAuthorizationSchema,
  compensation: CompensationSchema,
  preferences: z.object({
    target_titles: z.array(z.string().min(1)).min(1),
    excluded_title_terms: z.array(z.string()).default([]),
    /** Companies never applied to (matched against company name and board token). */
    excluded_companies: z.array(z.string()).default([]),
    locations: z.array(LocationPreferenceSchema).min(1),
    max_apps_per_company_per_30d: z.number().int().positive().default(3),
  }),
  demographics: z
    .object({
      default: z.string().default("I don't wish to answer"),
      gender: z.string().optional(),
      race_ethnicity: z.string().optional(),
      veteran_status: z.string().optional(),
      disability_status: z.string().optional(),
    })
    .default({ default: "I don't wish to answer" }),
  /** Personal facts the user confirmed (not on the resume), e.g. conflict-of-interest answers. */
  declarations: z.record(z.string(), z.string()).default({}),
  documents: z.object({
    resumes: z.record(z.string(), z.string().min(1)),
    cover_letter_template: z.string().optional(),
  }),
  resume: ResumeSchema.optional(),
});

export type Profile = z.infer<typeof ProfileSchema>;

export const AnswerBankEntrySchema = z.object({
  patterns: z.array(z.string()).default([]),
  answer: z.string().min(1),
  reusable: z.boolean().default(true),
});

export const AnswerBankSchema = z.object({
  entries: z.record(z.string(), AnswerBankEntrySchema).default({}),
});

export type AnswerBank = z.infer<typeof AnswerBankSchema>;

export const SettingsSchema = z.object({
  /** Your facts (git-ignored). Create it with `npm run -s gh -- init`. */
  profile_path: z.string().default("personal/profile.yaml"),
  answer_bank_path: z.string().default("personal/answer-bank.yaml"),
  db_path: z.string().default("personal/data/greenhouse.db"),
  chrome_profile_dir: z.string().default("personal/data/chrome-profile"),
  artifacts_dir: z.string().default("personal/artifacts"),
  /** Auto-generated report, rebuilt after every application (like a coverage report). */
  dashboard_file: z.string().default("generated/dashboard/index.html"),
  review_dir: z.string().default("review"),
  /** Hand-off folder between the CLI and the chat agent. */
  work_dir: z.string().default("work"),
  seed_boards_file: z.string().default("boards/seed.txt"),
  /** Company names to try as Greenhouse boards when known boards run out (see discover.ts). */
  candidates_file: z.string().default("boards/candidates.txt"),
  ingest_stale_hours: z.number().positive().default(12),
  triage: z
    .object({
      threshold: z.number().min(0).max(100).default(70),
      batch_size: z.number().int().positive().default(25),
      max_description_chars: z.number().int().positive().default(1200),
    })
    .default({}),
  questions: z
    .object({
      batch_size: z.number().int().positive().default(30),
    })
    .default({}),
  apply: z
    .object({
      daily_cap: z.number().int().positive().default(50),
      /** Browser tabs filling forms in parallel; submits are still one at a time. */
      workers: z.number().int().min(1).max(5).default(3),
      min_delay_ms: z.number().int().nonnegative().default(30000),
      max_delay_ms: z.number().int().nonnegative().default(90000),
      /** false = new free-text answers wait for one bulk approval per run. */
      auto_approve_free_text: z.boolean().default(false),
      headless: z.boolean().default(false),
      /** "chrome" uses installed Google Chrome; "chromium" uses Playwright's bundled browser. */
      browser_channel: z.enum(["chrome", "chromium"]).default("chrome"),
      /** How long to wait for an emailed security code before moving on. */
      email_code_wait_ms: z.number().int().nonnegative().default(600000),
      confirm_timeout_ms: z.number().int().positive().default(20000),
      /** How long to keep a tab open for the user to solve a CAPTCHA after Submit (0 = don't wait). */
      captcha_wait_ms: z.number().int().nonnegative().default(300000),
    })
    .default({}),
  /** Naukri (job platform, the user's own logged-in account): see src/browser/naukri/. */
  naukri: z
    .object({
      enabled: z.boolean().default(false),
      /** Also read Naukri's recommended jobs (Handpicked / Profile / Preferences / You might like). */
      recommended: z.boolean().default(true),
      /** Search keywords; empty = the profile's target_titles. */
      keywords: z.array(z.string().min(1)).default([]),
      /** Search locations; empty = the profile's city. */
      locations: z.array(z.string().min(1)).default([]),
      /** Experience filter for searches; unset = the profile's total_years. */
      experience_years: z.number().int().nonnegative().optional(),
      job_age_days: z.number().int().positive().default(7),
      max_pages: z.number().int().min(1).max(5).default(2),
      page_delay_ms: z.number().int().nonnegative().default(5000),
      sync_stale_hours: z.number().positive().default(12),
      /** Naukri applications per day (on top of apply.daily_cap). */
      daily_cap: z.number().int().positive().default(15),
      /** How long an open chatbot waits for an answer to a new question (agent or user) before closing. */
      answer_wait_ms: z.number().int().nonnegative().default(300000),
      /** Gap between two Naukri applications (one tab only). */
      min_delay_ms: z.number().int().nonnegative().default(60000),
      max_delay_ms: z.number().int().nonnegative().default(150000),
    })
    .default({}),
  /** Per-platform limits for platform runs (`start --platform …`); see src/platforms.ts. */
  platforms: z
    .object({
      greenhouse: z.object({ daily_cap: z.number().int().positive().default(50) }).default({}),
      ashby: z.object({ daily_cap: z.number().int().positive().default(50) }).default({}),
      naukri: z.object({ daily_cap: z.number().int().positive().default(50) }).default({}),
    })
    .default({}),
  http: z
    .object({
      min_interval_ms: z.number().int().nonnegative().default(250),
      max_retries: z.number().int().nonnegative().default(3),
      timeout_ms: z.number().int().positive().default(15000),
    })
    .default({}),
});

export type Settings = z.infer<typeof SettingsSchema>;
