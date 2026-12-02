/**
 * Parses free-text job locations ("Remote - India", "Bengaluru, Karnataka", "EMEA") into
 * remote/onsite, countries and cities, and checks them against the profile's preferences.
 */
import { Profile } from "../config/schemas.js";

export interface LocationParseResult {
  status: "pass" | "ambiguous" | "reject";
  reason?: string;
  countryCode?: string;
}

const COUNTRY_ALIASES: Record<string, string[]> = {
  IN: ["india", "bengaluru", "bangalore", "pune", "hyderabad", "mumbai", "delhi", "ncr", "chennai", "gurgaon", "gurugram", "noida"],
  DE: ["germany", "berlin", "munich", "münchen", "hamburg", "frankfurt"],
  IE: ["ireland", "dublin", "cork", "galway"],
  NL: ["netherlands", "amsterdam", "rotterdam", "utrecht", "eindhoven"],
  US: ["united states", "usa", "san francisco", "new york", "nyc", "seattle", "austin", "boston", "california", "texas"],
  UK: ["united kingdom", "london", "manchester", "edinburgh"],
  CA: ["canada", "toronto", "vancouver", "montreal"],
  AU: ["australia", "sydney", "melbourne"],
};

const GLOBAL_REMOTE_HINTS = [
  "anywhere",
  "worldwide",
  "global",
  "work from anywhere",
  "remote - global",
  "remote (global)",
  "apac",
];

/** Words that say "how" (not "where") — stripped to see if a place is named. */
const NON_PLACE_WORDS =
  /\b(remote|home[\s-]?based|hybrid|flexible|onsite|on-site|office|first|based|or|and|in|from|with|the|of|location|locations|multiple|various|work)\b/gi;

export function detectCountryCode(text: string): string | undefined {
  const lower = text.toLowerCase();
  for (const [code, terms] of Object.entries(COUNTRY_ALIASES)) {
    for (const term of terms) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`\\b${escaped}\\b`, "i");
      if (re.test(lower)) return code;
    }
  }
  // Abbreviations are matched case-sensitively: "US"/"USA"/"U.S." are the
  // country, but lowercase "us" ("work for us") is a pronoun.
  if (/\bUSA?\b/.test(text) || /\bU\.S\.(?:A\.)?/.test(text)) return "US";
  if (/\bUK\b/.test(text)) return "UK";
  return undefined;
}

export function evaluateLocation(
  locationName: string,
  offices: Array<{ name: string; location?: string | null }>,
  description: string,
  profile: Profile,
): LocationParseResult {
  const combined = [
    locationName,
    ...offices.map((o) => `${o.name} ${o.location ?? ""}`),
  ]
    .join(" ")
    .trim();
  const lower = combined.toLowerCase();

  const allowedCities = new Set<string>();
  const allowedRemoteCountries = new Set<string>();
  const allowedRelocationCountries = new Set<string>();

  for (const pref of profile.preferences.locations) {
    if (pref.type === "onsite_or_hybrid") {
      for (const c of pref.cities) allowedCities.add(c.toLowerCase());
    } else if (pref.type === "remote") {
      for (const c of pref.countries) allowedRemoteCountries.add(c.toLowerCase());
    } else if (pref.type === "relocation") {
      for (const c of pref.countries) allowedRelocationCountries.add(c.toUpperCase());
    }
  }

  // 1. Direct city match (onsite / hybrid / remote in preferred city)
  for (const city of allowedCities) {
    if (lower.includes(city)) {
      return { status: "pass", countryCode: "IN" };
    }
  }

  const isRemote = /\bremote\b|home[\s-]?based|work from anywhere/i.test(lower);
  const detectedCountry = detectCountryCode(combined);

  // 2. Global remote hints
  if (
    isRemote &&
    allowedRemoteCountries.has("any-global") &&
    GLOBAL_REMOTE_HINTS.some((h) => lower.includes(h))
  ) {
    return { status: "pass", countryCode: detectedCountry ?? "GLOBAL" };
  }

  // 3. Country detected in location/offices
  if (detectedCountry) {
    if (
      isRemote &&
      allowedRemoteCountries.has(detectedCountry.toLowerCase())
    ) {
      return { status: "pass", countryCode: detectedCountry };
    }
    if (allowedRelocationCountries.has(detectedCountry)) {
      return { status: "pass", countryCode: detectedCountry };
    }
    // Check if country is India (remote or onsite in another Indian city might still be ok if IN remote)
    if (detectedCountry === "IN" && allowedRemoteCountries.has("in")) {
      return { status: "pass", countryCode: "IN" };
    }
    // Explicit non-preferred country (e.g. US, UK, CA, AU)
    return {
      status: "reject",
      reason: `location_country_not_preferred:${detectedCountry}`,
      countryCode: detectedCountry,
    };
  }

  // 4. No known country. Is any place named at all?
  const residual = lower
    .replace(NON_PLACE_WORDS, " ")
    .replace(/[^a-z\u00c0-\u024f]+/gi, " ")
    .trim();

  if (/\bremote\s*\(?(?:us|united states)\s*only\)?/i.test(description)) {
    return { status: "reject", reason: "location_remote_us_only", countryCode: "US" };
  }

  if (residual === "") {
    // Bare "Remote" / empty: genuinely ambiguous → LLM triage decides.
    return { status: "ambiguous", reason: "remote_no_country_qualifier" };
  }

  // A specific place we don't prefer ("Remote - Mexico", "Aarhus, Denmark",
  // "Home based - Americas") → reject for free instead of spending tokens.
  return {
    status: "reject",
    reason: isRemote ? `remote_region_not_preferred:${residual.slice(0, 30)}` : `location_not_preferred:${residual.slice(0, 30)}`,
  };
}
