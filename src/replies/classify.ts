/**
 * Rule-based classification of employer replies (no LLM). Order matters:
 * a rejection that thanks you for applying is still a rejection, and an
 * acknowledgement that says "if shortlisted we'll schedule an interview" is not
 * an interview invite. Anything the rules can't decide is "unclear" and goes to
 * the agent or the user.
 */

export const REPLY_STATUSES = ["received", "rejected", "assessment", "interview", "offer", "unclear", "other"] as const;
export type ReplyStatus = (typeof REPLY_STATUSES)[number];

const OFFER = [/\boffer letter\b/, /\bpleased to (extend|offer) (you )?(an |the )?offer\b/, /\bjob offer\b/, /\boffer of employment\b/];

const REJECTED = [
  /\bunfortunately\b/,
  /\bnot (be )?(moving|move) forward\b/,
  /\bnot to move forward\b/,
  /\bdecided to (pursue|proceed with|move forward with) other\b/,
  /\b(other|another) candidates?\b.*\b(more closely|better) (match|aligned|fit)/,
  /\bwill not be (proceeding|progressing)\b/,
  /\bposition has (been filled|closed)\b/,
  /\bregret to inform\b/,
  /\b(you|your application|your profile) (have|has|were|was) not been selected\b/,
  /\byou were not selected\b/,
  /\bwe('| a)re unable to (offer|move)\b/,
  /\b(won'?t|will not|won’t) be (moving|proceeding|progressing|taking) (forward|further|your application)\b/,
  /\b(move|moving|proceed|proceeding) forward with (other|another)\b/,
  /\bpursue other (applicants|candidates|profiles)\b/,
  /\bdecided not to (proceed|move|progress)\b/,
  /\bnot (a|the right) (match|fit) (for this|at this time)\b/,
  /\bunable to (move|proceed) forward\b/,
  /\bafter careful (review|consideration)\b.{0,200}\b(unfortunately|not|other candidates)\b/,
];

const ASSESSMENT = [
  /\bhackerrank\b/, /\bcodility\b/, /\bcodesignal\b/, /\bhackerearth\b/, /\btestgorilla\b/, /\bcoderbyte\b/,
  /\btake[- ]home\b/, /\bcoding (challenge|assignment|test|exercise)\b/, /\bonline (assessment|test)\b/,
  /\bcomplete (the|this|an?) (assessment|assignment|challenge)\b/, /\btechnical assessment\b/,
];

/** Clear signs of an actual invitation, not a "we may contact you" line. */
const INTERVIEW_STRONG = [
  /calendly\.com/, /\bmeet\.google\.com\b/, /\bzoom\.us\/(j|my)\b/, /\bteams\.microsoft\.com\b/, /\bgoodtime\.io\b/,
  /\b(share|send|let us know) your availability\b/, /\bwould like to (invite|schedule)\b/, /\binvite you (to|for) (an? )?(interview|call|chat|conversation)\b/,
  /\b(schedule|book) (a|an|your) (call|interview|chat|conversation|time)\b/, /\bnext (step|round) (is|will be) (an? )?(interview|call)\b/,
  /\binterview (invitation|invite)\b/, /\bphone screen\b/, /\brecruiter (call|screen)\b/,
];

const RECEIVED = [
  /\bthank(s| you) for (applying|your application|your interest)\b/,
  /\b(we('| ha)ve|has been) received your application\b/, /\bapplication (has been|was) (received|submitted)\b/,
  /\bwe (have )?received your application\b/, /\breceived your application\b/,
  /\bapplication received\b/, /\bthank you for your application\b/, /\bthank you for (your )?interest\b/,
];

const NOT_REPLIES = [/\bsecurity code for your application\b/];

/** Rejections that can't be a conditional line inside an acknowledgement. */
const REJECTED_EXPLICIT = REJECTED.filter((r) => r.source !== "\\bunfortunately\\b");

/** True if a pattern matches somewhere that isn't a conditional ("if you are not selected…"). */
function definite(res: RegExp[], text: string): boolean {
  for (const r of res) {
    const g = new RegExp(r.source, "g");
    for (let m = g.exec(text); m; m = g.exec(text)) {
      const before = text.slice(Math.max(0, m.index - 45), m.index);
      if (!/\b(if|in case|should|whether)\b[^.!?]*$/.test(before)) return true;
      if (m[0].length === 0) g.lastIndex++;
    }
  }
  return false;
}

export function classifyReply(subject: string, body: string): ReplyStatus {
  const text = `${subject}\n${body}`.toLowerCase().replace(/\s+/g, " ");
  const opening = `${subject}\n${body.slice(0, 600)}`.toLowerCase().replace(/\s+/g, " ");
  const any = (res: RegExp[], t = text) => res.some((r) => r.test(t));
  if (any(NOT_REPLIES)) return "other";

  // Acknowledgements often say things like "if there's a fit we'll schedule a call" or
  // "unfortunately we can't reply to everyone". Only an explicit rejection overrides them.
  if (any(RECEIVED, opening)) {
    return definite(REJECTED_EXPLICIT, text) ? "rejected" : "received";
  }
  if (any(OFFER)) return "offer";
  if (definite(REJECTED, text)) return "rejected";
  if (any(ASSESSMENT)) return "assessment";
  if (any(INTERVIEW_STRONG)) return "interview";
  return "unclear";
}

/** Most important status wins when an application has several replies. */
export const STATUS_RANK: Record<ReplyStatus, number> = {
  offer: 6, interview: 5, assessment: 4, rejected: 3, unclear: 2, received: 1, other: 0,
};
