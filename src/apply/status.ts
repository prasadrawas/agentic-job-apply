import fs from "node:fs";
import path from "node:path";

/**
 * Small file-based channel between a running `apply` process and the chat
 * agent: the agent polls `status`, and answers an emailed security code with
 * `email-code <code>` (which writes work/email-code.txt).
 */
export interface RunStatus {
  state: "running" | "pausing" | "awaiting_email_code" | "awaiting_captcha" | "awaiting_chat_answer" | "idle";
  pid?: number;
  updated_at: string;
  current?: { job_key: string; company: string; title: string };
  progress?: { processed: number; limit: number; submitted: number };
  message?: string;
  /** awaiting_chat_answer: the Naukri chatbot question the open chat is waiting on. */
  question?: ChatQuestionStatus;
  last_results?: Array<{ job_key: string; status: string }>;
}

export interface ChatQuestionStatus {
  fingerprint: string;
  question: string;
  type: string;
  options: string[];
  /** The chatbot offers "Skip this question": with no truthful answer, `chat-answer --unknown` skips it. */
  can_skip?: boolean;
}

/** An answer for a waiting chatbot question, in the same shape as an `answer_questions` entry. */
export interface ChatAnswer {
  fingerprint: string;
  value?: string;
  canonical_key?: string;
  unknown?: boolean;
  /**
   * The user approved this exact written answer in the chat (`chat-answer --approved`): it is saved
   * approved and sent now, instead of waiting in the approval queue.
   */
  approved?: boolean;
}

export function chatAnswerPath(workDir: string): string {
  return path.resolve(workDir, "chat-answer.json");
}

export function provideChatAnswer(workDir: string, answer: ChatAnswer): void {
  fs.mkdirSync(path.resolve(workDir), { recursive: true });
  fs.writeFileSync(chatAnswerPath(workDir), JSON.stringify(answer), "utf8");
}

/** The answer for this question, if one was given (answers for other questions are left alone). */
export function consumeChatAnswer(workDir: string, fingerprint: string): ChatAnswer | null {
  const p = chatAnswerPath(workDir);
  if (!fs.existsSync(p)) return null;
  try {
    const a = JSON.parse(fs.readFileSync(p, "utf8")) as ChatAnswer;
    if (a.fingerprint !== fingerprint) return null;
    fs.rmSync(p, { force: true });
    return a;
  } catch {
    fs.rmSync(p, { force: true });
    return null;
  }
}

export function statusPath(workDir: string): string {
  return path.resolve(workDir, "status.json");
}

export function emailCodePath(workDir: string): string {
  return path.resolve(workDir, "email-code.txt");
}

export function writeStatus(workDir: string, status: Omit<RunStatus, "updated_at">): void {
  fs.mkdirSync(path.resolve(workDir), { recursive: true });
  const full: RunStatus = { ...status, updated_at: new Date().toISOString() };
  fs.writeFileSync(statusPath(workDir), JSON.stringify(full, null, 2), "utf8");
}

export function readStatus(workDir: string): RunStatus | null {
  try {
    return JSON.parse(fs.readFileSync(statusPath(workDir), "utf8")) as RunStatus;
  } catch {
    return null;
  }
}

/** True if the process that wrote the status file is still alive. */
export function isStatusProcessAlive(status: RunStatus | null): boolean {
  if (!status?.pid) return false;
  try {
    process.kill(status.pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function consumeEmailCode(workDir: string): string | null {
  const p = emailCodePath(workDir);
  if (!fs.existsSync(p)) return null;
  const code = fs.readFileSync(p, "utf8").trim();
  fs.rmSync(p, { force: true });
  return code || null;
}

export function provideEmailCode(workDir: string, code: string): void {
  fs.mkdirSync(path.resolve(workDir), { recursive: true });
  fs.writeFileSync(emailCodePath(workDir), code.trim(), "utf8");
}
