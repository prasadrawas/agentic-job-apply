/**
 * Question identity. Two questions are "the same" when their normalized label (company
 * name replaced by {company}, punctuation removed), field type and option labels match.
 * Saved answers are keyed by this fingerprint and reused across companies.
 */
import crypto from "node:crypto";

export function normalizeQuestionLabel(
  label: string,
  companyName?: string | null,
): string {
  let text = label.toLowerCase();
  if (companyName && companyName.trim().length > 1) {
    const escaped = companyName
      .trim()
      .toLowerCase()
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(`\\b${escaped}\\b`, "gi"), "{company}");
  }
  return text
    .replace(/[^\w\s{}]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function computeQuestionFingerprint(params: {
  label: string;
  type: string;
  options: Array<{ label: string }>;
  companyName?: string | null;
}): string {
  const normLabel = normalizeQuestionLabel(params.label, params.companyName);
  const sortedOptions = params.options
    .map((o) => o.label.toLowerCase().trim())
    .sort()
    .join("|");
  const raw = `${normLabel}::${params.type.toLowerCase()}::${sortedOptions}`;
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
}
