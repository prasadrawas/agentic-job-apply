# Changing the code — rules for every LLM

Any AI tool (Claude Code, Gemini CLI, Cursor, Antigravity, Codex, …) may change this repo's
code, tests, docs and config **with the user's approval**, by following this file exactly.
The rules are the same for every tool; none has extra rights.
The code is tested and used for real job applications, so every change must be needed,
minimal, checked for side effects and verified.

Task-specific guides build on these rules: adding an ATS → [`ADDING-AN-ATS.md`](ADDING-AN-ATS.md).

---

## 1. When you may change code

| Situation | What you do |
|---|---|
| The user asks for a change ("add X", "fix Y", "change how Z works") | Do §2 (is it needed?) and §3 (impact), then a short plan; start once the user agrees with it. |
| You hit a problem while operating the tool (a step fails, a form misbehaves) | **Stop.** Show the error and the job. If you believe code must change, send a **proposal** (§2 format) and wait for "yes". Never patch code mid-run to get past an error. |
| You notice something you'd like to improve | Mention it in one line. Don't change it unless the user says so. |

Without the user's approval you write only the operating files listed in AGENTS.md §3.

---

## 2. Do we really need a code change? (answer before proposing)

1. **Is it really the code?** Most problems are solved without code:
   - operate differently (retry, skip the job, dry run, answer the question, approve/reject);
   - change data: `personal/profile.yaml`, `personal/answer-bank.yaml`, saved answers
     (`answers export/import`);
   - change a setting: `personal/settings.yaml` overrides `settings.yaml`;
   - it's an employer/website problem (closed posting, CAPTCHA, site down) → report it.
2. **Do you know the root cause?** Reproduce it (logs in `work/`, screenshots in
   `personal/artifacts/<company>-<id>/`, a dry run). Don't change code on a guess.
3. **Does something already do this?** Search the code first (`grep -rn`) and reuse it.
4. **What is the smallest change** that fixes the root cause (not the symptom)?
5. **Is it worth it?** A one-off website quirk may be better skipped than coded around.

**Proposal format** (send this, then wait):

```
Problem:       what happens, on which job/command, with the error text
Root cause:    why it happens (file:line if known)
Change:        files to change and what changes in each (new files too)
Why code:      which non-code options from §2.1 you ruled out, and why
Impact/risk:   what else uses this code (§3); what could break; Greenhouse behaviour changes? (should be "no")
Tests:         which tests you'll add/update; how you'll verify (dry run, command)
```

---

## 3. Impact check (before editing)

For every function, type, field, setting or file you change:

1. **Find every user of it:** `grep -rn "<name>" src tests docs *.md` — callers, imports,
   tests, docs, and the agent instruction files. Plan the change for all of them.
2. **Know the high-risk shared files.** Changes here affect every application:

   | File | Why it's risky |
   |---|---|
   | `src/apply/runner.ts` | Fills and submits every form; submit queue; security codes; CAPTCHA wait |
   | `src/answers/resolver.ts`, `rules.ts`, `similar.ts` | Every answer sent to employers |
   | `src/browser/*` | Form filling and the "submitted" detection |
   | `src/agent/flow.ts` | The step machine every agent follows; its JSON is a contract with AGENTS.md |
   | `src/db/schema.ts`, `src/db/queries.ts` | The user's whole history |
   | `src/config/schemas.ts`, `settings.yaml` | Every setting; `personal/settings.yaml` overrides depend on key names |
   | `src/integrity.ts` | The lock that protects tested code |

3. **Contracts that other parts depend on — change only with matching updates:**
   - CLI JSON output (`step` names and fields) → update AGENTS.md §2 and `src/agent/autopilot.ts`.
   - `work/*-in.json` / `*-out.json` formats → update the task builders, importers and AGENTS.md.
   - Settings keys → `src/config/schemas.ts` (with a default), `settings.yaml`, docs.
   - File paths → `src/setup/files.ts` (LAYOUT) and `docs/FILE-LAYOUT.md` together.
   - Database → a new migration in `schema.ts` that only **adds** (tables, nullable/defaulted
     columns). Never drop, rename or rewrite existing data; anything destructive needs the
     user's explicit OK and a backup of `personal/data/greenhouse.db` first.
4. **Safety features must never get weaker:** read-back verification before Submit, required-
   field checks, per-company and daily caps, approval of written text, truth-only answers,
   "never bypass CAPTCHAs", the CAPTCHA/spam-flag/security-code waits (never resubmit past an
   anti-bot check), the wait for file uploads before Submit, privacy of `personal/`, the
   integrity lock.

---

## 4. Making the change

- **Minimal diff.** Change only what the plan names. No drive-by refactors, renames,
  reformatting or "while I'm here" fixes; propose those separately.
- **Follow the existing style** and module boundaries (`docs/ARCHITECTURE.md`): ESM
  TypeScript, zod for config, small functions, a short comment explaining *why* for
  anything non-obvious.
- **No new dependencies** (`npm install`) without the user's approval.
- **No personal data** in code, tests, fixtures, examples or docs — fictional values only.
- **Tests:** add or update tests in `tests/` that would fail without your change. Never
  delete, skip (`.skip`/`.only`) or loosen an existing test to make it pass; if a test is
  genuinely wrong, say why in your report.
- **Docs:** update every doc that describes what you changed (AGENTS.md step table,
  ARCHITECTURE.md, FILE-LAYOUT.md, README.md, the task guides).

---

## 5. Verify nothing broke

1. `npx tsc --noEmit` — no type errors.
2. `npx vitest run` — the whole suite, not only your test. **Expected:** exactly one test
   fails until the user re-seals:
   `tests/integrity.test.ts > the repo itself matches its seal`. Any other failure is yours.
3. Re-read every changed file top to bottom (the diff in your head is not the file).
4. `grep` again for anything you renamed or removed — zero stale references.
5. Behaviour check matching the change: form/browser changes → a **dry run**
   (`start --target 2 --dry-run`) and look at the screenshots field by field; discovery →
   run the command; answers → `resolve`/`next` on a real job; dashboard → `dashboard --static`
   and open it.
6. `npm run -s gh -- doctor` still reports `ready: true`.

---

## 6. Hand over to the user

Report:

```
Changed:  file — what changed and why (one line each), new files marked NEW
Tests:    tsc clean; vitest N passed (+ the expected seal test failure)
Checked:  dry run / command you ran and the result
Risk:     anything the user should watch on the next real run
Next:     please review, then run `npm run seal` in your terminal
```

**Sealing:** `integrity.json` fingerprints the tested files; after any change, `start`,
`next`, `apply`, `autopilot` and `resolve` return `blocked_code_modified` until the user runs
`npm run seal` in their own terminal. That is the user's review step — **never run `npm run
seal` and never edit `integrity.json` yourself.** This applies to every AI tool, Claude
Code included; sealing only works from an interactive terminal.

---

## 7. Never

- Change code without the user's approval (§1), or to get past an error mid-run.
- Bypass, solve or hide from CAPTCHAs or anti-bot checks.
- Weaken a safety feature (§3.4) or a test.
- Edit `integrity.json`, or run `npm run seal`.
- Put personal data anywhere outside `personal/`; read or print `personal/.env` secrets.
- Delete or rewrite the user's database or files without a backup and explicit OK.
- `git commit`, `git push` or publish anything unless the user asks.
