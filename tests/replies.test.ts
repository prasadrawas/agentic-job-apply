import { describe, expect, it } from "vitest";
import { classifyReply } from "../src/replies/classify.js";
import { GreenhouseRepo } from "../src/db/queries.js";
import { openDatabase } from "../src/db/schema.js";
import { companyKeys, htmlToText, MailMessage, matchReply, syncReplies } from "../src/replies/sync.js";

describe("Reply classification (rules, no LLM)", () => {
  const cases: Array<[string, string, string]> = [
    ["Thank you for applying to Sigmoid", "We have received your application. If your profile aligns, you can expect a phone call from our team to schedule a conversation.", "received"],
    ["Thank you for applying to Acme", "We received your application. If you are not selected for this position, keep an eye on our careers page.", "received"],
    ["Thank you for applying to Acme", "We received your application. Unfortunately, due to volume we cannot respond to everyone.", "received"],
    ["Your application at Acme", "Thank you for your interest. Unfortunately, we won’t be moving forward with your application at this time.", "rejected"],
    ["Update", "After careful consideration, we have decided to pursue other candidates.", "rejected"],
    ["Next steps", "We would like to invite you to an interview: https://calendly.com/acme/30min", "interview"],
    ["Coding challenge", "Please complete the assessment on HackerRank within 72 hours.", "assessment"],
    ["Offer", "We are pleased to extend an offer. Your offer letter is attached.", "offer"],
    ["Question", "Can you share your passport copy?", "unclear"],
    ["Security code for your application to Okta", "Copy and paste this code", "other"],
  ];
  for (const [subject, body, expected] of cases) {
    it(`${expected}: ${body.slice(0, 50)}`, () => expect(classifyReply(subject, body)).toBe(expected));
  }

  it("reads HTML-only emails as text", () => {
    expect(htmlToText("<html><style>p{}</style><p>Hi&nbsp;there</p><img src='data:x'></html>")).toBe("Hi there");
  });
});

describe("Matching replies to applications", () => {
  const t0 = Date.parse("2026-11-28T10:00:00Z");
  const apps = [
    { board_token: "doordashindia", job_id: 1, company: "DoorDash India", title: "Senior Software Engineer, Backend", submitted_at: new Date(t0).toISOString() },
    { board_token: "doordashindia", job_id: 2, company: "DoorDash India", title: "Senior Software Engineer, Backend", submitted_at: new Date(t0 + 120_000).toISOString() },
    { board_token: "okta", job_id: 3, company: "Okta", title: "Senior Software Engineer", submitted_at: new Date(t0).toISOString() },
    { board_token: "okta", job_id: 4, company: "Okta", title: "Senior Software Engineer, Customer Dev Tools (Auth0)", submitted_at: new Date(t0 + 60_000).toISOString() },
  ];
  const msg = (subject: string, mins: number, from = "no-reply@us.greenhouse-mail.io") => ({
    fromName: "", fromAddress: from, subject, date: new Date(t0 + mins * 60_000),
  });

  it("derives company keys from names and board tokens", () => {
    expect(companyKeys("DoorDash India", "doordashindia")).toContain("doordash");
  });

  it("picks the longest exact title", () => {
    const body = "Your application for the Senior Software Engineer, Customer Dev Tools (Auth0) role";
    expect(matchReply(msg("Thank you for applying to Okta!", 5), body, apps)?.job_id).toBe(4);
  });

  it("gives identical-title applications one acknowledgement each", () => {
    const ack = new Set<string>();
    const first = matchReply(msg("Thank you for applying to DoorDash", 3), "", apps, ack)!;
    ack.add(`${first.board_token}:${first.job_id}`);
    const second = matchReply(msg("Thank you for applying to DoorDash", 4), "", apps, ack)!;
    expect(new Set([first.job_id, second.job_id])).toEqual(new Set([1, 2]));
  });

  it("ignores mail from unrelated senders and mail older than the application", () => {
    expect(matchReply(msg("Your Amazon order", 5, "orders@amazon.in"), "", apps)).toBeNull();
    expect(matchReply(msg("Thank you for applying to Okta!", -180), "", apps)).toBeNull();
  });

  it("syncs from a mail source into the database without duplicates", async () => {
    const db = openDatabase(":memory:");
    const repo = new GreenhouseRepo(db);
    repo.upsertBoard({ token: "okta", name: "Okta" });
    repo.upsertJob({ board_token: "okta", job_id: 3, title: "Senior Software Engineer", location: "India", content: "", content_hash: "h", offices_json: "[]", updated_at: "2026-11-28T00:00:00Z", apply_url: "https://x" });
    repo.upsertApplication({ board_token: "okta", job_id: 3, status: "submitted", submitted_at: new Date(t0).toISOString() });
    const mails: MailMessage[] = [
      { messageId: "<a@x>", fromName: "Okta Recruiting", fromAddress: "talent@okta.com", subject: "Your application at Okta", date: new Date(t0 + 86_400_000), text: async () => "Unfortunately, we have decided to move forward with other candidates." },
      { messageId: "<b@x>", fromName: "", fromAddress: "deals@shop.com", subject: "Sale!", date: new Date(t0 + 86_400_000), text: async () => "50% off" },
    ];
    const source = { listSince: async () => mails, close: async () => undefined };
    const first = await syncReplies(repo, source);
    expect(first).toMatchObject({ new_replies: 1, by_status: { rejected: 1 } });
    const again = await syncReplies(repo, source);
    expect(again.new_replies).toBe(0);
    db.close();
  });
});
