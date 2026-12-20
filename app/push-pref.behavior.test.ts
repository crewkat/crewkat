// Push device-preference behavior tests (2026-12-19).
//
// Covers the durable per-device push OFF fix at the wiring level (the same
// source-check style chunk-d uses for push plumbing):
// - push.ts persists an explicit on/off preference in localStorage.
// - The automatic ensure path (boot + Settings mount callers) refuses to
//   subscribe when the preference is "off" — the guard runs BEFORE any
//   PushManager.subscribe call.
// - Only the explicit user-gesture path (requestPushPermissionAndSubscribe)
//   may subscribe after an OFF, via { explicit: true }.
// - disablePushSubscription records "off" before unsubscribing.
// - getPushStatus is read-only (no subscribe call) so the Settings toggle
//   can mount without side effects, and PushToggle uses it instead of the
//   mutating ensure.
// - The boot effect still calls the (now guarded) ensure, so devices that
//   never opted out keep their subscription current exactly as before.
//
// Run from app/:  bun push-pref.behavior.test.ts
import { readFile } from "node:fs/promises";

let failures = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) {
    console.log(`ok   ${name}`);
  } else {
    failures++;
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const pushSrc = await readFile("client/src/push.ts", "utf8");
const appSrc = await readFile("client/src/App.tsx", "utf8");
const nudgeSrc = await readFile("client/src/push-nudge.ts", "utf8");

// --- 1. Preference storage -----------------------------------------------------
check("preference key is namespaced", pushSrc.includes('"crewkat:push-device-pref"'));
check("preference is read via getPushDevicePref", pushSrc.includes("export function getPushDevicePref"));
check("preference reads localStorage", pushSrc.includes("window.localStorage.getItem(PUSH_DEVICE_PREF_KEY)"));

// --- 2. The auto-ensure guard --------------------------------------------------
const ensureStart = pushSrc.indexOf("export async function ensurePushSubscription");
const ensureBody = pushSrc.slice(ensureStart, pushSrc.indexOf("export async function requestPushPermissionAndSubscribe"));
check("ensure accepts an explicit option", ensureBody.includes("options?: { explicit?: boolean }"));
check("ensure checks the durable OFF preference", ensureBody.includes('getPushDevicePref() === "off"'));
check(
  "OFF guard runs before any subscribe attempt",
  ensureBody.indexOf('getPushDevicePref() === "off"') > -1 &&
    ensureBody.indexOf('getPushDevicePref() === "off"') < ensureBody.indexOf("pushManager.subscribe"),
);
check("successful ensure records the ON preference", ensureBody.includes('setPushDevicePref("on")'));

// --- 3. Explicit gesture path ----------------------------------------------------
const requestStart = pushSrc.indexOf("export async function requestPushPermissionAndSubscribe");
const requestBody = pushSrc.slice(requestStart, pushSrc.indexOf("export async function disablePushSubscription"));
check("gesture path subscribes via the explicit ensure", requestBody.includes("ensurePushSubscription({ explicit: true })"));

// --- 4. Disable records OFF first -------------------------------------------------
const disableStart = pushSrc.indexOf("export async function disablePushSubscription");
const disableBody = pushSrc.slice(disableStart, pushSrc.indexOf("export async function getPushStatus"));
check("disable records the OFF preference", disableBody.includes('setPushDevicePref("off")'));
check(
  "OFF is recorded before the server-row delete and local unsubscribe",
  disableBody.indexOf('setPushDevicePref("off")') > -1 &&
    disableBody.indexOf('setPushDevicePref("off")') < disableBody.indexOf("removePushSubscription") &&
    disableBody.indexOf('setPushDevicePref("off")') < disableBody.indexOf("subscription.unsubscribe()"),
);

// --- 5. Read-only status probe ------------------------------------------------------
const statusStart = pushSrc.indexOf("export async function getPushStatus");
const statusBody = pushSrc.slice(statusStart, pushSrc.indexOf("export async function getPushReadiness"));
check("getPushStatus exists", statusStart > -1);
check("getPushStatus honors the OFF preference", statusBody.includes('getPushDevicePref() === "off"'));
check("getPushStatus never subscribes", !statusBody.includes("pushManager.subscribe") && !statusBody.includes("savePushSubscription"));

// --- 6. App wiring ---------------------------------------------------------------------
check("boot effect still calls the guarded ensure", appSrc.includes("if (user) void ensurePushSubscription();"));
const toggleStart = appSrc.indexOf("function PushToggle");
const toggleBody = appSrc.slice(toggleStart, appSrc.indexOf("const PUSH_PROMPT_SEEN_KEY"));
check("PushToggle mounts with the read-only status probe", toggleBody.includes("getPushStatus()"));
check("PushToggle mount no longer calls the mutating ensure", !toggleBody.includes("ensurePushSubscription()"));
check("PushToggle OFF still disables the subscription", toggleBody.includes("disablePushSubscription()"));
check("PushToggle ON still uses the explicit gesture path", toggleBody.includes("requestPushPermissionAndSubscribe()"));

// --- 7. Nudge respects the preference -----------------------------------------------------
check("readiness reports optedOut", pushSrc.includes("optedOut") && pushSrc.includes('base.optedOut = getPushDevicePref() === "off"'));
check("banner logic hides for opted-out devices", nudgeSrc.includes("if (signal.optedOut) return false;"));

if (failures > 0) {
  console.error(`\n${failures} check(s) FAILED`);
  process.exit(1);
}
console.log("\nAll push-pref behavior checks passed.");
