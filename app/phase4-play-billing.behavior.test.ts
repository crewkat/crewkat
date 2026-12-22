// Phase 4 behavior tests: Google Play Billing (TWA, package com.crewkat.app).
//
// Covers: migration 0052 (play_purchase_token/play_order_id columns on
// auth_users + play_billing_purchases table), the privileged verification
// contract's graceful unconfigured behavior (no crash, no grant), and the
// action layer with mocked Google Play Developer API responses:
//   - grant premium on a valid ACTIVE subscription
//   - reject an invalid (unverifiable) subscription
//   - reject an expired subscription
//   - graceful failure when Play Billing is not configured
//   - refreshPlaySubscription downgrade on expiry
//   - getSubscription provider field ("play" vs "stripe" vs "none")
// Play lifetime (0104) coverage: migration columns for the lifetime
// token, the real verifyPlayLifetimePurchase handler against a stubbed
// Play Developer API (purchased / refunded / consumed / pending states +
// server-side acknowledge), and the action layer:
//   - lifetime purchase grants PERMANENT premium (founding_member)
//   - lifetime with no subscription = premium; lifetime beats an expired
//     subscription on refresh; a refunded lifetime ends premium; an
//     unverifiable lifetime is never downgraded on a Google hiccup
//   - subscription verification/refresh behavior unchanged
//
// No real Google credentials or network are used: executePrivileged is stubbed
// and the privileged handlers are invoked directly only for paths that return
// before any network call.
//
// Run from app/:  bun phase4-play-billing.behavior.test.ts
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { eq } from "drizzle-orm";
import { BaseActions } from "./server/src/actions.ts";
// NOTE: there are two contract instances — the real one in privileged.ts
// (used to locate handler entries) and the generated mirror at
// @space/privileged (the one the actions actually pass to executePrivileged).
import { privileged as realPrivileged, privilegedHandlers } from "./server/src/privileged.ts";
// The generated mirror (the instance the actions pass to executePrivileged).
import { privileged } from "./server/.generated/privileged.contract.ts";
import * as schema from "./server/src/schema.ts";

let failures = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) {
    console.log(`ok   ${name}`);
  } else {
    failures++;
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}
async function checkThrows(name: string, fn: () => Promise<unknown>, messagePart = "") {
  try {
    await fn();
    failures++;
    console.error(`FAIL ${name} — expected an error but none was thrown`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (messagePart && !message.includes(messagePart)) {
      failures++;
      console.error(`FAIL ${name} — error message ${JSON.stringify(message)} does not include ${JSON.stringify(messagePart)}`);
    } else {
      console.log(`ok   ${name}`);
    }
  }
}

// --- 1. Migration journal ordering -------------------------------------------
const journal = JSON.parse(await readFile(join("drizzle", "meta", "_journal.json"), "utf8"));
const entries: Array<{ idx: number; when: number; tag: string }> = journal.entries;
let nonDecreasing = true;
for (let i = 1; i < entries.length; i++) {
  if (entries[i]!.when < entries[i - 1]!.when) nonDecreasing = false;
}
check("journal when values are non-decreasing", nonDecreasing);
const last = entries[entries.length - 1]!;
const maxBefore = Math.max(...entries.slice(0, -1).map((e) => e.when));
check("newest migration when is strictly greater than every earlier entry", last.when > maxBefore);
check("newest migration tag is 0110_bid_board_request_fk_repair", last.tag === "0110_bid_board_request_fk_repair", last.tag);

// --- 2. Apply all migrations on a scratch DB ---------------------------------
const dir = await mkdtemp(join(tmpdir(), "crewkat-phase4-"));
const dbPath = join(dir, "app.db");
const sqlite = createClient({ url: `file:${dbPath}` });
const db = drizzle(sqlite);
await migrate(db, { migrationsFolder: "./drizzle" });

const tables = (await sqlite.execute("SELECT name FROM sqlite_master WHERE type='table'").then((r) => (r.rows as Array<{ name: string }>).map((t) => t.name)));
const userCols = (await sqlite.execute("PRAGMA table_info(auth_users)").then((r) => (r.rows as Array<{ name: string }>).map((c) => c.name)));
check("migrations applied: auth_users.play_purchase_token exists", userCols.includes("play_purchase_token"));
check("migrations applied: auth_users.play_order_id exists", userCols.includes("play_order_id"));
check("migrations applied: auth_users.play_lifetime_purchase_token exists (0104)", userCols.includes("play_lifetime_purchase_token"));
check("migrations applied: auth_users.play_lifetime_order_id exists (0104)", userCols.includes("play_lifetime_order_id"));
check("migrations applied: play_billing_purchases table exists", tables.includes("play_billing_purchases"));
const purchaseCols = (await sqlite.execute("PRAGMA table_info(play_billing_purchases)").then((r) => (r.rows as Array<{ name: string }>).map((c) => c.name)));
check("migrations applied: play_billing_purchases has purchase_token", purchaseCols.includes("purchase_token"));
const indexes = (await sqlite.execute("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='play_billing_purchases'").then((r) => (r.rows as Array<{ sql: string | null }>).map((i) => i.sql ?? "")));
check("migrations applied: play_billing_purchases unique purchase-token index", indexes.some((s) => s.toUpperCase().includes("UNIQUE") && s.includes("purchase_token")));

// --- 3. Privileged handlers, unconfigured (no env, no network) --------------
// Make sure no Play credentials leak in from the environment.
const savedEnv = { ...process.env };
delete process.env.PLAY_SERVICE_ACCOUNT_JSON;
delete process.env.PLAY_SERVICE_ACCOUNT_JSON_PATH;
delete process.env.PLAY_PREMIUM_SKU;
delete process.env.PLAY_LIFETIME_SKU;
delete process.env.PLAY_PACKAGE_NAME;

function findHandler(contract: unknown): (args: never) => Promise<unknown> {
  const entry = (privilegedHandlers as unknown as { entries: Array<{ contract: unknown; handler: (args: never) => Promise<unknown> }> }).entries.find((e) => e.contract === contract);
  if (!entry) throw new Error("privileged handler entry not found");
  return entry.handler;
}
const verifyHandler = findHandler(realPrivileged.verifyPlayPurchase);
const statusHandler = findHandler(realPrivileged.getPlayBillingStatus);
const verifyLifetimeHandler = findHandler(realPrivileged.verifyPlayLifetimePurchase);

const status = await statusHandler({} as never) as { configured: boolean; sku: string; lifetimeSku: string; packageName: string };
check("getPlayBillingStatus: unconfigured without env", status.configured === false);
check("getPlayBillingStatus: default SKU", status.sku === "crewkat_premium_monthly", status.sku);
check("getPlayBillingStatus: default lifetime SKU (0104)", status.lifetimeSku === "crewkat_premium_lifetime", status.lifetimeSku);
check("getPlayBillingStatus: default yearly SKU (separate product)", status.yearlySku === "crewkat_premium_yearly", status.yearlySku);
check("getPlayBillingStatus: default package name", status.packageName === "com.crewkat.app", status.packageName);

const unconfigured = await verifyHandler({ purchaseToken: "tok", sku: "crewkat_premium_monthly" } as never) as { configured: boolean; verified: boolean; active: boolean };
check("verifyPlayPurchase: configured=false when no service account", unconfigured.configured === false);
check("verifyPlayPurchase: nothing verified when unconfigured", unconfigured.verified === false && unconfigured.active === false);

const wrongSku = await verifyHandler({ purchaseToken: "tok", sku: "not_our_sku" } as never) as { verified: boolean; error: string | null };
check("verifyPlayPurchase: unknown SKU rejected before any Google call", wrongSku.verified === false && wrongSku.error === "Unknown product.", JSON.stringify(wrongSku));

const unconfiguredLifetime = await verifyLifetimeHandler({ purchaseToken: "tok", sku: "crewkat_premium_lifetime" } as never) as { configured: boolean; verified: boolean; active: boolean };
check("verifyPlayLifetimePurchase: configured=false when no service account", unconfiguredLifetime.configured === false);
check("verifyPlayLifetimePurchase: nothing verified when unconfigured", unconfiguredLifetime.verified === false && unconfiguredLifetime.active === false);

const wrongLifetimeSku = await verifyLifetimeHandler({ purchaseToken: "tok", sku: "crewkat_premium_monthly" } as never) as { verified: boolean; error: string | null };
check("verifyPlayLifetimePurchase: subscription SKU rejected as unknown product", wrongLifetimeSku.verified === false && wrongLifetimeSku.error === "Unknown product.", JSON.stringify(wrongLifetimeSku));

// --- 3b. Real lifetime handler against a stubbed Play Developer API ---------
// A throwaway RSA key stands in for the service account; fetch is stubbed
// at the Google boundary (OAuth token + purchases.products.get/acknowledge).
const { generateKeyPairSync } = await import("node:crypto");
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const fakePrivateKeyPem = (privateKey.export({ type: "pkcs8", format: "pem" }) as unknown as string);
process.env.PLAY_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: "play-test@example.iam.gserviceaccount.com", private_key: fakePrivateKeyPem });

type ProductScenario = { status: number; body?: Record<string, unknown> };
let productScenario: ProductScenario = { status: 200, body: {} };
let productUrls: string[] = [];
let acknowledgeCalls = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: unknown, init?: { method?: string }) => {
  const url = typeof input === "string" ? input : (input as { url: string }).url;
  if (url.startsWith("https://oauth2.googleapis.com/token")) {
    return new Response(JSON.stringify({ access_token: "test-access-token" }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  if (url.includes("/purchases/products/")) {
    productUrls.push(url);
    if (url.endsWith(":acknowledge")) {
      acknowledgeCalls++;
      return new Response("", { status: 200 });
    }
    return new Response(productScenario.body ? JSON.stringify(productScenario.body) : "", { status: productScenario.status, headers: { "Content-Type": "application/json" } });
  }
  throw new Error(`unexpected fetch: ${url}`);
}) as typeof fetch;

type LifetimeVerifyResult = { configured: boolean; verified: boolean; active: boolean; orderId: string | null; error: string | null };
productScenario = { status: 200, body: { purchaseState: 0, consumptionState: 0, acknowledgementState: 0, orderId: "GPA.5555-6666-7777-88888", purchaseTimeMillis: "1797000000000" } };
acknowledgeCalls = 0;
productUrls = [];
const ownedLifetime = await verifyLifetimeHandler({ purchaseToken: "lifetime-token-1", sku: "crewkat_premium_lifetime" } as never) as LifetimeVerifyResult;
check("verifyPlayLifetimePurchase (real): purchased+unconsumed product is verified+active", ownedLifetime.configured === true && ownedLifetime.verified === true && ownedLifetime.active === true, JSON.stringify(ownedLifetime));
check("verifyPlayLifetimePurchase (real): order id passes through", ownedLifetime.orderId === "GPA.5555-6666-7777-88888");
check("verifyPlayLifetimePurchase (real): products.get URL targets the lifetime SKU + package", productUrls.some((u) => u.includes("/applications/com.crewkat.app/purchases/products/crewkat_premium_lifetime/tokens/lifetime-token-1")), productUrls.join(" | "));
check("verifyPlayLifetimePurchase (real): unacknowledged purchase is acknowledged server-side", acknowledgeCalls === 1, `ack calls=${acknowledgeCalls}`);
check("verifyPlayLifetimePurchase (real): purchase is never consumed (no consume call)", !productUrls.some((u) => u.includes(":consume")), productUrls.join(" | "));

productScenario = { status: 200, body: { purchaseState: 0, consumptionState: 0, acknowledgementState: 1, orderId: "GPA.5555-6666-7777-88888" } };
acknowledgeCalls = 0;
const ownedAcked = await verifyLifetimeHandler({ purchaseToken: "lifetime-token-1", sku: "crewkat_premium_lifetime" } as never) as LifetimeVerifyResult;
check("verifyPlayLifetimePurchase (real): already-acknowledged purchase stays active, no re-acknowledge", ownedAcked.active === true && acknowledgeCalls === 0, `ack calls=${acknowledgeCalls}`);

productScenario = { status: 200, body: { purchaseState: 1, consumptionState: 0, acknowledgementState: 1, orderId: "GPA.5555" } };
const refundedLifetime = await verifyLifetimeHandler({ purchaseToken: "lifetime-token-1", sku: "crewkat_premium_lifetime" } as never) as LifetimeVerifyResult;
check("verifyPlayLifetimePurchase (real): canceled/refunded purchase is verified but NOT active", refundedLifetime.verified === true && refundedLifetime.active === false, JSON.stringify(refundedLifetime));

productScenario = { status: 200, body: { purchaseState: 0, consumptionState: 1, acknowledgementState: 1, orderId: "GPA.5555" } };
const consumedLifetime = await verifyLifetimeHandler({ purchaseToken: "lifetime-token-1", sku: "crewkat_premium_lifetime" } as never) as LifetimeVerifyResult;
check("verifyPlayLifetimePurchase (real): consumed purchase is NOT active", consumedLifetime.verified === true && consumedLifetime.active === false, JSON.stringify(consumedLifetime));

productScenario = { status: 200, body: { purchaseState: 2, consumptionState: 0, acknowledgementState: 0, orderId: "GPA.5555" } };
const pendingLifetime = await verifyLifetimeHandler({ purchaseToken: "lifetime-token-1", sku: "crewkat_premium_lifetime" } as never) as LifetimeVerifyResult;
check("verifyPlayLifetimePurchase (real): pending-payment purchase is NOT active", pendingLifetime.verified === true && pendingLifetime.active === false, JSON.stringify(pendingLifetime));

productScenario = { status: 404 };
const missingLifetime = await verifyLifetimeHandler({ purchaseToken: "nope", sku: "crewkat_premium_lifetime" } as never) as LifetimeVerifyResult;
check("verifyPlayLifetimePurchase (real): unknown token -> not verified, 'Purchase not found.'", missingLifetime.verified === false && missingLifetime.active === false && missingLifetime.error === "Purchase not found.", JSON.stringify(missingLifetime));

globalThis.fetch = realFetch;
delete process.env.PLAY_SERVICE_ACCOUNT_JSON;

// --- 4. Action layer with mocked Google responses ----------------------------
type VerifyResult = {
  configured: boolean; verified: boolean; active: boolean;
  orderId: string | null; expiryTimeMillis: string | null; autoRenewing: boolean; error: string | null;
};
let mockedVerify: VerifyResult | null = null;
let lastVerifyArgs: Record<string, unknown> | null = null;
let mockedLifetimeVerify: VerifyResult | null = null;
let privilegedCalls = 0;

const [owner] = await db.insert(schema.authUsers).values({ companyId: 1, name: "Play Owner", email: "owner@phase4.test", passwordHash: "x", passwordSalt: "y", passwordIterations: 1, referralCode: "PHASE400" }).returning({ id: schema.authUsers.id });

const ctx = {
  slug: "tradesign",
  invocationId: "phase4-test",
  spaceDir: dir,
  db: () => db,
  workspaceCompanyId: 1,
  workspaceUserId: owner!.id,
  executePrivileged: async (fn: unknown, _args: Record<string, unknown>) => {
    privilegedCalls++;
    if (fn === privileged.verifyPlayPurchase) {
      if (!mockedVerify) throw new Error("no mocked Google response");
      lastVerifyArgs = _args;
      return mockedVerify;
    }
    if (fn === privileged.verifyPlayLifetimePurchase) {
      if (!mockedLifetimeVerify) throw new Error("no mocked Google lifetime response");
      return mockedLifetimeVerify;
    }
    if (fn === privileged.getPlayBillingStatus) {
      return { configured: true, sku: "crewkat_premium_monthly", yearlySku: "crewkat_premium_yearly", lifetimeSku: "crewkat_premium_lifetime", packageName: "com.crewkat.app" };
    }
    throw new Error("unexpected privileged call");
  },
  emit: () => {},
  invalidateQueries: () => {},
  sessionToken: null,
};

const activeGoogle: VerifyResult = {
  configured: true, verified: true, active: true,
  orderId: "GPA.1234-5678-9012-34567", expiryTimeMillis: String(Date.now() + 30 * 24 * 3600 * 1000),
  autoRenewing: true, error: null,
};
const invalidGoogle: VerifyResult = { configured: true, verified: false, active: false, orderId: null, expiryTimeMillis: null, autoRenewing: false, error: "Purchase not found." };
const expiredGoogle: VerifyResult = { configured: true, verified: true, active: false, orderId: "GPA.9999", expiryTimeMillis: String(Date.now() - 3600 * 1000), autoRenewing: false, error: null };
const unconfiguredGoogle: VerifyResult = { configured: false, verified: false, active: false, orderId: null, expiryTimeMillis: null, autoRenewing: false, error: "Google Play Billing verification is not configured." };

async function getUser() {
  return (await db.select().from(schema.authUsers).where(eq(schema.authUsers.id, owner!.id)).limit(1))[0]!;
}

// 4a. Valid active subscription -> premium granted, metadata linked.
mockedVerify = activeGoogle;
const granted = await BaseActions.verifyPlaySubscription.handler(ctx as never, { purchaseToken: "play-token-1", sku: "crewkat_premium_monthly" } as never);
check("verifyPlaySubscription: valid active purchase grants premium", (granted as { tier: string }).tier === "premium");
const afterGrant = await getUser();
check("verifyPlaySubscription: tier=premium + active status stored", afterGrant.tier === "premium" && afterGrant.subscriptionStatus === "active");
check("verifyPlaySubscription: purchase token + order id linked to account", afterGrant.playPurchaseToken === "play-token-1" && afterGrant.playOrderId === "GPA.1234-5678-9012-34567");
const purchaseRows = await db.select().from(schema.playBillingPurchases).where(eq(schema.playBillingPurchases.purchaseToken, "play-token-1"));
check("verifyPlaySubscription: verified-purchase row persisted", purchaseRows.length === 1 && purchaseRows[0]!.userId === owner!.id);

// Idempotency: verifying the same token again does not duplicate the row.
await BaseActions.verifyPlaySubscription.handler(ctx as never, { purchaseToken: "play-token-1", sku: "crewkat_premium_monthly" } as never);
const purchaseRows2 = await db.select().from(schema.playBillingPurchases).where(eq(schema.playBillingPurchases.purchaseToken, "play-token-1"));
check("verifyPlaySubscription: re-verifying the same token is idempotent", purchaseRows2.length === 1);

// getSubscription reports the Play provider.
const sub = await BaseActions.getSubscription.handler(ctx as never, {} as never) as { tier: string; provider: string };
check("getSubscription: provider=play after Play grant", sub.tier === "premium" && sub.provider === "play", JSON.stringify(sub));

// 4b. Invalid subscription -> rejected, account stays free.
await db.update(schema.authUsers).set({ tier: "free", subscriptionStatus: "none", playPurchaseToken: null, playOrderId: null }).where(eq(schema.authUsers.id, owner!.id));
mockedVerify = invalidGoogle;
await checkThrows("verifyPlaySubscription: invalid purchase throws and grants nothing", () => BaseActions.verifyPlaySubscription.handler(ctx as never, { purchaseToken: "bogus", sku: "crewkat_premium_monthly" } as never), "Purchase not found.");
check("verifyPlaySubscription: account still free after invalid purchase", (await getUser()).tier === "free");

// 4c. Expired subscription -> rejected, account stays free.
mockedVerify = expiredGoogle;
await checkThrows("verifyPlaySubscription: expired purchase throws and grants nothing", () => BaseActions.verifyPlaySubscription.handler(ctx as never, { purchaseToken: "old-token", sku: "crewkat_premium_monthly" } as never), "could not be verified");
check("verifyPlaySubscription: account still free after expired purchase", (await getUser()).tier === "free");

// 4d. Unconfigured server -> graceful error, no grant, no crash.
mockedVerify = unconfiguredGoogle;
await checkThrows("verifyPlaySubscription: unconfigured Play Billing fails gracefully", () => BaseActions.verifyPlaySubscription.handler(ctx as never, { purchaseToken: "play-token-9", sku: "crewkat_premium_monthly" } as never), "not connected yet");
check("verifyPlaySubscription: account still free when unconfigured", (await getUser()).tier === "free");

// 4e. getPlayBillingConfig passes server config through (no secrets).
const config = await BaseActions.getPlayBillingConfig.handler(ctx as never, {} as never) as { configured: boolean; sku: string; yearlySku: string; lifetimeSku: string; packageName: string };
check("getPlayBillingConfig: returns configured/sku/packageName", config.configured === true && config.sku === "crewkat_premium_monthly" && config.packageName === "com.crewkat.app");
check("getPlayBillingConfig: returns the lifetime SKU (0104)", config.lifetimeSku === "crewkat_premium_lifetime", config.lifetimeSku);
check("getPlayBillingConfig: returns the yearly SKU (separate product)", config.yearlySku === "crewkat_premium_yearly", config.yearlySku);

// 4e2. Yearly product: a purchase of the separate yearly SKU grants
// premium the same way, and refresh re-verifies the stored token
// against the YEARLY sku it was recorded under (not the monthly one).
await db.update(schema.authUsers).set({ tier: "free", subscriptionStatus: "none", playPurchaseToken: null, playOrderId: null }).where(eq(schema.authUsers.id, owner!.id));
mockedVerify = activeGoogle;
const grantedYearly = await BaseActions.verifyPlaySubscription.handler(ctx as never, { purchaseToken: "play-token-yearly", sku: "crewkat_premium_yearly" } as never);
check("verifyPlaySubscription: valid yearly purchase grants premium", (grantedYearly as { tier: string }).tier === "premium");
const yearlyRows = await db.select().from(schema.playBillingPurchases).where(eq(schema.playBillingPurchases.purchaseToken, "play-token-yearly"));
check("verifyPlaySubscription: yearly purchase row records the yearly SKU", yearlyRows.length === 1 && yearlyRows[0]!.sku === "crewkat_premium_yearly", JSON.stringify(yearlyRows));
lastVerifyArgs = null;
const refreshedYearly = await BaseActions.refreshPlaySubscription.handler(ctx as never, {} as never) as { tier: string; status: string };
check("refreshPlaySubscription: yearly purchase keeps premium", refreshedYearly.tier === "premium" && refreshedYearly.status === "active");
check("refreshPlaySubscription: yearly token re-verified under the yearly SKU", (lastVerifyArgs as { sku?: string } | null)?.sku === "crewkat_premium_yearly", JSON.stringify(lastVerifyArgs));

// 4f. refreshPlaySubscription: active stored token keeps premium.
await db.update(schema.authUsers).set({ tier: "premium", subscriptionStatus: "active", playPurchaseToken: "play-token-1", playOrderId: "GPA.1234-5678-9012-34567" }).where(eq(schema.authUsers.id, owner!.id));
mockedVerify = activeGoogle;
const refreshed = await BaseActions.refreshPlaySubscription.handler(ctx as never, {} as never) as { tier: string; status: string };
check("refreshPlaySubscription: active stored purchase keeps premium", refreshed.tier === "premium" && refreshed.status === "active");

// 4g. refreshPlaySubscription: expired stored token downgrades to free.
mockedVerify = expiredGoogle;
const downgraded = await BaseActions.refreshPlaySubscription.handler(ctx as never, {} as never) as { tier: string; status: string };
check("refreshPlaySubscription: expired purchase downgrades to free", downgraded.tier === "free" && downgraded.status === "expired");
const afterDowngrade = await getUser();
check("refreshPlaySubscription: tier=free stored, token retained for resubscribe", afterDowngrade.tier === "free" && afterDowngrade.playPurchaseToken === "play-token-1");

// 4h. refreshPlaySubscription with no stored token: no Google call.
privilegedCalls = 0;
await db.update(schema.authUsers).set({ playPurchaseToken: null }).where(eq(schema.authUsers.id, owner!.id));
const noToken = await BaseActions.refreshPlaySubscription.handler(ctx as never, {} as never) as { tier: string };
check("refreshPlaySubscription: no stored token makes no privileged calls", privilegedCalls === 0 && noToken.tier === "free", `calls=${privilegedCalls}`);

// 4i. getSubscription provider variants.
await db.update(schema.authUsers).set({ tier: "premium", subscriptionStatus: "active", stripeSubscriptionId: "sub_stripe_1", playPurchaseToken: null }).where(eq(schema.authUsers.id, owner!.id));
const stripeSub = await BaseActions.getSubscription.handler(ctx as never, {} as never) as { provider: string };
check("getSubscription: provider=stripe for Stripe-billed account", stripeSub.provider === "stripe", stripeSub.provider);
await db.update(schema.authUsers).set({ tier: "free", subscriptionStatus: "none", stripeSubscriptionId: null }).where(eq(schema.authUsers.id, owner!.id));
const freeSub = await BaseActions.getSubscription.handler(ctx as never, {} as never) as { provider: string };
check("getSubscription: provider=none for free account", freeSub.provider === "none", freeSub.provider);

// --- 5. Play lifetime (0104): action layer -----------------------------------
const activeLifetime: VerifyResult = { configured: true, verified: true, active: true, orderId: "GPA.5555-6666-7777-88888", expiryTimeMillis: null, autoRenewing: false, error: null };
const invalidLifetime: VerifyResult = { configured: true, verified: false, active: false, orderId: null, expiryTimeMillis: null, autoRenewing: false, error: "Purchase not found." };
const refundedLifetimeResult: VerifyResult = { configured: true, verified: true, active: false, orderId: "GPA.5555-6666-7777-88888", expiryTimeMillis: null, autoRenewing: false, error: null };
const unconfiguredLifetimeResult: VerifyResult = { configured: false, verified: false, active: false, orderId: null, expiryTimeMillis: null, autoRenewing: false, error: "Google Play Billing verification is not configured." };
const resetOwner = async (values: Record<string, unknown>) => {
  await db.update(schema.authUsers).set({ tier: "free", subscriptionStatus: "none", playPurchaseToken: null, playOrderId: null, playLifetimePurchaseToken: null, playLifetimeOrderId: null, subscriptionCurrentPeriodEnd: null, stripeSubscriptionId: null, ...values }).where(eq(schema.authUsers.id, owner!.id));
};

// 5a. Valid lifetime purchase -> PERMANENT premium (founding_member).
await resetOwner({});
mockedLifetimeVerify = activeLifetime;
const lifetimeGranted = await BaseActions.verifyPlayLifetimePurchase.handler(ctx as never, { purchaseToken: "lifetime-token-1", sku: "crewkat_premium_lifetime" } as never);
check("verifyPlayLifetimePurchase: valid purchase grants premium", (lifetimeGranted as { tier: string }).tier === "premium");
const afterLifetime = await getUser();
check("verifyPlayLifetimePurchase: founding_member status, no period end (permanent)", afterLifetime.tier === "premium" && afterLifetime.subscriptionStatus === "founding_member" && afterLifetime.subscriptionCurrentPeriodEnd === null, JSON.stringify({ status: afterLifetime.subscriptionStatus, end: afterLifetime.subscriptionCurrentPeriodEnd }));
check("verifyPlayLifetimePurchase: lifetime token + order id linked, subscription token untouched", afterLifetime.playLifetimePurchaseToken === "lifetime-token-1" && afterLifetime.playLifetimeOrderId === "GPA.5555-6666-7777-88888" && afterLifetime.playPurchaseToken === null);
const lifetimeRows = await db.select().from(schema.playBillingPurchases).where(eq(schema.playBillingPurchases.purchaseToken, "lifetime-token-1"));
check("verifyPlayLifetimePurchase: verified-purchase row persisted with the lifetime SKU", lifetimeRows.length === 1 && lifetimeRows[0]!.sku === "crewkat_premium_lifetime" && lifetimeRows[0]!.userId === owner!.id);
await BaseActions.verifyPlayLifetimePurchase.handler(ctx as never, { purchaseToken: "lifetime-token-1", sku: "crewkat_premium_lifetime" } as never);
const lifetimeRows2 = await db.select().from(schema.playBillingPurchases).where(eq(schema.playBillingPurchases.purchaseToken, "lifetime-token-1"));
check("verifyPlayLifetimePurchase: re-verifying the same token is idempotent", lifetimeRows2.length === 1);
// Lifetime with NO subscription still reports the Play provider.
const lifetimeSub = await BaseActions.getSubscription.handler(ctx as never, {} as never) as { tier: string; provider: string; status: string };
check("getSubscription: lifetime-only account is premium via play, founding_member status", lifetimeSub.tier === "premium" && lifetimeSub.provider === "play" && lifetimeSub.status === "founding_member", JSON.stringify(lifetimeSub));
// ...and counts toward the shared first-100 founding cap.
const founding = await BaseActions.getFoundingMemberAvailability.handler(ctx as never, {} as never) as { claimed: number; totalSpots: number };
check("founding availability: Play lifetime buyer counts toward the 100 spots", founding.claimed === 1 && founding.totalSpots === 100, JSON.stringify(founding));

// 5b. Invalid lifetime purchase -> rejected, account stays free.
await resetOwner({});
mockedLifetimeVerify = invalidLifetime;
await checkThrows("verifyPlayLifetimePurchase: invalid purchase throws and grants nothing", () => BaseActions.verifyPlayLifetimePurchase.handler(ctx as never, { purchaseToken: "bogus", sku: "crewkat_premium_lifetime" } as never), "Purchase not found.");
check("verifyPlayLifetimePurchase: account still free after invalid purchase", (await getUser()).tier === "free");

// 5c. Refunded lifetime purchase -> rejected at buy time, account stays free.
mockedLifetimeVerify = refundedLifetimeResult;
await checkThrows("verifyPlayLifetimePurchase: refunded purchase throws and grants nothing", () => BaseActions.verifyPlayLifetimePurchase.handler(ctx as never, { purchaseToken: "refunded-token", sku: "crewkat_premium_lifetime" } as never), "could not be verified");
check("verifyPlayLifetimePurchase: account still free after refunded purchase", (await getUser()).tier === "free");

// 5d. Unconfigured server -> graceful error, no grant.
mockedLifetimeVerify = unconfiguredLifetimeResult;
await checkThrows("verifyPlayLifetimePurchase: unconfigured Play Billing fails gracefully", () => BaseActions.verifyPlayLifetimePurchase.handler(ctx as never, { purchaseToken: "lifetime-token-9", sku: "crewkat_premium_lifetime" } as never), "not connected yet");
check("verifyPlayLifetimePurchase: account still free when unconfigured", (await getUser()).tier === "free");

// 5e. Refresh: lifetime-only account, still owned -> premium, permanent.
await resetOwner({ tier: "premium", subscriptionStatus: "founding_member", playLifetimePurchaseToken: "lifetime-token-1", playLifetimeOrderId: "GPA.5555-6666-7777-88888" });
mockedLifetimeVerify = activeLifetime;
const refreshedLifetime = await BaseActions.refreshPlaySubscription.handler(ctx as never, {} as never) as { tier: string; status: string; currentPeriodEnd: string | null };
check("refreshPlaySubscription: active lifetime keeps premium (founding_member, no end)", refreshedLifetime.tier === "premium" && refreshedLifetime.status === "founding_member" && refreshedLifetime.currentPeriodEnd === null, JSON.stringify(refreshedLifetime));

// 5f. Refresh: lifetime beats an EXPIRED subscription (no downgrade).
await resetOwner({ tier: "premium", subscriptionStatus: "active", playPurchaseToken: "play-token-1", playLifetimePurchaseToken: "lifetime-token-1" });
mockedVerify = expiredGoogle;
mockedLifetimeVerify = activeLifetime;
const lifetimeWins = await BaseActions.refreshPlaySubscription.handler(ctx as never, {} as never) as { tier: string; status: string };
check("refreshPlaySubscription: lifetime owner is NOT downgraded by an expired subscription", lifetimeWins.tier === "premium" && lifetimeWins.status === "founding_member", JSON.stringify(lifetimeWins));

// 5g. Refresh: refunded lifetime + active subscription -> falls back to the subscription.
await resetOwner({ tier: "premium", subscriptionStatus: "founding_member", playPurchaseToken: "play-token-1", playLifetimePurchaseToken: "lifetime-token-1" });
mockedLifetimeVerify = refundedLifetimeResult;
mockedVerify = activeGoogle;
const fallback = await BaseActions.refreshPlaySubscription.handler(ctx as never, {} as never) as { tier: string; status: string };
check("refreshPlaySubscription: refunded lifetime falls back to an active subscription", fallback.tier === "premium" && fallback.status === "active", JSON.stringify(fallback));
check("refreshPlaySubscription: refunded lifetime token unlinked, subscription token kept", (await getUser()).playLifetimePurchaseToken === null && (await getUser()).playPurchaseToken === "play-token-1");

// 5h. Refresh: refunded lifetime + NO subscription -> premium ends.
await resetOwner({ tier: "premium", subscriptionStatus: "founding_member", playLifetimePurchaseToken: "lifetime-token-1" });
mockedLifetimeVerify = refundedLifetimeResult;
const refundedRefresh = await BaseActions.refreshPlaySubscription.handler(ctx as never, {} as never) as { tier: string; status: string };
check("refreshPlaySubscription: refunded lifetime with no subscription downgrades to free", refundedRefresh.tier === "free" && refundedRefresh.status === "expired", JSON.stringify(refundedRefresh));
check("refreshPlaySubscription: lifetime token cleared after refund", (await getUser()).playLifetimePurchaseToken === null && (await getUser()).tier === "free");

// 5i. Refresh: lifetime unverifiable (unconfigured) -> entitlement untouched.
await resetOwner({ tier: "premium", subscriptionStatus: "founding_member", playLifetimePurchaseToken: "lifetime-token-1" });
mockedLifetimeVerify = unconfiguredLifetimeResult;
const untouched = await BaseActions.refreshPlaySubscription.handler(ctx as never, {} as never) as { tier: string; status: string };
check("refreshPlaySubscription: unverifiable lifetime is never downgraded on a hiccup", untouched.tier === "premium" && untouched.status === "founding_member", JSON.stringify(untouched));
check("refreshPlaySubscription: lifetime token kept while unverifiable", (await getUser()).playLifetimePurchaseToken === "lifetime-token-1" && (await getUser()).tier === "premium");

// --- 6. Client static pins: lifetime offer on the Upgrade screen -------------
const appSource = await readFile(join("client", "src", "App.tsx"), "utf8");
const playBillingSource = await readFile(join("client", "src", "playBilling.ts"), "utf8");
check("client: Upgrade screen verifies lifetime purchases", appSource.includes("verifyPlayLifetimePurchase"));
check("client: founding-member lifetime offer copy (EN)", appSource.includes("Founding member") && appSource.includes("Premium for life"));
check("client: founding-member lifetime offer copy (ES)", appSource.includes("Miembro fundador") && appSource.includes("Premium de por vida"));
check("client: lifetime restore uses owned purchases (listPurchases)", playBillingSource.includes("listPurchases") && playBillingSource.includes("getOwnedPlayPurchaseToken"));
check("client: Upgrade screen restores an owned lifetime purchase", appSource.includes("getOwnedPlayPurchaseToken"));

process.env = savedEnv;

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nAll Phase 4 Play Billing behavior checks passed.");
