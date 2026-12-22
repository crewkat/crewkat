// Office audit 2026-12-21: the client portal must only show ISSUED
// documents.
//
// Bug: getPortalData returned every invoice and document on the job
// regardless of state — draft invoices (with a Pay Now button when card
// payments were on) and pre-signature draft contracts/change orders
// (documents.status "draft", the 0102 composer drafts) reached the
// client's standing portal link. createPortalInvoicePayment also
// started Stripe checkouts for draft invoices.
//
// Fix: the portal payload filters out draft invoices and draft
// documents; createPortalInvoicePayment refuses draft invoices.
// (Unsent estimates were originally left listed under the pinned
// Oct 20 design; Danny reversed that on Dec 21, 2026 — see the
// estimate checks below.)
//
// Run from app/:  bun office-audit-portal-drafts.behavior.test.ts
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";

import { BaseActions } from "./server/src/actions.ts";
import * as schema from "./server/src/schema.ts";

let failures = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) console.log(`ok   ${name}`);
  else { failures++; console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}

const dir = await mkdtemp(join(tmpdir(), "crewkat-portal-drafts-"));
const client = createClient({ url: `file:${join(dir, "test.db")}` });
const db = drizzle(client, { schema });
await migrate(db, { migrationsFolder: "./drizzle" });

const blobStore = new Map<string, Buffer>();
const ctx = {
  db: () => db,
  unscopedDb: () => db,
  blobs: {
    put: async (key: string, data: Buffer) => { blobStore.set(key, Buffer.from(data)); },
    get: async (key: string) => blobStore.get(key) ?? null,
    getUrl: async (key: string) => `https://crewkat.com/blobs/${key}`,
    delete: async (key: string) => { blobStore.delete(key); },
    head: async () => ({ contentType: "application/octet-stream", size: 0 }),
  },
  executePrivileged: async () => { throw new Error("unexpected privileged call"); },
  emit: () => {},
  invalidateQueries: () => {},
  workspaceCompanyId: 1,
  workspaceUserId: 1,
} as any;
const A = BaseActions as any;
const now = new Date();

await db.insert(schema.authUsers).values({
  companyId: 1, name: "Owner", email: "owner@example.com",
  passwordHash: "x", passwordSalt: "y", passwordIterations: 1, referralCode: "ABCDEFGH",
});
await db.insert(schema.settings).values({ id: 1, companyId: 1, companyName: "Audit Test Co", updatedAt: now });

const jobRows = await db.insert(schema.jobs).values({
  companyId: 1, clientName: "Portal Client", clientPhone: "", clientEmail: "",
  jobAddress: "1 Main St", jobType: "Remodel", jobDate: "2026-12-01",
  createdAt: now, updatedAt: now,
}).returning({ id: schema.jobs.id });
const jobId = jobRows[0]!.id;

async function makeInvoice(status: string, total: string) {
  const rows = await db.insert(schema.invoices).values({
    companyId: 1, jobId, clientName: "Portal Client", clientPhone: "", clientEmail: "",
    jobAddress: "1 Main St", jobType: "Remodel", lineItemsJson: "[]",
    subtotal: total, total, invoiceNumber: `INV-${status.toUpperCase()}`,
    issueDate: "2026-12-01", dueDate: "2026-12-20", status: status as any,
    createdAt: now, updatedAt: now,
  }).returning({ id: schema.invoices.id });
  return rows[0]!.id;
}
const sentInv = await makeInvoice("sent", "1000.00");
const paidInv = await makeInvoice("paid", "2000.00");
const draftInv = await makeInvoice("draft", "3000.00");

async function makeQuote(sentAt: string) {
  const rows = await db.insert(schema.quotes).values({
    companyId: 1, jobId, clientName: "Portal Client", clientPhone: "", clientEmail: "",
    jobAddress: "1 Main St", jobType: "Remodel", lineItemsJson: "[]",
    subtotal: "500.00", total: "500.00", sentAt,
    createdAt: now, updatedAt: now,
  }).returning({ id: schema.quotes.id });
  return rows[0]!.id;
}
const sentQuote = await makeQuote("2026-12-10");
const unsentQuote = await makeQuote("");

async function makeDoc(kind: "contract" | "change_order", status: "draft" | "signed", title: string) {
  const rows = await db.insert(schema.documents).values({
    companyId: 1, jobId, kind, title, bodyText: "body", amount: "100.00",
    signerName: "Owner", signatureBlobKey: "", status,
    signedAt: status === "signed" ? now : new Date(0),
    createdAt: now,
  }).returning({ id: schema.documents.id });
  return rows[0]!.id;
}
const signedContract = await makeDoc("contract", "signed", "Signed contract");
const signedCo = await makeDoc("change_order", "signed", "Signed CO");
const draftCo = await makeDoc("change_order", "draft", "Draft CO");

const link = await A.createPortalLink.handler(ctx, { jobId, expiresInDays: 90 });
const data = await A.getPortalData.handler(ctx, { token: link.token });

const invIds = data.invoices.map((i: any) => i.id);
check("portal shows the sent invoice", invIds.includes(sentInv));
check("portal shows the paid invoice", invIds.includes(paidInv));
check("portal hides the DRAFT invoice", !invIds.includes(draftInv), JSON.stringify(invIds));

const estIds = data.estimates.map((e: any) => e.id);
check("portal shows the sent estimate", estIds.includes(sentQuote));
// Danny's rule (Dec 21, 2026, reversing the pinned Oct 20 design): "If
// its an estimate which i haven't sent or marked as sent it should not
// appear inside client link." A never-sent estimate (sentAt "") is now
// hidden from the portal payload, like the draft invoices/documents.
check("portal hides the UNSENT estimate", !estIds.includes(unsentQuote), JSON.stringify(estIds));

// Marking the unsent estimate as sent through the real mark-as-sent path
// (sendQuoteVersion — the same action the phone's SendSheet runs before
// every send) makes it appear in the portal.
await A.sendQuoteVersion.handler(ctx, { id: unsentQuote });
const dataAfterMark = await A.getPortalData.handler(ctx, { token: link.token });
check("portal shows the estimate after mark-as-sent (sendQuoteVersion)",
  dataAfterMark.estimates.map((e: any) => e.id).includes(unsentQuote),
  JSON.stringify(dataAfterMark.estimates.map((e: any) => e.id)));

const coIds = data.changeOrders.map((c: any) => c.id);
check("portal shows the signed change order", coIds.includes(signedCo));
check("portal hides the DRAFT change order", !coIds.includes(draftCo), JSON.stringify(coIds));

const docIds = data.jobDocuments.map((d: any) => d.id);
check("portal documents include the signed contract", docIds.includes(signedContract));
check("portal documents hide the draft document", !docIds.includes(draftCo), JSON.stringify(docIds));

// Checkout guard: paying a draft through the portal must be refused.
let draftPayError = "";
try {
  await A.createPortalInvoicePayment.handler(ctx, { token: link.token, invoiceId: draftInv });
} catch (e) { draftPayError = e instanceof Error ? e.message : String(e); }
check("portal checkout refuses a draft invoice", /not been sent yet/.test(draftPayError), draftPayError);

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
