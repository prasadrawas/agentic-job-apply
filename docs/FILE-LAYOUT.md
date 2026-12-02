# File layout — where every file lives (strict)

This is the single source of truth for paths. **Every agent must follow it exactly.**
The app finds files only at these locations; putting a file elsewhere, renaming it, or
moving a generated file breaks applications, the dashboard, or tailored resumes.

## Golden rules

1. **Files the user gives you go in with `add-file`, never by hand.**
   ```bash
   npm run -s gh -- add-file <kind> <path-to-the-file>
   ```
   It copies the file to the correct place under `personal/`, gives it a safe name,
   validates it, and updates the matching path in `personal/profile.yaml`. Use the path it
   prints (`copied_to`) whenever you refer to the file afterwards.
2. **Everything about the user lives under `personal/`** (git-ignored). Nothing personal
   anywhere else: not the repo root, `src/`, `docs/`, `examples/`, `templates/`, `work/`.
3. **Never move, rename or delete generated files** (database, artifacts, report, work
   files). The app writes them and links to them by path.
4. **Never edit paths in `settings.yaml`.** Personal tuning goes in
   `personal/settings.yaml`, and its paths must stay inside `personal/`.
5. **When a file already exists, ask the user** whether to replace it (`--replace`) or, for
   resumes, add it as a variant (`--variant <name>`). Never overwrite silently.
6. After adding or changing files, run `npm run -s gh -- doctor`. It flags stray personal
   files outside `personal/` and profile/settings paths that point outside it.

## When the user gives you a file

| The user gives you… | Command | Ends up at | Profile field updated |
|---|---|---|---|
| Their resume PDF | `add-file resume <file>` | `personal/documents/<safe_name>.pdf` | `documents.resumes.<variant>` |
| Another resume version (e.g. AI-focused) | `add-file resume <file> --variant ai` | `personal/documents/<safe_name>.pdf` | `documents.resumes.ai` |
| A Word/Google Doc resume | Ask them to export a **PDF** first, then as above | — | — |
| A cover letter | `add-file cover-letter <file.md\|.txt>` | `personal/documents/cover-letter.md` | `documents.cover_letter_template` |
| An answer bank / list of answers (YAML) | `add-file answer-bank <file.yaml>` | `personal/answer-bank.yaml` | — |
| A finished profile (YAML) | `add-file profile <file.yaml>` | `personal/profile.yaml` | — |
| Their own LaTeX resume layout (with `<<PLACEHOLDERS>>`) | `add-file resume-template <file.tex>` | `personal/templates/<safe_name>.tex` | `resume.template` |
| Their current resume in LaTeX/JSON/text (content, not a template) | `add-file master-resume <file>` | `personal/documents/master_resume.<ext>` | — (use it to build the `resume:` section) |
| Setting overrides (YAML) | `add-file settings <file.yaml>` | `personal/settings.yaml` | — |
| Certificates, portfolio PDFs, other personal docs | `add-file document <file>` | `personal/documents/<safe_name>` | — |
| Gmail App Password / LLM API key | Ask them to type it into `personal/.env` themselves (template: `examples/env.example`) | `personal/.env` | — |
| A list of company job-board URLs | Write it to `work/boards.txt`, then `npm run -s gh -- harvest -f work/boards.txt` | stored in the database | — |
| A list of company names to try | Write it to `work/boards.txt` one per line and run `harvest -f` (exact tokens), or ask the maintainer to add them to `boards/candidates.txt` | stored in the database | — |
| Answers typed in chat (salary, notice, preferences…) | Edit the matching field in `personal/profile.yaml` (show the user first) | `personal/profile.yaml` | the field itself |

Text the user pastes into the chat (e.g. a resume as text) can be saved first with your
file-writing tool to `work/inbox/<name>` and then added with `add-file`, so it ends up in
the right place with the right name.

## Complete map

| Path | What | Written by | In git |
|---|---|---|---|
| `personal/profile.yaml` | Facts, preferences, master resume — source of truth | user/agent (setup, on request) | no |
| `personal/answer-bank.yaml` | Reusable written answers | user/agent (on request) | no |
| `personal/settings.yaml` | Setting overrides (optional) | user/agent (on request) | no |
| `personal/.env` | Gmail App Password, optional LLM key | **user only** | no |
| `personal/documents/` | Base resume PDF(s), cover-letter template, master resume, other docs | `add-file` | no |
| `personal/templates/` | The user's own LaTeX resume layout (optional) | `add-file` | no |
| `personal/answers-library.yaml` | Export of all saved answers, for editing | `answers export` / user | no |
| `personal/data/greenhouse.db` | Jobs, answers, application history, employer replies (subject, sender, date, status, short excerpt) | **app only** | no |
| `personal/data/chrome-profile/` | Browser profile used for applying | **app only** | no |
| `personal/artifacts/<company>-<jobId>/` | `form.png`, `after-submit.png`, `answers.json`, `cover-letter.txt`, `resume/<name>.pdf` | **app only** | no |
| `generated/dashboard/index.html` | Report, rebuilt after every application | **app only** | no |
| `work/*-in.json` | Tasks for the agent | **app only** | no |
| `work/*-out.json`, `work/boards.txt`, `work/inbox/` | The agent's outputs (incl. `work/replies-out.json`) and incoming files | agent | no |
| `work/status.json`, `work/email-code.txt` | Run status, manual security code | **app only** | no |
| `work/<platform>/` (greenhouse, ashby, naukri) | The same files for one platform's run (`start --platform …`), so platforms can run in parallel | as above | no |
| `personal/data/chrome-profile-<platform>` | Browser profile of a Greenhouse/Ashby platform run (Naukri keeps `chrome-profile`, which holds your login) | **app only** | no |
| `work/naukri-external.txt` | "Apply on company site" links from Naukri, harvested by the next `naukri sync` | **app only** | no |
| `examples/` | Fictional templates copied by `init` | maintainer | yes |
| `templates/resume-template.tex` | Default LaTeX layout | maintainer | yes |
| `settings.yaml`, `boards/seed.txt`, `boards/candidates.txt`, `integrity.json` | Tested defaults, board list, company names for discovery, code fingerprints | maintainer | yes |
| `src/`, `tests/`, `docs/`, instruction files | Code and documentation | any LLM with the user's approval (docs/CODE-CHANGES.md); the user seals | yes |

## Naming

- `add-file` names files `lowercase_with_underscores.<ext>` (e.g. `jane_doe_resume.pdf`).
  The resume file name is visible to employers — if the user's file is called something
  like `final_v3.pdf`, suggest renaming it to `firstname_lastname_resume.pdf` **before**
  adding it.
- Tailored resumes are uploaded as `resume.output_name` from the profile (e.g.
  `Jane_Doe_Resume.pdf`), stored per job under `personal/artifacts/<company>-<jobId>/resume/`.
- Never create alternative copies like `profile_new.yaml`, `resume_backup.pdf` or
  `personal2/`. One file per purpose, at the path above.
