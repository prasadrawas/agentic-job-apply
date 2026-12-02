/**
 * Fetches jobs for every enabled board (skipping boards refreshed within
 * ingest_stale_hours), stores new/changed jobs and marks removed ones closed.
 */
import crypto from "node:crypto";
import { GreenhouseRepo } from "../db/queries.js";
import { GreenhouseApiClient } from "./greenhouse-api.js";
import { isAshbyToken } from "./ashby-api.js";
import { isNaukriToken } from "./naukri.js";
import { logger } from "../logger.js";

export function decodeHtmlEntities(html: string): string {
  return html
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

export function stripHtml(html: string): string {
  return decodeHtmlEntities(html)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export interface IngestResult {
  boardsChecked: number;
  jobsFetched: number;
  jobsChanged: number;
}

export async function ingestBoards(
  repo: GreenhouseRepo,
  api: GreenhouseApiClient,
  options: { boardToken?: string; staleHours?: number } = {},
): Promise<IngestResult> {
  const boards = (
    options.boardToken
      ? repo.getEnabledBoards().filter((b) => b.token === options.boardToken)
      : options.staleHours !== undefined
        ? repo.getBoardsNeedingIngest(options.staleHours)
        : repo.getEnabledBoards()
  ).filter((b) => !isNaukriToken(b.token)); // filled by `naukri sync` (logged-in browser), not HTTP

  let jobsFetched = 0;
  let jobsChanged = 0;

  let i = 0;
  for (const board of boards) {
    i++;
    if (i % 50 === 0) logger.info(`Ingest progress: ${i}/${boards.length} boards`);
    try {
      const jobs = await api.fetchBoardJobs(board.token);
      jobsFetched += jobs.length;

      for (const job of jobs) {
        const plainContent = stripHtml(job.content);
        const contentHash = crypto
          .createHash("sha256")
          .update(`${job.title}\n${job.location.name}\n${plainContent}`)
          .digest("hex")
          .slice(0, 16);

        const { changed } = repo.upsertJob({
          board_token: board.token,
          job_id: job.id,
          title: job.title,
          location: job.location.name,
          content: plainContent,
          content_hash: contentHash,
          offices_json: JSON.stringify(job.offices),
          updated_at: job.updated_at,
          apply_url:
            isAshbyToken(board.token) && job.absolute_url
              ? job.absolute_url
              : GreenhouseApiClient.buildApplyUrl(board.token, job.id),
        });

        if (changed) jobsChanged++;
      }

      repo.markClosedJobs(
        board.token,
        jobs.map((j) => j.id),
      );
      repo.markBoardChecked(board.token, jobs.length, true);
    } catch (err) {
      logger.warn({ token: board.token, err }, "Failed to ingest board");
    }
  }

  return {
    boardsChecked: boards.length,
    jobsFetched,
    jobsChanged,
  };
}
