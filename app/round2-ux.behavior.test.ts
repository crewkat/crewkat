// Round 2 UX behavior tests (Danny 2026-12-16, demo-seeding follow-ups).
//
// Covers: migration 0102 (documents.status, settings.services), contract
// Save draft (no signature required, draft status end to end, signing a
// draft flips it to signed), new-account automation defaults OFF,
// settings services round-trip, job productionStage via create/updateJob,
// partial estimate->invoice conversion, document reassign company
// scoping, estimate Valid until (expiryDate) editing, and the refresh
// token grace heal rotating from the successor (Dec 2 false-alarm fix).
//
// Run from app/:  bun round2-ux.behavior.test.ts
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { eq } from "drizzle-orm";
import { BaseActions } from "./server/src/actions.ts";
import * as schema from "./server/src/schema.ts";

let failures = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) console.log(`ok   ${name}`);
  else { failures++; console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}
async function checkThrows(name: string, fn: () => Promise<unknown>) {
  try { await fn(); failures++; console.error(`FAIL ${name} — expected an error but none was thrown`); }
  catch { console.log(`ok   ${name}`); }
}
const A = BaseActions as any;

// --- 1. Migration journal ------------------------------------------------------
const journal = JSON.parse(await readFile(join("drizzle", "meta", "_journal.json"), "utf8"));
const entries: Array<{ idx: number; when: number; tag: string }> = journal.entries;
const last = entries[entries.length - 1]!;
check("newest migration tag is 0110_bid_board_request_fk_repair", last.tag === "0110_bid_board_request_fk_repair", last.tag);
check("0110 journal idx is 109", last.idx === 109, String(last.idx));
check("0103 when is strictly greater than every earlier entry", last.when > Math.max(...entries.slice(0, -1).map((e) => e.when)));

// --- 2. Scratch DB + migrations --------------------------------------------------
const dir = await mkdtemp(join(tmpdir(), "crewkat-round2-"));
const sqlite = createClient({ url: `file:${join(dir, "app.db")}` });
const db = drizzle(sqlite);
await migrate(db, { migrationsFolder: "./drizzle" });
const docCols = (await sqlite.execute("PRAGMA table_info(documents)").then((r) => (r.rows as Array<{ name: string }>).map((c) => c.name)));
check("documents.status column exists", docCols.includes("status"));
const settingCols = (await sqlite.execute("PRAGMA table_info(settings)").then((r) => (r.rows as Array<{ name: string }>).map((c) => c.name)));
check("settings.services column exists", settingCols.includes("services"));

// --- 3. Test context ---------------------------------------------------------------
// getUrl throws on an empty key, exactly like the real blob store — a draft
// document (empty signatureBlobKey) must never reach it.
const ctx = {
  slug: "tradesign",
  invocationId: "round2-test",
  spaceDir: dir,
  db: () => db,
  blobs: {
    put: async () => {},
    getUrl: async (key: string) => { if (!key) throw new Error("key not found"); return `blob://test/${key}`; },
    get: async () => Buffer.alloc(0),
    delete: async () => {},
    head: async () => ({ contentType: "application/octet-stream", size: 0 }),
  },
  executePrivileged: async () => { throw new Error("unexpected privileged call"); },
  emit: () => {},
  invalidateQueries: () => {},
  workspaceCompanyId: 1,
  workspaceUserId: 1,
  workspaceTier: "premium",
} as any;

await db.insert(schema.authUsers).values({ companyId: 1, name: "Owner", email: "owner@example.com", passwordHash: "x", passwordSalt: "y", passwordIterations: 1, referralCode: "R2UX0001", emailVerifiedAt: new Date() });

// --- 4. New-account defaults: automations OFF, services empty ----------------------
const freshSettings = await A.getSettings.handler(ctx, {});
check("new account: review requests default OFF", freshSettings.reviewRequestsEnabled === false);
check("new account: weekly progress email default OFF", freshSettings.weeklyProgressEnabled === false);
check("new account: services starts empty", freshSettings.services === "");

// --- 5. Job with a production stage --------------------------------------------------
const job = await A.createJob.handler(ctx, {
  clientId: null, clientName: "Draft Dana", clientPhone: "", clientEmail: "", jobAddress: "1 Draft Way",
  jobType: "Bathroom remodel", notes: "", jobDate: "2026-12-16", appointmentAt: "", amountDue: "",
  dueDate: "", depositAmount: "", paymentNotes: "", productionStage: "in_progress",
});
const jobRow = (await db.select().from(schema.jobs).where(eq(schema.jobs.id, job.id)).limit(1))[0]!;
check("createJob stores productionStage", jobRow.productionStage === "in_progress", jobRow.productionStage);
await A.updateJob.handler(ctx, {
  id: job.id, clientId: jobRow.clientId, clientName: "Draft Dana", clientPhone: "", clientEmail: "",
  jobAddress: "1 Draft Way", jobType: "Bathroom remodel", notes: "", jobDate: "2026-12-16", appointmentAt: "",
  amountDue: "", dueDate: "", depositAmount: "", paymentNotes: "", galleryPick: false, productionStage: "complete",
});
const jobRow2 = (await db.select().from(schema.jobs).where(eq(schema.jobs.id, job.id)).limit(1))[0]!;
check("updateJob moves stage to complete", jobRow2.productionStage === "complete", jobRow2.productionStage);
check("completing via updateJob stamps completedAt", jobRow2.completedAt !== null);

// --- 6. Contract Save draft ------------------------------------------------------------
const draftDoc = await A.saveDocument.handler(ctx, {
  jobId: job.id, kind: "contract", title: "Bathroom contract", bodyText: "Terms go here.",
  originalFilename: "", originalDataBase64: "", description: "", amount: "",
  signerName: "", signatureDataBase64: "", draft: true,
});
const draftRow = (await db.select().from(schema.documents).where(eq(schema.documents.id, draftDoc.id)).limit(1))[0]!;
check("draft saves without a signature", draftRow.status === "draft" && draftRow.signatureBlobKey === "" && draftRow.signerName === "");
const listed = await A.listDocuments.handler(ctx, {});
const listedDraft = listed.documents.find((d: any) => d.id === draftDoc.id);
check("draft lists with Draft status and no signature URL", listedDraft?.status === "draft" && listedDraft?.signatureUrl === "", JSON.stringify(listedDraft?.status));
const jobPayload = await A.getJob.handler(ctx, { id: job.id });
const jobDraft = jobPayload.documents.find((d: any) => d.id === draftDoc.id);
check("draft appears in the job payload as Draft", jobDraft?.status === "draft");

// Signed save still works and is marked signed.
// Full 8-byte PNG signature (89 50 4E 47 0D 0A 1A 0A) + IHDR chunk header —
// the F-03 blob sniffer requires the complete signature, not just 4 bytes.
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]).toString("base64");
const signedDoc = await A.saveDocument.handler(ctx, {
  jobId: job.id, kind: "contract", title: "Signed contract", bodyText: "Terms.",
  originalFilename: "", originalDataBase64: "", description: "", amount: "",
  signerName: "Owner", signatureDataBase64: png, signedAt: new Date().toISOString(),
});
const signedRow = (await db.select().from(schema.documents).where(eq(schema.documents.id, signedDoc.id)).limit(1))[0]!;
check("sign-and-save marks the document signed", signedRow.status === "signed" && signedRow.signatureBlobKey !== "");
await checkThrows("sign-and-save without a signature is refused", () => A.saveDocument.handler(ctx, {
  jobId: job.id, kind: "contract", title: "No sig", bodyText: "x", originalFilename: "", originalDataBase64: "",
  description: "", amount: "", signerName: "", signatureDataBase64: "",
}));

// Signing the draft later flips it to signed.
await A.signDocumentWithDrawnSignature.handler(ctx, { documentId: draftDoc.id, signatureDataBase64: png, signerName: "Owner" });
const draftAfter = (await db.select().from(schema.documents).where(eq(schema.documents.id, draftDoc.id)).limit(1))[0]!;
check("signing a draft flips it to signed", draftAfter.status === "signed" && draftAfter.signatureBlobKey !== "");

// --- 7. Document reassign: same-company ok, cross-company refused ----------------------
const job2 = await A.createJob.handler(ctx, {
  clientId: null, clientName: "Second Sam", clientPhone: "", clientEmail: "", jobAddress: "2 Second St",
  jobType: "Kitchen remodel", notes: "", jobDate: "2026-12-16", appointmentAt: "", amountDue: "",
  dueDate: "", depositAmount: "", paymentNotes: "",
});
await A.linkDocumentToJob.handler(ctx, { documentId: signedDoc.id, jobId: job2.id });
const movedRow = (await db.select().from(schema.documents).where(eq(schema.documents.id, signedDoc.id)).limit(1))[0]!;
check("document reassigns to another job", movedRow.jobId === job2.id);
const [foreignJob] = await db.insert(schema.jobs).values({ companyId: 2, clientName: "Foreign", jobAddress: "9 Far Ave", jobType: "Other", jobDate: "2026-12-16" }).returning({ id: schema.jobs.id });
await checkThrows("document reassign across companies is refused", () => A.linkDocumentToJob.handler(ctx, { documentId: signedDoc.id, jobId: foreignJob!.id }));

// --- 8. Settings services round-trip -----------------------------------------------------
const settingsNow = await A.getSettings.handler(ctx, {});
await A.updateSettings.handler(ctx, { ...settingsNow, services: "Kitchens, bathrooms, painting" });
const settingsAfter = await A.getSettings.handler(ctx, {});
check("services round-trips through settings", settingsAfter.services === "Kitchens, bathrooms, painting", settingsAfter.services);
check("saved settings keep the owner's automation choices", settingsAfter.reviewRequestsEnabled === false);

// --- 9. Partial estimate -> invoice conversion --------------------------------------------
const quote = await A.saveQuote.handler(ctx, {
  clientId: null, jobId: job.id, clientName: "Draft Dana", clientPhone: "", clientEmail: "",
  jobAddress: "1 Draft Way", shippingAddress: "", jobType: "Bathroom remodel",
  lineItems: [{ name: "Tile install", description: "Install floor tile", amount: "1000.00", quantity: 1 }],
  subtotal: "1000.00", discountType: "percent", discountValue: "0", taxType: "percent", taxValue: "0",
  total: "1000.00", footnote: "", expiryDate: "", sentAt: "", theme: "classic", font: "helvetica",
  accentColor: "#1f5a4a", depositType: "none", depositValue: "0",
});
const partial1 = await A.convertQuoteToInvoice.handler(ctx, { quoteId: quote.id, today: "2026-12-16", amount: "400" });
const inv1 = (await db.select().from(schema.invoices).where(eq(schema.invoices.id, partial1.invoiceId)).limit(1))[0]!;
check("partial conversion bills only the partial amount", inv1.total === "400.00", inv1.total);
check("partial conversion carries the job link", inv1.jobId === job.id);
const quoteAfter1 = (await db.select().from(schema.quotes).where(eq(schema.quotes.id, quote.id)).limit(1))[0]!;
check("partial conversion leaves the estimate convertible", quoteAfter1.convertedToInvoiceId === null);
const partial2 = await A.convertQuoteToInvoice.handler(ctx, { quoteId: quote.id, today: "2026-12-16", amount: "600" });
const inv2 = (await db.select().from(schema.invoices).where(eq(schema.invoices.id, partial2.invoiceId)).limit(1))[0]!;
check("second partial bills the remainder", inv2.total === "600.00", inv2.total);
const quoteAfter2 = (await db.select().from(schema.quotes).where(eq(schema.quotes.id, quote.id)).limit(1))[0]!;
check("fully billed estimate is marked converted", quoteAfter2.convertedToInvoiceId === partial2.invoiceId);

// --- 10. Valid until (expiryDate) editable on an existing estimate -------------------------
await A.updateQuoteDocument.handler(ctx, {
  id: quote.id, expiryDate: "2027-01-15",
  lineItems: [{ name: "Tile install", description: "Install floor tile", amount: "1000.00", quantity: 1 }],
  discountType: "percent", discountValue: "0", taxType: "percent", taxValue: "0",
  subtotal: "1000.00", total: "1000.00", footnote: "", depositType: "none", depositValue: "0",
});
const quoteAfter3 = (await db.select().from(schema.quotes).where(eq(schema.quotes.id, quote.id)).limit(1))[0]!;
check("updateQuoteDocument saves the Valid until date", quoteAfter3.expiryDate === "2027-01-15", quoteAfter3.expiryDate);

// --- 11. Refresh-token grace heal rotates from the successor --------------------------------
async function sha256Hex(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
const user = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.email, "owner@example.com")).limit(1))[0]!;
const familyId = crypto.randomUUID();
const oldToken = "old-refresh-token-value";
const successorToken = "successor-refresh-token-value";
const now = new Date();
await db.insert(schema.authSessions).values({
  userId: user.id, tokenHash: await sha256Hex(oldToken), tokenType: "refresh", familyId,
  expiresAt: new Date(now.getTime() + 86400000), absoluteExpiresAt: new Date(now.getTime() + 86400000 * 30),
  revokedAt: new Date(now.getTime() - 5000), replacedBy: await sha256Hex(successorToken),
  userAgent: "TestUA", ipHash: "iphash1", createdAt: new Date(now.getTime() - 60000), lastSeenAt: now,
});
await db.insert(schema.authSessions).values({
  userId: user.id, tokenHash: await sha256Hex(successorToken), tokenType: "refresh", familyId,
  expiresAt: new Date(now.getTime() + 86400000), absoluteExpiresAt: new Date(now.getTime() + 86400000 * 30),
  userAgent: "TestUA", ipHash: "iphash1", createdAt: new Date(now.getTime() - 5000), lastSeenAt: now,
});
const refreshCtx = { ...ctx, refreshToken: oldToken, ipHash: "iphash1", userAgent: "TestUA", isProdCookie: false } as any;
const healed = await A.refreshSession.handler(refreshCtx, {});
check("grace heal returns a fresh proof", typeof healed.sessionToken === "string" && healed.sessionToken.length > 0);
check("grace heal sets a fresh refresh cookie (rotation converges)", Array.isArray(healed.setCookies) && healed.setCookies.length > 0, JSON.stringify(healed.setCookies));
const successorAfter = (await db.select().from(schema.authSessions).where(eq(schema.authSessions.tokenHash, await sha256Hex(successorToken))).limit(1))[0]!;
check("grace heal rotates the successor (now the previous token)", successorAfter.revokedAt !== null && !!successorAfter.replacedBy);

if (failures > 0) {
  console.error(`\n${failures} check(s) FAILED`);
  process.exit(1);
}
console.log("\nAll Round 2 UX behavior checks passed.");
