# Architecture

## Pipeline

```
boards/seed.txt + web search ──► harvest ──► ingest (Greenhouse Job Board API)
                                                │
                                   hard filters (title, location, sponsorship) — free
                                                │
                                  triage (agent scores 0–100) — tokens
                                                │ score ≥ threshold
                          fetch questions ──► resolve answers (6 deterministic layers)
                                                │ unresolved
                          answer_questions (agent, once per unique question) ──► approval
                                                │
                     tailor_applications (cover paragraph + resume plan) ──► approval
                                                │
             apply: N tabs fill + verify in parallel ─► one submit at a time (15–45 s gap)
                                                │
                         security code (Gmail IMAP or user) ─► confirmation ─► recorded
                                                │
                       generated/dashboard/index.html rebuilt after every application
```

The agent loop is `start` → `next` → (do the step) → `next` …; `computeNext` in
`src/agent/flow.ts` does every free step itself and only returns when it needs the agent,
the user, or the browser.

## Modules

| Folder | Responsibility |
|---|---|
| `src/agent/` | `flow.ts`: the step state machine. `autopilot.ts`: same loop over an LLM API |
| `src/discovery/` | Greenhouse API client, board harvesting and discovery, job ingestion |
| `src/matching/` | Location parsing, hard filters, triage task building/import |
| `src/answers/` | Fingerprints, rules, resolver layers, option matching, agent question tasks, similar-question memory, answer library, cover paragraphs |
| `src/resume/` | Master-resume plans: validation, LaTeX rendering, Tectonic compile |
| `src/apply/` | Browser run (parallel fill, submit queue), status file, Gmail code reader |
| `src/browser/` | Form fillers (new React form, legacy form), widgets, employment/education, CAPTCHA detection |
| `src/db/` | SQLite schema/migrations and every query |
| `src/dashboard/` | Live local dashboard server and the static report |
| `src/replies/` | Gmail reply tracking: fetch after the first application, match to an application (company, then exact title, then one acknowledgement each), classify by rules |
| `src/llm/` | Prompts (shared by agent and API modes) and the OpenAI-compatible client |
| `src/config/` | Zod schemas and YAML loaders |

## Adding another ATS

Greenhouse and Ashby are supported today. The pipeline is built so a new ATS plugs in at its two
ends (job source + form filler) while scoring, answers, approvals, resumes, the submit queue,
the dashboard and reply tracking stay shared. Follow [`ADDING-AN-ATS.md`](ADDING-AN-ATS.md),
which also records the lessons from a Lever attempt (removed because of CAPTCHAs).

- **Ashby (`ashby.<site>`):** Job list via `api.ashbyhq.com/posting-api/job-board/<site>`, questions via `jobs.ashbyhq.com/api/non-user-graphql?op=ApiJobPosting` (`src/discovery/ashby-api.ts`), and form filling via `src/browser/ashby-form/filler.ts`.

- **Naukri (`naukri.<company>`, opt-in job platform):** the user's own logged-in account in the tool's browser profile. `naukri sync` (a `next` step) reads search results and Naukri's recommended tabs into `naukri.*` boards (`src/browser/naukri/session.ts`, pure helpers in `src/discovery/naukri.ts`); the apply run hands `naukri.*` jobs to `src/browser/naukri/applier.ts`, which answers Naukri's chatbot with the shared resolver and reads each answer back from the chat. A question with no saved answer keeps the chat open (`awaiting_chat_answer` → the `chat_question` step) until the agent or user answers through `chat-answer`; autopilot answers it through the LLM_* API, and anything that commits the user is never answered by the model. One tab, own daily cap and pacing; tailored resumes don't apply (Naukri sends the profile resume).

## Platforms and parallel runs

`src/platforms.ts` lists the platforms (Greenhouse, Ashby, Naukri) and how to recognise their jobs.
"apply N relevant jobs" asks which one (or All). A platform run (`start --platform p`) is a session
tagged with its platform: it scores and applies only that platform's jobs, with its own work folder
(`work/<p>/`: run status, hand-off files, codes), browser profile and daily cap
(`platforms.<p>.daily_cap`), so several platforms apply at the same time. `all` starts one run per
platform as a group; a run that runs out of jobs moves its shortfall to the others (`topUpShortfall`
in `flow.ts`). Runs without a platform behave as before.

## Answer resolution (no LLM)

For each form field the first valid answer wins:

1. Standard fields: name, email, phone, links, resume, cover letter.
2. Rules over the profile: sponsorship/authorization per job country, notice period,
   salary (current vs expected, never mixing currencies), years of a skill, etc.
3. Saved answer for this exact question (fingerprint = normalized label + type + options).
4. Answer bank (reusable written answers matched on phrases).
5. Approved generated answers (job-specific, then reusable).
6. Saved answer to a reworded version of the question — only when nearly identical and
   no skill, place or current/expected-type word differs.

Anything still missing goes to the agent once per unique question; the answer is saved
and reused for every future form.

## Safety design

- Truth: agents only see `candidate` facts; resume plans can only reference bank IDs;
  numbers in rewritten summaries must exist in the bank.
- Submission: read-back verification of every field before Submit; a required field that
  can't be filled skips the job; at most 2 attempts per job; per-company 30-day cap;
  daily cap; a visible CAPTCHA on page load stops the batch; a CAPTCHA after Submit keeps the
  tab open up to `apply.captcha_wait_ms` (5 min) for the user to solve it — the tool never
  solves one — and is recorded as `unconfirmed` if nobody does. An Ashby "flagged as possible spam"
  rejection is handled the same way: the user presses Submit again; it is never resubmitted automatically.
- Privacy: all personal data under `personal/` (git-ignored); the dashboard binds to
  127.0.0.1 and serves only artifact files.
