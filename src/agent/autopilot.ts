import crypto from "node:crypto";
import fs from "node:fs";
import { AnswersOutputSchema, importAnswers } from "../answers/agent-questions.js";
import { CoverOutputSchema, importCoverParagraphs } from "../answers/cover-paragraph.js";
import { LlmClient } from "../llm/client.js";
import { importTriageResults, TriageOutputSchema } from "../matching/triage.js";
import { logger } from "../logger.js";
import { computeNext, FlowDeps, NextStep } from "./flow.js";
import { z } from "zod";
import type { ChatAnswerer } from "../browser/naukri/applier.js";
import type { Profile } from "../config/schemas.js";
import { buildCompactProfilePrefix } from "../llm/prompts.js";
import type { LlmClient as Llm } from "../llm/client.js";

const LiveAnswerSchema = z.object({
  answer: z.string().optional(),
  needs_user: z.boolean().optional(),
  unknown: z.boolean().optional(),
});

/**
 * Unattended answers to new Naukri chatbot questions, through the LLM_* API. Only facts from the
 * profile; anything that commits the user returns null, so the chat is closed and the question
 * waits for a person (never guessed).
 */
export function llmChatAnswerer(llm: Llm, profile: Profile, runId: string): ChatAnswerer {
  return async (q) => {
    const out = await llm.completeJson(
      {
        system: "You answer one job-application chatbot question truthfully from the given facts only. Reply with JSON only.",
        user:
          `${buildCompactProfilePrefix(profile)}\n\nCompany: ${q.company}\nJob: ${q.title}\nQuestion: ${q.question}\n` +
          (q.options.length > 0 ? `Options (answer with one of these exactly; several allowed only for checkboxes, comma-separated): ${q.options.join(" | ")}\n` : "Free text, short.\n") +
          "Rules: use only the facts above. A skill or role the candidate lacks: answer 0 or No. " +
          "If the answer commits the candidate (relocation, onsite days, weekend/shift availability, interview dates, current pay, notice beyond the facts) or the facts don't settle it, return {\"needs_user\": true}. " +
          'Return {"answer": "..."} or {"needs_user": true}.',
        purpose: "questions",
        runId,
      },
      LiveAnswerSchema,
    );
    if (out.needs_user || out.unknown || !out.answer?.trim()) return null;
    return { value: out.answer.trim() };
  };
}

/**
 * Unattended mode: the same `computeNext` loop an agent follows, but the
 * thinking steps go to an OpenAI-compatible API. Stops (and reports) on
 * anything that needs a human: approvals (unless auto-approve is on) and
 * finding new boards.
 */
export async function runAutopilot(
  deps: FlowDeps,
  llm: LlmClient,
  applyFn: (step: Extract<NextStep, { step: "apply" }>) => Promise<unknown>,
  maxIterations = 50,
  naukriSyncFn?: () => Promise<unknown>,
): Promise<NextStep> {
  const runId = `autopilot-${crypto.randomUUID().slice(0, 8)}`;

  for (let i = 0; i < maxIterations; i++) {
    const next = await computeNext(deps);
    logger.info({ step: next.step }, "autopilot step");

    switch (next.step) {
      case "triage": {
        const task = fs.readFileSync(next.input_file, "utf8");
        const out = await llm.completeJson(
          {
            system: "You are a precise job-fit screener. Reply with JSON only.",
            user: `${task}\n\nReturn JSON exactly in output_format.`,
            purpose: "triage",
            runId,
          },
          TriageOutputSchema,
        );
        importTriageResults(deps.repo, deps.profile, deps.settings, out, llm.model);
        break;
      }
      case "answer_questions": {
        const task = fs.readFileSync(next.input_file, "utf8");
        const out = await llm.completeJson(
          {
            system: "You fill job application questions truthfully from given facts only. Reply with JSON only.",
            user: `${task}\n\nReturn JSON exactly in output_format.`,
            purpose: "questions",
            runId,
          },
          AnswersOutputSchema,
        );
        const res = importAnswers(deps.repo, deps.profile, deps.settings, out, `api:${llm.model}`);
        if (res.errors.length > 0) logger.warn({ errors: res.errors }, "Some answers rejected");
        if (res.aliasesSaved + res.freeTextAutoApproved + res.freeTextPendingApproval + res.markedUnknown === 0) {
          return next; // no progress possible; avoid looping
        }
        break;
      }
      case "tailor_applications": {
        const task = fs.readFileSync(next.input_file, "utf8");
        const out = await llm.completeJson(
          {
            system: "You tailor cover letter paragraphs and resume plans truthfully from the given facts only. Never add a skill, tool or technology the facts do not contain, even if the job asks for it. Reply with JSON only.",
            user: `${task}\n\nReturn JSON exactly in output_format.`,
            purpose: "cover",
            runId,
          },
          CoverOutputSchema,
        );
        const res = await importCoverParagraphs(deps.repo, deps.profile, deps.settings, out, `api:${llm.model}`);
        if (res.errors.length > 0) logger.warn({ errors: res.errors }, "Some paragraphs rejected");
        if (res.saved + res.resumesBuilt + res.baseKept === 0) return next; // no progress possible; avoid looping
        break;
      }
      case "apply":
        await applyFn(next);
        break;
      case "naukri_sync":
        if (!naukriSyncFn) return next;
        await naukriSyncFn(); // records the attempt, so the step does not repeat until stale
        break;
      default:
        // approve_answers, find_boards, email_code, apply_running, done, no_session
        return next;
    }
  }
  throw new Error("autopilot: iteration limit reached");
}
