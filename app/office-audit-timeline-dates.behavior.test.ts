// Office audit 2026-12-21: the unified timeline must not crash on a
// legacy/display-format quotes.sentAt value.
//
// Bug: buildJobTimeline/buildClientTimeline turned sentAt into a Date via
// `new Date(`${sentAt}T12:00:00Z`)`. sentAt is a free-text column — legacy
// rows can hold display strings like "Dec 10, 2026" — which produced an
// Invalid Date, and .toISOString() on it threw RangeError "Invalid Date",
// taking down the whole Job Timeline and Client Timeline for that record.
//
// Fix: dateKeyToDate parses tolerantly (date key first, plain Date parse
// second, null when unparseable) and the timeline push() skips null/NaN
// dates instead of throwing.
//
// Run from app/:  bun office-audit-timeline-dates.behavior.test.ts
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

const dir = await mkdtemp(join(tmpdir(), "crewkat-timeline-audit-"));
const sqlite = createClient({ url: `file:${join(dir, "app.db")}` });
const db = drizzle(sqlite);
await migrate(db, { migrationsFolder: "./drizzle" });

const ctx = {
  slug: "tradesign",
  invocationId: "timeline-audit-test",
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

const now = new Date();
const clientRows = await db.insert(schema.clients).values({
  name: "Timeline Client", phone: "", email: "", address: "",
  createdAt: now, updatedAt: now,
}).returning({ id: schema.clients.id });
const clientId = clientRows[0]!.id;
const jobRows = await db.insert(schema.jobs).values({
  clientId, clientName: "Timeline Client", clientPhone: "", clientEmail: "",
  jobAddress: "1 Main St", jobType: "Remodel", jobDate: "2026-12-01",
  createdAt: now, updatedAt: now,
}).returning({ id: schema.jobs.id });
const jobId = jobRows[0]!.id;

async function makeQuote(sentAt: string) {
  const rows = await db.insert(schema.quotes).values({
    clientId, jobId, clientName: "Timeline Client", clientPhone: "", clientEmail: "",
    jobAddress: "1 Main St", jobType: "Remodel",
    lineItemsJson: "[]", subtotal: "100.00", total: "100.00", sentAt,
    createdAt: now, updatedAt: now,
  }).returning({ id: schema.quotes.id });
  return rows[0]!.id;
}

// --- 1. legacy display-format sentAt -------------------------------------------
const legacyId = await makeQuote("Dec 10, 2026");
let jobTl: any = null; let threw = false;
try { jobTl = await (BaseActions.getJobTimeline as any).handler(ctx, { jobId }); } catch { threw = true; }
check("job timeline survives legacy sentAt", !threw && !!jobTl);
const sentEvent = jobTl?.events.find((e: any) => e.id === `quote:${legacyId}:sent`);
check("legacy sentAt still yields a sent event", !!sentEvent, JSON.stringify(jobTl?.events?.map((e: any) => e.id)));
check("legacy sent event lands on the right day", sentEvent?.at?.slice(0, 10) === "2026-12-10", sentEvent?.at);

let clientTl: any = null; threw = false;
try { clientTl = await (BaseActions.getClientTimeline as any).handler(ctx, { clientId }); } catch { threw = true; }
check("client timeline survives legacy sentAt", !threw && !!clientTl);

// --- 2. normal date-key sentAt still works --------------------------------------
const keyId = await makeQuote("2026-12-12");
const jobTl2 = await (BaseActions.getJobTimeline as any).handler(ctx, { jobId });
const keyEvent = jobTl2?.events.find((e: any) => e.id === `quote:${keyId}:sent`);
check("date-key sentAt yields a sent event at noon UTC", keyEvent?.at === "2026-12-12T12:00:00.000Z", keyEvent?.at);

// --- 3. unparseable sentAt: event skipped, timeline intact -----------------------
const badId = await makeQuote("sometime last spring");
let jobTl3: any = null; threw = false;
try { jobTl3 = await (BaseActions.getJobTimeline as any).handler(ctx, { jobId }); } catch { threw = true; }
check("job timeline survives unparseable sentAt", !threw && !!jobTl3);
check("unparseable sentAt yields no sent event", !jobTl3?.events.some((e: any) => e.id === `quote:${badId}:sent`));
check("other events still present", (jobTl3?.events.length ?? 0) > 2, `events=${jobTl3?.events.length}`);

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
