// Office build round 2026-12-21: the new cross-job aggregate actions
// behind the Office Profitability / Subcontractor Hub / AR Aging /
// Client Value views — getProfitabilityOverview, getSubcontractorHub,
// exportSubcontractor1099, getArAging, sendBulkOverdueReminders,
// getClientValueReport.
//
// Run from app/:  bun office-build-aggregates.behavior.test.ts
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { and, eq } from "drizzle-orm";
import { BaseActions } from "./server/src/actions.ts";
import * as schema from "./server/src/schema.ts";

let failures = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) console.log(`ok   ${name}`);
  else { failures++; console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}

const dir = await mkdtemp(join(tmpdir(), "crewkat-office-aggregates-"));
const sqlite = createClient({ url: `file:${join(dir, "app.db")}` });
const db = drizzle(sqlite);
await migrate(db, { migrationsFolder: "./drizzle" });

const sentEmails: Array<{ to: string; subject: string }> = [];
const ctx = {
  slug: "tradesign",
  invocationId: "office-aggregates-test",
  spaceDir: dir,
  db: () => db,
  blobs: {
    put: async () => {},
    getUrl: async (key: string) => `blob://test/${key}`,
    get: async () => Buffer.alloc(0),
    delete: async () => {},
    head: async () => ({ contentType: "application/octet-stream", size: 0 }),
  },
  executePrivileged: async (_fn: unknown, args: { to: string; subject: string }) => {
    sentEmails.push({ to: args.to, subject: args.subject });
    return { delivery: "sent" };
  },
  emit: () => {},
  invalidateQueries: () => {},
  workspaceCompanyId: 1,
  workspaceUserId: 1,
  workspaceTier: "premium",
} as any;
const A = BaseActions as any;

const now = new Date();
await db.insert(schema.authUsers).values({
  companyId: 1, name: "Owner", email: "owner@example.com",
  passwordHash: "x", passwordSalt: "y", passwordIterations: 1, referralCode: "ABCDEFGH",
});
await db.insert(schema.settings).values({
  companyId: 1, companyName: "Aggregate Test Co", costAlertPercent: 80, hourlyCostRate: "50",
});

async function makeJob(jobType: string, clientName = "Client A") {
  const rows = await db.insert(schema.jobs).values({
    companyId: 1, clientName, clientPhone: "", clientEmail: "", jobAddress: "1 Main St",
    jobType, notes: "", jobDate: "2026-12-01", createdAt: now, updatedAt: now,
  }).returning({ id: schema.jobs.id });
  return rows[0]!.id;
}
async function makeQuote(jobId: number, total: string) {
  await db.insert(schema.quotes).values({
    companyId: 1, jobId, clientName: "Client A", clientPhone: "", clientEmail: "",
    jobAddress: "1 Main St", jobType: "Remodel", lineItemsJson: "[]",
    subtotal: total, total, createdAt: now, updatedAt: now,
  } as any);
}

// --- Profitability -------------------------------------------------------------
const jobA = await makeJob("Kitchen remodel");
await makeQuote(jobA, "10000.00");
await db.insert(schema.documents).values({
  companyId: 1, jobId: jobA, kind: "change_order", title: "CO 1", bodyText: "", amount: "1000.00",
  signerName: "", signatureBlobKey: "", status: "signed", signedAt: now, createdAt: now,
} as any);
await db.insert(schema.receipts).values({ companyId: 1, jobId: jobA, vendor: "Depot", amount: "2000.00", purchaseDate: "2026-12-05", blobKey: "r1", filename: "r.pdf", contentType: "application/pdf", createdAt: now });
await db.insert(schema.businessExpenses).values({ companyId: 1, jobId: jobA, expenseDate: "2026-12-06", vendor: "Fuel", amount: "1000.00", category: "other", note: "", createdAt: now });
await db.insert(schema.timeEntries).values({ companyId: 1, jobId: jobA, crewMember: "Dana", startedAt: new Date("2026-12-05T08:00:00Z"), endedAt: new Date("2026-12-05T18:00:00Z"), createdAt: now }); // 10h x $50 = $500
const jobB = await makeJob("Bathroom remodel");
await makeQuote(jobB, "5000.00");
await db.insert(schema.receipts).values({ companyId: 1, jobId: jobB, vendor: "Depot", amount: "4500.00", purchaseDate: "2026-12-05", blobKey: "r2", filename: "r.pdf", contentType: "application/pdf", createdAt: now });
const jobC = await makeJob("No contract job"); // no quotes -> excluded

// Subcontractor assignments (also the hub fixtures below): job A carries
// Mike's $3,000 agreed amount in its profitability costs.
const sub1 = await db.insert(schema.subcontractors).values({
  companyId: 1, jobId: jobA, name: "Mike's Electric", trade: "Electrical", phone: "",
  agreedAmount: "3000.00", paidToDate: "1200.00", createdAt: now, updatedAt: new Date("2026-06-15T12:00:00Z"),
}).returning({ id: schema.subcontractors.id });
await db.insert(schema.subcontractors).values({
  companyId: 1, jobId: jobB, name: "Mike's Electric", trade: "Electrical", phone: "",
  agreedAmount: "2000.00", paidToDate: "800.00", createdAt: now, updatedAt: new Date("2026-09-15T12:00:00Z"),
});

const prof = await A.getProfitabilityOverview.handler(ctx, {});
check("profitability: only contract jobs listed", prof.jobs.length === 2 && !prof.jobs.some((j: any) => j.jobId === jobC), JSON.stringify(prof.jobs.map((j: any) => j.jobId)));
const rowA = prof.jobs.find((j: any) => j.jobId === jobA);
check("profitability: contract = quotes + change orders", rowA?.contractTotal === 11000, String(rowA?.contractTotal));
check("profitability: costs = materials + expenses + subs + labor", rowA?.costsTotal === 6500, String(rowA?.costsTotal));
check("profitability: margin + percent", rowA?.margin === 4500 && Math.abs(rowA.marginPercent - 40.91) < 0.01, `${rowA?.margin} / ${rowA?.marginPercent}`);
check("profitability: job under threshold has no alert", rowA?.costAlert === false);
const rowB = prof.jobs.find((j: any) => j.jobId === jobB);
check("profitability: job at 90% of contract alerts", rowB?.costAlert === true && prof.costAlerts.some((j: any) => j.jobId === jobB));
check("profitability: costAlertPercent echoes settings", prof.costAlertPercent === 80, String(prof.costAlertPercent));

// --- Subcontractor hub (assignments seeded above, with profitability) -------------
const expires = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
await db.insert(schema.credentials).values({
  companyId: 1, ownerType: "subcontractor", subcontractorId: sub1[0]!.id, kind: "COI",
  identifier: "POL-123", expiresOn: expires, createdAt: now, updatedAt: now,
});

const hub = await A.getSubcontractorHub.handler(ctx, {});
check("hub: per-job rows group into one cross-job sub", hub.subs.length === 1, JSON.stringify(hub.subs.length));
const mike = hub.subs[0];
check("hub: agreed/paid/balance sum across jobs", mike?.agreedTotal === 5000 && mike?.paidTotal === 2000 && mike?.balance === 3000, JSON.stringify(mike));
check("hub: paidByYear attributes by assignment update year", mike?.paidByYear["2026"] === 2000, JSON.stringify(mike?.paidByYear));
check("hub: credential rides along with expiry math", mike?.credentials.length === 1 && mike.credentials[0].kind === "COI" && mike.credentials[0].expiresAt === expires && mike.credentials[0].daysRemaining === 30, JSON.stringify(mike?.credentials));

const exp26 = await A.exportSubcontractor1099.handler(ctx, { year: 2026 });
check("1099: filename carries the year", exp26.filename === "subcontractor-1099-2026.csv", exp26.filename);
check("1099: csv lists the sub with the year's total", exp26.csv.includes("Mike's Electric") && exp26.csv.includes("2000.00"), exp26.csv);
const exp25 = await A.exportSubcontractor1099.handler(ctx, { year: 2025 });
check("1099: a year with no payments has no sub rows", !exp25.csv.includes("Mike's Electric"), exp25.csv);

// --- AR aging ----------------------------------------------------------------------
async function makeInvoice(over: Record<string, unknown>) {
  const rows = await db.insert(schema.invoices).values({
    companyId: 1, clientName: "Aging Client", clientPhone: "", clientEmail: "aging@example.com",
    jobAddress: "1 Main St", jobType: "Remodel", lineItemsJson: "[]",
    subtotal: "1000.00", total: "1000.00", invoiceNumber: "",
    issueDate: "2026-11-01", dueDate: "2026-12-31", status: "sent",
    createdAt: now, updatedAt: now, ...over,
  } as any).returning({ id: schema.invoices.id });
  return rows[0]!.id;
}
const invCurrent = await makeInvoice({ total: "1000.00", dueDate: "2026-12-31" });
const inv30 = await makeInvoice({ total: "500.00", subtotal: "500.00", dueDate: "2026-12-01" });
await db.insert(schema.payments).values({ invoiceId: inv30, amount: "100.00", paymentDate: "2026-12-10", method: "Check", note: "", createdAt: now });
const inv60 = await makeInvoice({ total: "700.00", subtotal: "700.00", dueDate: "2026-10-15" });
const inv90 = await makeInvoice({ total: "900.00", subtotal: "900.00", dueDate: "2026-08-01", clientEmail: "late@example.com" });
await makeInvoice({ total: "5555.00", subtotal: "5555.00", dueDate: "2026-08-01", status: "draft" }); // excluded
await makeInvoice({ total: "4444.00", subtotal: "4444.00", dueDate: "2026-08-01", status: "paid" }); // excluded

const aging = await A.getArAging.handler(ctx, { today: "2026-12-21" });
check("aging: asOf echoes today", aging.asOf === "2026-12-21");
check("aging: only open sent invoices are rows", aging.rows.length === 4, JSON.stringify(aging.rows.map((r: any) => r.invoiceId)));
check("aging: buckets partition the balances",
  aging.buckets.current === 1000 && aging.buckets.days30 === 400 && aging.buckets.days60 === 700 && aging.buckets.days90Plus === 900,
  JSON.stringify(aging.buckets));
const row90 = aging.rows.find((r: any) => r.invoiceId === inv90);
check("aging: 90+ row math", row90?.bucket === "days90Plus" && row90?.daysOverdue === 142 && row90?.balance === 900, JSON.stringify(row90));
const rowCurrent = aging.rows.find((r: any) => r.invoiceId === invCurrent);
check("aging: not-yet-due row is current", rowCurrent?.bucket === "current" && rowCurrent?.daysOverdue === 0, JSON.stringify(rowCurrent));

// --- Bulk overdue reminders ---------------------------------------------------------
const noEmailInv = await makeInvoice({ total: "300.00", subtotal: "300.00", dueDate: "2026-08-01", clientEmail: "" });
const draftInv = await makeInvoice({ total: "300.00", subtotal: "300.00", dueDate: "2026-08-01", status: "draft" });
const paidInv = await makeInvoice({ total: "300.00", subtotal: "300.00", dueDate: "2026-08-01", status: "paid" });
const bulk = await A.sendBulkOverdueReminders.handler(ctx, { invoiceIds: [inv90, noEmailInv, draftInv, paidInv, 999999] });
check("bulk: exactly one reminder sent", bulk.sent === 1, JSON.stringify(bulk));
check("bulk: reminder went to the overdue client", sentEmails.length === 1 && sentEmails[0]?.to === "late@example.com", JSON.stringify(sentEmails));
check("bulk: skips carry reasons", bulk.skipped.length === 4
  && bulk.skipped.some((s: any) => s.invoiceId === noEmailInv && /No client email/.test(s.reason))
  && bulk.skipped.some((s: any) => s.invoiceId === draftInv && /draft/.test(s.reason))
  && bulk.skipped.some((s: any) => s.invoiceId === paidInv && /already paid/.test(s.reason))
  && bulk.skipped.some((s: any) => s.invoiceId === 999999 && /not found/i.test(s.reason)), JSON.stringify(bulk.skipped));
const reminderLogs = await db.select().from(schema.automationLogs).where(and(eq(schema.automationLogs.kind, "payment"), eq(schema.automationLogs.entityId, inv90)));
check("bulk: the send is logged as a payment reminder", reminderLogs.length === 1 && reminderLogs[0]?.channel === "email");

// --- Client value report --------------------------------------------------------------
const client1 = await db.insert(schema.clients).values({ companyId: 1, name: "Repeat Rita", email: "rita@example.com", createdAt: now, updatedAt: now }).returning({ id: schema.clients.id });
const client2 = await db.insert(schema.clients).values({ companyId: 1, name: "New Ned", email: "ned@example.com", referredByClientId: client1[0]!.id, createdAt: now, updatedAt: now }).returning({ id: schema.clients.id });
await db.update(schema.jobs).set({ clientId: client1[0]!.id }).where(eq(schema.jobs.id, jobA));
await db.update(schema.jobs).set({ clientId: client1[0]!.id }).where(eq(schema.jobs.id, jobB));
await db.update(schema.jobs).set({ clientId: client2[0]!.id }).where(eq(schema.jobs.id, jobC));
async function paidInvoice(clientId: number, jobId: number, total: string, paid: string) {
  const inv = await db.insert(schema.invoices).values({
    companyId: 1, clientId, jobId, clientName: "X", clientPhone: "", clientEmail: "",
    jobAddress: "1 Main St", jobType: "Remodel", lineItemsJson: "[]", subtotal: total, total,
    invoiceNumber: "", issueDate: "2026-12-01", dueDate: "2026-12-20", status: "sent",
    createdAt: now, updatedAt: now,
  } as any).returning({ id: schema.invoices.id });
  await db.insert(schema.payments).values({ invoiceId: inv[0]!.id, amount: paid, paymentDate: "2026-12-10", method: "Card", note: "", createdAt: now });
}
await paidInvoice(client1[0]!.id, jobA, "3000.00", "3000.00");
await paidInvoice(client1[0]!.id, jobB, "1500.00", "1500.00");
await paidInvoice(client2[0]!.id, jobC, "500.00", "500.00");

const report = await A.getClientValueReport.handler(ctx, {});
const rita = report.clients.find((c: any) => c.clientId === client1[0]!.id);
const ned = report.clients.find((c: any) => c.clientId === client2[0]!.id);
check("client value: revenue is payments collected", rita?.revenue === 4500 && ned?.revenue === 500, JSON.stringify(report.clients));
check("client value: sorted by revenue desc", report.clients[0]?.clientId === client1[0]!.id);
check("client value: repeat flags", rita?.repeat === true && rita?.jobsCount === 2 && ned?.repeat === false, JSON.stringify({ rita, ned }));
check("client value: referredByName resolves", ned?.referredByName === "Repeat Rita" && rita?.referredByName === null, JSON.stringify({ rita: rita?.referredByName, ned: ned?.referredByName }));

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
