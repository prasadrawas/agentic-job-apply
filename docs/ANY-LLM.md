# Using this repo with any LLM

The app is built so that **any** capable model drives it the same way. All the
decisions the model makes are small, structured JSON tasks with the rules written
inside them, and every answer is validated by the code before it is used.

There are three ways to run it, depending on what your tool can do.

## 1. Agent tools that can run shell commands (recommended)

Claude Code, Gemini CLI, Cursor (agent mode), Antigravity, Codex CLI, Aider, Continue,
OpenHands, … Open the repo folder in the tool. First time? Say **"help me set up"** — the agent
follows `docs/SETUP-GUIDE.md` to build your profile from your resume. Then:

> apply 10 relevant jobs

The tool should find its instruction file automatically:

| Tool | Reads |
|---|---|
| Claude Code | `CLAUDE.md` → `AGENTS.md` |
| Gemini CLI | `GEMINI.md` → `AGENTS.md` |
| Cursor | `.cursor/rules/greenhouse.mdc` → `AGENTS.md` |
| Antigravity, Codex, most others | `AGENTS.md` |

If your tool does **not** pick up instructions automatically, start the chat with this
prompt and then ask for what you want:

```text
You are driving a job-application CLI in this folder. Before doing anything, read
AGENTS.md completely and follow it exactly. In short: run
`npm run -s gh -- start --target <N>` (add --dry-run for a test), then repeatedly run
`npm run -s gh -- next` and do exactly what each JSON "step" says until it is "done".
Use only facts from the files you are given; never invent anything; ask me for any fact
only I know and before approving written answers. Never bypass CAPTCHAs or anti-bot checks;
if a step asks me to solve one or press Submit in the browser, tell me at once. Never share
anything from the personal/ folder.
```

**What the model needs to be able to do:** run terminal commands, read and write JSON
files, and (for `find_boards`) web search. Mid-size models handle it well because each
task is small and self-describing; the code rejects invalid output and the step tells the
model what to fix.

## 2. Unattended, through an API (no chat agent)

`npm run -s gh -- autopilot --target N` runs the same loop and sends the thinking steps to
any OpenAI-compatible endpoint. Set these in `personal/.env`:

```bash
# Gemini
LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai
LLM_API_KEY=<your key>
LLM_MODEL=gemini-2.5-flash

# or OpenAI / OpenRouter / Ollama (http://localhost:11434/v1) — any OpenAI-compatible API
```

Autopilot stops and reports whenever a human is needed: approvals (unless
`apply.auto_approve_free_text: true`), facts only you know, and finding new boards.
Token use is logged in the database and shown by `npm run -s gh -- report`.

## 3. Chat-only models (no shell access)

A model that can't run commands can't drive the app by itself. Use option 2 with that
model's API, or run the commands yourself and paste each `work/*-in.json` task into the
chat, then save the model's JSON reply as the matching `work/*-out.json` and run the
`then_run` command shown by `next`.

## Changing the code with any LLM

Any model may change the code once you approve it, following
[`docs/CODE-CHANGES.md`](CODE-CHANGES.md): it checks the change is really needed and what
else it affects, keeps it minimal, adds tests, verifies nothing broke and reports back. You
then review and run `npm run seal` in your terminal (until then applying is blocked, by design).

To add another ATS: *"Add support for <ATS> following docs/ADDING-AN-ATS.md."* That guide adds
a feasibility gate, the exact files and edit points, and the lessons from an earlier Lever
attempt.

## Why behaviour stays the same across models

- **Deterministic first.** Filtering, form filling, rule-based answers, saved answers,
  pacing, security codes and submission are code, not model output.
- **Self-describing tasks.** Each JSON task carries its own `instructions`,
  `candidate` facts and `output_format` example.
- **Validation.** Answers must match a dropdown option, fit the field length and resolve
  to real profile facts; resume plans may only use bullet and skill IDs from your master
  resume, and every number in a summary must already appear in it. Invalid output is
  rejected with a precise error for the model to fix.
- **Human gates.** New written text is approved by you before it is ever submitted.
