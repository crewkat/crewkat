// U-01 (2026-12-20): Play Store shell-update prompt (web half).
//
// Root cause of the Dec 20 admin blanks: Danny's installed Android shell
// (TWA) was out of date — a stale shell served stale content, and
// installing the Play Store update fixed both admin panels instantly.
// The shell half (next AAB) appends its own versionCode to the TWA launch
// URL as `?appVersion=<versionCode>`; this module is the web half:
//
//  - On boot, capture `appVersion` from the launch URL and persist it for
//    the session (sessionStorage — the app's session-scoped pattern, cf.
//    impersonation state in api.ts). Absent param = unknown shell = the
//    prompt NEVER shows (every currently-shipped shell is unaffected).
//  - The server publishes the latest PRODUCTION shell versionCode on
//    getMaintenanceStatus (`latestShellVersionCode`, env
//    LATEST_SHELL_VERSION_CODE, default 7 = production v7/1.0.4;
//    internal-track builds must not raise it until they ship to
//    production).
//  - Known shell < latest → show a dismissible prompt linking to the
//    Play Store listing. Dismissal persists in localStorage per target
//    version for 24h; a NEWER latest than the dismissed one re-triggers.

export const PLAY_STORE_URL = "https://play.google.com/store/apps/details?id=com.crewkat.app";
export const SHELL_VERSION_SESSION_KEY = "crewkat-shell-version";
export const UPDATE_DISMISSED_KEY = "crewkat-update-dismissed";
export const UPDATE_DISMISS_MS = 24 * 60 * 60 * 1000;

/** Parse `appVersion` out of a launch-URL query string. Returns a positive
 * integer versionCode, or null when absent/invalid (= unknown shell). */
export function parseShellVersion(search: string): number | null {
  try {
    const raw = new URLSearchParams(search).get("appVersion");
    if (!raw) return null;
    const value = Number(raw);
    return Number.isInteger(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

/** Capture the launch URL's shell version into sessionStorage and return
 * the session's known shell version (the stored one when this load's URL
 * carries no param — e.g. an in-app navigation / PWA launch). */
export function captureShellVersion(): number | null {
  try {
    const fromUrl = parseShellVersion(window.location.search);
    if (fromUrl != null) {
      window.sessionStorage.setItem(SHELL_VERSION_SESSION_KEY, String(fromUrl));
      return fromUrl;
    }
    const stored = Number(window.sessionStorage.getItem(SHELL_VERSION_SESSION_KEY));
    return Number.isInteger(stored) && stored > 0 ? stored : null;
  } catch {
    return null;
  }
}

export type UpdateDismissal = { version: number; at: number };

export function readUpdateDismissal(): UpdateDismissal | null {
  try {
    const raw = window.localStorage.getItem(UPDATE_DISMISSED_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { version?: unknown; at?: unknown };
    if (typeof parsed.version === "number" && typeof parsed.at === "number") {
      return { version: parsed.version, at: parsed.at };
    }
    return null;
  } catch {
    return null;
  }
}

export function dismissUpdate(version: number, at: number = Date.now()): void {
  try {
    window.localStorage.setItem(UPDATE_DISMISSED_KEY, JSON.stringify({ version, at }));
  } catch { /* storage unavailable — the prompt simply reappears next load */ }
}

/** Pure eligibility check:
 *  - unknown shell (null) → never;
 *  - unknown latest (null) → never;
 *  - shell >= latest → never;
 *  - shell < latest → yes, UNLESS this exact target version was dismissed
 *    within the last 24h. A dismissal for an older target does not
 *    suppress a newer latest. */
export function shouldShowUpdatePrompt(
  shellVersion: number | null,
  latestVersion: number | null,
  dismissal: UpdateDismissal | null,
  now: number = Date.now(),
): boolean {
  if (shellVersion == null || latestVersion == null) return false;
  if (shellVersion >= latestVersion) return false;
  if (dismissal && dismissal.version >= latestVersion && now - dismissal.at < UPDATE_DISMISS_MS) return false;
  return true;
}
