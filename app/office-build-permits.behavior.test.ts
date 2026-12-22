// Office build round 2026-12-21 (audit feature #10): permit &
// inspection tracker backend — job_permits / job_inspections
// (migration 0109) with listJobPermits / saveJobPermit /
// deleteJobPermit / saveJobInspection / deleteJobInspection.
// Covers CRUD, inspections nested under their permit, and tenancy
// isolation (a second company cannot see or touch the records).
//
// Run from app/:  bun office-build-permits.behavior.test.ts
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
async function checkThrows(name: string, fn: () => Promise<unknown>) {
  try { await fn(); check(name, false, "did not throw"); }
  catch { check(name, true); }
}

const dir = await mkdtemp(join(tmpdir(), "crewkat-office-permits-"));
const sqlite = createClient({ url: `file:${join(dir, "app.db")}` });
const db = drizzle(sqlite);
await migrate(db, { migrationsFolder: "./drizzle" });

function makeCtx(companyId: number) {
  return {
    slug: "tradesign",
    invocationId: "office-permits-test",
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
    workspaceCompanyId: companyId,
    workspaceUserId: companyId,
    workspaceTier: "premium",
  } as any;
}
const ctx = makeCtx(1);
const ctx2 = makeCtx(2);
const A = BaseActions as any;

const now = new Date();
await db.insert(schema.authUsers).values({
  companyId: 1, name: "Owner", email: "owner@example.com",
  passwordHash: "x", passwordSalt: "y", passwordIterations: 1, referralCode: "ABCDEFGH",
});
await db.insert(schema.settings).values({ companyId: 1, companyName: "Permit Test Co" });
await db.insert(schema.settings).values({ companyId: 2, companyName: "Other Co" });

async function makeJob(companyId: number) {
  const rows = await db.insert(schema.jobs).values({
    companyId, clientName: "Permit Client", clientPhone: "", clientEmail: "",
    jobAddress: "1 Main St", jobType: "Remodel", notes: "", jobDate: "2026-12-01",
    createdAt: now, updatedAt: now,
  }).returning({ id: schema.jobs.id });
  return rows[0]!.id;
}
const jobId = await makeJob(1);
const job2Id = await makeJob(2);

// --- Permit CRUD ------------------------------------------------------------------
const empty = await A.listJobPermits.handler(ctx, { jobId });
check("list starts empty", empty.permits.length === 0);

const saved = await A.saveJobPermit.handler(ctx, {
  id: null, jobId, permitNumber: "BLD-2026-114", jurisdiction: "Pasco County",
  kind: "Building", status: "applied", appliedDate: "2026-12-10",
  issuedDate: "", expiryDate: "", notes: "Waiting on review",
});
check("saveJobPermit creates", typeof saved.id === "number");
const updated = await A.saveJobPermit.handler(ctx, {
  id: saved.id, jobId, permitNumber: "BLD-2026-114", jurisdiction: "Pasco County",
  kind: "Building", status: "issued", appliedDate: "2026-12-10",
  issuedDate: "2026-12-18", expiryDate: "2027-06-18", notes: "",
});
check("saveJobPermit updates in place", updated.id === saved.id);

// --- Inspection CRUD, nested under the permit ---------------------------------------
const insp1 = await A.saveJobInspection.handler(ctx, {
  id: null, permitId: saved.id, name: "Rough-in inspection", status: "scheduled",
  scheduledDate: "2026-12-22", completedDate: "", notes: "",
});
const insp2 = await A.saveJobInspection.handler(ctx, {
  id: null, permitId: saved.id, name: "Final inspection", status: "scheduled",
  scheduledDate: "2027-01-05", completedDate: "", notes: "",
});
await A.saveJobInspection.handler(ctx, {
  id: insp1.id, permitId: saved.id, name: "Rough-in inspection", status: "passed",
  scheduledDate: "2026-12-22", completedDate: "2026-12-22", notes: "Passed first try",
});

const listed = await A.listJobPermits.handler(ctx, { jobId });
check("list returns the permit with its fields",
  listed.permits.length === 1 && listed.permits[0].permitNumber === "BLD-2026-114"
  && listed.permits[0].status === "issued" && listed.permits[0].issuedDate === "2026-12-18",
  JSON.stringify(listed.permits));
check("inspections nest under the permit",
  listed.permits[0].inspections.length === 2
  && listed.permits[0].inspections.some((i: any) => i.id === insp1.id && i.status === "passed" && i.jobId === jobId)
  && listed.permits[0].inspections.some((i: any) => i.id === insp2.id && i.status === "scheduled"),
  JSON.stringify(listed.permits[0]?.inspections));

await A.deleteJobInspection.handler(ctx, { id: insp2.id });
const afterInspDelete = await A.listJobPermits.handler(ctx, { jobId });
check("deleteJobInspection removes just the inspection",
  afterInspDelete.permits.length === 1 && afterInspDelete.permits[0].inspections.length === 1);

// --- Tenancy isolation ------------------------------------------------------------------
await checkThrows("other company cannot list permits for this job",
  () => A.listJobPermits.handler(ctx2, { jobId }));
await checkThrows("other company cannot save a permit on this job",
  () => A.saveJobPermit.handler(ctx2, { id: null, jobId, permitNumber: "X", jurisdiction: "", kind: "", status: "applied", appliedDate: "", issuedDate: "", expiryDate: "", notes: "" }));
await checkThrows("other company cannot update this permit",
  () => A.saveJobPermit.handler(ctx2, { id: saved.id, jobId: job2Id, permitNumber: "X", jurisdiction: "", kind: "", status: "applied", appliedDate: "", issuedDate: "", expiryDate: "", notes: "" }));
await checkThrows("other company cannot add an inspection to this permit",
  () => A.saveJobInspection.handler(ctx2, { id: null, permitId: saved.id, name: "Sneaky", status: "scheduled", scheduledDate: "", completedDate: "", notes: "" }));
await checkThrows("other company cannot delete this permit",
  () => A.deleteJobPermit.handler(ctx2, { id: saved.id }));
await checkThrows("other company cannot delete this inspection",
  () => A.deleteJobInspection.handler(ctx2, { id: insp1.id }));
const otherList = await A.listJobPermits.handler(ctx2, { jobId: job2Id });
check("other company's own job lists empty", otherList.permits.length === 0);

// --- Delete cascades to inspections -------------------------------------------------------
await A.deleteJobPermit.handler(ctx, { id: saved.id });
const afterDelete = await A.listJobPermits.handler(ctx, { jobId });
check("deleteJobPermit removes the permit", afterDelete.permits.length === 0);
const orphanInspections = await db.select().from(schema.jobInspections);
check("deleteJobPermit removes its inspections too", orphanInspections.length === 0, JSON.stringify(orphanInspections.length));

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
