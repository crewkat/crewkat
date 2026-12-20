// Chunk D: Web Push client plumbing.
// Service worker registration + PushManager subscription using the VAPID
// public key from `getVapidPublicKey()`. Everything no-ops gracefully when
// push isn't supported or the server key isn't configured yet (Danny does
// the Firebase console step himself — see FIREBASE_SETUP.md).

import { api } from "./api";

export type PushStatus = "subscribed" | "unavailable" | "denied" | "needs-permission" | "error";

function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const raw = window.atob(base64.replace(/-/g, "+").replace(/_/g, "/") + padding);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function pushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

// Durable per-device push preference (2026-12-19 fix). A push subscription
// lives in ONE browser context (the Chrome app, Samsung Internet, a desktop
// browser) and so does this flag: localStorage is per-origin per-browser,
// which is exactly the scope an OFF tap means — "not on this device". The
// server-side notify prefs gate notification categories per user; they are
// not device-scoped and cannot express this. Before this flag existed, the
// boot/mount auto-ensure re-subscribed any device whose OS permission was
// still granted, silently undoing the user's OFF (found live 2026-12-18/19:
// subscriptions kept resurrecting after repeated OFF taps).
// Absent flag = the user never chose on this device, so the historical
// auto-ensure behavior applies unchanged (first run / new users unaffected).
export const PUSH_DEVICE_PREF_KEY = "crewkat:push-device-pref";
export type PushDevicePref = "on" | "off";

export function getPushDevicePref(): PushDevicePref | null {
  try {
    const raw = window.localStorage.getItem(PUSH_DEVICE_PREF_KEY);
    return raw === "on" || raw === "off" ? raw : null;
  } catch {
    return null;
  }
}

function setPushDevicePref(pref: PushDevicePref): void {
  try {
    window.localStorage.setItem(PUSH_DEVICE_PREF_KEY, pref);
  } catch { /* private mode — best-effort, never throw over a preference */ }
}

// Push hang fix (2026-10-12): every awaited step in the subscribe flow can
// stall forever in some contexts — Notification.requestPermission() inside
// WebView/TWA shells, navigator.serviceWorker.ready when no worker ever
// becomes active (different scope, failed registration), pushManager
// .subscribe(). The onboarding sheet sat on "Enabling…" forever. Every
// promise below is now raced against a timeout so callers ALWAYS settle
// with a PushStatus they can act on.
const PUSH_STEP_TIMEOUT_MS = 8_000;
const PUSH_ENABLE_TIMEOUT_MS = 12_000;

function withPushTimeout<T, F>(promise: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  return new Promise<T | F>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      () => { clearTimeout(timer); resolve(fallback); },
    );
  });
}

/** serviceWorker.ready, but null after a few seconds instead of never. */
async function readyRegistration(): Promise<ServiceWorkerRegistration | null> {
  try {
    return await withPushTimeout(navigator.serviceWorker.ready, PUSH_STEP_TIMEOUT_MS, null);
  } catch {
    return null;
  }
}

/** Fired on window when a freshly deployed service worker takes control. */
export const SW_UPDATE_AVAILABLE_EVENT = "crewkat:sw-update";

/** Registers the app service worker (also powers offline mode). Safe to call repeatedly. */
export async function registerAppServiceWorker(): Promise<boolean> {
  if (!("serviceWorker" in navigator)) return false;
  try {
    await navigator.serviceWorker.register("/app/sw.js", { scope: "/app/" });
    // Build 3: when a new worker (new build id) takes control, tell the app
    // so it can show the "Update available — refresh" toast. This fires once
    // per update; the toast only offers a manual refresh, so no reload loops.
    // (The first install also fires controllerchange via clients.claim() —
    // that is not an update, so it is ignored.)
    let hadController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (hadController) window.dispatchEvent(new CustomEvent(SW_UPDATE_AVAILABLE_EVENT));
      hadController = true;
    });
    return true;
  } catch {
    return false;
  }
}

/** Tell the waiting service worker to activate now (update toast's Refresh button). */
export function activateWaitingServiceWorker(): void {
  try {
    void navigator.serviceWorker
      .getRegistration("/app/")
      .then((reg) => reg?.waiting?.postMessage({ type: "SKIP_WAITING" }));
  } catch {
    /* best-effort */
  }
}

/**
 * Proactively check for a newer service worker whenever the app comes back to
 * the foreground (throttled to ~30 min). The installed Play/TWA app can
 * otherwise sit on a stale build for days: it has no tab-reload habit and the
 * browser only re-checks sw.js on its own schedule. When a newer worker is
 * found, the existing controllerchange -> SW_UPDATE_AVAILABLE_EVENT flow shows
 * the "Update available" toast.
 */
let proactiveSwChecksStarted = false;
let lastProactiveSwCheck = 0;
export function startProactiveSwUpdateChecks(): void {
  if (proactiveSwChecksStarted) return;
  proactiveSwChecksStarted = true;
  const check = () => {
    try {
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - lastProactiveSwCheck < 30 * 60 * 1000) return;
      lastProactiveSwCheck = now;
      void navigator.serviceWorker
        .getRegistration("/app/")
        .then((reg) => reg?.update().catch(() => {}));
    } catch {
      /* best-effort */
    }
  };
  document.addEventListener("visibilitychange", check);
  window.addEventListener("focus", check);
  check();
}

/**
 * Ensures a push subscription exists and is stored server-side.
 * Never prompts: if Notification.permission isn't already "granted" this
 * returns "needs-permission" so the UI can ask from a real user gesture.
 *
 * Durable OFF: automatic callers (app boot, Settings mount) must never
 * resurrect a subscription the user explicitly turned off on this device.
 * When the stored preference is "off" this returns "needs-permission"
 * without touching PushManager. Only the explicit user-gesture path passes
 * { explicit: true } (via requestPushPermissionAndSubscribe), which skips
 * the guard and records "on" once the subscribe succeeds.
 */
export async function ensurePushSubscription(options?: { explicit?: boolean }): Promise<PushStatus> {
  try {
    if (!pushSupported()) return "unavailable";
    if (!options?.explicit && getPushDevicePref() === "off") return "needs-permission";
    const { publicKey } = await api.getVapidPublicKey({});
    if (!publicKey) return "unavailable";
    if (Notification.permission === "denied") return "denied";
    if (Notification.permission !== "granted") return "needs-permission";
    const registration = await readyRegistration();
    if (!registration) return "unavailable";
    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey) as unknown as ArrayBuffer,
      });
    }
    const json = subscription.toJSON();
    if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) return "error";
    await api.savePushSubscription({ endpoint: json.endpoint, p256dh: json.keys.p256dh, auth: json.keys.auth });
    setPushDevicePref("on");
    return "subscribed";
  } catch {
    return "error";
  }
}

/**
 * Call from a user gesture (Settings toggle, onboarding sheet, nudge
 * banner). Prompts for permission, then subscribes. HARD GUARANTEE: this
 * always settles within ~PUSH_ENABLE_TIMEOUT_MS — a wedged permission
 * prompt or push service must never leave a button stuck on "Enabling…".
 */
export async function requestPushPermissionAndSubscribe(): Promise<PushStatus> {
  const attempt = (async (): Promise<PushStatus> => {
    try {
      if (!pushSupported()) return "unavailable";
      const { publicKey } = await api.getVapidPublicKey({});
      if (!publicKey) return "unavailable";
      const permission = await withPushTimeout(Notification.requestPermission(), PUSH_STEP_TIMEOUT_MS, "denied" as NotificationPermission);
      if (permission !== "granted") return "denied";
      // Explicit user gesture: this is the one path allowed to subscribe
      // after a durable OFF on this device.
      return ensurePushSubscription({ explicit: true });
    } catch {
      return "error";
    }
  })();
  return withPushTimeout(attempt, PUSH_ENABLE_TIMEOUT_MS, "error");
}

/**
 * Removes the local subscription and deletes it server-side, and records
 * the durable OFF preference FIRST — before any async step — so a
 * concurrent boot/mount auto-ensure can never win the race and re-subscribe.
 */
export async function disablePushSubscription(): Promise<void> {
  setPushDevicePref("off");
  try {
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) return;
    const registration = await readyRegistration();
    if (!registration) return;
    const subscription = await registration.pushManager.getSubscription();
    if (subscription) {
      try {
        await api.removePushSubscription({ endpoint: subscription.endpoint });
      } catch { /* server cleanup is best-effort */ }
      await subscription.unsubscribe().catch(() => {});
    }
  } catch { /* best-effort */ }
}

/**
 * Read-only push status for display (Settings toggle). Never subscribes,
 * never prompts, never writes — safe to call on mount. A stored OFF
 * preference wins over a live subscription object: the toggle must show
 * what the user chose, not what the browser happens to hold.
 */
export async function getPushStatus(): Promise<PushStatus> {
  try {
    if (!pushSupported()) return "unavailable";
    if (getPushDevicePref() === "off") return "needs-permission";
    if (Notification.permission === "denied") return "denied";
    if (Notification.permission !== "granted") return "needs-permission";
    const registration = await readyRegistration();
    if (!registration) return "unavailable";
    const subscription = await registration.pushManager.getSubscription();
    return subscription ? "subscribed" : "needs-permission";
  } catch {
    return "error";
  }
}

/**
 * Read-only push readiness check. Never prompts and never subscribes — safe
 * to call on any screen to decide whether a nudge UI should appear.
 */
export type PushReadiness = {
  supported: boolean;
  vapidConfigured: boolean;
  permission: "default" | "granted" | "denied";
  subscribed: boolean;
  /** The user explicitly turned push off on this device (durable pref). */
  optedOut: boolean;
};
export async function getPushReadiness(): Promise<PushReadiness> {
  const base: PushReadiness = { supported: false, vapidConfigured: false, permission: "default", subscribed: false, optedOut: false };
  try {
    if (!pushSupported()) return base;
    base.supported = true;
    base.optedOut = getPushDevicePref() === "off";
    base.permission = Notification.permission;
    const { publicKey } = await api.getVapidPublicKey({});
    if (!publicKey) return base;
    base.vapidConfigured = true;
    if (Notification.permission !== "granted") return base;
    const registration = await readyRegistration();
    if (!registration) return base;
    const subscription = await registration.pushManager.getSubscription();
    base.subscribed = Boolean(subscription);
    return base;
  } catch {
    return base;
  }
}
