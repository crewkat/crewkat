// Office audit 2026-12-21 §D.1 (Danny's decision): "Outstanding" counts
// SENT invoices only. Draft invoices get their OWN separate total
// (draftInvoiceTotal / draftInvoiceCount), never merged into outstanding —
// in both getOfficeDashboard and the phone's getDashboard.
//
// Run from app/:  bun office-audit-dashboard-totals.behavior.test.ts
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

const dir = await mkdtemp(join(tmpdir(), "crewkat-office-totals-"));
const sqlite = createClient({ url: `file:${join(dir, "app.db")}` });
const db = drizzle(sqlite);
await migrate(db, { migrationsFolder: "./drizzle" });

const ctx = {
  slug: "tradesign",
  invocationId: "office-totals-test",
  spaceDir: dir,
  db: () => db,
  blobs: {
    put: async () => {},
    getUrl: async (key: string) => `blob://test/${key}`,
    get: async () => Buffer.alloc(0),
    delete: async () => {},
    head: async () => ({ contentType: "application/octet-stream", size: 0 }),
  },
  executePrivileged: async () => { throw new Error("not stubbed"); },
  emit: () => {},
  invalidateQueries: () => {},
  workspaceCompanyId: 1,
  workspaceUserId: 1,
  workspaceTier: "premium",
} as any;

await db.insert(schema.authUsers).values({
  companyId: 1, name: "Owner", email: "owner@example.com",
  passwordHash: "x", passwordSalt: "y", passwordIterations: 1, referralCode: "ABCDEFGH",
});
await db.insert(schema.settings).values({ companyId: 1, companyName: "Totals Test Co" });

let n = 0;
async function makeInvoice(over: Record<string, unknown> = {}) {
  const rows = await db.insert(schema.invoices).values({
    clientName: "Test Client", clientPhone: "", clientEmail: "",
    jobAddress: "1 Main St", jobType: "Remodel",
    lineItemsJson: "[]", subtotal: "1000.00", total: "1000.00",
    invoiceNumber: `INV-T${++n}`,
    issueDate: "2026-12-01", dueDate: "2026-12-15", status: "sent",
    createdAt: new Date(), updatedAt: new Date(),
    ...over,
  } as any).returning({ id: schema.invoices.id });
  return rows[0]!.id;
}

// Draft invoice: $4,870 balance — must NOT be in outstanding.
await makeInvoice({ status: "draft", total: "4870.00", subtotal: "4870.00", dueDate: "2026-12-20" });
// Sent invoice, partially paid: $1,000 total, $400 paid -> $600 outstanding.
// Due date in the future so it is open but NOT overdue.
const sentId = await makeInvoice({ status: "sent", total: "1000.00", dueDate: "2999-01-01" });
await db.insert(schema.payments).values({
  invoiceId: sentId, amount: "400.00", paymentDate: "2026-12-10", method: "Check", note: "", createdAt: new Date(),
});
// Sent overdue invoice: $5,230, due in the past -> fully outstanding + overdue.
const overdueId = await makeInvoice({ status: "sent", total: "5230.00", subtotal: "5230.00", dueDate: "2020-01-01" });
// Paid invoice: excluded from both figures.
await makeInvoice({ status: "paid", total: "2000.00", subtotal: "2000.00" });
// Second draft with a partial payment: draft total counts its balance only.
const draft2Id = await makeInvoice({ status: "draft", total: "300.00", subtotal: "300.00" });
await db.insert(schema.payments).values({
  invoiceId: draft2Id, amount: "100.00", paymentDate: "2026-12-10", method: "Check", note: "", createdAt: new Date(),
});

const office = await (BaseActions.getOfficeDashboard as any).handler(ctx, {});
check("office: outstanding is sent-only (600 + 5230)", office.outstanding === 5830, String(office.outstanding));
check("office: draftInvoiceTotal is draft balances (4870 + 200)", office.draftInvoiceTotal === 5070, String(office.draftInvoiceTotal));
check("office: draftInvoiceCount counts drafts", office.draftInvoiceCount === 2, String(office.draftInvoiceCount));
check("office: overdue list includes the sent overdue invoice",
  office.overdueInvoices.some((inv: any) => inv.id === overdueId));
check("office: overdue list excludes the draft",
  !office.overdueInvoices.some((inv: any) => inv.total === "4870.00"));

const phone = await (BaseActions.getDashboard as any).handler(ctx, {});
check("phone: outstanding is sent-only (600 + 5230)", phone.outstanding === 5830, String(phone.outstanding));
check("phone: draftInvoiceTotal is draft balances (4870 + 200)", phone.draftInvoiceTotal === 5070, String(phone.draftInvoiceTotal));
check("phone: draftInvoiceCount counts drafts", phone.draftInvoiceCount === 2, String(phone.draftInvoiceCount));
check("phone: overdueCount counts the sent overdue invoice only", phone.overdueCount === 1, String(phone.overdueCount));

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
