// Office audit 2026-12-21: toggleInvoicePaid un-pay must restore an open
// status, never demote a sent invoice to "draft".
//
// Bug: the paid:false branch deleted the "__paid_toggle__" auto payment and
// unconditionally set status "draft". A sent (or overdue) invoice that was
// marked paid and then un-marked silently became a draft — dropping out of
// the sent/overdue flows while its balance was still owed — and a genuinely
// paid invoice (real payments covering the total) was demoted to draft too.
//
// Fix: derive the restored status from the remaining payments —
// still covered -> "paid"; any balance left -> "sent" (overdue re-derives
// from dueDate via isInvoiceOverdue).
//
// Extension (0108, same audit §D.4): the toggle row now records the exact
// pre-toggle status in payments.prior_status, and un-marking restores it
// verbatim (draft -> paid -> draft). The derived behavior above remains
// only as the fallback for legacy toggle rows with no record.
//
// Run from app/:  bun office-audit-invoice-toggle.behavior.test.ts
import { mkdtemp } from "node:fs/promises";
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

const dir = await mkdtemp(join(tmpdir(), "crewkat-office-audit-"));
const sqlite = createClient({ url: `file:${join(dir, "app.db")}` });
const db = drizzle(sqlite);
await migrate(db, { migrationsFolder: "./drizzle" });

const ctx = {
  slug: "tradesign",
  invocationId: "office-audit-test",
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
await db.insert(schema.settings).values({ companyId: 1, companyName: "Audit Test Co" });

const TODAY = "2026-12-21";
async function makeInvoice(over: Record<string, unknown> = {}) {
  const rows = await db.insert(schema.invoices).values({
    clientName: "Test Client", clientPhone: "", clientEmail: "",
    jobAddress: "1 Main St", jobType: "Remodel",
    lineItemsJson: "[]", subtotal: "1000.00", total: "1000.00",
    invoiceNumber: `INV-T${Math.floor(Math.random() * 1e9)}`,
    issueDate: "2026-12-01", dueDate: "2026-12-15", status: "sent",
    createdAt: new Date(), updatedAt: new Date(),
    ...over,
  } as any).returning({ id: schema.invoices.id });
  return rows[0]!.id;
}
async function statusOf(id: number) {
  const row = (await db.select().from(schema.invoices).where(eq(schema.invoices.id, id)).limit(1))[0]!;
  return row.status;
}
async function paymentsOf(id: number) {
  return db.select().from(schema.payments).where(eq(schema.payments.invoiceId, id));
}
const toggle = (id: number, paid: boolean) =>
  (BaseActions.toggleInvoicePaid as any).handler(ctx, { id, paid, today: TODAY });

// --- 1. sent invoice: mark paid, then un-mark -> back to "sent" ---------------
{
  const id = await makeInvoice();
  await toggle(id, true);
  check("mark paid: status becomes paid", (await statusOf(id)) === "paid");
  const auto = (await paymentsOf(id)).find((p) => p.note === "__paid_toggle__");
  check("mark paid: toggle payment covers the balance", auto?.amount === "1000.00", auto?.amount);
  await toggle(id, false);
  check("un-mark: status restored to sent (not draft)", (await statusOf(id)) === "sent", await statusOf(id));
  check("un-mark: toggle payment removed", (await paymentsOf(id)).length === 0);
}

// --- 2. partially paid sent invoice: toggle cycle keeps the real payment ------
{
  const id = await makeInvoice();
  await (BaseActions.addPayment as any).handler(ctx, {
    invoiceId: id, amount: "400.00", paymentDate: "2026-12-10", method: "Check", note: "Deposit",
  });
  await toggle(id, true);
  check("partial: mark paid sets paid", (await statusOf(id)) === "paid");
  const auto = (await paymentsOf(id)).find((p) => p.note === "__paid_toggle__");
  check("partial: toggle payment is only the remaining balance", auto?.amount === "600.00", auto?.amount);
  await toggle(id, false);
  check("partial: un-mark restores sent", (await statusOf(id)) === "sent", await statusOf(id));
  const left = await paymentsOf(id);
  check("partial: real payment survives the cycle", left.length === 1 && left[0]!.amount === "400.00",
    JSON.stringify(left.map((p) => p.amount)));
}

// --- 3. invoice fully paid by real payments: un-mark must not demote ----------
{
  const id = await makeInvoice();
  await (BaseActions.addPayment as any).handler(ctx, {
    invoiceId: id, amount: "1000.00", paymentDate: "2026-12-10", method: "Card", note: "",
  });
  check("real-paid: addPayment flips status to paid", (await statusOf(id)) === "paid");
  await toggle(id, false);
  check("real-paid: un-mark leaves status paid", (await statusOf(id)) === "paid", await statusOf(id));
  check("real-paid: real payment untouched", (await paymentsOf(id)).length === 1);
}

// --- 4. overdue invoice: after a toggle cycle it is overdue again -------------
{
  const id = await makeInvoice({ dueDate: "2026-12-05" }); // 16 days before TODAY
  await toggle(id, true);
  await toggle(id, false);
  check("overdue: un-mark restores sent", (await statusOf(id)) === "sent", await statusOf(id));
  const dash = await (BaseActions.getOfficeDashboard as any).handler(ctx, {});
  check("overdue: dashboard lists it as overdue again",
    dash.overdueInvoices.some((inv: any) => inv.id === id),
    JSON.stringify(dash.overdueInvoices.map((i: any) => i.id)));
}

// --- 5. exact restore (0108): the toggle row records the prior status ---------
{
  const id = await makeInvoice({ status: "draft" });
  await toggle(id, true);
  check("draft: mark paid sets paid", (await statusOf(id)) === "paid");
  const auto = (await paymentsOf(id)).find((p) => p.note === "__paid_toggle__");
  check("draft: toggle row records priorStatus=draft", auto?.priorStatus === "draft", String(auto?.priorStatus));
  check("draft: toggle note stays exactly __paid_toggle__", auto?.note === "__paid_toggle__", auto?.note);
  await toggle(id, false);
  check("draft: un-mark restores draft exactly", (await statusOf(id)) === "draft", await statusOf(id));
}
{
  const id = await makeInvoice({ status: "sent" });
  await toggle(id, true);
  const auto = (await paymentsOf(id)).find((p) => p.note === "__paid_toggle__");
  check("sent: toggle row records priorStatus=sent", auto?.priorStatus === "sent", String(auto?.priorStatus));
  await toggle(id, false);
  check("sent: un-mark restores sent exactly", (await statusOf(id)) === "sent", await statusOf(id));
}
{
  // Legacy toggle row (pre-0108, priorStatus null): derived fallback applies.
  const id = await makeInvoice({ status: "sent" });
  await db.insert(schema.payments).values({
    invoiceId: id, amount: "1000.00", paymentDate: TODAY, method: "Marked paid",
    note: "__paid_toggle__", priorStatus: null, createdAt: new Date(),
  });
  await db.update(schema.invoices).set({ status: "paid" }).where(eq(schema.invoices.id, id));
  await toggle(id, false);
  check("legacy: un-mark falls back to derived sent", (await statusOf(id)) === "sent", await statusOf(id));
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
