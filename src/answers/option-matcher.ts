/**
 * Maps a free-form answer ("No", "5", "LinkedIn") onto one of a dropdown's options,
 * tolerating case, punctuation, Yes/No synonyms and numeric ranges.
 */
export interface SelectOption {
  value: string;
  label: string;
}

function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\w\s+.-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const YES_SYNONYMS = new Set([
  "yes",
  "true",
  "y",
  "i do",
  "i am",
  "yes i am",
  "yes i do",
  "authorized",
]);

const NO_SYNONYMS = new Set([
  "no",
  "false",
  "n",
  "i do not",
  "i am not",
  "no i am not",
  "not authorized",
]);

const DECLINE_SYNONYMS = [
  "i don't wish to answer",
  "i do not wish to answer",
  "prefer not to say",
  "prefer not to answer",
  "decline to self identify",
  "decline to answer",
  "choose not to disclose",
  "not applicable",
];

function matchNumericRange(numValue: number, optionLabel: string): boolean {
  const clean = optionLabel.toLowerCase().trim();
  // e.g. "3-5 years", "3 - 5"
  const rangeMatch = clean.match(/(\d+(?:\.\d+)?)\s*[-–to]+\s*(\d+(?:\.\d+)?)/);
  if (rangeMatch) {
    const low = Number(rangeMatch[1]);
    const high = Number(rangeMatch[2]);
    return numValue >= low && numValue <= high;
  }
  // e.g. "5+ years", "5 or more"
  const plusMatch = clean.match(/(\d+(?:\.\d+)?)\s*(?:\+|or more|and above)/);
  if (plusMatch) {
    const min = Number(plusMatch[1]);
    return numValue >= min;
  }
  // e.g. "Less than 2 years", "< 2", "Under 2"
  const lessMatch = clean.match(/(?:less than|under|<)\s*(\d+(?:\.\d+)?)/);
  if (lessMatch) {
    const max = Number(lessMatch[1]);
    return numValue < max;
  }
  // Exact single number inside option label
  const exactNum = clean.match(/^(\d+(?:\.\d+)?)\s*(?:years?)?$/);
  if (exactNum) {
    return Math.round(numValue) === Number(exactNum[1]);
  }
  return false;
}

export function matchOption(
  resolvedValue: string,
  options: SelectOption[],
): SelectOption | null {
  if (options.length === 0) return null;

  const targetRaw = resolvedValue.trim();
  const targetNorm = normalize(targetRaw);

  // 1. Exact match on label or value
  for (const opt of options) {
    if (
      opt.label.trim().toLowerCase() === targetRaw.toLowerCase() ||
      opt.value.trim().toLowerCase() === targetRaw.toLowerCase()
    ) {
      return opt;
    }
  }

  // 2. Normalized match
  for (const opt of options) {
    if (normalize(opt.label) === targetNorm) {
      return opt;
    }
  }

  // 3. Boolean / Yes-No synonyms
  if (YES_SYNONYMS.has(targetNorm)) {
    for (const opt of options) {
      const n = normalize(opt.label);
      if (YES_SYNONYMS.has(n) || n.startsWith("yes ")) return opt;
    }
  }
  if (NO_SYNONYMS.has(targetNorm)) {
    for (const opt of options) {
      const n = normalize(opt.label);
      if (NO_SYNONYMS.has(n) || n.startsWith("no ")) return opt;
    }
  }

  // 4. Decline / EEOC synonyms
  if (DECLINE_SYNONYMS.some((d) => targetNorm.includes(d) || d.includes(targetNorm))) {
    for (const opt of options) {
      const n = normalize(opt.label);
      if (DECLINE_SYNONYMS.some((d) => n.includes(normalize(d)))) {
        return opt;
      }
    }
  }

  // 5. Numeric range matching (e.g. years of experience)
  const num = Number(targetRaw);
  if (!Number.isNaN(num) && targetRaw !== "") {
    for (const opt of options) {
      if (matchNumericRange(num, opt.label)) {
        return opt;
      }
    }
  }

  // 6. Substring fallback if unambiguous (single match)
  const partialMatches = options.filter(
    (opt) =>
      normalize(opt.label).includes(targetNorm) ||
      targetNorm.includes(normalize(opt.label)),
  );
  if (partialMatches.length === 1 && targetNorm.length >= 3) {
    return partialMatches[0];
  }

  return null;
}
