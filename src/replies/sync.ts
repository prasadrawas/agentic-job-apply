/**
 * Employer reply tracking. Reads Gmail over IMAP (same App Password as security codes),
 * looks only at mail received after the first submitted application, matches each email
 * to an application by company and job title, classifies it with rules
 * (replies/classify.ts) and stores subject, sender, date, status and a short excerpt.
 * Nothing else from the inbox is stored, and nothing is sent anywhere.
 *
 * Runs: `npm run -s gh -- replies`, automatically at `start`, and from the live dashboard.
 */
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { GreenhouseRepo } from "../db/queries.js";
import { gmailCredentials } from "../apply/gmail-code.js";
import { logger } from "../logger.js";
import { classifyReply, ReplyStatus } from "./classify.js";
import { ashbySite } from "../discovery/ashby-api.js";
import { naukriSite } from "../discovery/naukri.js";

export interface MailMessage {
  messageId: string;
  fromName: string;
  fromAddress: string;
  subject: string;
  date: Date;
  /** Loaded lazily: only for messages that look like they belong to an application. */
  text(): Promise<string>;
}

/** Anything that can list messages since a date (Gmail in production, an array in tests). */
export interface MailSource {
  listSince(since: Date): Promise<MailMessage[]>;
  close(): Promise<void>;
}

export interface AppRef {
  board_token: string;
  job_id: number;
  company: string;
  title: string;
  submitted_at: string;
}

const LEGAL = /\b(inc|llc|ltd|limited|pvt|private|corp|corporation|co|gmbh|plc|technologies|technology|software|solutions|india|labs?|group|holdings)\b/g;
const norm = (s: string) => s.toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();

/** Names an email might use for this company: "DoorDash India" → ["doordash"], token "doordashindia". */
export function companyKeys(company: string, boardToken: string): string[] {
  const full = norm(company).replace(LEGAL, " ").replace(/\s+/g, " ").trim();
  const keys = new Set<string>();
  if (full.length >= 4) keys.add(full);
  const first = full.split(" ")[0] ?? "";
  if (first.length >= 5) keys.add(first);
  const token = naukriSite(ashbySite(boardToken)).toLowerCase().replace(/[^a-z0-9]/g, "").replace(/(india|jobs|careers|inc|llc|\d+)$/g, "");
  if (token.length >= 5) keys.add(token);
  return [...keys];
}

function contains(haystack: string, key: string): boolean {
  if (key.includes(" ")) return haystack.includes(key);
  return new RegExp(`(^|[^a-z0-9])${key}([^a-z0-9]|$)`).test(haystack) || haystack.replace(/[^a-z0-9]/g, "").includes(key);
}

/** Picks the application an email is about, or null. */
export function matchReply(
  msg: Pick<MailMessage, "fromName" | "fromAddress" | "subject" | "date">,
  body: string,
  apps: AppRef[],
  /** Applications that already have an acknowledgement: a second one goes elsewhere if possible. */
  acknowledged: Set<string> = new Set(),
): AppRef | null {
  const domain = norm(msg.fromAddress.split("@")[1] ?? "").replace(/ /g, "");
  const sender = norm(msg.fromName);
  const subject = norm(msg.subject);
  const head = norm(body.slice(0, 2000));
  const viaAts = /greenhouse|lever|ashby|workday|smartrecruiters|icims|myworkday|bamboohr|naukri/.test(domain);

  // 1) Which company is it from? (sender domain/name or subject beat body mentions)
  const scored: Array<{ app: AppRef; company: number }> = [];
  for (const app of apps) {
    // A reply can't predate the application (1 h of clock slack).
    if (msg.date.getTime() < Date.parse(app.submitted_at) - 3_600_000) continue;
    let company = 0;
    for (const key of companyKeys(app.company, app.board_token)) {
      const compact = key.replace(/ /g, "");
      if (domain.includes(compact) || contains(sender, key) || contains(subject, key)) company = Math.max(company, 3);
      if (viaAts && contains(head, key)) company = Math.max(company, 2);
    }
    if (company > 0) scored.push({ app, company });
  }
  if (scored.length === 0) return null;
  const top = Math.max(...scored.map((x) => x.company));
  const candidates = scored.filter((x) => x.company === top).map((x) => x.app);
  if (candidates.length === 1) return candidates[0];

  // 2) Several applications at that company: exact title, then title words, then the
  //    application submitted closest before the email (acknowledgements arrive within minutes).
  const where = `${subject} ${head}`;
  const rank = (app: AppRef) => {
    const t = norm(app.title);
    const words = t.split(" ").filter((w) => w.length >= 2 && !["and", "the", "of", "for"].includes(w));
    const hits = words.filter((w) => new RegExp(`(^|\\s)${w}(\\s|$)`).test(where)).length;
    const gapHours = (msg.date.getTime() - Date.parse(app.submitted_at)) / 3_600_000;
    // Longest exact title wins ("Senior Software Engineer, Customer Dev Tools" over "Senior Software Engineer").
    return [where.includes(t) ? t.length : 0, words.length ? hits / words.length : 0, -Math.abs(gapHours)];
  };
  const ordered = candidates
    .map((app) => ({ app, r: rank(app) }))
    .sort((a, b) => b.r[0] - a.r[0] || b.r[1] - a.r[1] || b.r[2] - a.r[2]);
  const key = (a: AppRef) => `${a.board_token}:${a.job_id}`;
  const fresh = ordered.find((x) => !acknowledged.has(key(x.app)));
  // Only redirect when the email doesn't name a specific title we can see.
  return (ordered[0].r[0] > 0 || !fresh ? ordered[0] : fresh).app;
}

/** HTML-only emails: drop styles, scripts and embedded images, keep readable text. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&#39;|&rsquo;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&[a-z]+;/gi, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

/** Short, single-line excerpt for the dashboard (never the full email). */
export function excerpt(text: string, max = 280): string {
  const clean = text
    .replace(/<[^>]+>/g, " ")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\s+/g, " ")
    .replace(/^(hi|hello|dear)\b[^,.!]{0,40}[,.!]\s*/i, "")
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export class GmailMailSource implements MailSource {
  private client: ImapFlow | null = null;
  constructor(private readonly creds: { user: string; pass: string }) {}

  async listSince(since: Date): Promise<MailMessage[]> {
    const client = new ImapFlow({
      host: "imap.gmail.com",
      port: 993,
      secure: true,
      auth: { user: this.creds.user, pass: this.creds.pass },
      logger: false,
    });
    client.on("error", (err) => logger.warn({ err: String(err) }, "gmail: connection error"));
    await client.connect();
    await client.mailboxOpen("INBOX");
    this.client = client;
    const uids = ((await client.search({ since }, { uid: true })) || []) as number[];
    const out: MailMessage[] = [];
    // Envelopes only (sender, subject, date); bodies are fetched on demand.
    for await (const m of client.fetch(uids, { envelope: true, uid: true }, { uid: true })) {
      const env = m.envelope;
      if (!env) continue;
      const from = env.from?.[0];
      const uid = m.uid;
      out.push({
        messageId: env.messageId ?? `uid-${uid}`,
        fromName: from?.name ?? "",
        fromAddress: from?.address ?? "",
        subject: env.subject ?? "",
        date: env.date ? new Date(env.date) : new Date(0),
        text: async () => {
          const full = await client.fetchOne(String(uid), { source: true }, { uid: true });
          if (!full || !full.source) return "";
          const parsed = await simpleParser(full.source);
          return parsed.text?.trim() ? parsed.text : htmlToText(typeof parsed.html === "string" ? parsed.html : "");
        },
      });
    }
    return out;
  }

  async close(): Promise<void> {
    await this.client?.logout().catch(() => undefined);
    this.client = null;
  }
}

export interface SyncResult {
  checked: number;
  new_replies: number;
  by_status: Partial<Record<ReplyStatus, number>>;
  unclear: Array<{ id: number; company: string; title: string; subject: string; snippet: string }>;
  skipped?: string;
}

export async function syncReplies(repo: GreenhouseRepo, source?: MailSource): Promise<SyncResult> {
  const apps = repo.db
    .prepare(
      `SELECT a.board_token, a.job_id, COALESCE(b.name, a.board_token) AS company, j.title, a.submitted_at
       FROM applications a
       JOIN jobs j ON j.board_token = a.board_token AND j.job_id = a.job_id
       JOIN company_boards b ON b.token = a.board_token
       WHERE a.status IN ('submitted', 'unconfirmed') AND a.submitted_at IS NOT NULL`,
    )
    .all() as AppRef[];
  const empty: SyncResult = { checked: 0, new_replies: 0, by_status: {}, unclear: [] };
  if (apps.length === 0) return { ...empty, skipped: "no submitted applications yet" };

  let src = source;
  if (!src) {
    const creds = gmailCredentials();
    if (!creds) return { ...empty, skipped: "GMAIL_USER / GMAIL_APP_PASSWORD not set in personal/.env" };
    src = new GmailMailSource(creds);
  }

  const first = Math.min(...apps.map((a) => Date.parse(a.submitted_at)));
  const last = repo.db.prepare("SELECT value FROM meta WHERE key = 'replies_synced_at'").get() as { value: string } | undefined;
  // Re-scan 2 days behind the last sync (late-arriving mail), never before the first application.
  const since = new Date(Math.max(first - 86_400_000, last ? Date.parse(last.value) - 2 * 86_400_000 : 0));

  const known = repo.db.prepare("SELECT 1 FROM application_replies WHERE message_id = ?");
  const insert = repo.db.prepare(
    `INSERT OR IGNORE INTO application_replies
       (board_token, job_id, message_id, from_addr, subject, received_at, status, classified_by, snippet)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'rule', ?)`,
  );
  const res: SyncResult = { ...empty };
  const acknowledged = new Set(
    (repo.db.prepare("SELECT DISTINCT board_token, job_id FROM application_replies WHERE status = 'received'").all() as Array<{ board_token: string; job_id: number }>)
      .map((r) => `${r.board_token}:${r.job_id}`),
  );
  try {
    // Oldest first, so acknowledgements pair with applications in submission order.
    const messages = (await src.listSince(since)).sort((a, b) => a.date.getTime() - b.date.getTime());
    res.checked = messages.length;
    for (const m of messages) {
      if (known.get(m.messageId)) continue;
      if (/security code for your application/i.test(m.subject)) continue;
      // Cheap pre-check on envelope before downloading any body.
      if (!matchReply(m, "", apps) && !/greenhouse|lever|ashby|workday|smartrecruiters|icims|naukri/i.test(m.fromAddress)) continue;
      const body = await m.text();
      const status = classifyReply(m.subject, body);
      if (status === "other") continue;
      const app = matchReply(m, body, apps, status === "received" ? acknowledged : new Set());
      if (!app) continue;
      if (status === "received") acknowledged.add(`${app.board_token}:${app.job_id}`);
      insert.run(app.board_token, app.job_id, m.messageId, m.fromAddress, m.subject, m.date.toISOString(), status, excerpt(body));
      res.new_replies++;
      res.by_status[status] = (res.by_status[status] ?? 0) + 1;
    }
    repo.db
      .prepare("INSERT INTO meta (key, value) VALUES ('replies_synced_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(new Date().toISOString());
  } finally {
    await src.close();
  }
  res.unclear = listUnclear(repo);
  return res;
}

export function listUnclear(repo: GreenhouseRepo): SyncResult["unclear"] {
  return repo.db
    .prepare(
      `SELECT r.id, COALESCE(b.name, r.board_token) AS company, j.title, r.subject, r.snippet
       FROM application_replies r
       JOIN jobs j ON j.board_token = r.board_token AND j.job_id = r.job_id
       JOIN company_boards b ON b.token = r.board_token
       WHERE r.status = 'unclear' ORDER BY r.received_at`,
    )
    .all() as SyncResult["unclear"];
}

/** Sets a reply's status (agent classification of unclear ones, or a user correction). */
export function setReplyStatus(repo: GreenhouseRepo, id: number, status: ReplyStatus, by: "agent" | "user"): boolean {
  return repo.db.prepare("UPDATE application_replies SET status = ?, classified_by = ? WHERE id = ?").run(status, by, id).changes > 0;
}
