/**
 * Job platforms a run can target. "apply N relevant jobs" asks the user which one (or All), and each
 * platform then runs on its own: its own run (session), work folder, run status, browser profile and
 * daily cap, so several platforms can apply in parallel. Adding a platform = one entry here (plus its
 * job source and filler, see docs/ADDING-AN-ATS.md).
 */
import path from "node:path";
import type { Settings } from "./config/schemas.js";

export const PLATFORM_IDS = ["greenhouse", "ashby", "naukri"] as const;
export type PlatformId = (typeof PLATFORM_IDS)[number];

export interface Platform {
  id: PlatformId;
  label: string;
  /** Board-token prefix of its jobs; Greenhouse tokens have none (and never contain a dot). */
  prefix: string | null;
  /** Needs the user's own logged-in browser profile (settings.chrome_profile_dir). */
  loggedIn: boolean;
}

export const PLATFORMS: Record<PlatformId, Platform> = {
  greenhouse: { id: "greenhouse", label: "Greenhouse", prefix: null, loggedIn: false },
  ashby: { id: "ashby", label: "Ashby", prefix: "ashby.", loggedIn: false },
  naukri: { id: "naukri", label: "Naukri", prefix: "naukri.", loggedIn: true },
};

export function isPlatformId(v: unknown): v is PlatformId {
  return typeof v === "string" && (PLATFORM_IDS as readonly string[]).includes(v);
}

/** The platform a board token belongs to. */
export function platformOf(boardToken: string): PlatformId {
  for (const p of Object.values(PLATFORMS)) if (p.prefix && boardToken.startsWith(p.prefix)) return p.id;
  return "greenhouse";
}

/**
 * SQL condition "this board-token column belongs to the platform". Built only from the fixed registry
 * (never from user input), so it is safe to inline.
 */
export function platformSql(column: string, id: PlatformId): string {
  const p = PLATFORMS[id];
  if (p.prefix) return `${column} LIKE '${p.prefix}%'`;
  const others = Object.values(PLATFORMS).filter((o) => o.prefix);
  return `(${others.map((o) => `${column} NOT LIKE '${o.prefix}%'`).join(" AND ")})`;
}

/**
 * Settings for one platform's run: its own work folder (run status, hand-off files, codes), its own
 * browser profile (two browsers can't share one), and its own daily cap.
 */
export function platformSettings(settings: Settings, id: PlatformId): Settings {
  const cap = settings.platforms[id].daily_cap;
  return {
    ...settings,
    work_dir: path.join(settings.work_dir, id),
    chrome_profile_dir: PLATFORMS[id].loggedIn ? settings.chrome_profile_dir : `${settings.chrome_profile_dir}-${id}`,
    apply: { ...settings.apply, daily_cap: cap },
    naukri: id === "naukri" ? { ...settings.naukri, daily_cap: Math.min(settings.naukri.daily_cap, cap) } : settings.naukri,
  };
}
