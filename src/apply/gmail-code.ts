import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { logger } from "../logger.js";

/**
 * Reads Greenhouse "Security code for your application to X" emails over IMAP
 * (Gmail + app password), so applications don't need a human to paste the code.
 */

const SUBJECT = /security code for your application/i;

function htmlToText(html: string): string {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ");
}

/** Pulls the code out of a Greenhouse security-code email. */
export function extractGreenhouseCode(body: string): string | null {
  const text = /<[a-z][\s\S]*>/i.test(body) ? htmlToText(body) : body.replace(/\s+/g, " ");
  const m =
    text.match(/security code field on your application:\s*([A-Za-z0-9]{4,12})\b/i) ??
    text.match(/(?:security|verification) code[^:]{0,60}:\s*([A-Za-z0-9]{4,12})\b/i);
  return m ? m[1] : null;
}

export function gmailCredentials(): { user: string; pass: string } | null {
  const user = process.env.GMAIL_USER?.trim();
  const pass = process.env.GMAIL_APP_PASSWORD?.replace(/\s+/g, "");
  return user && pass ? { user, pass } : null;
}

/** Codes already used in this process, so a retry never re-enters a stale code. */
const usedUids = new Set<number>();

export class GmailCodeReader {
  private client: ImapFlow | null = null;

  constructor(private readonly creds: { user: string; pass: string }) {}

  private async connect(): Promise<ImapFlow> {
    if (this.client?.usable) return this.client;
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
    return client;
  }

  /**
   * Newest unused security code that arrived after `since` (with a small clock-skew
   * allowance). Prefers emails naming `company`; falls back to any Greenhouse code.
   */
  async findCode(since: Date, company?: string): Promise<{ uid: number; code: string } | null> {
    const client = await this.connect();
    await client.noop(); // ask the server for newly arrived mail
    const after = since.getTime() - 60_000;
    const uids =
      (await client.search(
        { since: new Date(after), from: "greenhouse-mail.io", subject: "Security code" },
        { uid: true },
      )) || [];

    const candidates: Array<{ uid: number; code: string; date: number; matchesCompany: boolean }> = [];
    for (const uid of uids) {
      if (usedUids.has(uid)) continue;
      const msg = await client.fetchOne(String(uid), { source: true, internalDate: true }, { uid: true });
      if (!msg || !msg.source) continue;
      const date = msg.internalDate ? new Date(msg.internalDate).getTime() : 0;
      if (date < after) continue;
      const parsed = await simpleParser(msg.source);
      if (!SUBJECT.test(parsed.subject ?? "")) continue;
      const code = extractGreenhouseCode(parsed.html || parsed.text || "");
      if (!code) continue;
      const subject = (parsed.subject ?? "").toLowerCase();
      candidates.push({
        uid,
        code,
        date,
        matchesCompany: Boolean(company && subject.includes(company.toLowerCase())),
      });
    }
    if (candidates.length === 0) return null;
    candidates.sort(
      (a, b) => Number(b.matchesCompany) - Number(a.matchesCompany) || b.date - a.date,
    );
    return { uid: candidates[0].uid, code: candidates[0].code };
  }

  markUsed(uid: number): void {
    usedUids.add(uid);
  }

  async close(): Promise<void> {
    const c = this.client;
    this.client = null;
    if (c) await c.logout().catch(() => undefined);
  }
}
