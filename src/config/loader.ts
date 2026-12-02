/**
 * Loads and validates YAML config: settings.yaml (tool settings), personal/profile.yaml
 * (your facts) and personal/answer-bank.yaml. Validation errors name the exact field.
 */
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import {
  AnswerBank,
  AnswerBankSchema,
  Profile,
  ProfileSchema,
  Settings,
  SettingsSchema,
} from "./schemas.js";

export function loadYamlFile<T>(filePath: string): T {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Config file not found: ${abs}`);
  }
  const raw = fs.readFileSync(abs, "utf8");
  return YAML.parse(raw) as T;
}

export function loadProfile(filePath = "personal/profile.yaml"): Profile {
  const parsed = loadYamlFile<unknown>(filePath);
  return ProfileSchema.parse(parsed);
}

export function loadAnswerBank(filePath = "personal/answer-bank.yaml"): AnswerBank {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    return AnswerBankSchema.parse({});
  }
  const parsed = loadYamlFile<unknown>(abs);
  return AnswerBankSchema.parse(parsed ?? {});
}

export function saveAnswerBank(
  bank: AnswerBank,
  filePath = "personal/answer-bank.yaml",
): void {
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, YAML.stringify(bank), "utf8");
}

/** Deep-merges plain objects (override wins); arrays and scalars are replaced. */
function deepMerge(base: unknown, override: unknown): unknown {
  if (
    base && override && typeof base === "object" && typeof override === "object" &&
    !Array.isArray(base) && !Array.isArray(override)
  ) {
    const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
    for (const [k, v] of Object.entries(override as Record<string, unknown>)) out[k] = deepMerge(out[k], v);
    return out;
  }
  return override === undefined ? base : override;
}

/** Your own tuning goes here (git-ignored); settings.yaml itself is locked by integrity.json. */
export const PERSONAL_SETTINGS = "personal/settings.yaml";

export function loadSettings(
  filePath = "settings.yaml",
  // Tests must not depend on anyone's personal tuning.
  overridePath: string | null = process.env.VITEST ? null : PERSONAL_SETTINGS,
): Settings {
  const abs = path.resolve(filePath);
  let base: unknown = fs.existsSync(abs) ? loadYamlFile<unknown>(abs) : {};
  if (overridePath && fs.existsSync(path.resolve(overridePath))) {
    base = deepMerge(base ?? {}, loadYamlFile<unknown>(overridePath) ?? {});
  }
  const parsed = SettingsSchema.parse(base ?? {});

  if (process.env.GREENHOUSE_DB_PATH) {
    parsed.db_path = process.env.GREENHOUSE_DB_PATH;
  }
  if (process.env.CHROME_PROFILE_DIR) {
    parsed.chrome_profile_dir = process.env.CHROME_PROFILE_DIR;
  }
  return parsed;
}
