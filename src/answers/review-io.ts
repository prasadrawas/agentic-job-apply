/**
 * Legacy YAML review loop (answers reviewed in files under review_dir). Kept for
 * compatibility; the chat-based `approvals` flow is the main path now.
 */
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { GreenhouseRepo } from "../db/queries.js";

export const PendingReviewItemSchema = z.object({
  kind: z.enum(["alias", "generated"]),
  fingerprint: z.string(),
  question: z.string(),
  board_token: z.string().optional(),
  job_id: z.number().optional(),
  profile_version: z.number().optional(),
  proposed: z.object({
    canonical_key: z.string().optional(),
    option_rule: z.string().nullable().optional(),
    answer: z.string().optional(),
  }),
  seen_in_jobs: z.number().default(1),
  approve: z.boolean().default(false),
});

export type PendingReviewItem = z.infer<typeof PendingReviewItemSchema>;

export function writePendingReviewFile(
  reviewDir: string,
  items: PendingReviewItem[],
  date = new Date().toISOString().slice(0, 10),
): string | null {
  if (items.length === 0) return null;
  fs.mkdirSync(path.resolve(reviewDir), { recursive: true });
  const filePath = path.resolve(reviewDir, `pending-${date}.yaml`);

  let existing: PendingReviewItem[] = [];
  if (fs.existsSync(filePath)) {
    const parsed = YAML.parse(fs.readFileSync(filePath, "utf8"));
    if (Array.isArray(parsed)) {
      existing = z.array(PendingReviewItemSchema).parse(parsed);
    }
  }

  const byKey = new Map<string, PendingReviewItem>();
  for (const item of existing) {
    byKey.set(`${item.kind}:${item.fingerprint}:${item.job_id ?? 0}`, item);
  }
  for (const item of items) {
    const key = `${item.kind}:${item.fingerprint}:${item.job_id ?? 0}`;
    if (!byKey.has(key)) {
      byKey.set(key, item);
    }
  }

  fs.writeFileSync(filePath, YAML.stringify([...byKey.values()]), "utf8");
  return filePath;
}

export function importApprovedReviews(
  reviewDir: string,
  repo: GreenhouseRepo,
): { approvedAliases: number; approvedGenerated: number } {
  const dir = path.resolve(reviewDir);
  if (!fs.existsSync(dir)) return { approvedAliases: 0, approvedGenerated: 0 };

  let approvedAliases = 0;
  let approvedGenerated = 0;

  const files = fs
    .readdirSync(dir)
    .filter((f) => f.startsWith("pending-") && f.endsWith(".yaml"));

  for (const file of files) {
    const fullPath = path.join(dir, file);
    const parsed = YAML.parse(fs.readFileSync(fullPath, "utf8"));
    if (!Array.isArray(parsed)) continue;
    const items = z.array(PendingReviewItemSchema).parse(parsed);

    for (const item of items) {
      if (!item.approve) continue;

      if (item.kind === "alias" && item.proposed.canonical_key) {
        repo.upsertAlias({
          fingerprint: item.fingerprint,
          sample_question: item.question,
          canonical_key: item.proposed.canonical_key,
          option_rule: item.proposed.option_rule ?? null,
          approved: true,
          source: "manual",
        });
        approvedAliases++;
      } else if (item.kind === "generated" && item.proposed.answer) {
        repo.upsertGeneratedAnswer({
          fingerprint: item.fingerprint,
          board_token: item.board_token ?? "",
          job_id: item.job_id ?? 0,
          profile_version: item.profile_version ?? 1,
          answer: item.proposed.answer,
          approved: true,
          source: "manual",
        });
        approvedGenerated++;
      }
    }
  }

  return { approvedAliases, approvedGenerated };
}
