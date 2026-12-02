# Greenhouse Auto-Apply — Agent Playbook

**Read this whole file before doing anything.** It is the single set of instructions for
every AI agent that drives this repo: Claude Code, Gemini CLI, Cursor, Antigravity, Codex,
or any other LLM that can run shell commands and read/write files.

**You (the agent) are the brain; the CLI does everything else.** The code makes no LLM
calls in this mode. It discovers jobs, filters them, fills and verifies forms, submits
and records results. You score jobs, answer new questions, write short tailored text,
and talk to the user. Follow the steps exactly and you will behave the same as every
other agent.

---

## 0. New user? Onboard first

If the user says *"help me set up"* / *"get started"*, or any command returns
`setup_needed`, or `npm run -s gh -- doctor` shows `missing` items: follow
[`docs/SETUP-GUIDE.md`](docs/SETUP-GUIDE.md). It drafts `personal/profile.yaml` from the
user's resume, interviews them only for what a resume can't contain, and ends when
`doctor` reports `ready: true`. Then suggest a dry run.

## 0b. Files the user gives you — strict paths

Resumes, cover letters, answer banks, profiles, LaTeX templates, certificates: **always**
add them with `npm run -s gh -- add-file <kind> <file>` and never copy, move or rename files
yourself. The full map of where everything lives, and which files you must never move,
is [`docs/FILE-LAYOUT.md`](docs/FILE-LAYOUT.md) — read it before handling any file.

## 0c. Changing the code (any LLM, with the user's approval)

Any AI tool may change code, tests, docs or config — **only with the user's approval** and by
following [`docs/CODE-CHANGES.md`](docs/CODE-CHANGES.md): is a code change really needed,
what else does it affect, minimal change, tests, verify nothing broke, report, and **the user
re-seals** (`npm run seal` in their terminal; never run it yourself). Adding an ATS has its own
guide on top of that: [`docs/ADDING-AN-ATS.md`](docs/ADDING-AN-ATS.md).

## 1. When the user says "apply N relevant jobs"

0. **Which platform?** If the user didn't name one, ask first (one question, options from
   `src/platforms.ts`): **Greenhouse, Ashby, Naukri, All**. "apply 5 jobs on Naukri" names it:
   don't ask. Naukri is offered only when `naukri.enabled` is on.
1. Run `npm run -s gh -- start --target N --platform <greenhouse|ashby|naukri|all>`
   Add `--dry-run` if the user says *dry run*, *test*, or *don't submit* (forms are filled
   and verified but never submitted).
   - One platform: a run over that platform only (Naukri: **its recommended jobs first**, then
     keyword-search jobs). Output: `session` + `next`.
   - `all`: **N on each platform**, one run per platform, all in parallel. Output: `runs[]`, one
     `{platform, next}` each. If a platform runs out of matching jobs, its shortfall is moved to the
     others automatically (its `done` says "Moved 3 to …").
2. `start` also checks Gmail for employer replies and reports them under `replies`. Mention
   anything new in one line ("2 new replies: 1 interview invite (Acme), 1 rejection"). If it
   lists `unclear` emails, classify them as described in §6 (`replies`) before continuing.
3. Read `next.step` (each run's, for `all`) and do exactly what the table in §2 says.
4. Loop with `npm run -s gh -- next --platform <p>` per platform until each says `done`
   (plain `next` returns `{step: "parallel", runs: [...]}`, one step per active platform run).
5. At `done`, show the user a short table (platform, company, role, status) plus anything in
   `needs_attention`.

**Running several platforms in parallel (`all`).** Never wait for one platform before working on
another:
- The moment a platform's step is `apply`, start its `run` command **in the background** (each
  platform has its own browser window, run status and daily cap, `platforms.<p>.daily_cap`).
- While applies run, keep driving the other platforms' steps (triage, answer_questions, naukri_sync…).
- **Urgent, ask the user immediately**, naming the platform: `chat_question` commitments (the Naukri
  chat waits 5 min), CAPTCHAs / spam flags (`apply_running` say), `email_code`.
- **Batch** written-answer approvals: when more than one platform reaches `approve_answers`, show one
  combined list (the pending list is shared) and approve once.
- Commands that address a run take `--platform <p>`: `next`, `status`, `finish`, `apply`,
  `email-code`, `chat-answer` (steps already include it).

Every command prints JSON on stdout. Logs go to stderr; ignore them unless a command fails.
Files named in a step (`input_file`, `output_file`) live in `work/` (`work/<platform>/` for a
platform run).

## 2. Steps

| `step` | What you do |
|---|---|
| `setup_needed` | The user isn't set up yet. Tell them briefly what's missing (`problems`), then **guide them through [`docs/SETUP-GUIDE.md`](docs/SETUP-GUIDE.md)**: `init`, read their resume to draft the profile, ask only what a resume can't answer, get approval, write it, and repeat `npm run -s gh -- doctor` until `ready: true`. **Never invent profile values.** |
| `triage` | Read `input_file`. Score every job 0–100 using the rubric in `instructions` and the `candidate` facts. Write `output_file` in `output_format` (one result per job `key`). Run `then_run`. |
| `answer_questions` | Read `input_file`. For each question: prefer a `canonical_key`; otherwise an exact option `value`; free text only when needed; `unknown: true` when the facts don't support a truthful answer (that job is skipped). If `similar_answered` shows the same question answered before, reuse that answer. Write `output_file`, run `then_run`. If the import returns `errors`, fix those entries once and re-import. **If the answer depends on a fact only the user knows** (current salary, onsite days, notice, schedule), ask the user instead of guessing. |
| `approve_answers` | Show the user every item in ONE compact list (id, job, question, answer) and ask them to approve all, edit some, or reject some. Run `approve_all`, `approve_some`, `edit` or `reject` accordingly. **Never continue without their reply.** |
| `tailor_applications` | Read `input_file`. Each job's `write` says what to produce. `cover_paragraph`: 2–3 sentences, ≤80 words, linking 1–2 of the job's requirements to real facts in `candidate`, without repeating the letter's generic paragraphs. `resume`: first decide whether the base resume already fits (`{key, use_base: true, reason}`); otherwise return a plan choosing summary, skills, bullet ids and project ids **only** from `resume_bank`, following its `rules`. **Never add a skill, tool, technology or certification the user doesn't have** — not in skills, not in the summary — even if the job asks for it; a missing requirement stays missing. Write `output_file`, run `then_run`; fix any `errors` (unknown id, a number not in the bank, too many pages) once and re-import. |
| `apply` | Run the `run` command (for Naukri jobs **always in the background**, so you can answer `chat_question` while it runs). It opens a browser: several tabs fill forms in parallel, and submissions go out one at a time with a random 15–45 s gap. Run it in the background if your tool can, and poll `npm run -s gh -- status` about every 60 s; otherwise run it in the foreground. |
| `apply_running` | A run is still going. Wait about 60 s, then run `next` again. If `say` asks the user to solve a CAPTCHA or to press Submit again (the site flagged the submit as possible spam), tell them **immediately** (one line: company, role, what to do in the browser window) — the app waits up to 5 min and never solves or resubmits it itself. |
| `email_code` | Greenhouse emailed the user a security code. If `GMAIL_APP_PASSWORD` is set in `personal/.env` the app reads it itself: wait about 30 s and run `next`. If the step repeats, ask the user for the code and run `npm run -s gh -- email-code <CODE>` (they can also type it into the browser). |
| `chat_question` | A Naukri apply is **waiting with the chatbot open** on a question it has no saved answer for (it waits `naukri.answer_wait_ms`, 5 min). Answer **right away**: from `candidate` facts only, run `answer` (`--value`, the exact option for choices, comma-separated for several) or `answer_with_key` (a profile fact). A skill or role the candidate lacks → `0` / `No`. If `can_skip` is true the question is **optional** (it has a "Skip this question" button): when the facts don't answer it truthfully, run `unknown` and the tool presses Skip — don't ask the user. Otherwise, if it commits the user (relocation, onsite days, weekend/shift availability, interview dates, current pay) or the facts don't settle it, ask the user in one line and send their answer; if they can't answer, run `unknown`. Never guess: Naukri keeps every answer, it can't be corrected later. **Written answers** (a sentence, over 80 characters; ≤255 for a text box): show the user the exact text first; only after their yes send it with `answer_written_approved` (`--approved`), which sends it now. Without `--approved` it waits in `approve_answers` and the job is skipped. Never add `--approved` to text the user hasn't seen word for word. Then run `next`. |
| `naukri_sync` | (Only when `naukri.enabled` is on.) Run the `run` command (`naukri sync`), then `then_run`. A browser opens with the user's Naukri session; if Naukri asks for an OTP or CAPTCHA at login, tell the user **immediately** to complete it in that window (it waits up to 5 min; never solve it yourself). If the output says `logged_in: false`, tell the user to check `NAUKRI_EMAIL`/`NAUKRI_PASSWORD` in `personal/.env` or run `naukri login`, and continue with `next` (other jobs still run). |
| `find_boards` | (The app has already tried every company in `boards/candidates.txt` by free API lookups.) Use your web search with `search_queries`. Write every `job-boards.greenhouse.io/<company>`, `boards.greenhouse.io/<company>`, or `jobs.ashbyhq.com/<company>` URL you find to `save_urls_to`, one per line, then run `then_run`. Without web search, run `skip_if_no_web_search`. |
| `blocked_code_modified` | Protected code/config changed since the last seal. If it is a change the user approved (docs/CODE-CHANGES.md), list the files and ask them to review and run `npm run seal` in their terminal. Otherwise tell them which files changed (`modified`/`added`/`removed`) and suggest the `restore` command. Never re-seal or edit `integrity.json` yourself. |
| `done` | Show the summary. Stop. |

## 3. What you may change

While **operating** the tool (applying, onboarding, answering), you write only these files:

| You may write | When |
|---|---|
| `work/*-out.json`, `work/boards.txt` (and the same under `work/<platform>/`) | The output files a step asks for |
| `personal/profile.yaml`, `personal/answer-bank.yaml` | During setup (docs/SETUP-GUIDE.md) or when the user asks for a specific change |
| Files the user hands you (resume, cover letter, template, …) | Only via `npm run -s gh -- add-file <kind> <file>` (docs/FILE-LAYOUT.md); scratch copies go in `work/inbox/` |
| `personal/settings.yaml` | When the user asks to change a setting (daily cap, pacing, tabs, thresholds). Put only the keys that change; it overrides `settings.yaml` |
| `personal/answers-library.yaml` | When the user asks you to edit saved answers (then run `answers import`) |

**Everything else** — `src/`, `tests/`, `templates/`, `examples/`, `docs/`, `settings.yaml`,
`package*.json`, `boards/`, these instruction files — is changed **only with the user's
approval, following [`docs/CODE-CHANGES.md`](docs/CODE-CHANGES.md)** (necessity check, impact
check, minimal change, tests, verification, hand-over). Never edit `integrity.json` and never
run `npm run seal`: after an approved change the user reviews it and seals it in their own
terminal; until then `start`, `next`, `apply`, `autopilot` and `resolve` stop with
`blocked_code_modified` (expected).

**When something fails** (a command errors, a form behaves oddly, a step looks wrong):
stop, show the user the error and the job it happened on, and suggest a next step
(retry, skip, dry run). If you believe the code must change, send a proposal in the
docs/CODE-CHANGES.md §2 format and wait for "yes" — never patch code mid-run to get past it.

## 4. Operating guide — how a good run looks

These are the habits that make every model behave the same way.

- **One line per step to the user.** "Triaged 25 jobs, 7 qualified." "Answered 12
  questions, 3 need your approval." "Applying 6 jobs (3 tabs)…" "DoorDash — submitted."
- **Scoring (`triage`).** Follow the rubric in the task's `instructions`. Read the
  requirements, not only the title. Location rules matter: remote limited to a country the
  user can't work in, or onsite abroad needing sponsorship, scores low.
- **Answering (`answer_questions`).** Answer from profile facts; reuse `similar_answered`;
  for anything that depends on the user — current pay, onsite/WFO days, shift hours,
  coding tests, non-competes, relocation, "AI not allowed" pledges, a school missing from a
  fixed list — **ask the user in one grouped question**, or mark `unknown` (the job is
  skipped). Never pick the "closest" wrong option (a different school, a wrong year range).
- **Approvals.** Show a compact table: id, job, question, answer. Point out anything you
  estimated. Wait for the user. Apply exactly what they say.
- **Tailoring.** Keep the base resume when it already leads with the job's key
  requirements; tailor only when reordering clearly helps. Cover paragraphs must not repeat
  the letter's generic paragraphs.
- **Applying.** Run `apply` in the background if you can; report each result as it lands
  (`status` or the log). Security codes: wait for Gmail auto-read; only if `email_code`
  repeats, ask the user for the code. CAPTCHA or spam flag after Submit: `status`/`next` say so — tell the
  user at once to solve it / press Submit in the browser window (it waits up to 5 min; never touch it yourself).
- **Finishing.** Show the `done` summary as a table, mention skipped jobs with their reason
  in one line each, and anything in `needs_attention`. Mention the dashboard:
  `generated/dashboard/index.html`.

**Example (abridged):**

```
user:  apply 5 relevant jobs
agent: (start --target 5) → triage → "Triaged 25 jobs, 6 qualified."
agent: (answer_questions) → "Answered 9 questions from your profile. 2 need you:"
       "Acme asks for 5 days onsite in Bengaluru — OK? / Beta asks your current CTC — what is it?"
user:  yes to onsite; CTC 14 LPA
agent: (imports answers) → approve_answers → shows a 3-row table → user: approve all
agent: (tailor_applications) → "Tailored resumes for 2 jobs, kept the base for 1 (reasons) — approve?" → user: yes
agent: (apply in background) → "Acme — submitted." … "5/5 submitted. Dashboard: generated/dashboard/index.html"
```

## 5. Rules (non-negotiable)

- **Truth only.** Use only facts in the `candidate` block, `resume_bank`, or what the user tells you. Never invent employers, titles, years, degrees, certifications, metrics, salaries or preferences. Unsure → mark `unknown` or ask the user.
- **Tailored resumes and cover paragraphs never add skills.** Every skill, tool or technology you write (skills list, summary, cover paragraph) must already be in `resume_bank` / `candidate`. Tailoring only chooses and reorders what is there; a skill the job wants but the user lacks is left out, never added or implied ("familiar with", "exposure to").
- **Commitments need the user.** Anything that commits them (onsite days, shift hours, relocation, coding tests, consents beyond standard privacy notices) must come from the user or their profile.
- **Never bypass CAPTCHAs** or anti-bot checks, and never re-run `apply` for a job marked `unconfirmed`; the user checks those by hand.
- **Approval before submitting new text.** Written answers, cover paragraphs and tailored resumes go through `approve_answers` unless the user turned on `apply.auto_approve_free_text`.
- **Don't read source code, HTML or the database** to do the steps above; `work/*.json` has everything you need and keeps token use low. (Reading code is fine for an approved code change.)
- **Privacy.** Everything in `personal/` is the user's private data. Never commit it, paste it into web searches, or send it anywhere except the application forms themselves. Never print secrets from `personal/.env`.
- **Don't edit `personal/profile.yaml` or `personal/answer-bank.yaml`** unless the user asks. When they give you a new fact, offer to save it there.
- Free-text answers: first person, specific, ≤120 words. `{{company}}` and `{{title}}` placeholders are allowed in reusable answers. Single-line inputs are limited to 255 characters.
- Keep chat short: one line per step ("Triaged 25 jobs, 7 qualified"). Don't paste JSON to the user except the approval list.

## 6. Other commands

| Command | Purpose |
|---|---|
| `npm run -s gh -- init` | First-time setup: creates `personal/` from `examples/` (never overwrites) |
| `npm run -s gh -- doctor` | Setup checklist: what's missing and the exact fix for each item |
| `npm run -s gh -- add-file <kind> <file>` | Put a user's file in its correct place and update the profile path (docs/FILE-LAYOUT.md) |
| `npm run -s gh -- status` | Is a run going? Session progress |
| `npm run -s gh -- finish` | End the session early and print the summary |
| `npm run -s gh -- dashboard` | Live local page of every application (http://127.0.0.1:4777). A static copy is rebuilt after every application at `generated/dashboard/index.html` |
| `npm run -s gh -- answers` | Answer library: every saved answer. `answers export` → edit `personal/answers-library.yaml` → `answers import` |
| `npm run -s gh -- approvals` | Pending written answers / cover paragraphs / resume plans |
| `npm run -s gh -- replies` | Fetch employer replies from Gmail (rules classify them: received, rejected, assessment, interview, offer). If it lists `unclear` emails, read each subject/snippet, write `{"replies":[{"id":N,"status":"..."}]}` to `work/replies-out.json` and run `replies classify work/replies-out.json`; ask the user when unsure |
| `npm run -s gh -- replies list [-s interview]` / `replies set <id> <status>` | Show stored replies / correct one |
| `npm run -s gh -- report` | Pipeline counts and the fact-gap report (missing facts that block the most jobs) |
| `npm run -s gh -- harvest -f <file>` | Add company boards from a list of URLs or tokens |
| `npm run -s gh -- discover` | Try company names from `boards/candidates.txt` as Greenhouse and Ashby boards (runs automatically when jobs run out) |
| `npm run -s gh -- naukri login` / `naukri sync` | Naukri (opt-in, the user's own account): log in once in the tool's browser, then read Naukri search results and the recommended tabs (Handpicked, Profile, Preferences, You might like; `naukri.recommended`) into the pipeline. Naukri keeps chatbot answers given before a stop, so answers must be right the first time. Naukri jobs are applied from the same `apply` run (one tab, `naukri.daily_cap`, slower pacing); questions come from Naukri's chatbot and a new one is stored and sent through `answer_questions` instead of guessed. Statuses `external_apply` ("Apply on company site"; Greenhouse/Ashby links are harvested on the next sync) and `already_applied` are final |
| `npm run -s gh -- chat-answer --fp <fp> --value "<answer>"` / `--key <canonical_key>` / `--unknown` | Answer the Naukri chatbot question a running apply is waiting on (`chat_question` step). Add `--approved` only to a written `--value` the user approved word for word: it is sent now instead of queued |
| `npm run -s gh -- autopilot --target N` | Unattended run through an OpenAI-compatible API (Gemini, OpenAI, OpenRouter, Ollama); needs `LLM_*` in `personal/.env` |

## 7. Where things are (full map: docs/FILE-LAYOUT.md)

| Path | What it is | In git? |
|---|---|---|
| `personal/profile.yaml` | The user's facts and master resume — source of truth | No |
| `personal/answer-bank.yaml` | Reusable written answers | No |
| `personal/documents/` | Base resume PDF, cover-letter template | No |
| `personal/.env` | Gmail app password, optional Naukri login, optional LLM key | No |
| `personal/settings.yaml` | The user's setting overrides (optional) | No |
| `personal/data/` | SQLite database, browser profile | No |
| `personal/artifacts/<company>-<jobId>/` | Screenshots, answers sent, tailored resume per job | No |
| `generated/dashboard/index.html` | Auto-built report | No |
| `work/` | Hand-off JSON files for you, run logs; `work/<platform>/` per platform run | No |
| `examples/` | Fictional templates copied by `init` | Yes |
| `templates/resume-template.tex` | LaTeX layout for tailored resumes | Yes |
| `settings.yaml` | Tested default settings — locked; override in `personal/settings.yaml` | Yes |
| `integrity.json` | Fingerprints of the tested code — locked | Yes |
| `boards/seed.txt` | Starting list of Greenhouse and Ashby company boards | Yes |
| `src/` | The code (see `docs/ARCHITECTURE.md`) | Yes |

## 8. Setup (once per machine)

```bash
npm install
npx playwright install chromium        # browser used to fill forms
brew install tectonic                  # optional: tailored resumes (LaTeX → PDF)
npm run -s gh -- init                  # creates personal/
```

Then follow `docs/SETUP-GUIDE.md` with the user (or let them fill `personal/profile.yaml`
themselves), run `npm run -s gh -- doctor` until it's ready, and start with a dry run:
*"apply 5 relevant jobs, dry run"*.
