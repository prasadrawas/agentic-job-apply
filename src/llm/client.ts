import { z } from "zod";
import { GreenhouseRepo } from "../db/queries.js";

/**
 * Optional built-in LLM, used only by `autopilot` (unattended runs without a
 * chat agent). In normal use the chat agent (Claude Code, Cursor, Antigravity,
 * ...) is the brain and this code makes no LLM calls at all.
 *
 * One OpenAI-compatible client covers OpenAI, Gemini, OpenRouter, Ollama,
 * LM Studio, Anthropic's OpenAI-compatible endpoint, etc.
 */

export interface LlmRequest {
  system?: string;
  user: string;
  maxTokens?: number;
  purpose: "triage" | "questions" | "cover";
  runId: string;
}

export interface LlmClient {
  readonly model: string;
  completeJson<S extends z.ZodTypeAny>(req: LlmRequest, schema: S): Promise<z.infer<S>>;
}

export function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start !== -1 && end > start) return JSON.parse(candidate.slice(start, end + 1));
    throw new Error(`LLM did not return JSON: ${candidate.slice(0, 200)}`);
  }
}

export class OpenAiCompatibleClient implements LlmClient {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    readonly model: string,
    private readonly repo?: GreenhouseRepo,
  ) {}

  async completeJson<S extends z.ZodTypeAny>(req: LlmRequest, schema: S): Promise<z.infer<S>> {
    const messages: Array<{ role: string; content: string }> = [];
    if (req.system) messages.push({ role: "system", content: req.system });
    messages.push({ role: "user", content: req.user });

    const res = await fetch(`${this.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: req.maxTokens ?? 4000,
        temperature: 0.2,
        messages,
      }),
    });

    if (!res.ok) {
      throw new Error(`LLM API error ${res.status}: ${(await res.text()).slice(0, 500)}`);
    }

    const json = (await res.json()) as {
      choices: Array<{ message: { content: string } }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    };

    this.repo?.recordLlmUsage({
      run_id: req.runId,
      purpose: req.purpose,
      model: this.model,
      input_tokens: json.usage?.prompt_tokens ?? 0,
      output_tokens: json.usage?.completion_tokens ?? 0,
      cached_tokens: json.usage?.prompt_tokens_details?.cached_tokens ?? 0,
    });

    const text = json.choices[0]?.message?.content ?? "";
    return schema.parse(extractJsonObject(text));
  }
}

export class MockLlmClient implements LlmClient {
  readonly model = "mock";
  constructor(private readonly handler: (req: LlmRequest) => unknown) {}
  async completeJson<S extends z.ZodTypeAny>(req: LlmRequest, schema: S): Promise<z.infer<S>> {
    return schema.parse(this.handler(req));
  }
}

/** Builds the autopilot client from env. Throws with setup help if unconfigured. */
export function createLlmClient(repo?: GreenhouseRepo): LlmClient {
  const baseUrl = process.env.LLM_BASE_URL;
  const model = process.env.LLM_MODEL;
  const apiKey = process.env.LLM_API_KEY ?? "";
  if (!baseUrl || !model) {
    throw new Error(
      "autopilot needs LLM_BASE_URL and LLM_MODEL (and usually LLM_API_KEY) in .env. " +
        "In agent mode (start/next from a chat agent) no LLM settings are needed.",
    );
  }
  return new OpenAiCompatibleClient(baseUrl, apiKey, model, repo);
}
