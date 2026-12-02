/**
 * Board discovery without web search. Greenhouse has no public company directory, but
 * checking a board token is a free, instant API call. For each company name in
 * boards/candidates.txt we try its likely tokens (name, nameindia, nameinc, namehq, ...),
 * keep the first live one, and remember the attempt so it isn't repeated for 30 days.
 * The agent's web search (`find_boards`) is only the fallback after this runs dry.
 */
import fs from "node:fs";
import path from "node:path";
import { GreenhouseRepo } from "../db/queries.js";
import { logger } from "../logger.js";
import { GreenhouseApiClient } from "./greenhouse-api.js";
import { ashbyToken } from "./ashby-api.js";

const RETRY_AFTER_DAYS = 30;

/** Likely board tokens for a company name, most common first. */
export function tokenVariants(name: string): string[] {
  const base = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!base) return [];
  return [...new Set([base, `${base}india`, `${base}inc`, `${base}hq`, `${base}careers`, `${base}jobs`])];
}

/** Likely Ashby board tokens for a company name (1-2 variants per ADDING-AN-ATS.md §3). */
export function ashbyTokenVariants(name: string): string[] {
  const base = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!base) return [];
  return [...new Set([ashbyToken(base), ashbyToken(`${base}india`)])];
}

export function readCandidates(file: string): string[] {
  if (!fs.existsSync(path.resolve(file))) return [];
  return [
    ...new Set(
      fs
        .readFileSync(path.resolve(file), "utf8")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#")),
    ),
  ];
}

function triedRecently(repo: GreenhouseRepo, prefix: string, name: string): boolean {
  const row = repo.db.prepare("SELECT value FROM meta WHERE key = ?").get(`${prefix}:${name}`) as { value: string } | undefined;
  return Boolean(row && Date.now() - Date.parse(row.value) < RETRY_AFTER_DAYS * 86_400_000);
}

/** Candidate names not yet tried on every ATS (or tried more than 30 days ago). */
export function pendingCandidates(repo: GreenhouseRepo, file: string): string[] {
  return readCandidates(file).filter(
    (n) => !triedRecently(repo, "discover", n) || !triedRecently(repo, "discover-ashby", n),
  );
}

export interface DiscoverResult {
  names_checked: number;
  found: Array<{ name: string; token: string; board: string | null }>;
  remaining: number;
}

export async function discoverBoards(
  repo: GreenhouseRepo,
  api: GreenhouseApiClient,
  opts: { file: string; maxNames?: number },
): Promise<DiscoverResult> {
  const pending = pendingCandidates(repo, opts.file);
  const batch = pending.slice(0, opts.maxNames ?? pending.length);
  const mark = repo.db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );
  const found: DiscoverResult["found"] = [];

  for (const [i, name] of batch.entries()) {
    const tryAts = async (prefix: string, variants: string[]) => {
      if (triedRecently(repo, prefix, name)) return;
      for (const token of variants) {
        if (repo.boardExists(token)) {
          // Already known (live or a recorded miss) — nothing to fetch.
          const live = repo.db.prepare("SELECT enabled FROM company_boards WHERE token = ?").get(token) as { enabled: number };
          if (live.enabled) break;
          continue;
        }
        try {
          const meta = await api.fetchBoardMeta(token);
          if (meta.exists) {
            repo.upsertBoard({ token, name: meta.name, enabled: true, source: "discover" });
            found.push({ name, token, board: meta.name });
            break;
          }
        } catch (err) {
          logger.warn({ token, err: String(err) }, "discover: lookup failed");
        }
      }
      mark.run(`${prefix}:${name}`, new Date().toISOString());
    };

    await tryAts("discover", tokenVariants(name));
    await tryAts("discover-ashby", ashbyTokenVariants(name));
    if ((i + 1) % 25 === 0) logger.info({ checked: i + 1, of: batch.length, found: found.length }, "Discovering boards…");
  }
  return { names_checked: batch.length, found, remaining: pending.length - batch.length };
}
