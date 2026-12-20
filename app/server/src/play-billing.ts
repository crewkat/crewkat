// Phase 4: Google Play Billing for Crewkat Premium (TWA, package com.crewkat.app).
//
// Policy separation (Google Play policy): the Play-installed app sells Premium
// exclusively through Google Play Billing — Digital Goods API + Payment Request
// on the client, purchases.subscriptionsv2.get verification here. The regular
// web keeps Stripe. The two paths never link to each other: no Stripe URLs are
// ever surfaced inside the Play flow, and no Play Billing UI is surfaced on
// the web.
//
// Linking: verification runs in the signed-in user's session, so a Play
// purchase is granted to the Crewkat account that bought it — the same tier
// plumbing as Stripe premium (auth_users.tier = "premium"), which unlocks the
// exact same Pro tools.
import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { eq, and, sql } from "drizzle-orm";
import * as schema from "./schema";
import { privileged } from "@space/privileged";
import { platformDb, workspaceIdentity } from "./actions";

type Db = ReturnType<Ctx["db"]>;

// A purchase token belongs to ONE Crewkat account (2026-12-19 audit):
// without this, the same token could grant premium to unlimited
// accounts (shared/leaked token, or one buyer minting premium alts).
async function assertPlayTokenOwnedBy(ctx: Ctx, db: Db, userId: number, purchaseToken: string) {
  const recorded = (await db.select({ userId: schema.playBillingPurchases.userId }).from(schema.playBillingPurchases).where(eq(schema.playBillingPurchases.purchaseToken, purchaseToken)).limit(1))[0];
  if (recorded && recorded.userId !== userId) throw new Error("This Google Play purchase is already linked to another Crewkat account.");
  // authUsers is workspace-scoped through ctx.db — the linked-account
  // lookup must run unscoped or another company's link is invisible.
  const pdb = platformDb(ctx);
  const linked = (await pdb.select({ id: schema.authUsers.id }).from(schema.authUsers).where(eq(schema.authUsers.playPurchaseToken, purchaseToken)).limit(1))[0]
    ?? (await pdb.select({ id: schema.authUsers.id }).from(schema.authUsers).where(eq(schema.authUsers.playLifetimePurchaseToken, purchaseToken)).limit(1))[0];
  if (linked && linked.id !== userId) throw new Error("This Google Play purchase is already linked to another Crewkat account.");
}

// F-22 (2026-12-19 deep audit): claim-first token binding. The
// purchase row is inserted BEFORE any grant runs; the caller grants
// only when this call won the insert ("won") or the row already
// belongs to the same account ("own", the idempotent re-verify path).
// Two accounts racing the same token can no longer both slip through
// a check-then-grant window.
async function claimPlayPurchase(db: Db, userId: number, purchaseToken: string, sku: string, orderId: string | null): Promise<"won" | "own" | "other"> {
  try {
    await db.insert(schema.playBillingPurchases).values({ userId, purchaseToken, orderId, sku, verifiedAt: new Date() });
    return "won";
  } catch {
    const existing = (await db.select({ userId: schema.playBillingPurchases.userId }).from(schema.playBillingPurchases).where(eq(schema.playBillingPurchases.purchaseToken, purchaseToken)).limit(1))[0];
    if (!existing) throw new Error("This Google Play purchase could not be recorded. Try again.");
    return existing.userId === userId ? "own" : "other";
  }
}

async function grantPlayPremium(db: Db, userId: number, verification: { orderId: string | null; expiryTimeMillis: string | null }, purchaseToken: string, sku: string) {
  const now = new Date();
  const periodEnd = verification.expiryTimeMillis ? new Date(Number(verification.expiryTimeMillis)) : null;
  await db.update(schema.authUsers).set({
    tier: "premium",
    subscriptionStatus: "active",
    subscriptionCurrentPeriodEnd: periodEnd && !Number.isNaN(periodEnd.getTime()) ? periodEnd : null,
    cancelAtPeriodEnd: false,
    playPurchaseToken: purchaseToken,
    playOrderId: verification.orderId,
    updatedAt: now,
  }).where(eq(schema.authUsers.id, userId));
  // Idempotent: re-verifying the same purchase token never double-grants.
  await db.insert(schema.playBillingPurchases).values({
    userId, purchaseToken, orderId: verification.orderId, sku, verifiedAt: now,
  }).onConflictDoNothing({ target: schema.playBillingPurchases.purchaseToken });
  // Mission Control: log the Play subscription for analytics (idempotent —
  // only log if this user has no prior play_subscribed event).
  const existing = await db.select({ id: schema.subscriptionEvents.id }).from(schema.subscriptionEvents).where(and(eq(schema.subscriptionEvents.userId, userId), eq(schema.subscriptionEvents.eventType, "play_subscribed"))).limit(1);
  if (!existing[0]) {
    await db.insert(schema.subscriptionEvents).values({ userId, eventType: "play_subscribed", plan: sku.includes("yearly") ? "play_yearly" : "play_monthly", createdAt: now });
  }
}

// Play lifetime (0104): grants PERMANENT premium for a verified one-time
// product purchase (the founding-member deal). The account takes the same
// "founding_member" status as the Stripe lifetime grant, so Play lifetime
// buyers count toward the same first-100 founding cap
// (getFoundingMemberAvailability counts founding_member accounts). The
// lifetime token lives in its own columns — the subscription token and
// period end are left untouched, and there is no period end: it never
// expires.
async function grantPlayLifetimePremium(db: Db, userId: number, verification: { orderId: string | null }, purchaseToken: string, sku: string): Promise<{ granted: boolean; capReached: boolean }> {
  const now = new Date();
  const existingUser = (await db.select({ subscriptionStatus: schema.authUsers.subscriptionStatus }).from(schema.authUsers).where(eq(schema.authUsers.id, userId)).limit(1))[0];
  const patch = {
    tier: "premium" as const,
    subscriptionStatus: "founding_member" as const,
    subscriptionCurrentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    playLifetimePurchaseToken: purchaseToken,
    playLifetimeOrderId: verification.orderId,
    updatedAt: now,
  };
  if (existingUser?.subscriptionStatus === "founding_member") {
    // Already a founder (idempotent re-verify / restore): refresh the
    // link unconditionally — the cap counts them once already.
    await db.update(schema.authUsers).set(patch).where(eq(schema.authUsers.id, userId));
  } else {
    // F-18: the founding cap is enforced ATOMICALLY at grant time —
    // the same conditional update the Stripe webhook grant uses —
    // because Play purchases complete in Google's UI and can only be
    // capped here.
    const granted = await db.update(schema.authUsers).set(patch).where(and(eq(schema.authUsers.id, userId), sql`(SELECT COUNT(*) FROM ${schema.authUsers} WHERE ${schema.authUsers.subscriptionStatus} = 'founding_member') < 100`));
    if (Number((granted as unknown as { rowsAffected?: number }).rowsAffected ?? 0) === 0) {
      // Cap hit: the purchase row stays recorded (claim-first), the
      // entitlement is NOT granted, and the event is logged to
      // subscription_events so it surfaces for refund/manual handling.
      await db.insert(schema.subscriptionEvents).values({ userId, eventType: "founding_cap_reached", plan: "lifetime", createdAt: now });
      console.error(`[play-billing] founding cap reached: lifetime purchase by user ${userId} (order ${verification.orderId ?? "unknown"}) recorded but NOT granted — refund/manual handling required.`);
      return { granted: false, capReached: true };
    }
  }
  // Idempotent: re-verifying the same purchase token never double-grants.
  await db.insert(schema.playBillingPurchases).values({
    userId, purchaseToken, orderId: verification.orderId, sku, verifiedAt: now,
  }).onConflictDoNothing({ target: schema.playBillingPurchases.purchaseToken });
  // Mission Control: log the founding claim (idempotent — only if this
  // user has no prior founding_claimed event).
  const existing = await db.select({ id: schema.subscriptionEvents.id }).from(schema.subscriptionEvents).where(and(eq(schema.subscriptionEvents.userId, userId), eq(schema.subscriptionEvents.eventType, "founding_claimed"))).limit(1);
  if (!existing[0]) {
    await db.insert(schema.subscriptionEvents).values({ userId, eventType: "founding_claimed", plan: "lifetime", createdAt: now });
  }
  return { granted: true, capReached: false };
}

export const playBillingActions = {
  // What the Upgrade screen needs to decide between the Play Billing and the
  // Stripe presentation. Never exposes secrets.
  getPlayBillingConfig: defineAction({
    request: z.object({}),
    response: z.object({ configured: z.boolean(), sku: z.string(), yearlySku: z.string(), lifetimeSku: z.string(), packageName: z.string() }),
    privileged: [privileged.getPlayBillingStatus],
    async handler(ctx) {
      return await ctx.executePrivileged(privileged.getPlayBillingStatus, {});
    },
  }),
  // Called by the Play app right after the Payment Request completes. Verifies
  // the purchase token with Google, then grants premium on the buyer's
  // Crewkat account. Throws (never grants) when unconfigured or unverifiable.
  verifyPlaySubscription: defineAction({
    request: z.object({ purchaseToken: z.string().min(1).max(2000), sku: z.string().min(1).max(200) }),
    response: z.object({ ok: z.literal(true), tier: z.literal("premium"), currentPeriodEnd: z.string().nullable() }),
    privileged: [privileged.verifyPlayPurchase],
    async handler(ctx, args): Promise<{ ok: true; tier: "premium"; currentPeriodEnd: string | null }> {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const result = await ctx.executePrivileged(privileged.verifyPlayPurchase, { purchaseToken: args.purchaseToken, sku: args.sku });
      if (!result.configured) throw new Error("Google Play Billing is not connected yet. The owner needs to finish the Play Console setup first.");
      if (!result.verified || !result.active) throw new Error(result.error || "This Google Play purchase could not be verified.");
      await assertPlayTokenOwnedBy(ctx, db, identity.workspaceUserId, args.purchaseToken);
      // F-22: claim the token before granting — the grant runs only
      // on a won (or already-owned) claim.
      const claim = await claimPlayPurchase(db, identity.workspaceUserId, args.purchaseToken, args.sku, result.orderId);
      if (claim === "other") throw new Error("This Google Play purchase is already linked to another Crewkat account.");
      await grantPlayPremium(db, identity.workspaceUserId, result, args.purchaseToken, args.sku);
      const user = (await db.select({ subscriptionCurrentPeriodEnd: schema.authUsers.subscriptionCurrentPeriodEnd }).from(schema.authUsers).where(eq(schema.authUsers.id, identity.workspaceUserId)).limit(1))[0];
      ctx.invalidateQueries();
      return { ok: true, tier: "premium", currentPeriodEnd: user?.subscriptionCurrentPeriodEnd?.toISOString() ?? null };
    },
  }),
  // Play lifetime (0104): called by the Play app right after the one-time
  // product purchase completes — and on the restore path, with the token
  // of a purchase the user already owns. Verifies the token with Google
  // (purchases.products.get), then grants PERMANENT premium
  // (founding_member). Throws (never grants) when unconfigured or
  // unverifiable. The product is never consumed, so the same token can
  // be re-verified on any device, forever.
  verifyPlayLifetimePurchase: defineAction({
    request: z.object({ purchaseToken: z.string().min(1).max(2000), sku: z.string().min(1).max(200) }),
    response: z.object({ ok: z.literal(true), tier: z.literal("premium") }),
    privileged: [privileged.verifyPlayLifetimePurchase],
    async handler(ctx, args): Promise<{ ok: true; tier: "premium" }> {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const result = await ctx.executePrivileged(privileged.verifyPlayLifetimePurchase, { purchaseToken: args.purchaseToken, sku: args.sku });
      if (!result.configured) throw new Error("Google Play Billing is not connected yet. The owner needs to finish the Play Console setup first.");
      if (!result.verified || !result.active) throw new Error(result.error || "This Google Play purchase could not be verified.");
      await assertPlayTokenOwnedBy(ctx, db, identity.workspaceUserId, args.purchaseToken);
      // F-22: claim the token before granting — the grant runs only
      // on a won (or already-owned) claim.
      const claim = await claimPlayPurchase(db, identity.workspaceUserId, args.purchaseToken, args.sku, result.orderId);
      if (claim === "other") throw new Error("This Google Play purchase is already linked to another Crewkat account.");
      // F-18: the founding cap is enforced inside the grant; on a
      // cap hit the purchase stays recorded for refund/manual
      // handling and the buyer is told plainly instead of being
      // silently granted (or silently denied).
      const grant = await grantPlayLifetimePremium(db, identity.workspaceUserId, result, args.purchaseToken, args.sku);
      if (!grant.granted) throw new Error("All 100 founding lifetime spots have been taken. Your purchase was recorded — contact support and we will refund it or sort it out.");
      ctx.invalidateQueries();
      return { ok: true, tier: "premium" };
    },
  }),
  // Re-checks the stored Play purchases against Google. The lifetime
  // purchase (0104) is checked first and is permanent; the subscription
  // is checked second (cancellations, expiry) and downgrades to free
  // when it is no longer entitled. The app calls this when the Upgrade
  // screen opens for a Play-billed account.
  refreshPlaySubscription: defineAction({
    request: z.object({}),
    response: z.object({ tier: z.enum(["free", "premium"]), status: z.string(), currentPeriodEnd: z.string().nullable() }),
    privileged: [privileged.verifyPlayPurchase, privileged.verifyPlayLifetimePurchase, privileged.getPlayBillingStatus],
    async handler(ctx): Promise<{ tier: "free" | "premium"; status: string; currentPeriodEnd: string | null }> {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const user = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.id, identity.workspaceUserId)).limit(1))[0];
      if (!user) throw new Error("Sign in to continue.");
      // Play lifetime (0104) first: a verified lifetime purchase is
      // permanent, so it is checked before the subscription and can
      // never be downgraded by a subscription state (e.g. an expired
      // monthly plan the user also once held).
      let lifetimeCleared = false;
      if (user.playLifetimePurchaseToken) {
        const status = await ctx.executePrivileged(privileged.getPlayBillingStatus, {});
        const lifetime = await ctx.executePrivileged(privileged.verifyPlayLifetimePurchase, { purchaseToken: user.playLifetimePurchaseToken, sku: status.lifetimeSku });
        if (lifetime.configured && lifetime.verified && lifetime.active) {
          const grant = await grantPlayLifetimePremium(db, user.id, lifetime, user.playLifetimePurchaseToken, status.lifetimeSku);
          if (grant.granted) {
            ctx.invalidateQueries();
            return { tier: "premium", status: "founding_member", currentPeriodEnd: null };
          }
          // F-18 cap hit on a legacy link (token recorded before the
          // cap was enforced, grant never landed): fall through to the
          // subscription check WITHOUT downgrading anything — the
          // purchase stays recorded for refund/manual handling.
        }
        if (lifetime.configured && lifetime.verified && !lifetime.active) {
          // Google affirmatively reports the lifetime purchase is gone
          // (refunded/canceled): unlink it and fall through to the
          // subscription check before deciding the tier.
          await db.update(schema.authUsers).set({ playLifetimePurchaseToken: null, playLifetimeOrderId: null, updatedAt: new Date() }).where(eq(schema.authUsers.id, user.id));
          lifetimeCleared = true;
        } else if (!user.playPurchaseToken) {
          // Unconfigured or unverifiable right now, and no subscription
          // to consult: a permanent purchase is never downgraded on a
          // Google hiccup — report the current state untouched.
          return { tier: user.tier, status: user.subscriptionStatus, currentPeriodEnd: user.subscriptionCurrentPeriodEnd?.toISOString() ?? null };
        }
        // Unverifiable WITH a subscription token: fall through and let
        // the subscription decide; the lifetime link is kept either way.
      }
      if (!user.playPurchaseToken) {
        if (lifetimeCleared) {
          // The lifetime purchase was refunded and there is no
          // subscription to fall back on: premium ends.
          await db.update(schema.authUsers).set({ tier: "free", subscriptionStatus: "expired", cancelAtPeriodEnd: false, subscriptionCurrentPeriodEnd: null, updatedAt: new Date() }).where(eq(schema.authUsers.id, user.id));
          ctx.invalidateQueries();
          return { tier: "free", status: "expired", currentPeriodEnd: null };
        }
        return { tier: user.tier, status: user.subscriptionStatus, currentPeriodEnd: user.subscriptionCurrentPeriodEnd?.toISOString() ?? null };
      }
      const status = await ctx.executePrivileged(privileged.getPlayBillingStatus, {});
      // The stored token may belong to the monthly product OR the separate
      // yearly product — re-verify it against the SKU it was recorded
      // under (play_billing_purchases.sku), falling back to the monthly
      // SKU for purchases recorded before the yearly product existed.
      const recorded = (await db.select({ sku: schema.playBillingPurchases.sku }).from(schema.playBillingPurchases).where(eq(schema.playBillingPurchases.purchaseToken, user.playPurchaseToken)).limit(1))[0];
      const verifySku = recorded?.sku ?? status.sku;
      const result = await ctx.executePrivileged(privileged.verifyPlayPurchase, { purchaseToken: user.playPurchaseToken, sku: verifySku });
      if (result.configured && result.verified && result.active) {
        await grantPlayPremium(db, user.id, result, user.playPurchaseToken, verifySku);
        const refreshed = (await db.select({ subscriptionCurrentPeriodEnd: schema.authUsers.subscriptionCurrentPeriodEnd }).from(schema.authUsers).where(eq(schema.authUsers.id, user.id)).limit(1))[0];
        ctx.invalidateQueries();
        return { tier: "premium", status: "active", currentPeriodEnd: refreshed?.subscriptionCurrentPeriodEnd?.toISOString() ?? null };
      }
      // A still-linked lifetime purchase that could not be re-verified
      // this pass (not affirmatively refunded) blocks the downgrade: the
      // permanent entitlement stands until Google says otherwise.
      if (user.playLifetimePurchaseToken && !lifetimeCleared) {
        return { tier: user.tier, status: user.subscriptionStatus, currentPeriodEnd: user.subscriptionCurrentPeriodEnd?.toISOString() ?? null };
      }
      // No longer entitled (expired, revoked, or unverifiable): drop to free.
      // The purchase token is kept so a later resubscribe re-verifies cleanly.
      await db.update(schema.authUsers).set({ tier: "free", subscriptionStatus: "expired", cancelAtPeriodEnd: false, subscriptionCurrentPeriodEnd: null, updatedAt: new Date() }).where(eq(schema.authUsers.id, user.id));
      ctx.invalidateQueries();
      return { tier: "free", status: "expired", currentPeriodEnd: null };
    },
  }),
};
