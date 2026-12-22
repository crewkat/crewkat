// Security audit 2026-12-19 behavior tests.
//
// The backup hole fixed in ccb90a1 (company admin reaching platform
// data through unscoped tables / raw SQL / platformDb) prompted a full
// audit of non-platform + public actions. This suite pins the fixes:
//  1. Connect webhook attribution (forged-metadata payment can't mark a
//     victim invoice paid; legit payment still records).
//  2. Settings writes land in the caller's company (platformDb inserts
//     used to default company_id=1).
//  3. Portal payload shows the job company's identity, not company 1's.
//  4. Marketplace: flag counter increments, hidden listings can't be
//     messaged/booked, need->offer flip respects the free quota.
//  5. Push subscriptions: SSRF endpoints rejected, endpoint takeover
//     needs the existing keys.
//  6. 6-digit auth codes burn after 10 attempts; production never
//     returns the fallback code to the caller.
//  7. Google link to an unverified password account resets its password.
//  8. Play purchase token can't grant premium to a second account.
//  9. Concurrent signups get distinct companies.
//
// Run from app/:  bun security-audit-2026-12-19.behavior.test.ts
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { eq } from "drizzle-orm";
import { BaseActions, csvCell, googleAuth, hasAllowedUrlScheme, recordEmailSendAttempt, renderCampaignEmail, s3EndpointProblem, sanitizeCampaignHtml, workspaceDb } from "./server/src/actions.ts";
import { recordSendAttempt } from "./server/src/platform-admin.ts";
import { qbPathAllowed } from "./server/src/privileged.ts";
import { decryptQbToken, encryptQbToken } from "./server/src/quickbooks.ts";
import { totpCode } from "./server/src/platform-admin-phase2-settings.ts";
import * as schema from "./server/src/schema.ts";
import { PDFDocument } from "pdf-lib";
import { gunzipSync, gzipSync, unzlibSync } from "fflate";

let failures = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) console.log(`ok   ${name}`);
  else { failures++; console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}
async function throwsAsync(name: string, fn: () => Promise<unknown>, match?: RegExp) {
  try { await fn(); check(name, false, "did not throw"); }
  catch (error) { check(name, !match || match.test(error instanceof Error ? error.message : String(error)), error instanceof Error ? error.message : String(error)); }
}

const dir = await mkdtemp(join(tmpdir(), "crewkat-secaudit-"));
const client = createClient({ url: `file:${join(dir, "test.db")}` });
const db = drizzle(client, { schema });
await migrate(db, { migrationsFolder: "./drizzle" });

const actions = BaseActions as any;
const now = new Date();
const blobStore = new Map<string, Buffer>();
const blobTypes = new Map<string, string>();
const blobs = {
  put: async (key: string, data: Buffer, options?: { contentType?: string }) => { blobStore.set(key, Buffer.from(data)); blobTypes.set(key, options?.contentType ?? ""); },
  getUrl: async (key: string) => `blob://test/${key}`,
  get: async (key: string) => blobStore.get(key) ?? null,
  delete: async (key: string) => { blobStore.delete(key); },
  head: async (key: string) => ({ contentType: "image/png", size: blobStore.get(key)?.length ?? 0 }),
  // F-07: the per-company quota measures usage through list + head.
  list: async (prefix = "") => [...blobStore.keys()].filter((key) => !prefix || key.startsWith(prefix)),
};
function ctxFor(user: { id: number; companyId: number; tier?: string }, privileged?: (contract: any, args: any) => Promise<any>, extra: Record<string, unknown> = {}) {
  return {
    db: () => db, unscopedDb: () => db, blobs,
    executePrivileged: privileged ?? (async () => ({ delivery: "fallback" })),
    invalidateQueries: () => {},
    workspaceCompanyId: user.companyId, workspaceUserId: user.id, workspaceTier: user.tier ?? "free",
    clientIp: "203.0.113.9",
    ...extra,
  } as any;
}
const publicCtx = (privileged?: (contract: any, args: any) => Promise<any>, extra: Record<string, unknown> = {}) =>
  ctxFor({ id: 0, companyId: 0 }, privileged, extra);

async function mkUser(name: string, email: string, companyId: number, extra: Record<string, unknown> = {}) {
  const row = (await db.insert(schema.authUsers).values({
    name, email, passwordHash: "x", passwordSalt: "y", companyId,
    emailVerifiedAt: now, createdAt: now, updatedAt: now, ...extra,
  }).returning())[0]!;
  return row;
}
const owner1 = await mkUser("Owner One", "one@test.com", 1);
const owner2 = await mkUser("Owner Two", "two@test.com", 2);
const owner3 = await mkUser("Owner Three", "three@test.com", 3);
const owner4 = await mkUser("Owner Four", "four@test.com", 4);
await db.insert(schema.settings).values({ companyId: 1, companyName: "Company One", phone: "111", stripeConnectAccountId: "acct_victim", updatedAt: now });
await db.insert(schema.settings).values({ companyId: 2, companyName: "Company Two", phone: "222", stripeConnectAccountId: "acct_two", updatedAt: now });

// --- 1. Connect webhook attribution -----------------------------------------
const invoice = (await db.insert(schema.invoices).values({
  companyId: 1, invoiceNumber: "INV-1", clientName: "Client", lineItemsJson: "[]",
  total: "1000.00", status: "sent", createdAt: now, updatedAt: now,
}).returning())[0]!;
await db.insert(schema.invoicePaymentAttempts).values({
  companyId: 1, invoiceId: invoice.id, stripeSessionId: "cs_legit", amount: "1000.00",
  status: "pending", createdAt: now, updatedAt: now,
});
function connectEvent(over: Record<string, unknown>) {
  return {
    eventId: `evt_${Math.random().toString(36).slice(2)}`, eventType: "checkout.session.completed",
    checkoutType: "invoice_payment", companyId: 1, invoiceId: invoice.id,
    stripeSessionId: "cs_attacker", paymentIntentId: "pi_attacker",
    amountTotalCents: 50, paymentStatus: "paid", paymentMethodType: "card",
    connectAccountId: "acct_attacker", ...over,
  };
}
const webhookCtx = (event: Record<string, unknown>) => publicCtx(async () => event);
await actions.handleConnectWebhook.handler(webhookCtx(connectEvent({})), { payload: "x", signature: "y" });
let payments = await db.select().from(schema.payments).where(eq(schema.payments.invoiceId, invoice.id));
check("forged Connect event (attacker account, $0.50) records no payment", payments.length === 0, `got ${payments.length}`);
// Right account, wrong amount.
await actions.handleConnectWebhook.handler(webhookCtx(connectEvent({ connectAccountId: "acct_victim", stripeSessionId: "cs_legit" })), { payload: "x", signature: "y" });
payments = await db.select().from(schema.payments).where(eq(schema.payments.invoiceId, invoice.id));
check("Connect event with wrong amount records no payment", payments.length === 0, `got ${payments.length}`);
// Legit: right account, right amount, real session.
await actions.handleConnectWebhook.handler(webhookCtx(connectEvent({
  connectAccountId: "acct_victim", stripeSessionId: "cs_legit", paymentIntentId: "pi_legit", amountTotalCents: 100000,
})), { payload: "x", signature: "y" });
payments = await db.select().from(schema.payments).where(eq(schema.payments.invoiceId, invoice.id));
check("legit Connect payment records exactly once", payments.length === 1 && payments[0]!.amount === "1000.00", JSON.stringify(payments.map((p) => p.amount)));

// --- 2. Settings writes stay in caller's company -----------------------------
const settingsArgs = {
  companyName: "Company Three", licenseNumber: "", phone: "333", email: "", website: "", address: "",
  profileDescription: "", services: "", serviceArea: "", facebookUrl: "", instagramUrl: "", youtubeUrl: "",
  reviewUrl: "", paymentInstructions: "", quoteFollowUpDays: 3, offersFreeEstimates: true, socialWatermark: true,
  language: "en", accentColor: "#1f5a4a", themeMode: "light", uiAccent: "orange", defaultQuoteTheme: "classic",
  defaultDocumentFont: "Inter", defaultShowTaxLine: true, defaultShowDiscountLine: true, defaultShowPaidLine: true,
  defaultShowPaymentTerms: true, defaultShowFooterNotes: true, defaultShowLogo: true, defaultShowCompanyInfo: true,
  defaultCustomizeJson: "{}", defaultFootnote: "", warrantyTerms: "", hourlyCostRate: "0", lateFeeType: "flat",
  lateFeeValue: "0", lateFeeGraceDays: 0, costAlertPercent: 80, paymentRemindersEnabled: false,
  onlineSignatureEnabled: true, overdueInvoiceRemindersEnabled: false, overdueReminderDays: 7,
  invoiceGroupBy: "creation_date", addShippingAddress: false, addJobSiteAddress: false, convertToQuote: false,
  notificationsEnabled: true, notifyNewMessage: true, notifyDocSigned: true, notifyInvoiceViewed: true,
  notifyEstimateViewed: true, notifyContractViewed: true, reviewRequestsEnabled: false, reviewRequestDelayDays: 3,
  weeklyProgressEnabled: false, simpleMode: false,
};
await actions.updateSettings.handler(ctxFor(owner3), settingsArgs);
const settings3 = await db.select().from(schema.settings).where(eq(schema.settings.companyId, 3));
const settings1 = await db.select().from(schema.settings).where(eq(schema.settings.companyId, 1));
check("updateSettings first save lands in caller's company", settings3.length === 1 && settings3[0]!.companyName === "Company Three");
check("updateSettings does not plant a row in company 1", settings1.length === 1 && settings1[0]!.companyName === "Company One");
await actions.uploadLogo.handler(ctxFor(owner4), {
  filename: "logo.png", contentType: "image/png", dataBase64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64"),
});
const settings4 = await db.select().from(schema.settings).where(eq(schema.settings.companyId, 4));
check("uploadLogo first save lands in caller's company", settings4.length === 1 && !!settings4[0]!.logoBlobKey);

// --- 3. Portal shows the job company's identity ------------------------------
const job2 = (await db.insert(schema.jobs).values({
  companyId: 2, clientName: "Portal Client", jobAddress: "1 Main St", jobType: "Kitchen",
  jobDate: "2026-12-20", createdAt: now, updatedAt: now,
}).returning())[0]!;
await db.insert(schema.portalTokens).values({
  companyId: 2, jobId: job2.id, tokenHash: "hash-portal-2", tokenHint: "hint", shortCode: "PORTAL22",
  expiresAt: new Date(Date.now() + 86400000), createdAt: now,
});
const portal = await actions.getPortalData.handler(publicCtx(), { token: "PORTAL22" });
check("portal company is the job's company, not company 1", portal.company.name === "Company Two" && portal.company.phone === "222", JSON.stringify(portal.company));

// --- 4. Marketplace -----------------------------------------------------------
const listingArgs = {
  title: "Kitchen remodel", category: "kitchens", intent: "offer", neededBy: "", employmentType: "full_time",
  payUnit: "hourly", priceKind: "contact", price: "", originalPrice: "", description: "Nice work",
  serviceArea: "Tampa", zipCode: "33601", companyName: "Company Two", companyPhone: "222",
  bookable: true, dailyRate: "100", photos: [],
};
async function createListing(user: typeof owner1, args: Record<string, unknown>) {
  const made = await actions.createMarketplaceListing.handler(ctxFor(user), args);
  await db.update(schema.marketplaceListings).set({ companyId: user.companyId }).where(eq(schema.marketplaceListings.id, made.id));
  return made;
}
const made = await createListing(owner2, listingArgs);
const listingId = made.id as number;
// Flagging increments the counter (threshold default 3 -> third flag hides).
// F-14: only ESTABLISHED reporter companies (>= 7-day-old accounts) weigh
// toward auto-hide, so age the three flaggers' accounts first.
for (const flagger of [owner1, owner3, owner4]) {
  await db.update(schema.authUsers).set({ createdAt: new Date(Date.now() - 30 * 86400000) }).where(eq(schema.authUsers.id, flagger.id));
}
for (const flagger of [owner1, owner3, owner4]) {
  await actions.marketplaceListingFlag.handler(ctxFor(flagger), { listingId, reason: "spam", details: "" });
}
const flagged = (await db.select().from(schema.marketplaceListings).where(eq(schema.marketplaceListings.id, listingId)).limit(1))[0]!;
check("flags increment flagCount", flagged.flagCount === 3, `flagCount=${flagged.flagCount}`);
check("flag threshold auto-hides the listing", flagged.moderationStatus === "pending_review", flagged.moderationStatus);
// Hidden listing: no new conversation, no booking, no flag oracle.
await throwsAsync("hidden listing cannot be messaged", () =>
  actions.startMarketplaceConversation.handler(ctxFor(owner1), { listingId }), /no longer available/);
await throwsAsync("hidden listing cannot be booked", () =>
  actions.createMarketplaceBooking.handler(ctxFor(owner1), { listingId, startDate: "2026-12-21", endDate: "2026-12-22", note: "" }), /not available/);
const owner5 = await mkUser("Owner Five", "five@test.com", 5);
await throwsAsync("hidden listing cannot be flagged (no status oracle)", () =>
  actions.marketplaceListingFlag.handler(ctxFor(owner5), { listingId, reason: "spam", details: "" }), /no longer available/);
// need -> offer flip respects free quota (default limit 3).
const flipper = await mkUser("Flipper", "flip@test.com", 6, { createdAt: new Date(Date.now() - 30 * 86400000) });
for (let i = 0; i < 3; i++) {
  await createListing(flipper, { ...listingArgs, title: `Offer ${i}`, companyName: "Flip Co" });
}
const need = await createListing(flipper, { ...listingArgs, title: "Wanted", intent: "need", companyName: "Flip Co" });
await throwsAsync("need->offer flip beyond free quota is refused", () =>
  actions.updateMarketplaceListing.handler(ctxFor(flipper), { ...listingArgs, id: need.id, title: "Wanted", companyName: "Flip Co", replacePhotos: false }), /free plan includes/);

// --- 5. Push subscriptions -----------------------------------------------------
const goodKeys = {
  p256dh: Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 7)]).toString("base64url"),
  auth: Buffer.alloc(16, 9).toString("base64url"),
};
await throwsAsync("push endpoint on internal host is rejected (SSRF)", () =>
  actions.savePushSubscription.handler(ctxFor(owner1), { endpoint: "http://169.254.169.254/latest/meta-data", ...goodKeys }), /could not be saved/);
await throwsAsync("push endpoint on arbitrary https host is rejected", () =>
  actions.savePushSubscription.handler(ctxFor(owner1), { endpoint: "https://evil.example.com/push", ...goodKeys }), /could not be saved/);
await throwsAsync("push subscription with junk keys is rejected", () =>
  actions.savePushSubscription.handler(ctxFor(owner1), { endpoint: "https://fcm.googleapis.com/fcm/send/abc", p256dh: "AAAA", auth: "AAAA" }), /could not be saved/);
await actions.savePushSubscription.handler(ctxFor(owner1), { endpoint: "https://fcm.googleapis.com/fcm/send/abc", ...goodKeys });
await throwsAsync("endpoint takeover with only the URL is refused", () =>
  actions.savePushSubscription.handler(ctxFor(owner3), {
    endpoint: "https://fcm.googleapis.com/fcm/send/abc",
    p256dh: Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 3)]).toString("base64url"),
    auth: Buffer.alloc(16, 4).toString("base64url"),
  }), /could not be saved/);
const subRow = (await db.select().from(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.endpoint, "https://fcm.googleapis.com/fcm/send/abc")).limit(1))[0]!;
check("victim subscription still belongs to victim", subRow.userId === owner1.id);

// --- 6. Auth codes --------------------------------------------------------------
// Production fallback: code must not be returned.
const resetProd = await actions.requestPasswordReset.handler(
  publicCtx(async () => ({ delivery: "fallback" }), { isProdCookie: true }),
  { email: "one@test.com" },
);
check("production never returns the reset code", resetProd.resetCode === null && resetProd.emailDelivery === "failed", JSON.stringify(resetProd));
// Guess limit: 10 wrong guesses burn the code; the right code then fails too.
const resetDev = await actions.requestPasswordReset.handler(publicCtx(), { email: "two@test.com" });
const realCode = resetDev.resetCode as string;
check("dev fallback still returns the code", /^\d{6}$/.test(realCode ?? ""));
const wrongCode = realCode === "000000" ? "000001" : "000000";
for (let i = 0; i < 10; i++) {
  await actions.resetPassword.handler(publicCtx(), { email: "two@test.com", code: wrongCode, password: "brandnewpassword1" }).catch(() => {});
}
await throwsAsync("correct code is burned after 10 wrong guesses", () =>
  actions.resetPassword.handler(publicCtx(), { email: "two@test.com", code: realCode, password: "brandnewpassword1" }), /invalid or expired/);

// --- 7. Google pre-hijack -------------------------------------------------------
process.env.GOOGLE_CLIENT_ID = "test-client-id";
const squatter = await mkUser("Squatter", "victim@test.com", 7, { emailVerifiedAt: null, passwordHash: "attacker-hash" });
const originalVerify = googleAuth.verifyIdToken;
googleAuth.verifyIdToken = async () => ({ sub: "google-sub-victim", email: "victim@test.com", emailVerified: true, name: "Victim" });
try {
  await actions.googleSignIn.handler(publicCtx(), { idToken: "stub" });
} finally {
  googleAuth.verifyIdToken = originalVerify;
}
const linked = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.id, squatter.id)).limit(1))[0]!;
check("google link verifies the account", !!linked.emailVerifiedAt && linked.googleSub === "google-sub-victim");
check("unverified account's password is reset on google link", linked.passwordHash !== "attacker-hash");

// --- 8. Play token replay ---------------------------------------------------------
const playCtx = (user: typeof owner1) => ctxFor(user, async () => ({
  configured: true, verified: true, active: true, orderId: "GPA.1", expiryTimeMillis: String(Date.now() + 86400000),
}));
await actions.verifyPlaySubscription.handler(playCtx(owner1), { purchaseToken: "play-token-1", sku: "crewkat_premium_monthly" });
await throwsAsync("same Play token cannot grant premium to a second account", () =>
  actions.verifyPlaySubscription.handler(playCtx(owner3), { purchaseToken: "play-token-1", sku: "crewkat_premium_monthly" }), /already linked/);
const owner3After = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.id, owner3.id)).limit(1))[0]!;
check("second account stays free", owner3After.tier === "free", owner3After.tier);

// --- 9. Concurrent signups ---------------------------------------------------------
const [signupA, signupB] = await Promise.all([
  actions.signUp.handler(publicCtx(), { name: "Concurrent A", email: "conca@test.com", password: "supersecretpassword", marketplaceTermsAccepted: true }),
  actions.signUp.handler(publicCtx(), { name: "Concurrent B", email: "concb@test.com", password: "supersecretpassword", marketplaceTermsAccepted: true }),
]);
check("concurrent signups both succeed", signupA.ok && signupB.ok);
const concA = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.email, "conca@test.com")).limit(1))[0]!;
const concB = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.email, "concb@test.com")).limit(1))[0]!;
check("concurrent signups land in distinct companies", concA.companyId !== concB.companyId, `${concA.companyId} vs ${concB.companyId}`);

// --- 10. Document signing integrity (F-01 + F-34) --------------------------------
// F-01: a link holder submits a TAMPERED PDF (rewritten total) alongside a
// valid signature. The filed/served signed copy must be the SERVER's
// composite of the stored original — never the submitted bytes — and the
// stored SHA-256 must be of the server-composited bytes.
// F-34: contractor-role fill-field VALUES must not ride the public
// document-link payload, while client-role values remain.
function pdfText(bytes: Uint8Array): string {
  // Same extraction as fill-fields.behavior.test.ts: pdf-lib Flate-compresses
  // content streams, so inflate every stream before pulling Tj operands.
  const raw = Buffer.from(bytes).toString("latin1");
  let out = raw;
  const streamRe = /stream\r?\n/g;
  let sm: RegExpExecArray | null;
  while ((sm = streamRe.exec(raw)) !== null) {
    const start = sm.index + sm[0].length;
    const end = raw.indexOf("endstream", start);
    if (end < 0) break;
    try {
      out += Buffer.from(unzlibSync(Buffer.from(raw.slice(start, end), "latin1"))).toString("latin1");
    } catch { /* not a flate stream */ }
  }
  const parts: string[] = [];
  const re = /\((?:\\.|[^\\()])*\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(out)) !== null) parts.push(m[0].slice(1, -1));
  // pdf-lib draws text as hex strings (<4F72…> Tj) rather than (literal) Tj.
  const hexRe = /<([0-9A-Fa-f]{2}(?:\s*[0-9A-Fa-f]{2})*)>\s*Tj/g;
  while ((m = hexRe.exec(out)) !== null) {
    const hex = m[1]!.replace(/\s+/g, "");
    let s = "";
    for (let i = 0; i + 1 < hex.length; i += 2) s += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
    parts.push(s);
  }
  return parts.join(" ").replace(/\s+/g, " ");
}
const pngB64 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64").toString("base64");
const mkPdf = async (text: string) => {
  const pdf = await PDFDocument.create();
  pdf.addPage([612, 792]).drawText(text, { x: 48, y: 720, size: 14 });
  return Buffer.from(await pdf.save());
};
const jobF01 = (await db.insert(schema.jobs).values({ companyId: 1, clientName: "Sign Client", clientEmail: "signer@test.com", jobAddress: "1 Signing Way", jobType: "Remodel", jobDate: "2026-12-19", createdAt: now, updatedAt: now }).returning({ id: schema.jobs.id }))[0]!;
const originalPdf = await mkPdf("Original contract total $5000");
const savedF01 = await actions.saveDocument.handler(ctxFor(owner1), {
  jobId: jobF01.id, kind: "contract", title: "Signing contract", bodyText: "",
  originalFilename: "contract.pdf", originalDataBase64: originalPdf.toString("base64"),
  description: "", amount: "5000", signerName: "Owner One", signatureDataBase64: pngB64, signedAt: now.toISOString(),
});
const fillFieldsF01 = [
  { id: "f-client", kind: "text", role: "client", label: "Client initials note", required: true, page: 1, xPct: 0.1, yPct: 0.2, wPct: 0.5, hPct: 0.05 },
  { id: "f-secret", kind: "text", role: "contractor", label: "Internal margin note", required: false, page: 1, xPct: 0.1, yPct: 0.3, wPct: 0.5, hPct: 0.05 },
];
await db.update(schema.documents).set({ fillFieldsJson: JSON.stringify(fillFieldsF01), fillValuesJson: JSON.stringify({ "f-secret": "INTERNAL-9999" }) }).where(eq(schema.documents.id, savedF01.id));
const linkF01 = await actions.createDocumentLink.handler(ctxFor(owner1), { kind: "contract", id: savedF01.id });
const payloadBefore = await actions.resolveDocumentLink.handler(publicCtx(), { token: linkF01.token, userAgent: "test" });
check("F-34: contractor-role fill value absent from link payload", !("f-secret" in (payloadBefore.fillValues ?? {})), JSON.stringify(payloadBefore.fillValues));
check("F-34: contractor-role fill field absent from link payload", !(payloadBefore.fillFields ?? []).some((f: any) => f.id === "f-secret"));
const tamperedPdf = await mkPdf("Tampered total $1");
await actions.submitDocumentSignature.handler(publicCtx(), {
  token: linkF01.token, signerName: "Sign Client", signatureDataBase64: pngB64,
  signedPdfDataBase64: tamperedPdf.toString("base64"),
  fillValues: { "f-client": "Client Answer", "f-secret": "HACKED" },
  userAgent: "test", consented: true,
});
const docF01 = (await db.select().from(schema.documents).where(eq(schema.documents.id, savedF01.id)).limit(1))[0]!;
const filedBytes = docF01.clientSignedPdfBlobKey ? blobStore.get(docF01.clientSignedPdfBlobKey) : undefined;
check("F-01: signing recorded with a server-filed PDF", !!docF01.clientSignedAt && !!filedBytes);
check("F-01: submitted tampered bytes did NOT become the signed copy", !!filedBytes && !filedBytes.equals(tamperedPdf));
check("F-01: filed PDF is the server composite of the original", !!filedBytes && pdfText(filedBytes).includes("Original contract total $5000") && !pdfText(filedBytes).includes("Tampered"), filedBytes ? pdfText(filedBytes).slice(0, 160) : "no bytes");
check("F-01: filed PDF carries the client fill value + contractor prefill", !!filedBytes && pdfText(filedBytes).includes("Client Answer") && pdfText(filedBytes).includes("INTERNAL-9999"), filedBytes ? pdfText(filedBytes).slice(0, 200) : "no bytes");
check("F-01: filed PDF keeps the original page count (no appended page)", !!filedBytes && (await PDFDocument.load(filedBytes)).getPageCount() === 1);
const servedF01 = await actions.getDocumentLinkSignedPdf.handler(publicCtx(), { token: linkF01.token, lang: "en" });
check("F-01: served signed copy is the server composite", !!filedBytes && Buffer.from(servedF01.pdfBase64, "base64").equals(filedBytes));
const digestF01 = await crypto.subtle.digest("SHA-256", filedBytes!);
const hashF01 = Array.from(new Uint8Array(digestF01)).map((v) => v.toString(16).padStart(2, "0")).join("");
check("F-01: stored SHA-256 is of the server-composited bytes", docF01.clientSignatureHash === hashF01, `${docF01.clientSignatureHash} vs ${hashF01}`);
const payloadAfter = await actions.resolveDocumentLink.handler(publicCtx(), { token: linkF01.token, userAgent: "test" });
check("F-34: client-role fill value present in payload after signing", payloadAfter.fillValues?.["f-client"] === "Client Answer", JSON.stringify(payloadAfter.fillValues));
check("F-34: contractor-role fill value still absent after signing", !("f-secret" in (payloadAfter.fillValues ?? {})), JSON.stringify(payloadAfter.fillValues));

// --- 10. F-03/F-05/F-26: upload sniffing, signed blob serving, restore caps ---
const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const webmMagic = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x93, 0x42, 0x82, 0x88]);
const mp4Magic = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
const htmlBytes = Buffer.from("<html><body>phish</body></html>");

await throwsAsync("F-03: voice note claiming text/html is rejected",
  () => actions.addVoiceNote.handler(ctxFor(owner1), { jobId: jobF01.id, title: "x", filename: "x.html", contentType: "text/html", durationSeconds: 3, dataBase64: htmlBytes.toString("base64") }));
await throwsAsync("F-03: voice note whose bytes mismatch the claimed audio type is rejected",
  () => actions.addVoiceNote.handler(ctxFor(owner1), { jobId: jobF01.id, title: "x", filename: "x.webm", contentType: "audio/webm", durationSeconds: 3, dataBase64: pngMagic.toString("base64") }));
const voiceOk = await actions.addVoiceNote.handler(ctxFor(owner1), { jobId: jobF01.id, title: "ok", filename: "note.webm", contentType: "audio/webm;codecs=opus", durationSeconds: 3, dataBase64: webmMagic.toString("base64") });
const voiceRow = (await db.select().from(schema.voiceNotes).where(eq(schema.voiceNotes.id, voiceOk.id)).limit(1))[0]!;
check("F-03: real WebM voice note accepted, canonical type stored", voiceRow.contentType === "audio/webm", voiceRow.contentType);

await throwsAsync("F-03: photo upload with HTML bytes claiming image/png is rejected",
  () => actions.addPhoto.handler(ctxFor(owner1), { jobId: jobF01.id, stage: "before", caption: "", filename: "x.png", contentType: "image/png", capturedAt: now.toISOString(), dataBase64: htmlBytes.toString("base64"), annotatedFromId: null }));
const photoOk = await actions.addPhoto.handler(ctxFor(owner1), { jobId: jobF01.id, stage: "before", caption: "", filename: "x.png", contentType: "image/png", capturedAt: now.toISOString(), dataBase64: pngMagic.toString("base64"), annotatedFromId: null });
check("F-03: real PNG photo accepted", photoOk.id > 0);

await throwsAsync("F-03: slideshow claiming text/html is rejected",
  () => actions.saveSlideshowVideo.handler(ctxFor(owner1), { jobId: jobF01.id, caption: "", branded: false, filename: "x.html", contentType: "text/html", dataBase64: htmlBytes.toString("base64"), photoIds: [photoOk.id] }));
const videoOk = await actions.saveSlideshowVideo.handler(ctxFor(owner1), { jobId: jobF01.id, caption: "", branded: false, filename: "x.mp4", contentType: "video/mp4", dataBase64: mp4Magic.toString("base64"), photoIds: [photoOk.id] });
check("F-03: real MP4 slideshow accepted", videoOk.id > 0);

// F-26: restore coerces blob content types, caps blob count, and a
// decompression bomb is rejected during capped streaming inflate —
// before any table is touched.
const platformAdmin = await mkUser("Platform Admin", "admin@test.com", 1, { isPlatformAdmin: true });
const exported = await actions.exportBackup.handler(ctxFor(owner1), {});
const payload = JSON.parse(new TextDecoder().decode(gunzipSync(Buffer.from(exported.dataBase64, "base64"))));
payload.blobs["evil/page"] = { contentType: "text/html", dataBase64: htmlBytes.toString("base64") };
const repacked = Buffer.from(gzipSync(new TextEncoder().encode(JSON.stringify(payload)))).toString("base64");
await actions.restoreBackup.handler(ctxFor(platformAdmin), { dataBase64: repacked });
check("F-26: restored text/html blob is coerced to application/octet-stream", blobTypes.get("evil/page") === "application/octet-stream", blobTypes.get("evil/page") ?? "missing");

const payload2 = JSON.parse(new TextDecoder().decode(gunzipSync(Buffer.from(exported.dataBase64, "base64"))));
for (let i = 0; i < 10_001; i++) payload2.blobs[`bulk/${i}`] = { contentType: "image/png", dataBase64: pngMagic.toString("base64") };
const repacked2 = Buffer.from(gzipSync(new TextEncoder().encode(JSON.stringify(payload2)))).toString("base64");
await throwsAsync("F-26: restore with too many blob entries is rejected",
  () => actions.restoreBackup.handler(ctxFor(platformAdmin), { dataBase64: repacked2 }), /too many attachments/);

const markerClient = (await db.insert(schema.clients).values({ name: "Bomb Marker", createdAt: now, updatedAt: now }).returning({ id: schema.clients.id }))[0]!;
const bomb = Buffer.from(gzipSync(new Uint8Array(310_000_000))).toString("base64");
await throwsAsync("F-26: decompression bomb is rejected",
  () => actions.restoreBackup.handler(ctxFor(platformAdmin), { dataBase64: bomb }), /not a valid Crewkat backup/);
const markerAlive = (await db.select({ id: schema.clients.id }).from(schema.clients).where(eq(schema.clients.id, markerClient.id)).limit(1))[0];
check("F-26: bomb restore never proceeded (existing data intact)", !!markerAlive);

// F-05/F-03 serving: boot the real server.mjs against a scratch data dir
// and exercise /blobs over HTTP.
const serveDir = await mkdtemp(join(tmpdir(), "crewkat-blobs-"));
await mkdir(join(serveDir, "blobs", "voice", "1"), { recursive: true });
await mkdir(join(serveDir, "blobs", "marketplace", "7"), { recursive: true });
await writeFile(join(serveDir, "blobs", "voice", "1", "htmlblob"), htmlBytes);
await writeFile(join(serveDir, "blobs", "voice", "1", "htmlblob.meta.json"), JSON.stringify({ contentType: "text/html", size: htmlBytes.length }));
await writeFile(join(serveDir, "blobs", "marketplace", "7", "pic.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
await writeFile(join(serveDir, "blobs", "marketplace", "7", "pic.jpg.meta.json"), JSON.stringify({ contentType: "image/jpeg", size: 7 }));
const servePort = 18741 + Math.floor(Math.random() * 200);
const serverProc = spawn("bun", [join(import.meta.dir, "..", "server.mjs")], {
  env: { ...process.env, DATA_DIR: serveDir, PORT: String(servePort) },
  stdio: "ignore",
});
try {
  const base = `http://127.0.0.1:${servePort}`;
  let up = false;
  for (let i = 0; i < 90 && !up; i++) {
    try { up = (await fetch(`${base}/healthz`)).ok; } catch { await new Promise((r) => setTimeout(r, 1000)); }
  }
  check("F-05: blob test server booted", up);
  const unsigned = await fetch(`${base}/blobs/voice/1/htmlblob`);
  check("F-05: unsigned non-marketplace blob URL is refused", unsigned.status === 403, String(unsigned.status));
  const signingKey = (await readFile(join(serveDir, ".blob-signing-key"), "utf8")).trim();
  const sign = (key: string, exp: number) => createHmac("sha256", signingKey).update(`${key}\n${exp}`).digest("base64url");
  const goodExp = Math.floor(Date.now() / 1000) + 3600;
  const signedRes = await fetch(`${base}/blobs/voice/1/htmlblob?exp=${goodExp}&sig=${sign("voice/1/htmlblob", goodExp)}`);
  check("F-03: signed HTML-typed blob is not served as text/html", signedRes.status === 200 && signedRes.headers.get("content-type") === "application/octet-stream", `${signedRes.status} ${signedRes.headers.get("content-type")}`);
  check("F-03: blob response carries the CSP sandbox header", (signedRes.headers.get("content-security-policy") ?? "").includes("sandbox"), signedRes.headers.get("content-security-policy") ?? "none");
  check("F-05: non-marketplace blob is not publicly cached", (signedRes.headers.get("cache-control") ?? "").startsWith("private"), signedRes.headers.get("cache-control") ?? "none");
  const expiredExp = Math.floor(Date.now() / 1000) - 60;
  const expired = await fetch(`${base}/blobs/voice/1/htmlblob?exp=${expiredExp}&sig=${sign("voice/1/htmlblob", expiredExp)}`);
  check("F-05: expired signed blob URL is refused", expired.status === 403, String(expired.status));
  const tampered = await fetch(`${base}/blobs/voice/1/htmlblob?exp=${goodExp}&sig=${sign("voice/1/other", goodExp)}`);
  check("F-05: signature for a different key is refused", tampered.status === 403, String(tampered.status));
  const market = await fetch(`${base}/blobs/marketplace/7/pic.jpg`);
  check("F-05: marketplace photo stays public and unsigned", market.status === 200 && market.headers.get("content-type") === "image/jpeg" && (market.headers.get("cache-control") ?? "").startsWith("public"), `${market.status} ${market.headers.get("content-type")}`);
} finally {
  serverProc.kill();
}

// --- 10. Payments integrity (deep-audit F-04/F-16/F-18/F-19/F-23) -----------------
const baseStripeEvent = {
  userId: null, customerId: null, subscriptionId: null, subscriptionStatus: null,
  currentPeriodEnd: null, cancelAtPeriodEnd: false, checkoutType: null, plan: null,
  listingId: null, companyId: null, packSize: null, stripeSessionId: null,
  invoiceId: null, paymentIntentId: null, amountTotalCents: null,
  paymentMethodType: null, paymentStatus: null, connectAccountId: null, priceId: null,
  expectedAmountCents: null, discountCents: null, amountRefundedCents: null,
  chargeId: null, disputeStatus: null,
};
let evtSeq = 0;
const stripeEvent = (over: Record<string, unknown>) => ({ ...baseStripeEvent, eventId: `evt_pay_${++evtSeq}`, ...over });
const subWebhookCtx = (event: Record<string, unknown>) => publicCtx(async () => event);
const userRow = async (id: number) => (await db.select().from(schema.authUsers).where(eq(schema.authUsers.id, id)).limit(1))[0]!;

// (a) Non-subscription failure/abandon events never strip Premium.
const premUser = await mkUser("Premium Pat", "pat@test.com", 1, { tier: "premium", subscriptionStatus: "active", stripeCustomerId: "cus_pat", stripeSubscriptionId: "sub_pat" });
await actions.handleStripeWebhook.handler(subWebhookCtx(stripeEvent({ eventType: "checkout.session.expired", userId: premUser.id, customerId: "cus_pat" })), { payload: "x", signature: "y" });
let patRow = await userRow(premUser.id);
check("F-04: checkout.session.expired leaves a premium user's tier alone", patRow.tier === "premium" && patRow.subscriptionStatus === "active", `${patRow.tier}/${patRow.subscriptionStatus}`);
await actions.handleStripeWebhook.handler(subWebhookCtx(stripeEvent({ eventType: "payment_intent.payment_failed", userId: premUser.id, customerId: "cus_pat", paymentIntentId: "pi_fail" })), { payload: "x", signature: "y" });
patRow = await userRow(premUser.id);
check("F-04: payment_intent.payment_failed leaves a premium user's tier alone", patRow.tier === "premium" && patRow.subscriptionStatus === "active", `${patRow.tier}/${patRow.subscriptionStatus}`);

// (b) subscription.deleted only downgrades the CURRENT subscription —
// and never a founding (lifetime) member.
const founderUser = await mkUser("Founder Fran", "fran@test.com", 1, { tier: "premium", subscriptionStatus: "founding_member", stripeCustomerId: "cus_fran", stripeSubscriptionId: "sub_fran_current" });
await actions.handleStripeWebhook.handler(subWebhookCtx(stripeEvent({ eventType: "customer.subscription.deleted", userId: founderUser.id, customerId: "cus_fran", subscriptionId: "sub_unrelated_old", subscriptionStatus: "canceled" })), { payload: "x", signature: "y" });
const franRow = await userRow(founderUser.id);
check("F-04: founding member keeps founding status after subscription.deleted for an unrelated subscription", franRow.tier === "premium" && franRow.subscriptionStatus === "founding_member", `${franRow.tier}/${franRow.subscriptionStatus}`);
await actions.handleStripeWebhook.handler(subWebhookCtx(stripeEvent({ eventType: "customer.subscription.deleted", userId: premUser.id, customerId: "cus_pat", subscriptionId: "sub_some_old_one", subscriptionStatus: "canceled" })), { payload: "x", signature: "y" });
patRow = await userRow(premUser.id);
check("F-04: premium user survives subscription.deleted for an unrelated subscription", patRow.tier === "premium" && patRow.subscriptionStatus === "active", `${patRow.tier}/${patRow.subscriptionStatus}`);
await actions.handleStripeWebhook.handler(subWebhookCtx(stripeEvent({ eventType: "customer.subscription.deleted", userId: premUser.id, customerId: "cus_pat", subscriptionId: "sub_pat", subscriptionStatus: "canceled" })), { payload: "x", signature: "y" });
patRow = await userRow(premUser.id);
check("F-04: subscription.deleted for the current subscription still downgrades", patRow.tier === "free", patRow.tier);

// (c) checkout.session.completed with payment_status "unpaid" grants
// nothing — no bump, no credits, no founding lifetime.
const bumpListing = (await db.insert(schema.marketplaceListings).values({
  companyId: 1, title: "Unpaid bump", category: "plumbing", serviceArea: "Tampa", companyName: "Company One",
}).returning())[0]!;
await actions.handleStripeWebhook.handler(subWebhookCtx(stripeEvent({ eventType: "checkout.session.completed", checkoutType: "listing_bump", listingId: bumpListing.id, companyId: 1, stripeSessionId: "cs_unpaid_bump", paymentStatus: "unpaid", amountTotalCents: 500 })), { payload: "x", signature: "y" });
const bumpAfter = (await db.select().from(schema.marketplaceListings).where(eq(schema.marketplaceListings.id, bumpListing.id)).limit(1))[0]!;
const bumpRows = await db.select().from(schema.listingBumpPurchases).where(eq(schema.listingBumpPurchases.listingId, bumpListing.id));
check("F-16: unpaid checkout grants no listing bump", bumpAfter.featuredUntil === null && bumpRows.length === 0);
await actions.handleStripeWebhook.handler(subWebhookCtx(stripeEvent({ eventType: "checkout.session.completed", checkoutType: "credit_pack", packSize: 5, companyId: 2, stripeSessionId: "cs_unpaid_pack", paymentStatus: "unpaid", amountTotalCents: 900 })), { payload: "x", signature: "y" });
const creditsAfterUnpaid = (await db.select().from(schema.marketplaceCredits).where(eq(schema.marketplaceCredits.companyId, 2)).limit(1))[0];
check("F-16: unpaid checkout grants no credit pack", !creditsAfterUnpaid || creditsAfterUnpaid.balance === 0, JSON.stringify(creditsAfterUnpaid));
const hopefulUser = await mkUser("Hopeful Hank", "hank@test.com", 2);
await actions.handleStripeWebhook.handler(subWebhookCtx(stripeEvent({ eventType: "checkout.session.completed", plan: "founding_member", userId: hopefulUser.id, customerId: "cus_hank", paymentStatus: "unpaid", amountTotalCents: 14900, expectedAmountCents: 14900 })), { payload: "x", signature: "y" });
let hankRow = await userRow(hopefulUser.id);
check("F-16: unpaid checkout grants no founding lifetime", hankRow.tier === "free" && hankRow.subscriptionStatus !== "founding_member", `${hankRow.tier}/${hankRow.subscriptionStatus}`);
// Symmetrically, the async settle event DOES grant (paid + right amount).
await actions.handleStripeWebhook.handler(subWebhookCtx(stripeEvent({ eventType: "checkout.session.async_payment_succeeded", plan: "founding_member", userId: hopefulUser.id, customerId: "cus_hank", paymentStatus: "paid", amountTotalCents: 14900, expectedAmountCents: 14900 })), { payload: "x", signature: "y" });
hankRow = await userRow(hopefulUser.id);
check("F-16: async_payment_succeeded grants founding lifetime once the money lands", hankRow.tier === "premium" && hankRow.subscriptionStatus === "founding_member", `${hankRow.tier}/${hankRow.subscriptionStatus}`);
// Wrong amount (even paid) grants nothing.
const wrongAmtUser = await mkUser("Wrong Amount Wendy", "wendy@test.com", 2);
await actions.handleStripeWebhook.handler(subWebhookCtx(stripeEvent({ eventType: "checkout.session.completed", plan: "founding_member", userId: wrongAmtUser.id, customerId: "cus_wendy", paymentStatus: "paid", amountTotalCents: 100, expectedAmountCents: 14900 })), { payload: "x", signature: "y" });
const wendyRow = await userRow(wrongAmtUser.id);
check("F-16: paid checkout with the wrong amount grants no founding lifetime", wendyRow.tier === "free" && wendyRow.subscriptionStatus !== "founding_member", `${wendyRow.tier}/${wendyRow.subscriptionStatus}`);

// (e) Concurrent duplicate delivery of the same event processes once.
const dupEvent = stripeEvent({ eventType: "checkout.session.completed", checkoutType: "credit_pack", packSize: 5, companyId: 3, stripeSessionId: "cs_dup_concurrent", paymentStatus: "paid", amountTotalCents: 900 });
const [dupR1, dupR2] = await Promise.all([
  actions.handleStripeWebhook.handler(subWebhookCtx(dupEvent), { payload: "x", signature: "y" }),
  actions.handleStripeWebhook.handler(subWebhookCtx(dupEvent), { payload: "x", signature: "y" }),
]);
check("F-23: concurrent duplicate webhook delivery processes exactly once", [dupR1, dupR2].filter((r: any) => r.processed).length === 1 && [dupR1, dupR2].filter((r: any) => r.duplicate).length === 1, JSON.stringify([dupR1, dupR2]));
const dupBal = (await db.select().from(schema.marketplaceCredits).where(eq(schema.marketplaceCredits.companyId, 3)).limit(1))[0];
check("F-23: concurrent duplicate credits the balance once (+5)", dupBal?.balance === 5, `balance=${dupBal?.balance}`);

// (f) A full refund of the founding charge reverses the entitlement.
await actions.handleStripeWebhook.handler(subWebhookCtx(stripeEvent({ eventType: "charge.refunded", customerId: "cus_fran", chargeId: "ch_fran", paymentIntentId: "pi_fran", amountTotalCents: 14900, amountRefundedCents: 14900 })), { payload: "x", signature: "y" });
const franAfterRefund = await userRow(founderUser.id);
check("F-19: full refund of a founding purchase reverses the entitlement", franAfterRefund.tier === "free" && franAfterRefund.subscriptionStatus === "refunded", `${franAfterRefund.tier}/${franAfterRefund.subscriptionStatus}`);

// (d) Play lifetime grant refuses the 101st founding grant — the
// purchase stays recorded and the cap hit is surfaced, not granted.
const fmSeed = Array.from({ length: 100 }, (_, i) => ({
  companyId: 1, name: `Seed Founder ${i + 1}`, email: `seedfounder${i + 1}@test.com`,
  passwordHash: "x", passwordSalt: "y", emailVerifiedAt: now, createdAt: now, updatedAt: now,
  tier: "premium" as const, subscriptionStatus: "founding_member",
}));
await db.insert(schema.authUsers).values(fmSeed);
const lateUser = await mkUser("Late Larry", "larry@test.com", 1);
await throwsAsync("F-18: Play lifetime purchase past the founding cap is refused", () =>
  actions.verifyPlayLifetimePurchase.handler(playCtx(lateUser), { purchaseToken: "lifetime-token-101", sku: "crewkat_premium_lifetime" }), /100 founding/);
const larryRow = await userRow(lateUser.id);
check("F-18: cap-hit Play buyer is NOT granted founding premium", larryRow.tier === "free" && larryRow.subscriptionStatus !== "founding_member", `${larryRow.tier}/${larryRow.subscriptionStatus}`);
const larryPurchase = (await db.select().from(schema.playBillingPurchases).where(eq(schema.playBillingPurchases.purchaseToken, "lifetime-token-101")).limit(1))[0];
check("F-18: cap-hit Play purchase stays recorded for refund/manual handling", !!larryPurchase && larryPurchase.userId === lateUser.id);
const capEvents = await db.select().from(schema.subscriptionEvents).where(eq(schema.subscriptionEvents.userId, lateUser.id));
check("F-18: cap hit is surfaced as a founding_cap_reached event", capEvents.some((e) => e.eventType === "founding_cap_reached"), JSON.stringify(capEvents.map((e) => e.eventType)));

// Structural: server.mjs OG/company lookups and XFF handling.
const serverMjs = await readFile(join(import.meta.dir, "..", "server.mjs"), "utf8");
check("server.mjs has no settings id=1 lookup", !serverMjs.includes("FROM settings WHERE id = 1"));
check("server.mjs clientIp takes the last XFF entry", serverMjs.includes("parts[parts.length - 1]"));

// --- 11. Portal data minimization (deep-audit F-09/F-11) -----------------------
// Fresh job + token here: the section-10 restore round-trips replaced the
// database contents, so section 3's job2 no longer exists.
const jobF09 = (await db.insert(schema.jobs).values({
  companyId: 2, clientName: "Portal Client", jobAddress: "1 Main St", jobType: "Kitchen",
  jobDate: "2026-12-20", createdAt: now, updatedAt: now,
}).returning())[0]!;
await db.insert(schema.portalTokens).values({
  companyId: 2, jobId: jobF09.id, tokenHash: "hash-portal-f09", tokenHint: "hint", shortCode: "PORTALF09",
  expiresAt: new Date(Date.now() + 86400000), createdAt: now,
});
// F-09: portal selections carry NO cost fields; the contractor view keeps them.
await db.insert(schema.selections).values({ companyId: 2, jobId: jobF09.id, category: "Tile", item: "Floor tile", vendor: "TileCo", estimatedCost: "800", actualCost: "512", createdAt: now, updatedAt: now });
const portalF09 = await actions.getPortalData.handler(publicCtx(), { token: "PORTALF09" });
check("F-09: portal returns the selection", portalF09.selections.length === 1, JSON.stringify(portalF09.selections));
check("F-09: portal selection has no estimatedCost/actualCost", portalF09.selections.length === 1 && !("estimatedCost" in portalF09.selections[0]) && !("actualCost" in portalF09.selections[0]), JSON.stringify(portalF09.selections[0]));
const opsF09 = await actions.getJobOperations.handler(ctxFor(owner2), { jobId: jobF09.id });
check("F-09: contractor selection view keeps both costs", opsF09.selections[0]?.estimatedCost === "800" && opsF09.selections[0]?.actualCost === "512", JSON.stringify(opsF09.selections[0]));
// F-11: portal photo visibility keys on photos.sharedWithClient (0105).
const mkPortalPhoto = async (over: Record<string, unknown> = {}) => (await db.insert(schema.photos).values({
  companyId: 2, jobId: jobF09.id, stage: "during", caption: "p", blobKey: `photos/${jobF09.id}/x.jpg`, filename: "x.jpg", contentType: "image/jpeg", createdAt: now, ...over,
}).returning({ id: schema.photos.id }))[0]!.id;
const sharedPhotoId = await mkPortalPhoto();
const unsharedPhotoId = await mkPortalPhoto({ sharedWithClient: false });
const portalF11 = await actions.getPortalData.handler(publicCtx(), { token: "PORTALF09" });
check("F-11: portal lists the shared photo", portalF11.photos.some((p: any) => p.id === sharedPhotoId), JSON.stringify(portalF11.photos.map((p: any) => p.id)));
check("F-11: portal hides the unshared photo", !portalF11.photos.some((p: any) => p.id === unsharedPhotoId));
await throwsAsync("F-11: unshared photo is not downloadable via the portal", () =>
  actions.getPortalPhotoDownload.handler(publicCtx(), { token: "PORTALF09", photoId: unsharedPhotoId }), /not found/i);
await actions.togglePhotoClientShare.handler(ctxFor(owner2), { id: unsharedPhotoId, sharedWithClient: true });
const portalF11b = await actions.getPortalData.handler(publicCtx(), { token: "PORTALF09" });
check("F-11: contractor toggle shares the photo with the client", portalF11b.photos.some((p: any) => p.id === unsharedPhotoId));
const uploadedF11 = await actions.addPhoto.handler(ctxFor(owner2), { jobId: jobF09.id, stage: "before", caption: "", filename: "new.png", contentType: "image/png", capturedAt: now.toISOString(), dataBase64: pngMagic.toString("base64"), annotatedFromId: null });
const uploadedRowF11 = (await db.select().from(schema.photos).where(eq(schema.photos.id, uploadedF11.id)).limit(1))[0]!;
check("F-11: new photo uploads default to NOT shared with the client", uploadedRowF11.sharedWithClient === false);
const journalF11 = JSON.parse(await readFile(join(import.meta.dir, "drizzle/meta/_journal.json"), "utf8"));
check("F-11: migration 0105_photo_shared_with_client is in the journal", journalF11.entries.some((e: any) => e.tag === "0105_photo_shared_with_client"));
const sqlF11 = await readFile(join(import.meta.dir, "drizzle/0105_photo_shared_with_client.sql"), "utf8");
check("F-11: migration adds photos.shared_with_client defaulting shared (existing rows keep portal behavior)", sqlF11.includes("shared_with_client") && sqlF11.includes("DEFAULT 1"));

// --- 12. Marketplace reveal cap + audit trail (deep-audit F-13) -----------------
const oldAccount = { createdAt: new Date(Date.now() - 30 * 86400000) };
const revealOwner = await mkUser("Reveal Owner", "reveal-owner@test.com", 21, oldAccount);
const revealListing = await createListing(revealOwner, { ...listingArgs, title: "Reveal target", companyName: "Reveal Co", companyPhone: "555-0100" });
const revealer = await mkUser("Revealer", "revealer@test.com", 22);
const reveal1 = await actions.unlockMarketplaceContact.handler(ctxFor(revealer), { listingId: revealListing.id });
check("F-13: reveal still returns the phone, free", reveal1.phone === "555-0100" && reveal1.source === "free", JSON.stringify(reveal1));
const revealEvents = await db.select().from(schema.rateLimitEvents).where(eq(schema.rateLimitEvents.scope, "marketplace_reveal"));
check("F-13: reveal writes a rateLimitEvents audit row for the company", revealEvents.some((e) => e.key === "22"), JSON.stringify(revealEvents.map((e) => e.key)));
await db.insert(schema.rateLimitEvents).values(Array.from({ length: 50 }, () => ({ scope: "marketplace_reveal", key: "22", occurredAt: new Date() })));
await throwsAsync("F-13: reveal is refused past the daily per-company cap", () =>
  actions.unlockMarketplaceContact.handler(ctxFor(revealer), { listingId: revealListing.id }), /contacts today/);

// --- 13. Sybil flag resistance (deep-audit F-14) --------------------------------
const flagTargetOwner = await mkUser("Flag Target", "flagtarget@test.com", 31, oldAccount);
const flagTarget = await createListing(flagTargetOwner, { ...listingArgs, title: "Flag target", companyName: "Target Co" });
const sybils = [
  await mkUser("Sybil 1", "sybil1@test.com", 32),
  await mkUser("Sybil 2", "sybil2@test.com", 33),
  await mkUser("Sybil 3", "sybil3@test.com", 34),
];
for (const s of sybils) {
  await actions.marketplaceListingFlag.handler(ctxFor(s), { listingId: flagTarget.id, reason: "spam", details: "" });
}
let targetRow = (await db.select().from(schema.marketplaceListings).where(eq(schema.marketplaceListings.id, flagTarget.id)).limit(1))[0]!;
check("F-14: three fresh Sybil flags do NOT auto-hide a listing", targetRow.moderationStatus === "active", targetRow.moderationStatus);
check("F-14: Sybil flags are still recorded for moderators", targetRow.flagCount === 3, `flagCount=${targetRow.flagCount}`);
const sybilSecond = await mkUser("Sybil 1b", "sybil1b@test.com", 32);
await throwsAsync("F-14: a second flag from the same company is deduped", () =>
  actions.marketplaceListingFlag.handler(ctxFor(sybilSecond), { listingId: flagTarget.id, reason: "spam", details: "" }), /already reported/);
const establishedFlaggers = [
  await mkUser("Established 1", "est1@test.com", 35, oldAccount),
  await mkUser("Established 2", "est2@test.com", 36, oldAccount),
  await mkUser("Established 3", "est3@test.com", 37, oldAccount),
];
for (const e of establishedFlaggers) {
  await actions.marketplaceListingFlag.handler(ctxFor(e), { listingId: flagTarget.id, reason: "spam", details: "" });
}
targetRow = (await db.select().from(schema.marketplaceListings).where(eq(schema.marketplaceListings.id, flagTarget.id)).limit(1))[0]!;
check("F-14: flags from 3 distinct established companies auto-hide", targetRow.moderationStatus === "pending_review", targetRow.moderationStatus);
const ownerNotes = await db.select().from(schema.userNotifications).where(eq(schema.userNotifications.userId, flagTargetOwner.id));
check("F-14: the listing owner is alerted when auto-hide fires", ownerNotes.some((n) => n.kind === "listing-auto-hidden"), JSON.stringify(ownerNotes.map((n) => n.kind)));

// --- 14. Marketplace messaging abuse controls (deep-audit F-15) ------------------
const msgOwner = await mkUser("Msg Owner", "msgowner@test.com", 41, oldAccount);
const msgListing = await createListing(msgOwner, { ...listingArgs, title: "Message target", companyName: "Msg Co" });
const talker = await mkUser("Talker", "talker@test.com", 42, oldAccount);
const convoF15 = await actions.startMarketplaceConversation.handler(ctxFor(talker), { listingId: msgListing.id });
const sentF15 = await actions.sendMarketplaceMessage.handler(ctxFor(talker), { conversationId: convoF15.conversationId, body: "Hello, is this still available?", image: null });
check("F-15: a normal marketplace message sends", typeof sentF15.id === "number");
await throwsAsync("F-15: a message body failing the listing text scan is blocked", () =>
  actions.sendMarketplaceMessage.handler(ctxFor(talker), { conversationId: convoF15.conversationId, body: "I sell cocaine cheap, call me", image: null }), /blocked by marketplace moderation/);
const blockedUser = await mkUser("Blocked Sender", "blocked@test.com", 43, oldAccount);
await db.insert(schema.blockedSenders).values({ userId: blockedUser.id, reason: "spam", blockedAt: new Date() });
await throwsAsync("F-15: a platform-blocked sender cannot start a conversation", () =>
  actions.startMarketplaceConversation.handler(ctxFor(blockedUser), { listingId: msgListing.id }), /can't send marketplace messages/);
const blockedConvo = (await db.insert(schema.marketplaceConversations).values({ listingId: msgListing.id, ownerCompanyId: 41, inquirerCompanyId: 43, lastMessageAt: new Date(), createdAt: new Date() }).returning({ id: schema.marketplaceConversations.id }))[0]!;
await throwsAsync("F-15: a platform-blocked sender cannot send in an existing conversation", () =>
  actions.sendMarketplaceMessage.handler(ctxFor(blockedUser), { conversationId: blockedConvo.id, body: "hi", image: null }), /can't send marketplace messages/);
await db.update(schema.marketplaceListings).set({ moderationStatus: "removed" }).where(eq(schema.marketplaceListings.id, msgListing.id));
await throwsAsync("F-15: messaging stops when the listing is removed", () =>
  actions.sendMarketplaceMessage.handler(ctxFor(talker), { conversationId: convoF15.conversationId, body: "still there?", image: null }), /no longer available/);
await db.update(schema.marketplaceListings).set({ moderationStatus: "active" }).where(eq(schema.marketplaceListings.id, msgListing.id));
const capTalker = await mkUser("Cap Talker", "captalker@test.com", 44, oldAccount);
await db.insert(schema.rateLimitEvents).values(Array.from({ length: 20 }, () => ({ scope: "marketplace_conversation_start", key: "44", occurredAt: new Date() })));
await throwsAsync("F-15: conversation starts are capped per company per day", () =>
  actions.startMarketplaceConversation.handler(ctxFor(capTalker), { listingId: msgListing.id }), /conversations today/);
await db.insert(schema.featureFlags).values({ key: "marketplace_enabled", enabled: false, description: "", updatedAt: new Date() })
  .onConflictDoUpdate({ target: schema.featureFlags.key, set: { enabled: false } });
await throwsAsync("F-15: the marketplace kill-switch blocks conversation reads", () =>
  actions.marketplaceConversations.handler(ctxFor(talker), {}), /MARKETPLACE_DISABLED/);
await db.update(schema.featureFlags).set({ enabled: true }).where(eq(schema.featureFlags.key, "marketplace_enabled"));

// --- 15. Estimate requests bind to the lead form code (deep-audit F-12) ---------
// submitEstimateRequest used to hard-bind every public submission (lead AND
// auto-created appointment) to company 1. It now resolves the tenant from
// the published lead form code, exactly like submitLeadForm.
await db.update(schema.settings).set({ leadFormCode: "f12-company-one-code" }).where(eq(schema.settings.companyId, 1));
// Company B gets a fresh settings row: the F-26 restore in section 10
// replaced the whole database with a company-1-scoped export, so the
// original company-2 settings row no longer exists by this point.
await db.insert(schema.settings).values({ companyId: 51, companyName: "Company B F12", leadFormCode: "f12-company-b-code", updatedAt: now });
const estArgs = {
  name: "Estimate Erin", phone: "8135550600", email: "erin@example.com",
  address: "22 Palm Ave", serviceType: "Kitchen remodel",
  projectDetails: "Full kitchen gut and reface, roughly 120 sq ft.",
  preferredContactTime: "", preferredDate: "", preferredTime: "", company: "",
};
await throwsAsync("F-12: submitEstimateRequest with NO code is rejected", () =>
  actions.submitEstimateRequest.handler(publicCtx(), { ...estArgs }), /Request rejected/);
await throwsAsync("F-12: submitEstimateRequest with an unknown code is rejected", () =>
  actions.submitEstimateRequest.handler(publicCtx(), { ...estArgs, code: "no-such-code-0000" }), /Request rejected/);
const erinLeads = (await db.select().from(schema.leads)).filter((l) => l.email === "erin@example.com");
check("F-12: rejected submissions created no leads", erinLeads.length === 0, JSON.stringify(erinLeads.map((l) => l.companyId)));
const estB = await actions.submitEstimateRequest.handler(publicCtx(), { ...estArgs, code: "f12-company-b-code", preferredDate: "2027-01-15", preferredTime: "09:30" });
const leadB = (await db.select().from(schema.leads).where(eq(schema.leads.id, estB.id)))[0]!;
check("F-12: lead with company B's code lands on company B, not company 1", leadB.companyId === 51, `companyId=${leadB.companyId}`);
const apptsB = await db.select().from(schema.appointments).where(eq(schema.appointments.companyId, 51));
check("F-12: appointment with company B's code lands on company B", apptsB.some((a) => a.clientName === "Estimate Erin" && a.startsAt.includes("2027-01-15")), JSON.stringify(apptsB.map((a) => a.clientName)));
const appts1F12 = await db.select().from(schema.appointments).where(eq(schema.appointments.companyId, 1));
check("F-12: no appointment landed on company 1", !appts1F12.some((a) => a.clientName === "Estimate Erin"));
// Duplicate suppression is scoped to the resolved company: 3 submissions
// with the same phone/email exhaust company B's allowance, the 4th is
// refused — but the same phone/email is still accepted by company A.
const dupArgs = { ...estArgs, name: "Dup Dana", phone: "8135550700", email: "dana@example.com", code: "f12-company-b-code" };
await actions.submitEstimateRequest.handler(publicCtx(), dupArgs);
await actions.submitEstimateRequest.handler(publicCtx(), dupArgs);
await actions.submitEstimateRequest.handler(publicCtx(), dupArgs);
await throwsAsync("F-12: 4th same phone/email request to the same company is suppressed", () =>
  actions.submitEstimateRequest.handler(publicCtx(), dupArgs), /Too many recent requests/);
const crossCo = await actions.submitEstimateRequest.handler(publicCtx(), { ...dupArgs, code: "f12-company-one-code" });
const crossLead = (await db.select().from(schema.leads).where(eq(schema.leads.id, crossCo.id)))[0]!;
check("F-12: duplicate suppression counts against the resolved company only", crossLead.companyId === 1, `companyId=${crossLead.companyId}`);

// --- 16. Auth hardening (deep-audit F-10/F-35/F-37/F-38/F-39) -----------------
// F-10: the platform-team TOTP gate is shared by login, googleSignIn,
// and crewLogin. F-39: TOTP replay protection, recovery codes, the
// setup-verify attempt burn, and the per-IP+company crew lockout.
// F-35: legacy sessions no longer renew. F-37: reset/resend cooldown
// oracle swallowed, dummy KDF derive, attempt pruning. F-38: new
// hashes at 600k iterations, legacy hashes rehash on login.
async function pbkdf2Hex(password: string, saltHex: string, iterations: number): Promise<string> {
  const salt = Uint8Array.from(saltHex.match(/.{1,2}/g) ?? [], (v) => Number.parseInt(v, 16));
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, material, 256);
  return Array.from(new Uint8Array(bits)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function sha256HexOf(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map((v) => v.toString(16).padStart(2, "0")).join("");
}
const WS5_PW = "correct horse battery staple";
const ws5Salt = "00112233445566778899aabbccddeeff";
const ws5Admin = await mkUser("WS5 Admin", "ws5admin@test.com", 61, {
  isPlatformAdmin: true,
  passwordHash: await pbkdf2Hex(WS5_PW, ws5Salt, 210_000), passwordSalt: ws5Salt, passwordIterations: 210_000,
});
const ws5Ctx = ctxFor(ws5Admin);
await db.insert(schema.platformSettings).values({ key: "admin_2fa_required", value: "1", updatedAt: now })
  .onConflictDoUpdate({ target: schema.platformSettings.key, set: { value: "1", updatedAt: now } });
const ws5Start = await actions.adminTotpSetupStart.handler(ws5Ctx, {});
const ws5Verify = await actions.adminTotpSetupVerify.handler(ws5Ctx, { code: totpCode(ws5Start.secret) });
check("F-39: setup verify returns 8 recovery codes (shown once)", ws5Verify.ok === true && Array.isArray(ws5Verify.recoveryCodes) && ws5Verify.recoveryCodes.length === 8, JSON.stringify(ws5Verify.recoveryCodes?.length));
const ws5Status = await actions.adminTotpStatus.handler(ws5Ctx, {});
check("F-39: status reports 8 recovery codes remaining", ws5Status.recoveryCodesRemaining === 8, String(ws5Status.recoveryCodesRemaining));

// Password login: gated, and the legacy-iteration hash upgrades (F-38).
const ws5Login1 = await actions.login.handler(publicCtx(), { email: "ws5admin@test.com", password: WS5_PW });
check("F-10: password login is gated (totpRequired, no cookies)", ws5Login1.totpRequired === true && ws5Login1.setCookies.length === 0);
const ws5AdminRow = await userRow(ws5Admin.id);
check("F-38: legacy 210k hash is rehashed to 600k on login", ws5AdminRow.passwordIterations === 600_000, String(ws5AdminRow.passwordIterations));
const ws5PendingSession = await actions.getAuthSession.handler(publicCtx(), { _sessionToken: ws5Login1.sessionToken });
check("F-10: the pending proof does not authenticate getAuthSession", ws5PendingSession.user === null);
const ws5Code = totpCode(ws5Start.secret);
const ws5Done1 = await actions.verifyTotpLogin.handler(publicCtx(), { code: ws5Code, _sessionToken: ws5Login1.sessionToken });
check("F-10: verifyTotpLogin completes the gated password login", typeof ws5Done1.sessionToken === "string" && ws5Done1.totpRequired === false && ws5Done1.setCookies.length === 1);
// Replay: the SAME code against a fresh pending proof must fail (F-39).
const ws5Login2 = await actions.login.handler(publicCtx(), { email: "ws5admin@test.com", password: WS5_PW });
await throwsAsync("F-39: the same TOTP code cannot be replayed at the next login", () =>
  actions.verifyTotpLogin.handler(publicCtx(), { code: ws5Code, _sessionToken: ws5Login2.sessionToken }), /not valid/);

// Google sign-in: gated exactly like password login (F-10), and its
// pending proof completes through verifyTotpLogin (recovery code here).
googleAuth.verifyIdToken = async () => ({ sub: "google-sub-ws5", email: "ws5admin@test.com", emailVerified: true, name: "WS5 Admin" });
let ws5Google: any;
try {
  ws5Google = await actions.googleSignIn.handler(publicCtx(), { idToken: "stub" });
} finally {
  googleAuth.verifyIdToken = originalVerify;
}
check("F-10: Google sign-in is gated for an enrolled team member", ws5Google.totpRequired === true && ws5Google.setCookies.length === 0, JSON.stringify({ totpRequired: ws5Google.totpRequired, cookies: ws5Google.setCookies?.length }));
const ws5GoogleSession = await actions.getAuthSession.handler(publicCtx(), { _sessionToken: ws5Google.sessionToken });
check("F-10: the Google pending proof does not authenticate getAuthSession", ws5GoogleSession.user === null);
const ws5GoogleDone = await actions.verifyTotpLogin.handler(publicCtx(), { recoveryCode: ws5Verify.recoveryCodes[0], _sessionToken: ws5Google.sessionToken });
check("F-10/F-39: the Google pending proof completes via a recovery code", ws5GoogleDone.totpRequired === false && ws5GoogleDone.setCookies.length === 1);
const ws5Login3 = await actions.login.handler(publicCtx(), { email: "ws5admin@test.com", password: WS5_PW });
await throwsAsync("F-39: a spent recovery code cannot be reused", () =>
  actions.verifyTotpLogin.handler(publicCtx(), { recoveryCode: ws5Verify.recoveryCodes[0], _sessionToken: ws5Login3.sessionToken }), /not valid/);
const ws5Status2 = await actions.adminTotpStatus.handler(ws5Ctx, {});
check("F-39: recovery codes remaining drops to 7 after one use", ws5Status2.recoveryCodesRemaining === 7, String(ws5Status2.recoveryCodesRemaining));

// Setup verify burns the enrollment after 10 wrong codes (F-39).
const ws5Burn = await mkUser("WS5 Burn", "ws5burn@test.com", 62, { isPlatformAdmin: true });
const burnCtx = ctxFor(ws5Burn);
const burnStart = await actions.adminTotpSetupStart.handler(burnCtx, {});
const burnCode = totpCode(burnStart.secret);
const burnWrong = burnCode === "000000" ? "000001" : "000000";
for (let i = 0; i < 10; i++) {
  await actions.adminTotpSetupVerify.handler(burnCtx, { code: burnWrong }).catch(() => {});
}
await throwsAsync("F-39: setup verify burns the enrollment after 10 wrong codes", () =>
  actions.adminTotpSetupVerify.handler(burnCtx, { code: burnCode }), /Too many incorrect codes/);

// Crew lockout is per source-IP + company (F-39).
await db.insert(schema.companies).values({ id: 71, crewCode: "WS5CREW1", tier: "office", createdAt: now, updatedAt: now });
const pinSalt = "ffeeddccbbaa00112233445566778899";
const crewUser = await mkUser("WS5 Crew", "crew-ws5@crew.invalid", 71, {
  credentialType: "crew_pin", role: "field",
  pinHash: await pbkdf2Hex("246810", pinSalt, 210_000), pinSalt,
});
const crewCtxA = publicCtx(undefined, { clientIp: "198.51.100.10" });
const crewCtxB = publicCtx(undefined, { clientIp: "198.51.100.11" });
for (let i = 0; i < 10; i++) {
  await actions.crewLogin.handler(crewCtxA, { companyCode: "WS5CREW1", pin: "999999" }).catch(() => {});
}
await throwsAsync("F-39: 10 bad PINs lock crew sign-in for that source IP", () =>
  actions.crewLogin.handler(crewCtxA, { companyCode: "WS5CREW1", pin: "246810" }), /Too many crew sign-in attempts/);
const crewOk = await actions.crewLogin.handler(crewCtxB, { companyCode: "WS5CREW1", pin: "246810" });
check("F-39: crew sign-in from a different IP is NOT locked out", typeof crewOk.sessionToken === "string" && crewOk.user.id === crewUser.id && crewOk.totpRequired === false);

// Legacy sessions: honored inside their issued window, never renewed (F-35).
const legacyUser = await mkUser("Legacy Lou", "legacy@test.com", 63);
const legacyToken = `legacy-token-ws5-${"a".repeat(40)}`;
const legacyExpires = new Date(Date.now() + 29 * 86400000);
await db.insert(schema.authSessions).values({
  userId: legacyUser.id, tokenHash: await sha256HexOf(legacyToken), tokenType: "legacy",
  expiresAt: legacyExpires, lastSeenAt: new Date(Date.now() - 10 * 60000), createdAt: new Date(Date.now() - 86400000),
});
const legacySession = await actions.getAuthSession.handler(publicCtx(), { _sessionToken: legacyToken });
check("F-35: a legacy token still authenticates inside its issued window", legacySession.user?.id === legacyUser.id);
const legacyRow = (await db.select().from(schema.authSessions).where(eq(schema.authSessions.tokenHash, await sha256HexOf(legacyToken))).limit(1))[0]!;
check("F-35: using a legacy token does NOT extend its expiry", legacyRow.expiresAt.getTime() === legacyExpires.getTime(), `${legacyRow.expiresAt.toISOString()} vs ${legacyExpires.toISOString()}`);

// Oracles + lockout hygiene (F-37).
const oracleUser = await mkUser("Oracle Olga", "oracle@test.com", 64, { emailVerifiedAt: null });
const resend1 = await actions.resendVerification.handler(publicCtx(), { email: "oracle@test.com" });
check("F-37: first resend returns a code in dev fallback", typeof resend1.verificationCode === "string");
const resend2 = await actions.resendVerification.handler(publicCtx(), { email: "oracle@test.com" });
check("F-37: resend inside the cooldown returns the same ok shape (no oracle)", resend2.ok === true && resend2.verificationCode === null, JSON.stringify(resend2));
await mkUser("Reset Rita", "reset-ws5@test.com", 64);
const reset1 = await actions.requestPasswordReset.handler(publicCtx(), { email: "reset-ws5@test.com" });
check("F-37: first reset returns a code in dev fallback", typeof reset1.resetCode === "string");
const reset2 = await actions.requestPasswordReset.handler(publicCtx(), { email: "reset-ws5@test.com" });
check("F-37: reset inside the cooldown returns the same ok shape (no oracle)", reset2.ok === true && reset2.resetCode === null, JSON.stringify(reset2));
const resetUnknown = await actions.requestPasswordReset.handler(publicCtx(), { email: "nobody-here@test.com" });
check("F-37: unknown-email reset shape matches the cooldown shape", resetUnknown.ok === true && resetUnknown.resetCode === null && resetUnknown.emailDelivery === reset2.emailDelivery, JSON.stringify(resetUnknown));
await throwsAsync("F-37: unknown-email login still fails generically (dummy derive path)", () =>
  actions.login.handler(publicCtx(), { email: "ghost@test.com", password: "whatever-password" }), /Email or password is incorrect/);
await db.insert(schema.authLoginAttempts).values({ email: "prune@test.com", attemptedAt: new Date(Date.now() - 2 * 3600000) });
await actions.login.handler(publicCtx(), { email: "ghost2@test.com", password: "whatever-password" }).catch(() => {});
const pruneRows = await db.select().from(schema.authLoginAttempts).where(eq(schema.authLoginAttempts.email, "prune@test.com"));
check("F-37: login prunes authLoginAttempts older than the lockout window", pruneRows.length === 0, `${pruneRows.length} rows left`);

// New hashes at the current KDF count (F-38).
const signup600 = await actions.signUp.handler(publicCtx(), { name: "KDF Kate", email: "kdf@test.com", password: "supersecretpassword", marketplaceTermsAccepted: true });
const kdfRow = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.email, "kdf@test.com")).limit(1))[0]!;
check("F-38: new password hashes are written at 600,000 iterations", signup600.ok === true && kdfRow.passwordIterations === 600_000, String(kdfRow.passwordIterations));
const journalWs5 = JSON.parse(await readFile(join(import.meta.dir, "drizzle/meta/_journal.json"), "utf8"));
check("F-41: newest migration is 0110_bid_board_request_fk_repair", journalWs5.entries[journalWs5.entries.length - 1].tag === "0110_bid_board_request_fk_repair", journalWs5.entries[journalWs5.entries.length - 1].tag);

// --- WS6 (infrastructure): F-06 / F-07 / F-08 / F-29 / F-33 / F-36 ----------

// F-29: S3 backup endpoint validation — the full platform backup must
// never be PUT to a cleartext or IP-literal/link-local endpoint.
check("F-29: http:// endpoint rejected (cleartext backup)", s3EndpointProblem("http://acct123.r2.cloudflarestorage.com") !== null);
check("F-29: link-local IP endpoint rejected", s3EndpointProblem("https://169.254.169.254") !== null);
check("F-29: DNS IP-literal endpoint rejected", s3EndpointProblem("https://203.0.113.10") !== null);
check("F-29: IPv6 link-local endpoint rejected", s3EndpointProblem("https://[fe80::1]") !== null);
check("F-29: scheme-less endpoint rejected (the Dec 19 'Invalid URL' shape)", s3EndpointProblem("acct123.r2.cloudflarestorage.com") !== null);
check("F-29: localhost endpoint rejected", s3EndpointProblem("https://localhost:9000") !== null);
check("F-29: valid https R2 endpoint accepted", s3EndpointProblem("https://acct123.r2.cloudflarestorage.com") === null);
check("F-29: empty endpoint is unconfigured, not invalid", s3EndpointProblem("") === null);

// F-08: new short codes are 14 chars (>= 69 bits); pre-F-08 10-char
// codes keep resolving; resolution is rate-limited per IP + token.
const jobWs6 = (await db.insert(schema.jobs).values({ companyId: 1, clientName: "WS6 Client", jobAddress: "9 Audit Way", jobType: "Remodel", jobDate: "2026-12-20", createdAt: now, updatedAt: now }).returning({ id: schema.jobs.id }))[0]!;
const savedWs6 = await actions.saveDocument.handler(ctxFor(owner1), {
  jobId: jobWs6.id, kind: "contract", title: "WS6 contract", bodyText: "",
  originalFilename: "ws6.pdf", originalDataBase64: (await mkPdf("WS6 contract")).toString("base64"),
  description: "", amount: "100", signerName: "Owner One", signatureDataBase64: pngB64, signedAt: now.toISOString(),
});
const linkWs6 = await actions.createDocumentLink.handler(ctxFor(owner1), { kind: "contract", id: savedWs6.id });
check("F-08: new document short codes are 14 chars (>= 69 bits)", linkWs6.shortCode.length === 14, `got ${linkWs6.shortCode.length} (${linkWs6.shortCode})`);
check("F-08: short code uses the unambiguous alphabet", [...linkWs6.shortCode].every((c) => "abcdefghjkmnpqrstuvwxyz23456789".includes(c)), linkWs6.shortCode);
const resolvedWs6 = await actions.resolveDocumentLink.handler(publicCtx(undefined, { clientIp: "198.51.100.10" }), { token: linkWs6.shortCode, userAgent: "test" });
check("F-08: new 14-char code resolves", resolvedWs6?.document?.id === savedWs6.id || resolvedWs6?.id === savedWs6.id || !!resolvedWs6, JSON.stringify(resolvedWs6).slice(0, 120));
// A legacy 10-char code issued before the change still resolves.
await db.insert(schema.documentLinks).values({
  companyId: 1, documentKind: "contract", documentId: savedWs6.id,
  tokenHash: "ws6-legacy-hash", tokenHint: "legacy", shortCode: "legacy10cd",
  expiresAt: new Date(Date.now() + 86400000), createdAt: now,
});
const resolvedLegacy = await actions.resolveDocumentLink.handler(publicCtx(undefined, { clientIp: "198.51.100.11" }), { token: "legacy10cd", userAgent: "test" });
check("F-08: pre-existing 10-char codes still resolve (no link breakage)", !!resolvedLegacy);
// Enumeration: 60 resolutions/min/IP is the cap — the 61st from the
// same IP is refused, even for a valid code, while another IP is fine.
const enumCtx = () => publicCtx(undefined, { clientIp: "198.51.100.99" });
for (let i = 0; i < 60; i++) {
  await actions.resolveDocumentLink.handler(enumCtx(), { token: linkWs6.shortCode, userAgent: "test" }).catch(() => {});
}
await throwsAsync("F-08: document-link resolution is rate-limited per IP (61st/min refused)", () =>
  actions.resolveDocumentLink.handler(enumCtx(), { token: linkWs6.shortCode, userAgent: "test" }), /Too many requests/);
const otherIp = await actions.resolveDocumentLink.handler(publicCtx(undefined, { clientIp: "198.51.100.12" }), { token: linkWs6.shortCode, userAgent: "test" });
check("F-08: a different IP is unaffected by the enumeration limiter", !!otherIp);

// F-07: portal message rate limit (10/min/token) + per-company blob
// quota on the portal write path.
const jobWs6Portal = (await db.insert(schema.jobs).values({ companyId: 2, clientName: "WS6 Portal", jobAddress: "2 Main St", jobType: "Bath", jobDate: "2026-12-20", createdAt: now, updatedAt: now }).returning())[0]!;
await db.insert(schema.portalTokens).values({
  companyId: 2, jobId: jobWs6Portal.id, tokenHash: "hash-ws6-portal", tokenHint: "hint", shortCode: "WS6PORTAL1",
  expiresAt: new Date(Date.now() + 86400000), createdAt: now,
});
const portalMsgCtx = () => publicCtx(undefined, { clientIp: "198.51.100.50" });
for (let i = 0; i < 10; i++) {
  await actions.portalSendJobMessage.handler(portalMsgCtx(), { token: "WS6PORTAL1", body: `msg ${i}` });
}
await throwsAsync("F-07: portal messages are rate-limited at 10/min/token", () =>
  actions.portalSendJobMessage.handler(portalMsgCtx(), { token: "WS6PORTAL1", body: "one too many" }), /Too many messages/);
// Quota: with the cap squeezed to a few bytes, a portal photo write is
// refused before any bytes are stored. (Cap is read from env per call.
// A second token keeps this off the rate limiter exercised above.)
const jobWs6Portal2 = (await db.insert(schema.jobs).values({ companyId: 2, clientName: "WS6 Portal Two", jobAddress: "3 Main St", jobType: "Bath", jobDate: "2026-12-20", createdAt: now, updatedAt: now }).returning())[0]!;
await db.insert(schema.portalTokens).values({
  companyId: 2, jobId: jobWs6Portal2.id, tokenHash: "hash-ws6-portal-2", tokenHint: "hint", shortCode: "WS6PORTAL2",
  expiresAt: new Date(Date.now() + 86400000), createdAt: now,
});
process.env.CREWKAT_COMPANY_BLOB_CAP_BYTES = "10";
await throwsAsync("F-07: portal photo write refused when the company is over its blob quota", () =>
  actions.portalSendJobMessage.handler(publicCtx(undefined, { clientIp: "198.51.100.51" }), {
    token: "WS6PORTAL2", body: "", imageDataBase64: pngB64, imageFilename: "x.png", imageContentType: "image/png",
  }), /Storage limit reached/);
delete process.env.CREWKAT_COMPANY_BLOB_CAP_BYTES;

// F-06 / F-33 / F-36 / F-28 live in server.mjs (the HTTP harness), which
// this suite cannot import — pin their shapes in source, the same way
// other suites pin client source invariants.
const serverSrc = await readFile(join(import.meta.dir, "../server.mjs"), "utf8");
check("F-06: webhook body cap is separate and small (5 MB)", serverSrc.includes("WEBHOOK_BODY_CAP = 5_000_000"));
check("F-06: /actions has a general body cap below the restore allowance", serverSrc.includes("ACTIONS_BODY_CAP = 100_000_000") && serverSrc.includes("RESTORE_BODY_CAP = 210_000_000"));
check("F-06: the 210 MB allowance is gated on a platform-admin session check", serverSrc.includes("requestHasPlatformAdminSession") && serverSrc.includes('match[1] === "restoreBackup"'));
check("F-33: unfurl targets come from the configured public URL / constant fallback", serverSrc.includes("publicBase()") && !serverSrc.includes("`${proto}://${host}/app/#"));
check("F-36: XFF is honored only from proxy-range/listed peers", serverSrc.includes("trustedProxyPeer") && serverSrc.includes("TRUSTED_PROXY_IPS"));
check("F-28: CSP is ENFORCING on the app shell (promoted from report-only 2026-12-20)", serverSrc.includes("setHeader(\"content-security-policy\", \"default-src 'self'") && !serverSrc.includes("content-security-policy-report-only"));
check("F-28: enforcing CSP keeps the audited allowances (GIS script/frame, Maps embed, blob: frames, WASM)", serverSrc.includes("https://accounts.google.com/gsi/client") && serverSrc.includes("frame-src 'self' blob: https://accounts.google.com/gsi/ https://maps.google.com https://www.google.com") && serverSrc.includes("'wasm-unsafe-eval'"));
check("F-28: Permissions-Policy header is set", serverSrc.includes("setHeader(\"permissions-policy\""));
check("F-28: Permissions-Policy keeps camera/microphone/geolocation/payment for the app's own origin", serverSrc.includes("camera=(self)") && serverSrc.includes("microphone=(self)") && serverSrc.includes("geolocation=(self)") && serverSrc.includes("payment=(self)"));
check("F-28: Permissions-Policy disables only unused device APIs", serverSrc.includes("usb=()") && serverSrc.includes("magnetometer=()") && !serverSrc.includes("camera=()") && !serverSrc.includes("microphone=()"));
check("F-07: server.mjs enforces a global blob-store cap with threshold alerts", serverSrc.includes("BLOB_STORE_CAP_BYTES") && serverSrc.includes("[crewkat][storage] ALERT"));
check("F-32: [push] logs are gated behind CREWKAT_PUSH_DEBUG", (await readFile(join(import.meta.dir, "server/src/push.ts"), "utf8")).includes("CREWKAT_PUSH_DEBUG"));

// --- WS7 (misc/data): F-21 / F-24 / F-27 / F-30 / F-31 / F-40 / F-41 --------
// F-30: CSV formula injection — dangerous leading characters are
// neutralized with a ' prefix; plain negative numbers stay numeric.
check("F-30: = formula cell is neutralized", csvCell("=2+5+cmd|' /C calc'!A0") === "'=2+5+cmd|' /C calc'!A0", csvCell("=2+5+cmd|' /C calc'!A0"));
check("F-30: + formula cell is neutralized", csvCell("+2+2") === "'+2+2", csvCell("+2+2"));
check("F-30: - formula cell is neutralized", csvCell("-2+2") === "'-2+2", csvCell("-2+2"));
check("F-30: @ formula cell is neutralized", csvCell("@SUM(1+1)") === "'@SUM(1+1)", csvCell("@SUM(1+1)"));
check("F-30: tab-led cell is neutralized", csvCell("\t=2+2").startsWith("'"), csvCell("\t=2+2"));
check("F-30: plain negative amount stays numeric", csvCell("-50.00") === "-50.00", csvCell("-50.00"));
check("F-30: ordinary text is untouched", csvCell("Smith, John") === '"Smith, John"', csvCell("Smith, John"));

// F-31: campaign custom HTML is sanitized; URL schemes are validated.
const dirtyHtml = `<div onclick="steal()"><script>alert(1)</script><p style="color:red">Hello</p><form action="https://evil.example"><input type="text"></form><iframe src="https://evil.example"></iframe><a href="javascript:alert(1)">bad</a> <a href="https://example.com/ok">good</a></div>`;
const cleanHtml = sanitizeCampaignHtml(dirtyHtml);
check("F-31: script element stripped from customHtml", !cleanHtml.includes("<script") && !cleanHtml.includes("alert(1)"), cleanHtml);
check("F-31: form and iframe stripped from customHtml", !cleanHtml.includes("<form") && !cleanHtml.includes("<iframe"), cleanHtml);
check("F-31: event handler attribute stripped from customHtml", !cleanHtml.includes("onclick"), cleanHtml);
check("F-31: javascript: href stripped from customHtml", !cleanHtml.includes("javascript:"), cleanHtml);
check("F-31: benign markup and https link survive sanitizing", cleanHtml.includes("<p") && cleanHtml.includes("Hello") && cleanHtml.includes('href="https://example.com/ok"'), cleanHtml);
const jsCta = renderCampaignEmail({ companyName: "Co", phone: "", serviceArea: "", accentColor: "#1f5a4a", headline: "Hi", bodyText: "Body", ctaLabel: "Click", ctaUrl: "javascript:alert(1)", imageUrl: null, customHtml: "", unsubscribeUrl: "https://example.com/u" });
check("F-31: javascript: CTA never reaches the rendered href", !jsCta.html.includes("javascript:") && !jsCta.html.includes("Click"), jsCta.html.slice(0, 200));
const okCta = renderCampaignEmail({ companyName: "Co", phone: "", serviceArea: "", accentColor: "#1f5a4a", headline: "Hi", bodyText: "Body", ctaLabel: "Click", ctaUrl: "https://example.com/go", imageUrl: null, customHtml: "", unsubscribeUrl: "https://example.com/u" });
check("F-31: https CTA still renders", okCta.html.includes('href="https://example.com/go"'), okCta.html.slice(0, 200));
check("F-31: scheme validator rejects javascript:/data:", !hasAllowedUrlScheme("javascript:alert(1)", ["https:", "http:"]) && !hasAllowedUrlScheme("data:text/html;base64,x", ["https:", "http:"]));
check("F-31: scheme validator allows https and scheme-less hosts", hasAllowedUrlScheme("https://example.com", ["https:", "http:"]) && hasAllowedUrlScheme("example.com/reviews", ["https:", "http:"]));
check("F-31: tel: allowed for CTA but not for web fields", hasAllowedUrlScheme("tel:+18135550100", ["https:", "http:", "tel:", "mailto:"]) && !hasAllowedUrlScheme("tel:+18135550100", ["https:", "http:"]));
let settingsSchemaRejected = false;
try {
  (actions.updateSettings.request as any).parse({ ...settingsArgs, reviewUrl: "javascript:alert(1)" });
} catch { settingsSchemaRejected = true; }
check("F-31: updateSettings save schema rejects a javascript: reviewUrl", settingsSchemaRejected);
let settingsSchemaAccepted = true;
try {
  (actions.updateSettings.request as any).parse({ ...settingsArgs, reviewUrl: "https://g.page/r/example/review", website: "stallions.example.com" });
} catch { settingsSchemaAccepted = false; }
check("F-31: updateSettings save schema accepts https and scheme-less URLs", settingsSchemaAccepted);
let campaignSchemaRejected = false;
try {
  (actions.saveCampaign.request as any).parse({ id: null, name: "T", type: "promotion", ctaUrl: "data:text/html;base64,PHNjcmlwdD4=", recipientMode: "all" });
} catch { campaignSchemaRejected = true; }
check("F-31: saveCampaign schema rejects a data: CTA URL", campaignSchemaRejected);

// F-40: the workspace insert proxy can never be redirected by a
// payload companyId, in either insert branch; saveFollowUp validates
// its linked IDs against the caller's company.
const scopedDb3 = workspaceDb(db, 3);
const trapRow = (await scopedDb3.insert(schema.clients).values({ companyId: 999, name: "Trap Client", email: "", phone: "", address: "", createdAt: now, updatedAt: now }).returning({ id: schema.clients.id, companyId: schema.clients.companyId }))[0]!;
check("F-40: single insert with foreign companyId lands on the caller's company", trapRow.companyId === 3, `companyId=${trapRow.companyId}`);
const trapRows = await scopedDb3.insert(schema.clients).values([
  { companyId: 999, name: "Trap A", email: "", phone: "", address: "", createdAt: now, updatedAt: now },
  { companyId: 2, name: "Trap B", email: "", phone: "", address: "", createdAt: now, updatedAt: now },
]).returning({ id: schema.clients.id, companyId: schema.clients.companyId });
check("F-40: array insert with foreign companyIds lands on the caller's company", trapRows.length === 2 && trapRows.every((r: any) => r.companyId === 3), JSON.stringify(trapRows.map((r: any) => r.companyId)));
const foreignJob = (await db.insert(schema.jobs).values({ companyId: 2, clientName: "Foreign Job", jobAddress: "9 Far Ave", jobType: "Other", jobDate: "2026-12-20", createdAt: now, updatedAt: now }).returning({ id: schema.jobs.id }))[0]!;
await throwsAsync("F-40: saveFollowUp with another company's job id rejects", () => actions.saveFollowUp.handler(ctxFor(owner1), { title: "Trap follow-up", jobId: foreignJob.id }), /linked job could not be found/);
await throwsAsync("F-40: saveFollowUp with another company's user as assignee rejects", () => actions.saveFollowUp.handler(ctxFor(owner1), { title: "Trap follow-up", assigneeUserId: owner2.id }), /linked assignee could not be found/);
const ownJob = (await db.insert(schema.jobs).values({ companyId: 1, clientName: "Own Job", jobAddress: "1 Main St", jobType: "Bath", jobDate: "2026-12-20", createdAt: now, updatedAt: now }).returning({ id: schema.jobs.id }))[0]!;
const fuOk = await actions.saveFollowUp.handler(ctxFor(owner1), { title: "Legit follow-up", jobId: ownJob.id, assigneeUserId: owner1.id });
check("F-40: saveFollowUp with own-company IDs still saves", typeof fuOk.id === "number" && fuOk.id > 0, JSON.stringify(fuOk));

// F-41: duplicate settings rows are impossible; first-save upserts.
// (A fresh company id: earlier sections may have deleted company 3's
// data, so this check owns its fixture end to end.)
await db.insert(schema.settings).values({ companyId: 7, companyName: "Seven Co", updatedAt: now });
let duplicateSettingsRejected = false;
try {
  await db.insert(schema.settings).values({ companyId: 7, companyName: "Duplicate Co", updatedAt: now });
} catch { duplicateSettingsRejected = true; }
check("F-41: a second settings row for one company is rejected by the unique index", duplicateSettingsRejected);
await actions.updateSettings.handler(ctxFor(owner3), { ...settingsArgs, companyName: "Company Three Renamed" });
const settings3After = await db.select().from(schema.settings).where(eq(schema.settings.companyId, 3));
check("F-41: repeated updateSettings upserts the single row", settings3After.length === 1 && settings3After[0]!.companyName === "Company Three Renamed", `rows=${settings3After.length} name=${settings3After[0]?.companyName}`);
const settingsIndexes = (await client.execute("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='settings'")).rows.map((r) => String((r as any).sql ?? ""));
check("F-41: settings_company_id_unique index exists", settingsIndexes.some((s) => s.includes("settings_company_id_unique") || (s.toUpperCase().includes("UNIQUE") && s.includes("company_id"))), settingsIndexes.join(" | "));

// F-24: QuickBooks tokens encrypt at rest; callback is rate-limited;
// qbApiRequest paths are allowlisted.
const qbCipher = encryptQbToken("qb-access-token-123");
check("F-24: QB token is stored encrypted (enc:v1: prefix, no plaintext)", qbCipher.startsWith("enc:v1:") && !qbCipher.includes("qb-access-token-123"), qbCipher.slice(0, 24));
check("F-24: QB token round-trips through decrypt", decryptQbToken(qbCipher) === "qb-access-token-123");
check("F-24: legacy plaintext QB token still reads (pre-encryption rows)", decryptQbToken("legacy-plain-token") === "legacy-plain-token");
check("F-24: tampered QB ciphertext decrypts to empty (forces reconnect)", decryptQbToken(`${qbCipher.slice(0, -4)}AAAA`) === "");
check("F-24: qbApiRequest allowlist accepts the sync engine's paths", qbPathAllowed("/customer") && qbPathAllowed("/invoice/123") && qbPathAllowed("/companyinfo/4620816365431350") && qbPathAllowed("/query?query=select%20*%20from%20Customer%20startposition%201%20maxresults%20200"));
check("F-24: qbApiRequest allowlist rejects traversal and foreign paths", !qbPathAllowed("/../admin") && !qbPathAllowed("/customer/../../admin") && !qbPathAllowed("/batch") && !qbPathAllowed("https://evil.example/") && !qbPathAllowed("/customer\\..\\admin"));
const qbCbCtx = () => publicCtx(undefined, { clientIp: "198.51.100.99" });
for (let i = 0; i < 30; i++) {
  await actions.handleQuickBooksCallback.handler(qbCbCtx(), { code: "x", realmId: "1", state: "nonexistent-state" }).catch(() => null);
}
await throwsAsync("F-24: QuickBooks callback is rate-limited per IP", () => actions.handleQuickBooksCallback.handler(qbCbCtx(), { code: "x", realmId: "1", state: "nonexistent-state" }), /Too many QuickBooks connection attempts/);

// F-21: email is a capped channel end to end.
const capUser = await mkUser("Cap User", "cap@test.com", 5);
await db.insert(schema.sendCaps).values({ userId: capUser.id, maxSmsPerDay: 50, maxPushPerDay: 100, maxEmailPerDay: 2, updatedAt: now });
const capTry1 = await recordSendAttempt(db, capUser.id, "email");
const capTry2 = await recordSendAttempt(db, capUser.id, "email");
const capTry3 = await recordSendAttempt(db, capUser.id, "email");
check("F-21: per-user email cap allows up to the cap and refuses beyond it", capTry1.allowed && capTry2.allowed && !capTry3.allowed, JSON.stringify([capTry1.allowed, capTry2.allowed, capTry3.allowed]));
// Earlier sections already charged auth-code emails to the global
// budget, so set the cap relative to the count already recorded:
// exactly one more send fits, the next is refused.
const priorGlobalHits = (await db.select({ id: schema.rateLimitEvents.id }).from(schema.rateLimitEvents).where(eq(schema.rateLimitEvents.scope, "email:global"))).length;
await db.insert(schema.platformSettings).values({ key: "email_global_daily_cap", value: String(priorGlobalHits + 1), updatedAt: now });
const budgetUser = await mkUser("Budget User", "budget@test.com", 6);
const budgetTry1 = await recordEmailSendAttempt(db, budgetUser.id, 6);
const budgetTry2 = await recordEmailSendAttempt(db, budgetUser.id, 6);
check("F-21: global daily email budget refuses once exhausted", budgetTry1.allowed && !budgetTry2.allowed, JSON.stringify([budgetTry1.allowed, budgetTry2.allowed]));
await db.delete(schema.platformSettings).where(eq(schema.platformSettings.key, "email_global_daily_cap"));
// Public reset path: the per-IP limiter refuses after 20 requests/hour
// from one IP (each individual request still answers with the uniform
// { ok: true } shape until the limiter trips).
const resetCtx = () => publicCtx(undefined, { clientIp: "198.51.100.123" });
for (let i = 0; i < 20; i++) await actions.requestPasswordReset.handler(resetCtx(), { email: "ghost@test.com" });
await throwsAsync("F-21: password reset path is rate-limited per IP", () => actions.requestPasswordReset.handler(resetCtx(), { email: "ghost@test.com" }), /Too many email requests/);
// "Email me a copy": one send per address per link (linkF01 was signed
// in section 10). First send succeeds, the repeat to the same address
// is refused, a different address still gets its one copy.
const copyCtx = () => publicCtx(async () => ({ delivery: "sent" }), { clientIp: "198.51.100.55" });
const copy1 = await actions.emailDocumentLinkSignedCopy.handler(copyCtx(), { token: linkF01.token, email: "first@test.com", lang: "en" });
check("F-21: first signed-copy email to an address sends", copy1.ok === true);
await throwsAsync("F-21: second signed-copy email to the SAME address is refused", () => actions.emailDocumentLinkSignedCopy.handler(copyCtx(), { token: linkF01.token, email: "First@Test.com", lang: "en" }), /already emailed to that address/);
const copy2 = await actions.emailDocumentLinkSignedCopy.handler(copyCtx(), { token: linkF01.token, email: "second@test.com", lang: "en" });
check("F-21: a different address can still receive its one copy", copy2.ok === true);

// F-27: server dist is uncommitted by design and server.mjs guards the
// boot; the Office dist freshness gate exists.
check("F-27: server.mjs refuses to boot without a built server bundle", serverSrc.includes("app/server/dist is missing") && serverSrc.includes("build:server"));
check("F-27: server.mjs warns when the bundle is older than the source", serverSrc.includes("OLDER than app/server/src"));
const gitignoreSrc = await readFile(join(import.meta.dir, "../.gitignore"), "utf8");
check("F-27: app/server/dist is gitignored", gitignoreSrc.includes("app/server/dist/"));
const officeCheckSrc = await readFile(join(import.meta.dir, "../scripts/check-office-dist.mjs"), "utf8");
check("F-27: Office dist freshness gate exists and byte-compares", officeCheckSrc.includes("check-office-dist") && officeCheckSrc.includes("content differs") && officeCheckSrc.includes("HATCH_SPACES_BUILD_DRIVER"));

console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
