import fs from "node:fs";
import path from "node:path";
import { GreenhouseRepo } from "../db/queries.js";
import { GreenhouseApiClient } from "./greenhouse-api.js";
import { ashbyToken } from "./ashby-api.js";
import { logger } from "../logger.js";

/**
 * Extract Greenhouse board tokens from raw text, URLs, or embed snippets.
 */
export function extractBoardTokens(input: string): string[] {
  const tokens = new Set<string>();

  // Match job-boards.greenhouse.io/<token> or boards.greenhouse.io/<token>
  const urlRegex =
    /(?:https?:\/\/)?(?:job-boards|boards)\.greenhouse\.io\/([a-zA-Z0-9_-]+)/g;
  for (const match of input.matchAll(urlRegex)) {
    const token = match[1].toLowerCase();
    if (token !== "embed") {
      tokens.add(token);
    }
  }

  // Match embed/job_board?for=<token>
  const embedRegex = /job_board\?(?:[^"'\s]*&)?for=([a-zA-Z0-9_-]+)/g;
  for (const match of input.matchAll(embedRegex)) {
    tokens.add(match[1].toLowerCase());
  }

  // Match jobs.ashbyhq.com/<site>
  const ashbyRegex = /(?:https?:\/\/)?jobs\.ashbyhq\.com\/([a-zA-Z0-9_-]+)/g;
  for (const match of input.matchAll(ashbyRegex)) {
    tokens.add(ashbyToken(match[1]));
  }

  // Match bare tokens on separate lines (only alphanumeric/underscore/hyphen, or ashby.<site>)
  for (const line of input.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (/^ashby\.[a-zA-Z0-9_-]{2,64}$/i.test(trimmed)) {
      tokens.add(trimmed.toLowerCase());
    } else if (/^[a-zA-Z0-9_-]{2,64}$/.test(trimmed)) {
      tokens.add(trimmed.toLowerCase());
    }
  }

  return [...tokens];
}

export interface HarvestResult {
  checked: number;
  alreadyKnown: number;
  live: number;
  disabled: number;
}

export async function harvestBoards(
  repo: GreenhouseRepo,
  api: GreenhouseApiClient,
  options: {
    tokens?: string[];
    file?: string;
    source?: string;
    revalidate?: boolean;
  },
): Promise<HarvestResult> {
  const discovered = new Set<string>();

  for (const t of options.tokens ?? []) {
    for (const extracted of extractBoardTokens(t)) {
      discovered.add(extracted);
    }
  }

  if (options.file) {
    const abs = path.resolve(options.file);
    const content = fs.readFileSync(abs, "utf8");
    for (const extracted of extractBoardTokens(content)) {
      discovered.add(extracted);
    }
  }

  let checked = 0;
  let alreadyKnown = 0;
  let live = 0;
  let disabled = 0;

  for (const token of discovered) {
    if (!options.revalidate && repo.boardExists(token)) {
      alreadyKnown++;
      continue;
    }
    checked++;
    try {
      const meta = await api.fetchBoardMeta(token);
      if (meta.exists) {
        live++;
        repo.upsertBoard({
          token,
          name: meta.name,
          enabled: true,
          source: options.source ?? "harvest",
        });
      } else {
        disabled++;
        repo.upsertBoard({
          token,
          enabled: false,
          source: options.source ?? "harvest",
        });
      }
    } catch (err) {
      logger.warn({ token, err }, "Failed to validate board token");
    }
  }

  return { checked, alreadyKnown, live, disabled };
}
