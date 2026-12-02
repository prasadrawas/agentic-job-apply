# Adding a new ATS (Applicant Tracking System)

This is the single, complete procedure for adding support for another ATS (Lever, Ashby,
SmartRecruiters, Workable, …) to this repo. It is written for **any LLM in any session**:
follow it top to bottom and you will make the same, minimal set of changes every time.

Read first: [`ARCHITECTURE.md`](ARCHITECTURE.md) (pipeline and modules). The rules and lessons
here come from a Lever integration that was built, tested and then removed (§6, §8).

---

## 0. Who may do this, and the rules

Any LLM, when the user asks to add (or remove) an ATS. Everything in
[`CODE-CHANGES.md`](CODE-CHANGES.md) applies (necessity, impact check, minimal change, tests,
verification, hand-over, sealing); these rules add to it:

| Rule | Why |
|---|---|
| Touch only the files listed in §4 (plus new files named in §3). | Keeps the change small and reviewable. |
| Never change Greenhouse behaviour. Every new branch is guarded by "is this the new ATS?". | Greenhouse is tested in production use. |
| No database schema change. Use the conventions in §3 (token prefix, integer ids). | Existing data and queries keep working. |
| **Never bypass, solve or hide from a CAPTCHA**, never fake browser fingerprints, never use CAPTCHA-solving services. | Terms of service; the user's reputation with employers. |
| No real personal data in code, tests, fixtures or docs. Fixtures use fictional people and companies. | `personal/` is private. |
| `npx tsc --noEmit && npx vitest run` must pass before you report done. **Expected:** the single test `tests/integrity.test.ts > the repo itself matches its seal` fails until the user seals — that one failure is expected; every other test must pass. | Same bar as every change. |
| **Sealing:** no LLM (Claude Code included) runs `npm run seal` or edits `integrity.json`: list the files you changed and ask the user to review and run `npm run seal` themselves. | Integrity lock (AGENTS.md §3). Until sealed, `start`/`next`/`apply` stop with `blocked_code_modified`, which is expected. |
| Stop at every **Gate** below and report to the user before continuing. | Each gate can end the project early and cheaply. |

---

## 1. Phase A — Feasibility (no code yet) → Gate A

Answer these with read-only checks (curl / a short scratch script outside the repo, or in
`work/`). Report the answers as a table.

| # | Question | How to check | Stop if |
|---|---|---|---|
| A1 | Is there a **public job-list API** per company (no login)? | Find the endpoint, e.g. `api.lever.co/v0/postings/<company>?mode=json`. Note the 404 behaviour for unknown companies and where the company's display name comes from. | No public list → discovery would need scraping. Ask the user. |
| A2 | Is the **apply form** reachable without an account? | Open one apply URL. | Login/account per company (e.g. Workday) → stop. |
| A3 | Can the **questions** be read without a browser? | API (`?questions=true` style) or server-rendered HTML (`curl` the apply page and look for the `<form>`, labels, `name=` attributes, `required`). | Fully client-rendered (the `curl` output has no form fields) → see "Client-rendered forms" below; ask the user before choosing. |
| A4 | **CAPTCHA?** | `grep -i "hcaptcha\|recaptcha\|turnstile\|captcha"` in the apply page. An *invisible* CAPTCHA that runs on Submit still counts. | **Any CAPTCHA → report it prominently.** Lever had an invisible hCaptcha and showed a visible puzzle on 2 of 2 real submits, so full automation was impossible. The user decides whether "fill automatically, user solves the CAPTCHA" is acceptable. |
| A5 | **Email code / OTP** after submit? | ATS docs, or a test application by the user. | Fine if Gmail auto-read can be extended; otherwise note it. |
| A6 | **How many relevant jobs?** | Script: for each name in `boards/candidates.txt`, call the A1 endpoint with the plain name, count jobs whose location matches the user's countries/cities and whose title is engineering. | Too few to be worth it → stop. |

**A6 script** (save as `work/ats-count.mjs`, run `node work/ats-count.mjs boards/candidates.txt`;
replace `listJobs` with the ATS's endpoint and field names):

```js
import fs from "node:fs";
const names = [...new Set(fs.readFileSync(process.argv[2], "utf8").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")))];
const PLACE = /india|bengaluru|bangalore|hyderabad|pune|mumbai|chennai|gurugram|gurgaon|noida|delhi|remote/i; // from the user's profile
const ENG = /engineer|developer|full ?stack|backend|frontend|software|\bai\b|\bml\b/i;
async function listJobs(site) { // ← change for the ATS; return [{ title, location }] or null when the company doesn't exist
  const r = await fetch(`https://api.example-ats.com/boards/${site}/jobs`);
  if (!r.ok) return null;
  return (await r.json()).jobs.map((j) => ({ title: j.title, location: j.location }));
}
let boards = 0, jobs = 0, relevant = 0; const top = [];
for (const n of names) {
  const list = await listJobs(n.toLowerCase().replace(/[^a-z0-9]/g, "")).catch(() => null);
  if (!list) continue;
  const rel = list.filter((j) => PLACE.test(j.location) && ENG.test(j.title)).length;
  boards++; jobs += list.length; relevant += rel; if (rel) top.push([n, rel]);
  await new Promise((r) => setTimeout(r, 250)); // be polite to the API
}
console.log({ names: names.length, boards, jobs, relevant, top: top.sort((a, b) => b[1] - a[1]).slice(0, 12) });
```

**Client-rendered forms (A3 fails).** First look for a public API that returns the form
definition (field names, types, required, options) — use it if it exists. Otherwise the
questions must be read by a headless browser inside `fetchJobQuestions` (launch Chromium,
open the apply URL, read the rendered DOM with the same parser, close). That is slower and
adds a browser to the `next` step, so present it at Gate A as a trade-off and let the user
decide.

**Gate A:** show the table and your recommendation; wait for the user's go-ahead.

**Strongly recommended before building everything:** ask the user to submit **one**
application on that ATS by hand (or watch the first real submit right after Phase D). If a
CAPTCHA appears for a human-like first submit, it will appear for the tool too.

---

## 2. How an ATS plugs in (the contract)

The pipeline has two ATS-specific ends; everything in between is shared and must not change:

```
[job source]  board meta, job list, questions   ← NEW: src/discovery/<ats>-api.ts
     │  (returned in Greenhouse's shapes)
     ▼
shared: ingest → hard filters → triage → resolve answers (6 layers) → agent questions
        → approvals → tailored resume / cover paragraph → submit queue → dashboard → replies
     │
     ▼
[form filler] upload, fill, read back, find unresolved, submit, detect outcome
                                                 ← NEW: src/browser/<ats>-form/filler.ts
```

Why it works: `GreenhouseApiClient` is the single job-source entry point used by ingest,
harvest, discovery and the resolver. It **delegates** any board token with the new ATS's
prefix to your client, which returns the same TypeScript shapes as Greenhouse
(`GreenhouseJob`, `GreenhouseJobDetail`, `GreenhouseQuestion`). The browser side selects a
filler by `FormTemplate`.

---

## 3. Conventions (use exactly these)

| Topic | Convention | Example (Lever) |
|---|---|---|
| ATS id | lowercase, letters only | `lever` |
| Board token | `<ats>.<company-site>`, lowercase. The dot never occurs in Greenhouse tokens, is safe in file paths and dashboard URLs. **Not** `:` (breaks relative URLs: `lever:x/form.png` parses as a URL scheme). | `lever.hevodata` |
| Helpers | `isXToken(token)`, `xToken(site)`, `xSite(token)` exported from the client file | `isLeverToken`, `leverToken`, `leverSite` |
| Job id | The DB uses `INTEGER job_id`. If the ATS uses UUIDs/strings, map to a stable integer: first 48 bits of the hex (`parseInt(hex.slice(0,12),16)`, exact in JS). Keep the original id inside `apply_url`. | `leverJobId(uuid)` |
| `apply_url` | The hosted apply page of that ATS (ingest stores `job.absolute_url` for the new ATS). | `https://jobs.lever.co/<site>/<uuid>/apply` |
| Location text | Build a string the location parser understands: `"Remote - <places>"`, `"<places> (Hybrid)"`, `"<places>"`; join several places with `" / "`. | `leverLocation()` |
| Board name | The company's display name (cover letters and reply matching use it). Take it from the API, or the board page `<title>`. | `<title>Hevo Data</title>` |
| Field types | Reuse Greenhouse's type names so saved answers apply to both ATSs: `input_text`, `textarea`, `input_file`, `multi_value_single_select` (dropdown **and** radio), `multi_value_multi_select` (checkboxes). | |
| Question sections | `questions`; EEO/diversity → `demographic_questions`. | `eeo[gender]` |
| Discovery memory | A separate `meta` key per ATS: `discover-<ats>:<name>`, so names already tried on Greenhouse still get tried on the new ATS. Try only 1–2 token variants (name, nameindia). | `discover-lever:zeta` |
| Form template | Add `"<ats>"` to `FormTemplate`. | `"lever"` |
| Files | `src/discovery/<ats>-api.ts`, `src/browser/<ats>-form/filler.ts`, `tests/<ats>.test.ts`, `tests/fixtures/<ats>-form.html` | |

---

## 4. Phase B–D — Implementation: every file you touch

New files (4) and the exact edit points in existing files (≈13). Model the new files on the
existing Greenhouse ones: `src/discovery/greenhouse-api.ts` (types and HTTP client),
`src/browser/legacy-form/filler.ts` (a plain-HTML `TemplateFiller`), `tests/browser-execution.test.ts`
and `tests/fixtures/legacy-form.html` (fixture-page tests).

### Phase B — job source (no browser) → tests pass

Skeleton of the new client (types come from `greenhouse-api.ts`; keep all ATS knowledge in
this one file):

```ts
// src/discovery/<ats>-api.ts
import type { GreenhouseJob, GreenhouseJobDetail, GreenhouseQuestion, RateLimitedHttpClient } from "./greenhouse-api.js";

export const X_PREFIX = "<ats>.";
export const isXToken = (t: string) => t.startsWith(X_PREFIX);
export const xToken = (site: string) => X_PREFIX + site.toLowerCase().replace(/[^a-z0-9_-]/g, "");
export const xSite = (t: string) => (isXToken(t) ? t.slice(X_PREFIX.length) : t);
export function xJobId(id: string): number { /* §3: integer as-is, or first 48 bits of a UUID */ }

/** Apply page HTML → Greenhouse-shaped questions; null when there is no form (closed posting). */
export function parseXApplyForm(html: string): Pick<GreenhouseJobDetail, "questions" | "demographic_questions"> | null { … }

export class XApiClient {
  constructor(private readonly http: RateLimitedHttpClient,
              private readonly fetchText: (url: string) => Promise<{ status: number; text: string }> = defaultFetchText) {}
  async fetchBoardMeta(token: string): Promise<{ exists: boolean; name: string | null }> { … }   // 404 → { exists: false }
  async fetchBoardJobs(token: string): Promise<GreenhouseJob[]> { … }                            // id, title, updated_at, location.name, content (HTML), offices: [], absolute_url = apply URL
  async fetchJobQuestions(token: string, jobId: number, applyUrl?: string): Promise<GreenhouseJobDetail | null> { … } // job fields + questions, location_questions: [], compliance: []
}
```

Delegation in `greenhouse-api.ts` (the only change there):

```ts
private readonly x: XApiClient;
constructor(private readonly http = new RateLimitedHttpClient()) { this.x = new XApiClient(http); }
// first line of fetchBoardMeta / fetchBoardJobs / fetchJobQuestions:
if (isXToken(token)) return this.x.fetchBoardMeta(token);
```

How the HTML parser works (what made Lever's parser reliable):
1. Cut out the `<form …>…</form>`; no form → `null`.
2. Split it into one block per question (the repeating wrapper element, e.g. `<li class="application-question`).
3. Per block: label = the label element's text with tags stripped, entities decoded, the
   required marker (`✱`, trailing `*`) removed; required = `required` attribute, a "required"
   class/marker, or a trailing `*` (lesson L1).
4. Per block: every `input`/`select`/`textarea` with a `name`, skipping hidden inputs, the
   ATS's bookkeeping fields and CAPTCHA response fields. Group radios/checkboxes by `name`;
   options = `value` + the text after the input; select options skip the "Select…" placeholder.
5. Emit one `GreenhouseQuestion` per field name with the §3 type names; EEO fields go to
   `demographic_questions`.
6. Test it against a real page you saved (outside the repo) before writing the fixture.

| File | Change |
|---|---|
| **NEW** `src/discovery/<ats>-api.ts` | Prefix helpers, id mapping, location text, `parse<Ats>ApplyForm(html)` (or an API call) → `{ questions, demographic_questions }`, and `class <Ats>ApiClient { fetchBoardMeta(token), fetchBoardJobs(token), fetchJobQuestions(token, jobId, applyUrl?) }` returning Greenhouse shapes. Return `null` from questions when the page has no form (closed posting). Use `RateLimitedHttpClient` for JSON; accept an injectable `fetchText` for HTML so tests can fake it. |
| `src/discovery/greenhouse-api.ts` | Import the client; create it in the constructor (`new XApiClient(http)`); first line of each of the 3 methods: `if (isXToken(token)) return this.x.method(...)`. Add the optional `applyUrl?: string` parameter to `fetchJobQuestions` if your ids are mapped. |
| `src/discovery/ingest.ts` | `apply_url: isXToken(board.token) && job.absolute_url ? job.absolute_url : GreenhouseApiClient.buildApplyUrl(...)` |
| `src/discovery/harvest.ts` | In `extractBoardTokens`: a regex for the ATS's board URLs → `xToken(site)`; accept bare `<ats>.<site>` lines. |
| `src/discovery/discover.ts` | Try each candidate on the new ATS too, with its own meta key (see §3); `pendingCandidates` = not tried on *some* ATS. Update `tests/discover.test.ts` expectations. |
| `src/answers/resolver.ts` | `companyDisplayName`: strip the `<ats>.` prefix before prettifying. Pass `job.apply_url` to `fetchJobQuestions` if you added the parameter. |
| `src/answers/rules.ts` | `matchStandardField`: add the ATS's standard field names that Greenhouse doesn't have (Lever: `name` = full name; `org` matched already via its "Current company" label). |
| `src/replies/sync.ts` | `companyKeys`: strip the `<ats>.` prefix from the token. Make sure the ATS's email sender domain is in the `viaAts` regex (and the matching `fromAddress` check in `syncReplies`); greenhouse, lever, ashby, workday, smartrecruiters, icims and bamboohr are already there. |

### Phase C — form filler → fixture tests pass

| File | Change |
|---|---|
| **NEW** `src/browser/<ats>-form/filler.ts` | `class XFormFiller implements TemplateFiller` (`src/browser/types.ts`), `readonly template = "<ats>" as const`. Start from `src/browser/legacy-form/filler.ts`. Method contract: **`uploadResume(page, path)`** → `uploadResumeFile` from `common.ts`, then wait for the ATS's own upload-in-progress marker to clear (L11) and for its resume-parsing indicator (L4); return false only if there is no resume input. **`fillField(page, field)`** → locate by `[name="…"]`; `field.value === "__RESUME__"` → return true (already uploaded); select → `selectOption({label: value})`, fallback `option_value`; radio/checkbox group → check the input whose `value` equals `option_value ?? value` (`check({ force: true })` for styled inputs); autocomplete → L2/L3; text → refuse answers longer than `maxlength` (throw `answer_too_long`), then `fill`. Return false if the field isn't on the page; after any other file upload (cover letter) wait for the upload marker too (L11). **`readBackField`** → what the page now shows: select = selected option text; radio = checked value; checkbox group = checked values joined with ", " (single checkbox = "Yes"/"No"); text = input value; files = return `field.value`. **`findUnresolvedRequiredFields(page, resolved)`** → names of visible, enabled required inputs not in `resolved` that are empty (radio/checkbox: none checked). **`submit`** → press Escape, make sure no file is still uploading (L11; throw instead of clicking), scroll the submit button into view, click with a 15 s timeout. **`detectOutcome`** → `detectSubmitOutcome(page, timeoutMs, "<error selectors>", { visibleOnly: true })`; if the ATS rejects a submit with a bot-check message instead of a CAPTCHA, return `{ outcome: "captcha", details: SPAM_FLAG + … }` so the user resubmits by hand (L12). |
| `src/browser/types.ts` | Add `"<ats>"` to `FormTemplate`. |
| `src/browser/template-detector.ts` | `detectFormTemplate`: return `"<ats>"` first by URL host, then by a DOM marker unique to that ATS. Never change the CAPTCHA check except to make it more accurate. |
| `src/browser/common.ts` | `detectSubmitOutcome`: add the ATS's confirmation URL/text. `waitForUpload`: add the ATS's "still processing the resume" indicator if it has one. Call `detectSubmitOutcome(..., { visibleOnly: true })` from your filler if the page keeps hidden error templates. |
| `src/apply/runner.ts` | `getFillerForTemplate`: return your filler for `"<ats>"`. Wrap the Greenhouse-only widget calls (`fillStandardExtras`, employment/education history, voluntary demographics) in `if (template !== "<ats>")` when the ATS lists every field as a question. |
| `src/apply/gmail-code.ts`, `src/browser/email-code.ts` | **Only if the ATS emails a security code (A5).** `GmailCodeReader` searches `from: "greenhouse-mail.io", subject: "Security code"` and `extractGreenhouseCode` parses Greenhouse's email: add the ATS's sender/subject and code format beside them (don't change Greenhouse's). `detectEmailCodePrompt`/`enterEmailCode` are generic text/`input` heuristics — extend only if the ATS's prompt isn't detected in the fixture test. |
| **NEW** `tests/<ats>.test.ts` + `tests/fixtures/<ats>-form.html` | Fictional page with the real markup shape (copy the structure from a real apply page, replace all names/ids/text). Test: token/id helpers, location text, question parsing (types, required, options), standard-field resolution, API client with a fake `fetch`, full dry run + submit on the fixture, unanswered required → reported, a slow file upload is waited for before Submit (L11), and any bot-check rejection is handed to the user (L12). Serve the fixture from a local `http` server as `tests/browser-execution.test.ts` does. |

### Phase D — wiring and docs

| File | Change |
|---|---|
| `src/agent/flow.ts` | `searchQueries`: add 1–2 `site:<ats-board-host> "<title>" India` queries; the `find_boards` `say` text names the new URL form. |
| `boards/seed.txt` | Board URLs found in Phase A (comment: "checked <date>"). |
| `AGENTS.md` | `find_boards` row (URL forms), `discover` command row, `boards/seed.txt` row. |
| `README.md`, `docs/ARCHITECTURE.md` | Name the ATS where Greenhouse is named; one short section in ARCHITECTURE. |
| This file | Add a row to §8 (status table). |

Do **not** touch: `src/db/schema.ts`, triage/answers/approval/resume/dashboard logic,
`settings.yaml` (unless a new setting is unavoidable — then also `src/config/schemas.ts`).

---

## 5. Phase E — Verification → Gate E

1. `npx tsc --noEmit && npx vitest run` — all green.
2. Hand over to the user to review and seal (§0); continue once they have.
3. `npm run -s gh -- discover` (or `harvest -f work/boards.txt`) to add real boards.
4. **Dry run on 3 jobs of the new ATS:** `npm run -s gh -- start --target 3 --dry-run`, follow
   AGENTS.md. Then **open every `personal/artifacts/<ats>.<company>-<id>/form.png` and check
   field by field.** `dry_run_ok` only means *the fields we filled read back correctly*; it does
   not prove the form is complete (see lesson L1). Also check every file field shows as finished
   uploading (no busy icon, L11).
5. After any parser fix: delete cached questions so they are re-read —
   `DELETE FROM job_questions WHERE board_token LIKE '<ats>.%'` — and dry-run again.
6. **One real submit with the user watching** (`start --target 1`). Report the outcome,
   including any CAPTCHA or bot-check rejection ("flagged as spam", L12). **Gate E:** the user decides whether to keep the ATS.
7. `npm run -s gh -- doctor` reports `ready: true`.

### Definition of done (report this checklist to the user)

- [ ] Gate A table approved by the user
- [ ] 4 new files + only the §4 edit points changed; Greenhouse paths unchanged
- [ ] `npx tsc --noEmit` clean; `npx vitest run` green (only the seal test fails until the user seals)
- [ ] New tests cover: helpers, id mapping, location text, parser, standard fields, fake-fetch client, fixture dry run + submit, unanswered required, slow upload (L11), bot-check rejection if the ATS has one (L12)
- [ ] Changed-file list handed to the user; the user reviewed and sealed
- [ ] 3-job dry run with every screenshot checked field by field
- [ ] 1 real submit watched by the user; outcome (and any CAPTCHA or spam flag) reported
- [ ] §8 status row, AGENTS.md / README.md / ARCHITECTURE.md updated

---

## 6. Lessons that apply to every ATS (from Lever and Ashby)

| # | Lesson | What to do |
|---|---|---|
| L1 | Employers type `*` into labels without ticking "required"; the form accepts blanks, the employer still expects an answer. | Treat a label ending in `*` as required (and strip the `*`). |
| L2 | Autocomplete fields (location) search on **keystrokes** and keep only a **picked suggestion**; `fill()` leaves them empty after blur. | `pressSequentially(city)`, wait for the suggestion that starts with the city, click it. |
| L3 | Suggestion lists don't open in **background tabs**, and the run fills 3 tabs in parallel. A single-tab test passes while the real run fails. | `page.bringToFront()` before typing into autocompletes; retry once. Test with the real parallel run. |
| L4 | The ATS parses the uploaded resume and **pre-fills** fields; the parse can finish after you fill. | After upload, wait for the parse's success/failure indicator before filling; make `waitForUpload` treat "analysing" as busy. |
| L5 | Pages keep **hidden error templates** ("file too large") that contain text. | Only count visible errors (`visibleOnly: true`). |
| L6 | Invisible CAPTCHAs keep hidden/off-screen challenge frames on every page. | The visible-CAPTCHA check ignores hidden, transparent and off-screen frames (already generic). |
| L7 | A CAPTCHA after Submit is handled generically: the tab waits up to `apply.captcha_wait_ms` (5 min) for the **user** to solve it, the agent tells the user, then the confirmation is recorded. If unsolved → `unconfirmed`, never retried automatically. | Nothing to build; mention it in Gate A/E reports. |
| L8 | `job_questions` are cached per job. | After fixing the parser, delete that ATS's cached questions (Phase E5). |
| L9 | The same company can exist on two ATSs; the per-company 30-day cap counts per board token. | Accept, or mention it to the user. |
| L10 | Measure before building: Lever had the most India engineering jobs (77 vs Ashby 73) but blocked automation with a CAPTCHA. | Phase A is mandatory, including A4. |
| L11 | File fields upload **in the background** and show the ATS's own busy icon (Ashby: a spinning `svg.loadingSvg` in the file row, replaced by a delete button when done). The shared `waitForUpload` only knows progress bars, so Submit went out mid-upload and stayed spinning. | Upload a test file on a live form, note the busy/done markers, and wait on them in the filler after every file upload and again before Submit. |
| L12 | Some ATSs run a hidden bot check on Submit and reject the application with a message (Ashby: "flagged as possible spam") instead of showing a CAPTCHA. Recording it as `failed` would retry it automatically, i.e. resubmit past an anti-bot check. | In the filler's `detectOutcome`, map that message to `{ outcome: "captcha", details: SPAM_FLAG + … }`: the generic wait hands it to the user, who presses Submit; else `unconfirmed`, never retried. Never make the browser look less automated to avoid it. |

---

## 7. Removing an ATS (if Gate E fails)

1. Record what was learned: new lessons in §6, the outcome in §8. Then delete its new files.
2. Revert every edit point from §4; keep only changes that are ATS-neutral and tested.
3. Data (back up `personal/data/greenhouse.db` first, ask the user): delete rows with
   `board_token LIKE '<ats>.%'` from `jobs`, `job_evaluations`, `job_questions`,
   `generated_answers`, `applications`, `application_replies`; `token LIKE '<ats>.%'` from
   `company_boards`; `key LIKE 'discover-<ats>:%'` from `meta`; and
   `personal/artifacts/<ats>.*` folders.
4. Tests, then hand over to the user to review and seal.

---

## 8. ATS status

| ATS | Status | Notes |
|---|---|---|
| Greenhouse | **Supported** | Public Job Board API with `?questions=true`; embeddable form; emailed security code (Gmail auto-read). |
| Lever | **Tried, removed (2026-11)** | Public postings API + server-rendered apply page, so the integration was easy. But an invisible hCaptcha escalated to a visible puzzle on 2/2 real submits. Lessons: §6. Facts for a retry: jobs `api.lever.co/v0/postings/<site>?mode=json`; company name = `<title>` of `jobs.lever.co/<site>`; apply page `jobs.lever.co/<site>/<uuid>/apply` (`<form id="application-form">`, standard names `name`/`email`/`phone`/`location`/`org`/`urls[...]`, custom `cards[<uuid>][fieldN]`, EEO `eeo[...]`); submit `#btn-submit` → `…/thanks` "Application submitted!". |
| Ashby | **Implemented (pending Gate E)** | Public `api.ashbyhq.com/posting-api/job-board/<site>` + `jobs.ashbyhq.com/api/non-user-graphql?op=ApiJobPosting` for form questions; `ashby.<site>` token prefix; `src/discovery/ashby-api.ts` + `src/browser/ashby-form/filler.ts`. reCAPTCHA is embedded on apply pages (invisible by default; user solves if a visual puzzle appears on Submit). Its bot check sometimes rejects a submit as "flagged as possible spam" (1 of 3 real submits, 2026-12): handled like a CAPTCHA after Submit — the user presses Submit again (L12). |
| Naukri | **Implemented (pending Gate E), opt-in** | A job *platform*, not an ATS: login required (the user's own account) and no public API, so it is outside this guide's Gate A rules and runs only with `naukri.enabled: true`. Jobs: `naukri sync` reads search pages and the recommended tabs (`/mnjuser/recommendedjobs`: Handpicked, Profile, Preferences, You might like → `/jobapi/v2/search/recom-jobs`, same `jobDetails[]` shape) in the tool's logged-in browser profile (the page's own JSON, falling back to job cards) → `naukri.<company-slug>` boards, skipped by HTTP ingest. Questions: unknown before Apply; `fetchJobQuestions` returns a hidden placeholder, and the chatbot's questions are answered by the shared resolver one at a time (new ones are stored and sent to `answer_questions`, never guessed). One tab, `naukri.daily_cap` (15), 60–150 s gap. "Apply on company site" → `external_apply` and Greenhouse/Ashby links are harvested. Files: `src/discovery/naukri.ts`, `src/browser/naukri/{session,applier}.ts`, `tests/naukri.test.ts`. Live lessons (2026-12): radio inputs sit off-screen (click the label); the chat opens with a greeting and a typing bubble and ends with "Thank you for your responses"; one-click Apply redirects to the homepage, so success is confirmed by reopening the job page ("Applied"); a stopped chat keeps the answers already given, so a wrong answer can't be taken back. |
| SmartRecruiters, Workable | Candidates | Public APIs; multi-step / CAPTCHA risk not yet checked. |
| Workday | Not suitable | Account per company, multi-page forms. |
