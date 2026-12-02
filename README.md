# Greenhouse Auto-Apply

Tell your AI coding agent **"apply 10 relevant jobs"** and it finds matching roles on
[Greenhouse](https://www.greenhouse.com/) and [Ashby](https://www.ashbyhq.com/) job boards, answers each application form
truthfully from your profile, tailors your resume when it helps, and submits — with
every field verified before Submit and a report of everything sent.

Works with **any agent that can run shell commands**: Claude Code, Gemini CLI, Cursor,
Antigravity, Codex, and others. No LLM API key needed in that mode; an optional
unattended mode works with any OpenAI-compatible API (Gemini, OpenAI, OpenRouter, Ollama).

> **Use responsibly.** You are applying under your own name. Everything submitted comes
> from facts you wrote in your profile, new written answers wait for your approval, and
> CAPTCHAs and anti-bot checks are never bypassed. Respect each employer's and each job
> site's (Greenhouse, Ashby) terms, and only
> apply to roles you actually want.

## What it does

- **Finds jobs** on public Greenhouse and Ashby boards (seed list, company-name discovery, agent web
  search), filters them
  for free on title, location, remote scope and visa needs, then has the agent score fit.
- **Answers forms without guessing.** Standard fields and rule-based answers come straight
  from your profile; each new question is answered once by the agent (or by you) and saved
  for every future form, including reworded versions of it.
- **Tailors resumes** for strong matches from a master resume you control, rendered with
  your own LaTeX template — only reordering and choosing your real bullets and skills.
- **Writes a job-specific cover-letter paragraph**, approved by you before use.
- **Submits safely**: reads every field back before Submit, handles Greenhouse's emailed
  security code (optionally read from Gmail automatically), caps applications per company
  and per day, fills forms in parallel tabs but submits one at a time with human-like gaps.
  Waits for file uploads to finish before Submit. If a CAPTCHA appears after Submit, or the site
  flags the submit as possible spam (Ashby), the tab waits (up to 5 min) for you to solve it or
  press Submit yourself; it is never resubmitted automatically.
- **Shows you everything**: a dashboard of every application with screenshots, the
  resume used and every answer sent, rebuilt after each application.
- **Tracks replies**: with Gmail connected, employer emails are matched to each
  application and labelled (acknowledged, rejected, assessment, interview, offer) by rules —
  no LLM needed except for the occasional unclear email.

## Quick start

Requirements: Node.js ≥ 20.12, and optionally [Tectonic](https://tectonic-typesetting.github.io/)
for tailored resumes (`brew install tectonic`).

```bash
git clone <this repo> && cd greenhouse-auto-apply
npm install
npx playwright install chromium
npm run -s gh -- init          # creates personal/ (git-ignored) from examples/
```

### Set up your profile — let your agent do it

Open the folder in your AI agent and say:

> help me set up

The agent follows [`docs/SETUP-GUIDE.md`](docs/SETUP-GUIDE.md): it reads your resume,
drafts `personal/profile.yaml` from it, asks only what a resume can't tell it (where you
can work, visa needs, salary expectations, notice period, preferred titles and cities),
shows you the draft to approve, and checks everything with `npm run -s gh -- doctor`.
It also walks you through the optional Gmail App Password that lets security codes be
entered automatically.

Prefer doing it by hand? Every field is documented in `examples/profile.example.yaml`;
put your resume PDF in `personal/documents/`, then run `npm run -s gh -- doctor` until it
says `"ready": true`.

### First run

Start with a test run:

> apply 5 relevant jobs, dry run

A dry run fills and verifies every form (screenshots in `personal/artifacts/`) without
submitting. When you're happy: **"apply 10 relevant jobs"**.

## How a run works

```
start ─► find & filter jobs ─► agent scores fit ─► fetch form questions
      ─► answer from profile / saved answers ─► agent answers new questions ─► you approve
      ─► tailored resume + cover paragraph ─► you approve
      ─► fill in parallel tabs, verify every field ─► submit one at a time ─► security code
      ─► confirmation recorded ─► dashboard updated
```

The agent follows [`AGENTS.md`](AGENTS.md) — one playbook shared by every tool — and
only ever handles small JSON tasks; the code validates everything it returns. See
[`docs/ANY-LLM.md`](docs/ANY-LLM.md) for using other models and
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the internals.

## Everyday commands

```bash
npm run -s gh -- dashboard            # live page of every application (127.0.0.1 only)
npm run -s gh -- replies              # check Gmail for rejections, tests and interview invites
npm run -s gh -- answers              # every saved answer; `answers export` / `answers import` to edit
npm run -s gh -- report               # pipeline counts + which missing facts block the most jobs
npm run -s gh -- status               # is a run going?
npm run -s gh -- doctor               # setup checklist with exact fixes
npm run -s gh -- add-file resume ~/Downloads/cv.pdf   # put a file in the right place (docs/FILE-LAYOUT.md)
npm run -s gh -- autopilot --target 5 # unattended run through an OpenAI-compatible API
```

A static report is also rebuilt after every application at
`generated/dashboard/index.html` — open it in any browser.

## Privacy

Everything about you lives in **`personal/`**, which is git-ignored: profile, resume,
answers, secrets, the database, the browser profile and per-job screenshots. The
generated report and agent work files (`generated/`, `work/`) are ignored too. Only code,
fictional examples and settings are committed. The dashboard listens on 127.0.0.1 only.

## Configuration

| File | Purpose |
|---|---|
| `personal/profile.yaml` | Your facts, preferences and master resume (template: `examples/profile.example.yaml`) |
| `personal/answer-bank.yaml` | Reusable written answers |
| `personal/.env` | Gmail App Password, optional LLM API settings (template: `examples/env.example`) |
| `settings.yaml` | Thresholds, batch sizes, pacing, daily cap, parallel tabs, CAPTCHA/security-code wait times, paths (override in `personal/settings.yaml`) |
| `boards/seed.txt` | Starting list of Greenhouse and Ashby company boards |
| `templates/resume-template.tex` | LaTeX layout for tailored resumes |

## Development

```bash
npm test            # vitest: unit, flow and browser tests (local HTML fixtures, no network)
npm run typecheck
```

Tests only use the fictional example profile and local fixture pages.

**Changing the code** with any AI tool: it follows [`docs/CODE-CHANGES.md`](docs/CODE-CHANGES.md)
(only with your approval; you review and run `npm run seal`).
**Naukri (optional):** turn on `naukri.enabled` in `personal/settings.yaml`, put `NAUKRI_EMAIL` /
`NAUKRI_PASSWORD` in `personal/.env` (or log in by hand once with `npm run -s gh -- naukri login`), and
Naukri jobs join the same run. It applies from your own account, which Naukri's terms don't allow for
automation — keep the daily cap low.

**Adding another ATS** (Lever, Ashby, …): follow [`docs/ADDING-AN-ATS.md`](docs/ADDING-AN-ATS.md),
which works with any LLM and includes the lessons from an earlier Lever attempt.

## License

MIT — see [LICENSE](LICENSE).
