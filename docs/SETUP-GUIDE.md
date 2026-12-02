# Setup guide — for the agent onboarding a new user

Use this when a command returns `setup_needed`, when `doctor` reports `missing` items,
or when the user says something like *"help me set up"* / *"get me started"*.

**Your job:** turn the user's resume plus a short interview into a valid
`personal/profile.yaml`, without inventing anything, then confirm with `doctor`.
Keep it conversational: one small group of questions at a time, never a wall of fields.

Rules for the whole guide:
- **Facts come only from the resume or the user.** If you inferred something (e.g. years
  of a skill from job dates), show it and ask the user to confirm or correct it.
- **Never commit or share** anything in `personal/`. Don't put personal details into web
  searches. Don't print passwords back to the user.
- Write files only after the user has seen and approved the draft.

---

## 1. Prepare

```bash
npm run -s gh -- doctor
```

Fix environment items first: if `browser` is missing run `npx playwright install chromium`;
if `profile` is missing run `npm run -s gh -- init` (creates `personal/` from `examples/`).

## 2. Get the resume

Ask: *"Where is your resume PDF? Give me the file path (or drag it into the chat)."*

- Add it with `npm run -s gh -- add-file resume <path>` — never copy it by hand. It lands
  in `personal/documents/` and `documents.resumes` is updated for you. If the file name
  isn't professional (`final_v3.pdf`), suggest `firstname_lastname_resume.pdf` first —
  employers see the name. Other files (cover letter, answer bank, LaTeX template, master
  resume) go in the same way; see docs/FILE-LAYOUT.md for the kind to use.
- Read it with your PDF/file tools. If you can't read PDFs, ask the user to paste the text.

## 3. Draft the profile from the resume

Open `examples/profile.example.yaml` — every field is documented there — and draft
`personal/profile.yaml` with:

| Profile field | From the resume |
|---|---|
| `personal.*` | Name, email, phone (split country code), city/state/country, LinkedIn, GitHub, portfolio |
| `experience.history` | Each role: employer, title, `start`/`end` as `YYYY-MM` (`end: null` for the current job), 2–5 highlights copied **verbatim or tightened, never embellished** |
| `experience.current_company` / `current_title` | The current role |
| `experience.total_years` | From the first job's start date to today (show your calculation) |
| `experience.skills` | Each skill the resume names, with years **you estimate from the roles that used it — mark these as estimates for the user to confirm** |
| `experience.education` | School, degree, discipline, years |
| `documents.resumes.default` | Set by `add-file resume` (don't type it yourself) |

Leave anything the resume doesn't say empty or out — don't fill gaps with guesses.

## 4. Interview for what a resume can't tell you

Ask these in small groups (offer sensible options; accept "skip"):

1. **Where can you work?** Country of residence and citizenship → `work_authorization`
   (`authorized`, `needs_sponsorship`) for that country, plus any country they'd move to.
   Are they willing to relocate? → `willing_to_relocate`.
2. **What do you want?** Target job titles (`preferences.target_titles`), titles to avoid
   (`excluded_title_terms`, e.g. Intern, Manager), remote vs onsite/hybrid cities
   (`preferences.locations`).
3. **Money and timing.** Current total pay (`compensation.current_<CURRENCY>`, optional),
   expected pay with a range (`compensation.<CURRENCY>.expected` / `max`), notice period
   in days (`experience.notice_period_days`). Explain these are only used when a form
   requires them.
4. **Address details some forms require.** Postal code; street address is optional (jobs
   requiring it are skipped while it's empty).
5. **Voluntary diversity questions.** Default is "I don't wish to answer"; offer to keep it.

## 4b. Replace the example cover letter and answer bank (required)

`init` copied **fictional** text into these files, with made-up claims ("a platform used by
200+ internal users", "cut p95 API latency by 40%"). Left in place, they are sent to employers
as the user's own words, so `doctor` stays not ready until they are replaced:

- **`personal/documents/cover-letter.md`**: rewrite the body from the user's resume (or add
  their own letter with `add-file cover-letter <file>`). Keep the `{{company}}`, `{{title}}`
  and `{{job_paragraph}}` placeholders.
- **`personal/answer-bank.yaml`**: rewrite each answer from resume facts only (an intro, why
  this kind of role), or delete the entries the user doesn't want.

Show both to the user and write them only after their approval.

## 5. Optional extras (offer, don't push)

- **Automatic security codes** (strongly recommended — every Greenhouse submission emails
  a code). Gmail only:
  1. Turn on 2-Step Verification: myaccount.google.com/signinoptions/twosv
  2. Create an App Password: myaccount.google.com/apppasswords (name it e.g. `greenhouse`).
     If the page says *"The setting you are looking for is not available"*: they're signed
     into the wrong account, 2-Step Verification is off, or the account uses only security
     keys / Advanced Protection.
  3. Ask them to put it in `personal/.env` **themselves** (don't ask them to paste it in chat):
     `GMAIL_USER=...` and `GMAIL_APP_PASSWORD=...`.
- **Naukri (optional).** Only if they ask for it: set `naukri: { enabled: true }` in
  `personal/settings.yaml`; they put `NAUKRI_EMAIL` / `NAUKRI_PASSWORD` in `personal/.env`
  **themselves** (or log in by hand once with `npm run -s gh -- naukri login`).
- **Tailored resumes.** Needs Tectonic (`brew install tectonic`) and the `resume:` section:
  build the bullet bank from the resume (ids + exact bullet text + tags), and use
  `templates/resume-template.tex` or the user's own LaTeX template with the same
  `<<PLACEHOLDERS>>`. Skip this section for a first run — the base PDF works fine.

## 6. Review, write, verify

1. Show the full draft (or a compact summary of every value) and list anything you
   estimated. Apply the user's corrections. **Every value `init` copied from the example
   must be the user's own or removed**; check each section:

   | Section | Must come from |
   |---|---|
   | `personal` (name, email, phone, location, links) | Resume |
   | `experience`: `total_years`, `current_*`, `history`, `education` | Resume |
   | `experience.skills` (years) | Resume, estimates confirmed by the user |
   | `experience.notice_period_days`, `work_authorization`, `willing_to_relocate` | User |
   | `compensation` | User (or remove it: salary questions are then left for them) |
   | `preferences` (titles, excluded terms, `excluded_companies` e.g. their current employer, locations) | User |
   | `demographics`, `declarations` | User (the defaults are "I don't wish to answer" / "No") |
   | `documents` | `add-file` only |
   | `resume` (tailoring bank) | Resume, or delete the section for a first run |
   | Cover letter, answer bank | §4b |
2. Write `personal/profile.yaml`, then run:
   ```bash
   npm run -s gh -- doctor
   ```
   Fix every `missing` item (the output names the exact field). Repeat until `ready: true`.
3. Suggest a first test: **"apply 5 relevant jobs, dry run"** — forms are filled and
   verified but not submitted, and screenshots land in `personal/artifacts/`.
