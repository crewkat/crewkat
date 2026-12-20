// R-01 (2026-12-20): admin loading/error-state polish — regression checks.
//
// Danny, live on production (Dec 20 ~12:19–12:33 AM): both admin surfaces
// looked broken during a slow-load window — the crew Admin screen showed a
// header over an EMPTY body, and Platform admin → Analytics sat on
// "Loading analytics…" with no error state and no slow-load escalation.
// Diagnosis closed the same night: the data path was healthy (the panel
// loaded fully minutes later); the defect was purely client rendering:
//  - AdminScreen gated on `if (!data)` → header + an empty loading block
//    for BOTH the pending and the error case (an error looked blank).
//  - PlatformAdminScreen's `if (!teamRole)` early return rendered the
//    "Not available" denied body while adminMyTeamRole was still pending
//    (loading conflated with denied; an error meant denied forever).
//  - PAAnalyticsTab gated on isLoading with a loading message but had NO
//    error state and no slow-load escalation.
//  - AutomaticBackupCard rendered "Loading status…" forever on error
//    (status.data stays undefined when the query fails).
//
// Fix pinned here:
//  - ErrorBoundary.tsx gains TabErrorBoundary (per-tab boundary with a
//    Retry that remounts the tab), QueryLoadError (shared bilingual
//    error / slow-load state with Retry), and useSlowPending
//    (SLOW_QUERY_MS = 15s slow-load threshold).
//  - PlatformAdminScreen: role query pending → visible loading body;
//    role query error → QueryLoadError + Retry; denied only once the
//    query has settled with no role. Tab content is wrapped in a
//    TabErrorBoundary keyed by tab — the tab bar renders BEFORE/outside
//    the boundary, so a throwing tab cannot remove it.
//  - PAAnalyticsTab: any failed query → error state + Retry (checked
//    BEFORE the loading gate); pending past the threshold → slow state.
//  - AdminScreen (crew "Open admin panel"): error → visible error +
//    Retry; slow → slow state; pending → loading block WITH text.
//  - AutomaticBackupCard: getBackupStatus error → error line + Retry;
//    slow pending → "still loading" line + Retry.
//  - Billing sub-sections, user-reports / keyword-rules sections,
//    maintenance + TOTP sections gained error + Retry branches, and the
//    shared PASlowGate covers the top-level isLoading gates of the
//    support / queue / settings / audit / verification / revenue /
//    flags / abuse tabs.
//
// Run from app/:  bun admin-loading-states.behavior.test.ts
import { readFile } from "node:fs/promises";
import { createElement } from "react";
import { QueryLoadError, SLOW_QUERY_MS, TabErrorBoundary } from "./client/src/ErrorBoundary.tsx";

let failures = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) console.log(`ok   ${name}`);
  else { failures++; console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}

const appSrc = await readFile("client/src/App.tsx", "utf8");
const boundarySrc = await readFile("client/src/ErrorBoundary.tsx", "utf8");

function region(src: string, startMarker: string, endMarker: string): string {
  const start = src.indexOf(startMarker);
  const end = src.indexOf(endMarker, start + startMarker.length);
  return start === -1 || end === -1 ? "" : src.slice(start, end);
}

// --- 1. Shared primitives ------------------------------------------------------
check("slow-load threshold is ~15s", SLOW_QUERY_MS === 15_000, String(SLOW_QUERY_MS));
check("ErrorBoundary exports the per-tab boundary + query state + slow hook",
  boundarySrc.includes("export class TabErrorBoundary")
  && boundarySrc.includes("export function QueryLoadError")
  && boundarySrc.includes("export function useSlowPending"));
check("query state copy is bilingual (error + slow + retry)",
  boundarySrc.includes("Couldn't load this section") && boundarySrc.includes("No se pudo cargar esta sección")
  && boundarySrc.includes("Still loading…") && boundarySrc.includes("Sigue cargando…")
  && boundarySrc.includes("Retry") && boundarySrc.includes("Reintentar"));
check("App imports the new primitives",
  appSrc.includes('import { QueryLoadError, ScreenErrorBoundary, TabErrorBoundary, useSlowPending } from "./ErrorBoundary";'));

// --- 2. PlatformAdminScreen: role gate -----------------------------------------
const paScreen = region(appSrc, "function PlatformAdminScreen(", "function PAStatIcon(");
check("platform admin screen region found", paScreen.length > 0);
check("role pending renders a loading body, not the denied body",
  paScreen.includes("t.loadingRole") && paScreen.includes("myRoleQuery.isLoading"));
check("role error renders QueryLoadError with retry (not denied-forever)",
  paScreen.includes("myRoleQuery.isError") && paScreen.includes("onRetry={() => void myRoleQuery.refetch()}"));
check("denied body only renders after the role query settles",
  paScreen.indexOf("myRoleQuery.isLoading") !== -1
  && paScreen.indexOf("myRoleQuery.isLoading") < paScreen.indexOf("<h2>{t.denied}</h2>"));
check("slow role lookup escalates to the slow state",
  paScreen.includes("useSlowPending(!teamRole && myRoleQuery.isLoading)") && paScreen.includes("slow onRetry"));

// --- 3. Tab bar survives a throwing tab -----------------------------------------
check("tab bar renders before/outside the per-tab boundary",
  paScreen.indexOf('<nav className="pa-tabs"') !== -1
  && paScreen.indexOf('<nav className="pa-tabs"') < paScreen.indexOf("<TabErrorBoundary"));
check("tab content is wrapped in a TabErrorBoundary keyed by tab",
  paScreen.includes("<TabErrorBoundary key={tab} lang={lang} resetKey={tab}>")
  && paScreen.includes("</TabErrorBoundary>"));

// --- 4. PAAnalyticsTab: error state beats the loading state ----------------------
const analytics = region(appSrc, "function PAAnalyticsTab(", "function ExitSurveySheet(");
check("analytics tab region found", analytics.length > 0);
check("analytics checks errors before the loading gate",
  analytics.indexOf("if (firstError)") !== -1
  && analytics.indexOf("if (firstError)") < analytics.indexOf("if (overview.isLoading || mkt.isLoading || growth.isLoading)"));
check("analytics error state has a heading, the error message, and Retry",
  analytics.includes("t.loadError") && analytics.includes("actionErrorMessage(firstError.error)")
  && analytics.includes("onClick={refetchAnalytics}") && analytics.includes("t.retry"));
check("analytics pending past the threshold shows the slow state",
  analytics.includes("useSlowPending(overview.isLoading || mkt.isLoading || growth.isLoading)")
  && analytics.includes("<QueryLoadError lang={lang} slow onRetry={refetchAnalytics} />"));
check("analytics refetch covers all six queries",
  analytics.includes("const analyticsQueries = [overview, charts, cancellations, activity, mkt, growth]"));

// --- 5. Crew AdminScreen: never a blank body --------------------------------------
const adminScreen = region(appSrc, "function AdminScreen(", "\nfunction ");
const adminTail = appSrc.slice(appSrc.indexOf("function AdminScreen("));
check("admin screen error renders a visible error state with Retry",
  adminTail.includes("query.isError") && adminTail.includes("labels.loadError")
  && adminTail.includes("onClick={() => void query.refetch()}"));
check("admin screen slow load escalates via useSlowPending",
  adminTail.includes("useSlowPending(query.isLoading)") && adminTail.includes("<QueryLoadError lang={lang} slow"));
check("admin screen pending state carries visible loading text",
  adminTail.includes('role="status">{labels.loading}</p>'));
void adminScreen;

// --- 6. AutomaticBackupCard: error + slow states -----------------------------------
const backupCard = region(appSrc, "function AutomaticBackupCard(", "function ServerRestoreCard(");
check("backup card region found", backupCard.length > 0);
check("backup card shows an error line when getBackupStatus fails (not eternal Loading status…)",
  backupCard.includes("status.isError") && backupCard.includes("Couldn't load backup status.")
  && backupCard.includes("No se pudo cargar el estado de las copias."));
check("backup card offers Retry on error and on slow pending",
  backupCard.includes("onClick={() => void status.refetch()}")
  && backupCard.includes("(status.isError || (statusSlow && !status.data))"));
check("backup card slow state replaces the plain loading line",
  backupCard.includes("useSlowPending(status.isLoading)") && backupCard.includes("Still loading… check your connection, or retry."));

// --- 7. Other PA tabs/sections gained error branches --------------------------------
for (const [label, marker] of [
  ["user reports section", "query.isError ? <div className=\"market-empty\"><h2>{t.loadError}</h2><p>{actionErrorMessage(query.error)}</p><button type=\"button\" className=\"primary-button\" onClick={() => void query.refetch()}>{t.retry}</button></div> : !reports.length"],
  ["failed payments section", "if (query.isError) return <section className=\"pa-bill-section\"><h3>{t.failed}</h3>"],
  ["payments section", "if (query.isError) return <section className=\"pa-bill-section\"><h3>{t.payments}</h3>"],
  ["subscriptions section", "query.isError ? <div className=\"market-empty\"><h2>{t.loadError}</h2>"],
  ["promo section", "(query.data.coupons ?? []).map((c) => ("],
  ["maintenance section", "Could not load maintenance status."],
  ["totp section", "Could not load 2FA status."],
] as const) {
  check(`error state present: ${label}`, appSrc.includes(marker));
}
check("PASlowGate covers the shared top-level isLoading gates",
  (appSrc.match(/<PASlowGate lang=\{lang\} onRetry=\{\(\) => void query\.refetch\(\)\} \/>/g) ?? []).length >= 8,
  String((appSrc.match(/PASlowGate/g) ?? []).length));

// --- 8. Behavior: TabErrorBoundary fallback + recovery ------------------------------
// Walk a React element tree collecting rendered text and button elements.
function collect(node: unknown, texts: string[], buttons: Array<{ props: Record<string, unknown> }>) {
  if (typeof node === "string") { texts.push(node); return; }
  if (typeof node === "number") { texts.push(String(node)); return; }
  if (Array.isArray(node)) { node.forEach((n) => collect(n, texts, buttons)); return; }
  if (node && typeof node === "object") {
    const el = node as { type?: unknown; props?: Record<string, unknown> };
    if (el.type === "button") buttons.push({ props: el.props ?? {} });
    if (el.props) collect(el.props.children, texts, buttons);
  }
}

const child = createElement("div", null, "tab body");
const boundary = new TabErrorBoundary({ lang: "en", resetKey: "analytics", children: child });
check("healthy tab boundary renders its children", (() => {
  const tree = boundary.render() as { props?: Record<string, unknown> };
  const texts: string[] = []; const buttons: Array<{ props: Record<string, unknown> }> = [];
  collect(tree, texts, buttons);
  return texts.some((t) => t.includes("tab body"));
})());
check("tab boundary derives fallback state from a caught error",
  TabErrorBoundary.getDerivedStateFromError().hasError === true);

(boundary as unknown as { state: { hasError: boolean; detail: string | null; attempt: number } }).state = { hasError: true, detail: "Error: boom", attempt: 0 };
const fallbackTree = boundary.render();
const fTexts: string[] = []; const fButtons: Array<{ props: Record<string, unknown> }> = [];
collect(fallbackTree, fTexts, fButtons);
check("throwing tab renders the fallback, not its children",
  fTexts.some((t) => t.includes("Something went wrong")) && !fTexts.some((t) => t.includes("tab body")));
check("tab fallback offers exactly one Retry button", fButtons.length === 1);

// Retry: clears the error and bumps the remount attempt.
(boundary as unknown as { setState: (fn: (s: { hasError: boolean; attempt: number }) => { hasError: boolean; attempt: number }) => void }).setState = (fn) => {
  const st = (boundary as unknown as { state: { hasError: boolean; attempt: number } }).state;
  (boundary as unknown as { state: unknown }).state = { ...st, ...fn(st) };
};
(fButtons[0]!.props.onClick as () => void)();
const afterRetry = (boundary as unknown as { state: { hasError: boolean; attempt: number } }).state;
check("tab Retry clears the error state", afterRetry.hasError === false);
check("tab Retry remounts the tab (attempt bumped)", afterRetry.attempt === 1);

// resetKey: switching tabs clears a stranded fallback.
const stranded = new TabErrorBoundary({ lang: "en", resetKey: "analytics", children: child });
(stranded as unknown as { setState: (s: { hasError: boolean }) => void }).setState = (s) => {
  (stranded as unknown as { state: { hasError: boolean } }).state = { ...(stranded as unknown as { state: object }).state, ...s } as never;
};
(stranded as unknown as { state: { hasError: boolean } }).state = { hasError: true, detail: null, attempt: 0 } as never;
const prevProps = { ...(stranded as unknown as { props: object }).props } as never;
(stranded as unknown as { props: { resetKey: string } }).props = { ...(stranded as unknown as { props: object }).props, resetKey: "users" } as never;
stranded.componentDidUpdate(prevProps);
check("switching tabs (resetKey change) clears a stranded tab fallback",
  (stranded as unknown as { state: { hasError: boolean } }).state.hasError === false);

// --- 9. Behavior: QueryLoadError renders error / slow states -------------------------
function renderQueryState(props: { lang: "en" | "es"; slow?: boolean }) {
  const tree = QueryLoadError({ ...props, onRetry: () => {} });
  const texts: string[] = []; const buttons: Array<{ props: Record<string, unknown> }> = [];
  collect(tree, texts, buttons);
  return { texts, buttons };
}
const errEn = renderQueryState({ lang: "en" });
check("query error state (EN) shows the error heading + Retry, never a loading label",
  errEn.texts.some((t) => t.includes("Couldn't load this section")) && errEn.buttons.length === 1
  && !errEn.texts.some((t) => t.includes("Still loading")));
const slowEn = renderQueryState({ lang: "en", slow: true });
check("query slow state (EN) shows the still-loading heading + Retry",
  slowEn.texts.some((t) => t.includes("Still loading…")) && slowEn.buttons.length === 1);
const errEs = renderQueryState({ lang: "es" });
check("query error state (ES) shows the Spanish heading",
  errEs.texts.some((t) => t.includes("No se pudo cargar esta sección")));

if (failures) { console.error(`\n${failures} check(s) failed`); process.exit(1); }
console.log("\nAll admin loading-state (R-01) checks passed.");
