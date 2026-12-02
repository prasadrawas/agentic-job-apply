# Gemini CLI instructions

All agent instructions for this repo live in AGENTS.md, shared by every AI tool
(Claude Code, Gemini CLI, Cursor, Antigravity, Codex). Read it fully and follow it exactly.

@./AGENTS.md

Key points if the import above is not supported in your version:
- "apply N relevant jobs" → `npm run -s gh -- start --target N`, then loop on `npm run -s gh -- next`
  and do exactly what each `step` says (see AGENTS.md §2) until `done`.
- New user / `setup_needed`: guide them through docs/SETUP-GUIDE.md, then `npm run -s gh -- doctor`.
- CODE CHANGES ONLY WITH APPROVAL: while operating, write only `work/*-out.json`, `work/boards.txt` and `personal/` (AGENTS.md §3). Change `src/`, `tests/`, `docs/`, config or instruction files only when the user asks or approves your proposal, following docs/CODE-CHANGES.md exactly (is it needed? what else does it affect? minimal change, tests, verify, report). Never patch code mid-run to get past an error — stop and propose. Never run `npm run seal` or edit `integrity.json`; the user seals. Adding an ATS: also docs/ADDING-AN-ATS.md.
- FILE PATHS ARE STRICT: add any file the user gives you with `npm run -s gh -- add-file <kind> <file>`; never copy/move/rename files yourself (docs/FILE-LAYOUT.md).
- Truth only: use facts from the `candidate` block / `resume_bank` / the user. Never invent.
- Tailored resumes and cover paragraphs NEVER add a skill, tool or technology that isn't already in `resume_bank` / `candidate` (not in skills, not in the summary), even if the job asks for it. Only choose and reorder.
- Ask the user before approving written answers, and for any fact only they know.
- Never bypass CAPTCHAs. If a step says the user must solve one (or press Submit again after a spam flag) in the browser, tell them immediately. Never commit or share anything in `personal/`.
