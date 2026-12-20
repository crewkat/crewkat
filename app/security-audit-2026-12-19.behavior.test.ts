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
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { eq } from "drizzle-orm";
import { BaseActions, googleAuth } from "./server/src/actions.ts";
import * as schema from "./server/src/schema.ts";
import { PDFDocument } from "pdf-lib";
import { unzlibSync } from "fflate";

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
const blobs = {
  put: async (key: string, data: Buffer) => { blobStore.set(key, Buffer.from(data)); },
  getUrl: async (key: string) => `blob://test/${key}`,
  get: async (key: string) => blobStore.get(key) ?? null,
  delete: async (key: string) => { blobStore.delete(key); },
  head: async (key: string) => ({ contentType: "image/png", size: blobStore.get(key)?.length ?? 0 }),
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
  filename: "logo.png", contentType: "image/png", dataBase64: Buffer.from("png").toString("base64"),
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

// Structural: server.mjs OG/company lookups and XFF handling.
const serverMjs = await readFile(join(import.meta.dir, "..", "server.mjs"), "utf8");
check("server.mjs has no settings id=1 lookup", !serverMjs.includes("FROM settings WHERE id = 1"));
check("server.mjs clientIp takes the last XFF entry", serverMjs.includes("parts[parts.length - 1]"));

console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
