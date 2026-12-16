// Marketplace Terms re-acceptance (Danny, Dec 16 2026): when the
// Marketplace Terms version bumps (1.0 → 1.1), existing users used to
// hit a full-screen blocking gate ("Not very subtle" — Danny). The
// re-acceptance is now a subtle, non-blocking in-shell notice with the
// same pattern as the Terms of Service update notice: Read the terms
// or Accept; it persists across sessions until accepted, and Accept
// records version + timestamp server-side via acceptMarketplaceTerms —
// the exact record the old gate wrote. Nothing server-side enforces
// acceptance; the block was purely the client gate, now removed.
//
// Live flow against a scratch DB + static client pins.
// Run from app/:  bun marketplace-terms-notice.behavior.test.ts
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { eq } from "drizzle-orm";
import { Actions } from "./server/src/actions.ts";
import * as schema from "./server/src/schema.ts";
import { MARKETPLACE_TERMS_VERSION } from "./server/src/marketplace-terms.ts";

let failures = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) console.log(`  ok - ${name}`);
  else { failures++; console.error(`FAIL - ${name}${detail ? ` :: ${detail}` : ""}`); }
}

const APP = await readFile("client/src/App.tsx", "utf8");

check("the shipped marketplace terms version is 1.1", MARKETPLACE_TERMS_VERSION === "1.1", MARKETPLACE_TERMS_VERSION);

// --- Live flow setup ---------------------------------------------------------
const dir = await mkdtemp(join(tmpdir(), "crewkat-mkt-notice-"));
const sqlite = createClient({ url: `file:${join(dir, "app.db")}` });
const db = drizzle(sqlite);
await migrate(db, { migrationsFolder: "./drizzle" });
check("migration chain applies cleanly", true);

const ctx: any = {
  slug: "tradesign",
  invocationId: "marketplace-terms-notice-test",
  spaceDir: dir,
  db: () => db,
  blobs: { put: async () => {}, getUrl: async (k: string) => `blob://test/${k}`, get: async () => null, delete: async () => {}, head: async () => null },
  executePrivileged: async () => ({ delivery: "fallback" }),
  emit: () => {},
  invalidateQueries: () => {},
  clientIp: "10.4.4.4",
  userAgent: "test",
  ipHash: "",
  isProdCookie: false,
};

// The exact predicate the client's MarketplaceTermsUpdateNotice uses.
const showsNotice = (user: { marketplaceTermsAcceptedAt: string | null; marketplaceTermsVersion: string | null }) =>
  !user.marketplaceTermsAcceptedAt || user.marketplaceTermsVersion !== MARKETPLACE_TERMS_VERSION;

async function signUpVerifyLogin(email: string, name: string) {
  const su = await (Actions.signUp as any).handler(ctx, { name, email, password: "password1234", marketplaceTermsAccepted: true });
  if (!su.verificationCode) throw new Error(`no fallback code for ${email}`);
  await (Actions.verifyEmail as any).handler(ctx, { email, code: su.verificationCode });
  const login = await (Actions.login as any).handler(ctx, { email, password: "password1234" });
  return login as { sessionToken: string; user: { id: number; marketplaceTermsAcceptedAt: string | null; marketplaceTermsVersion: string | null } };
}

// --- New signup: stamped at creation, never sees the notice ------------------
const fresh = await signUpVerifyLogin("fresh@example.com", "Fresh User");
check("new signup: payload carries the current marketplace version", fresh.user.marketplaceTermsVersion === MARKETPLACE_TERMS_VERSION, JSON.stringify(fresh.user.marketplaceTermsVersion));
check("new signup: acceptance timestamp present", typeof fresh.user.marketplaceTermsAcceptedAt === "string" && fresh.user.marketplaceTermsAcceptedAt.length > 0);
check("new signup: notice predicate is false (never sees the popup)", !showsNotice(fresh.user));

// --- Existing user on the old version sees the notice -------------------------
const legacy = await signUpVerifyLogin("oldtimer@example.com", "Old Timer");
await db.update(schema.authUsers).set({ marketplaceTermsAcceptedAt: new Date("2026-09-28T00:00:00Z"), marketplaceTermsVersion: "1.0" }).where(eq(schema.authUsers.email, "oldtimer@example.com"));
const legacyLogin = await (Actions.login as any).handler(ctx, { email: "oldtimer@example.com", password: "password1234" });
check("existing user: payload still on version 1.0", legacyLogin.user.marketplaceTermsVersion === "1.0");
check("existing user: notice predicate is true (sees the popup)", showsNotice(legacyLogin.user));

// --- Accepting records version + timestamp and the notice stops --------------
const wrong = await (Actions.acceptMarketplaceTerms as any).handler(ctx, { version: "1.0", _sessionToken: legacyLogin.sessionToken }).then(() => null).catch((e: Error) => e);
check("accepting a stale version is rejected", wrong instanceof Error && /out of date/.test(wrong.message), String(wrong));
const stillOld = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.email, "oldtimer@example.com")))[0];
check("rejected acceptance records nothing", stillOld?.marketplaceTermsVersion === "1.0");

const accepted = await (Actions.acceptMarketplaceTerms as any).handler(ctx, { version: MARKETPLACE_TERMS_VERSION, _sessionToken: legacyLogin.sessionToken });
check("accept returns ok with version + timestamp", accepted?.ok === true && accepted.version === MARKETPLACE_TERMS_VERSION && typeof accepted.acceptedAt === "string");
const legacyRow = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.email, "oldtimer@example.com")))[0];
check("acceptance is stored server-side (version + timestamp)", legacyRow?.marketplaceTermsVersion === MARKETPLACE_TERMS_VERSION && legacyRow?.marketplaceTermsAcceptedAt instanceof Date && legacyRow.marketplaceTermsAcceptedAt.getTime() > new Date("2026-09-28T00:00:00Z").getTime());
const session = await (Actions.getAuthSession as any).handler(ctx, { _sessionToken: legacyLogin.sessionToken });
check("after accepting, the session payload is current", session?.user?.marketplaceTermsVersion === MARKETPLACE_TERMS_VERSION);
check("after accepting, the notice stops showing", session?.user ? !showsNotice(session.user) : false);

// --- Client pins ---------------------------------------------------------------
check("client: the blocking gate component is gone", !APP.includes("MarketplaceTermsGate"));
check("client: the old gate copy is gone", !APP.includes("We've added terms for the Crewkat Marketplace") && !APP.includes("I agree to the Marketplace Terms of Use"));
const noticeStart = APP.indexOf("function MarketplaceTermsUpdateNotice");
const notice = APP.slice(noticeStart, APP.indexOf("function CrewkatApplication", noticeStart));
check("client: notice component exists", noticeStart > 0);
check("client: notice shows when acceptance is missing or the version differs", notice.includes("!auth.user.marketplaceTermsAcceptedAt || auth.user.marketplaceTermsVersion !== MARKETPLACE_TERMS_VERSION"));
check("client: Accept calls acceptMarketplaceTerms with the current version", notice.includes("api.acceptMarketplaceTerms({ version: MARKETPLACE_TERMS_VERSION })"));
check("client: Accept updates the session user via the context setter", notice.includes("auth.setMarketplaceTermsAccepted(result.acceptedAt, result.version)"));
check("client: exactly the two actions — Read the terms + Accept (EN)", notice.includes("Read the terms") && notice.includes('"Accept"'));
check("client: copy says the terms were UPDATED (EN + ES)", notice.includes("Our Marketplace Terms have been updated.") && notice.includes("Nuestros Términos del Marketplace se actualizaron."));
check("client: ES actions present", notice.includes("Leer los términos") && notice.includes("Aceptar"));
check("client: no dismiss path — no localStorage, no close button in the notice", !notice.includes("localStorage") && !notice.includes("Dismiss") && !notice.includes("×"));
check("client: notice reuses the quiet terms-update strip styling", notice.includes('className="terms-update-notice"'));
check("client: notice is rendered inside the app shell and Read opens the in-app Marketplace Terms page",
  APP.includes('<MarketplaceTermsUpdateNotice lang={lang} onReadTerms={() => setScreen({ name: "legal", document: "marketplace" })} />')
  && APP.indexOf("MarketplaceTermsUpdateNotice lang={lang}") > APP.indexOf("function CrewkatApplication"));

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
