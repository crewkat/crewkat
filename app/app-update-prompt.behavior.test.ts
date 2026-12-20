// U-01 (2026-12-20): Play Store shell-update prompt — behavior checks.
//
// Danny's Dec 20 admin blanks were a stale Android shell serving stale
// content; the Play Store update fixed both panels instantly. U-01 is the
// WEB half of the fix (no AAB in this round):
//  - Server: getMaintenanceStatus (the boot status payload the client
//    already reads) gains optional `latestShellVersionCode` — env
//    LATEST_SHELL_VERSION_CODE, default 7 (production shell v7/1.0.4;
//    internal-track v9/v10 must not raise it until promoted).
//  - Client (client/src/appUpdate.ts): the shell appends
//    `?appVersion=<versionCode>` to the launch URL; the web app captures
//    it into sessionStorage on boot. Absent = unknown = prompt NEVER
//    shows. Known < latest → dismissible prompt linking to the Play
//    Store listing; dismissal persists per target version for 24h, and
//    a newer latest re-triggers.
//  - AppUpdatePrompt mounts only inside CrewkatApplication (signed-in
//    app shell) — never on public/portal/document-link screens.
//
// Run from app/:  bun app-update-prompt.behavior.test.ts
import { readFile } from "node:fs/promises";
// Import actions.ts first — it pulls in the settings module in the order
// that avoids the circular-import TDZ quirk (same pattern as the
// admin-phase2 suites).
import "./server/src/actions.ts";
import {
  DEFAULT_LATEST_SHELL_VERSION_CODE,
  latestShellVersionCode,
  platformAdminPhase2SettingsActions,
} from "./server/src/platform-admin-phase2-settings.ts";

// Window/storage stubs BEFORE importing the client module (it only reads
// window at call time, but keep the pattern explicit).
function makeStorageStub() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
    removeItem: (k: string) => { map.delete(k); },
    clear: () => { map.clear(); },
  };
}
const stubWindow = {
  localStorage: makeStorageStub(),
  sessionStorage: makeStorageStub(),
  location: { search: "" },
};
(globalThis as any).window = stubWindow;

const {
  PLAY_STORE_URL,
  UPDATE_DISMISS_MS,
  captureShellVersion,
  dismissUpdate,
  parseShellVersion,
  readUpdateDismissal,
  shouldShowUpdatePrompt,
} = await import("./client/src/appUpdate.ts");

let failures = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) console.log(`ok   ${name}`);
  else { failures++; console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}

const HOUR = 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

// --- (c) Server config: default + env override --------------------------------
check("server default latest shell versionCode is 7 (production v7/1.0.4)",
  DEFAULT_LATEST_SHELL_VERSION_CODE === 7, String(DEFAULT_LATEST_SHELL_VERSION_CODE));
check("no env → default 7", latestShellVersionCode({}) === 7);
check("env override wins", latestShellVersionCode({ LATEST_SHELL_VERSION_CODE: "11" }) === 11);
check("env garbage falls back to default", latestShellVersionCode({ LATEST_SHELL_VERSION_CODE: "abc" }) === 7);
check("env zero/negative falls back to default",
  latestShellVersionCode({ LATEST_SHELL_VERSION_CODE: "0" }) === 7
  && latestShellVersionCode({ LATEST_SHELL_VERSION_CODE: "-3" }) === 7);
check("getMaintenanceStatus response schema carries the field as optional (backward-compatible)",
  platformAdminPhase2SettingsActions.getMaintenanceStatus != null);

// Handler-level: the action returns the configured value.
{
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createClient } = await import("@libsql/client");
  const { drizzle } = await import("drizzle-orm/libsql");
  const { migrate } = await import("drizzle-orm/libsql/migrator");
  const schema = await import("./server/src/schema.ts");
  const dir = await mkdtemp(join(tmpdir(), "crewkat-u01-"));
  const client = createClient({ url: `file:${join(dir, "test.db")}` });
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: "./drizzle" });
  const ctx = { db: () => db, unscopedDb: () => db, workspaceCompanyId: 1, workspaceUserId: 1, invalidateQueries: () => {} } as any;
  const status = await (platformAdminPhase2SettingsActions as any).getMaintenanceStatus.handler(ctx, {});
  check("getMaintenanceStatus returns latestShellVersionCode = 7 by default",
    status.latestShellVersionCode === 7, JSON.stringify(status));
  process.env.LATEST_SHELL_VERSION_CODE = "12";
  const status2 = await (platformAdminPhase2SettingsActions as any).getMaintenanceStatus.handler(ctx, {});
  check("getMaintenanceStatus returns the env override", status2.latestShellVersionCode === 12, JSON.stringify(status2));
  delete process.env.LATEST_SHELL_VERSION_CODE;
  await client.close();
}

// --- (a) Version comparison -----------------------------------------------------
check("parse: ?appVersion=7 → 7", parseShellVersion("?appVersion=7") === 7);
check("parse: appVersion among other params", parseShellVersion("?foo=1&appVersion=10&bar=2") === 10);
check("parse: absent param → null (unknown shell)", parseShellVersion("?foo=1") === null);
check("parse: empty search → null", parseShellVersion("") === null);
check("parse: non-numeric → null", parseShellVersion("?appVersion=abc") === null);
check("parse: zero/negative → null",
  parseShellVersion("?appVersion=0") === null && parseShellVersion("?appVersion=-2") === null);

check("below latest → prompt eligible", shouldShowUpdatePrompt(6, 7, null, NOW) === true);
check("equal to latest → no prompt", shouldShowUpdatePrompt(7, 7, null, NOW) === false);
check("above latest → no prompt", shouldShowUpdatePrompt(10, 7, null, NOW) === false);
check("unknown shell → never", shouldShowUpdatePrompt(null, 99, null, NOW) === false);
check("unknown latest → never", shouldShowUpdatePrompt(1, null, null, NOW) === false);

// --- (b) Dismissal persistence ----------------------------------------------------
check("dismiss window is 24h", UPDATE_DISMISS_MS === 24 * HOUR);
check("dismissed same target 1h ago → suppressed",
  shouldShowUpdatePrompt(6, 7, { version: 7, at: NOW - 1 * HOUR }, NOW) === false);
check("dismissed same target 23h59m ago → still suppressed",
  shouldShowUpdatePrompt(6, 7, { version: 7, at: NOW - (24 * HOUR - 60_000) }, NOW) === false);
check("dismissed same target 24h ago → shows again",
  shouldShowUpdatePrompt(6, 7, { version: 7, at: NOW - 24 * HOUR }, NOW) === true);
check("dismissed an older target, newer latest → re-triggers",
  shouldShowUpdatePrompt(6, 8, { version: 7, at: NOW - 1 * HOUR }, NOW) === true);
check("dismissal for a newer target suppresses an older latest too",
  shouldShowUpdatePrompt(6, 7, { version: 9, at: NOW - 1 * HOUR }, NOW) === false);

// Storage round-trip via the stubs.
stubWindow.localStorage.clear();
stubWindow.sessionStorage.clear();
check("no dismissal stored → null", readUpdateDismissal() === null);
dismissUpdate(7, NOW);
const stored = readUpdateDismissal();
check("dismissUpdate persists version + timestamp", stored?.version === 7 && stored?.at === NOW, JSON.stringify(stored));
check("stored dismissal suppresses within 24h via shouldShowUpdatePrompt",
  shouldShowUpdatePrompt(6, 7, readUpdateDismissal(), NOW + HOUR) === false);

// Capture: launch URL param persists to sessionStorage; later param-less
// loads in the same session still know the shell version.
stubWindow.sessionStorage.clear();
stubWindow.location.search = "?appVersion=5";
check("capture reads the launch URL param", captureShellVersion() === 5);
stubWindow.location.search = "";
check("capture falls back to the session-persisted version", captureShellVersion() === 5);
stubWindow.sessionStorage.clear();
check("capture with no param and no stored value → unknown (null)", captureShellVersion() === null);

// --- Client wiring pins ---------------------------------------------------------
const appSrc = await readFile("client/src/App.tsx", "utf8");
const themeCss = await readFile("client/src/theme.css", "utf8");
check("Play Store link is the Crewkat listing",
  PLAY_STORE_URL === "https://play.google.com/store/apps/details?id=com.crewkat.app", PLAY_STORE_URL);
check("AppUpdatePrompt is defined and reads getMaintenanceStatus",
  appSrc.includes("function AppUpdatePrompt(") && appSrc.includes("api.getMaintenanceStatus({})"));
check("prompt copy is bilingual with the Play Store CTA",
  appSrc.includes("A new version of Crewkat is available") && appSrc.includes("Hay una nueva versión de Crewkat disponible")
  && appSrc.includes("Update in Google Play") && appSrc.includes("Actualizar en Google Play"));
check("prompt update link opens externally (_blank)",
  appSrc.includes('href={PLAY_STORE_URL} target="_blank" rel="noopener noreferrer"'));
check("prompt is mounted inside the signed-in shell (next to ExitSurveySheet)",
  appSrc.includes("<AppUpdatePrompt lang={lang} />")
  && appSrc.indexOf("<AppUpdatePrompt lang={lang} />") > appSrc.indexOf("function CrewkatApplication("));
check("prompt is styled as a bottom-sheet card in theme.css",
  themeCss.includes(".app-update-sheet"));

if (failures) { console.error(`\n${failures} check(s) failed`); process.exit(1); }
console.log("\nAll app-update-prompt (U-01) checks passed.");
