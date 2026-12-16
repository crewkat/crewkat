// Terms of Service versioned acceptance (Danny, Dec 16 2026): the
// updated Terms (v1.1) must be accepted by EXISTING users via a subtle,
// non-blocking in-app notice; new signups accept the current terms at
// signup and never see it. Mirrors the Marketplace terms versioning:
// version + timestamp stored per account on auth_users (migration 0103),
// stamped at creation, recorded by acceptTermsOfService.
//
// Live flow against a scratch DB + static client pins.
// Run from app/:  bun terms-acceptance.behavior.test.ts
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { eq } from "drizzle-orm";
import { Actions } from "./server/src/actions.ts";
import * as schema from "./server/src/schema.ts";
import { TERMS_OF_SERVICE_VERSION } from "./server/src/terms-of-service.ts";

let failures = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) console.log(`  ok - ${name}`);
  else { failures++; console.error(`FAIL - ${name}${detail ? ` :: ${detail}` : ""}`); }
}

const APP = await readFile("client/src/App.tsx", "utf8");
const THEME = await readFile("client/src/theme.css", "utf8");

check("the shipped terms version is 1.1", TERMS_OF_SERVICE_VERSION === "1.1", TERMS_OF_SERVICE_VERSION);

// --- Live flow setup ---------------------------------------------------------
const dir = await mkdtemp(join(tmpdir(), "crewkat-terms-"));
const sqlite = createClient({ url: `file:${join(dir, "app.db")}` });
const db = drizzle(sqlite);
await migrate(db, { migrationsFolder: "./drizzle" });
check("migration chain incl. 0103 applies cleanly", true);

const ctx: any = {
  slug: "tradesign",
  invocationId: "terms-acceptance-test",
  spaceDir: dir,
  db: () => db,
  blobs: { put: async () => {}, getUrl: async (k: string) => `blob://test/${k}`, get: async () => null, delete: async () => {}, head: async () => null },
  executePrivileged: async () => ({ delivery: "fallback" }),
  emit: () => {},
  invalidateQueries: () => {},
  clientIp: "10.3.3.3",
  userAgent: "test",
  ipHash: "",
  isProdCookie: false,
};

// The exact predicate the client's TermsUpdateNotice uses.
const showsNotice = (user: { termsVersion: string | null }) => user.termsVersion !== TERMS_OF_SERVICE_VERSION;

async function signUpVerifyLogin(email: string, name: string) {
  const su = await (Actions.signUp as any).handler(ctx, { name, email, password: "password1234", marketplaceTermsAccepted: true });
  if (!su.verificationCode) throw new Error(`no fallback code for ${email}`);
  await (Actions.verifyEmail as any).handler(ctx, { email, code: su.verificationCode });
  const login = await (Actions.login as any).handler(ctx, { email, password: "password1234" });
  return login as { sessionToken: string; user: { id: number; termsVersion: string | null; termsAcceptedAt: string | null } };
}

// --- New signup: stamped at creation, never sees the notice ------------------
const fresh = await signUpVerifyLogin("newbie@example.com", "New User");
check("new signup: session payload carries the current terms version", fresh.user.termsVersion === TERMS_OF_SERVICE_VERSION, JSON.stringify(fresh.user.termsVersion));
check("new signup: acceptance timestamp present", typeof fresh.user.termsAcceptedAt === "string" && fresh.user.termsAcceptedAt.length > 0);
check("new signup: notice predicate is false (never sees the popup)", !showsNotice(fresh.user));
const freshRow = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.email, "newbie@example.com")))[0];
check("new signup: stored server-side on auth_users", freshRow?.termsVersion === TERMS_OF_SERVICE_VERSION && freshRow?.termsAcceptedAt instanceof Date);

// --- Existing user: NULL version (pre-versioning account) sees the notice ----
const legacy = await signUpVerifyLogin("legacy@example.com", "Legacy User");
await db.update(schema.authUsers).set({ termsVersion: null, termsAcceptedAt: null }).where(eq(schema.authUsers.email, "legacy@example.com"));
const legacyLogin = await (Actions.login as any).handler(ctx, { email: "legacy@example.com", password: "password1234" });
check("existing user: payload termsVersion is null", legacyLogin.user.termsVersion === null);
check("existing user: notice predicate is true (sees the popup)", showsNotice(legacyLogin.user));

// --- Accepting records version + timestamp and the notice stops --------------
const wrong = await (Actions.acceptTermsOfService as any).handler(ctx, { version: "0.9", _sessionToken: legacyLogin.sessionToken }).then(() => null).catch((e: Error) => e);
check("accepting a stale version is rejected", wrong instanceof Error && /out of date/.test(wrong.message), String(wrong));
const stillNull = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.email, "legacy@example.com")))[0];
check("rejected acceptance records nothing", stillNull?.termsVersion === null);

const accepted = await (Actions.acceptTermsOfService as any).handler(ctx, { version: TERMS_OF_SERVICE_VERSION, _sessionToken: legacyLogin.sessionToken });
check("accept returns ok with version + timestamp", accepted?.ok === true && accepted.version === TERMS_OF_SERVICE_VERSION && typeof accepted.acceptedAt === "string");
const legacyRow = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.email, "legacy@example.com")))[0];
check("acceptance is stored server-side (version + timestamp)", legacyRow?.termsVersion === TERMS_OF_SERVICE_VERSION && legacyRow?.termsAcceptedAt instanceof Date);
const session = await (Actions.getAuthSession as any).handler(ctx, { _sessionToken: legacyLogin.sessionToken });
check("after accepting, the session payload is current", session?.user?.termsVersion === TERMS_OF_SERVICE_VERSION);
check("after accepting, the notice stops showing", session?.user ? !showsNotice(session.user) : false);

// --- Client pins ---------------------------------------------------------------
const noticeStart = APP.indexOf("function TermsUpdateNotice");
const notice = APP.slice(noticeStart, APP.indexOf("function CrewkatApplication", noticeStart));
check("client: notice component exists", noticeStart > 0);
check("client: notice shows only when the stored version differs", notice.includes("auth.user.termsVersion === TERMS_OF_SERVICE_VERSION"));
check("client: Accept calls acceptTermsOfService with the current version", notice.includes("api.acceptTermsOfService({ version: TERMS_OF_SERVICE_VERSION })"));
check("client: exactly the two actions — Read the terms + Accept (EN)", notice.includes("Read the terms") && notice.includes(">Accept<") || notice.includes('"Accept"'));
check("client: ES copy present", notice.includes("Leer los términos") && notice.includes("Aceptar") && notice.includes("Nuestros Términos de servicio se actualizaron."));
check("client: no dismiss path — no localStorage, no close button in the notice", !notice.includes("localStorage") && !notice.includes("Dismiss") && !notice.includes("×"));
check("client: notice is rendered in the app shell and Read opens the in-app Terms page", APP.includes('<TermsUpdateNotice lang={lang} onReadTerms={() => setScreen({ name: "legal", document: "terms" })} />'));
check("client: notice styling is a quiet surface strip, not a modal", THEME.includes(".terms-update-notice { display:flex;") && THEME.includes("background:var(--surface)"));

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
