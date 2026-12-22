// Office audit 2026-12-21 §D.5: Bid Board / migration 0066 FK repair.
//
// Defect (reproduced): migration 0053 created bid_board_items.request_id
// REFERENCES marketplace_requests(id); migration 0066 dropped
// marketplace_requests without rebuilding bid_board_items. With
// PRAGMA foreign_keys = ON (production server.mjs sets it), EVERY
// insert into bid_board_items failed with
// "no such table: main.marketplace_requests" — the Bid Board could not
// save anything on a production-shaped database. The test harness runs
// with FK enforcement off by default, which is why no suite caught it.
//
// Fix: migration 0110 rebuilds bid_board_items with request_id pointing
// at marketplace_listings (where the drizzle schema has always pointed
// it), preserving existing rows.
//
// This suite proves both shapes:
//  A. fresh database (all migrations) — inserts work with FK ON.
//  B. upgrade-shaped database (migrated only through 0109, with a bid
//     board row written while FK was off) — applying 0110 preserves the
//     row and inserts work with FK ON afterwards.
//
// Run from app/:  bun office-build-bid-board-fk.behavior.test.ts
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

function makeCtx(dir: string) {
  return {
    slug: "tradesign",
    invocationId: "bid-board-fk-test",
    spaceDir: dir,
    db: () => { throw new Error("set per-db below"); },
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
}
const A = BaseActions as any;
const now = new Date();

async function seedListing(db: ReturnType<typeof drizzle>) {
  const rows = await db.insert(schema.marketplaceListings).values({
    companyId: 1, title: "Need a tile setter", category: "tile_flooring", intent: "need",
    description: "", serviceArea: "Tampa", companyName: "Test Co", createdAt: now, updatedAt: now,
  } as any).returning({ id: schema.marketplaceListings.id });
  return rows[0]!.id;
}

// --- A. Fresh database -------------------------------------------------------------
{
  const dir = await mkdtemp(join(tmpdir(), "crewkat-bidboard-fresh-"));
  const sqlite = createClient({ url: `file:${join(dir, "app.db")}` });
  const db = drizzle(sqlite);
  await migrate(db, { migrationsFolder: "./drizzle" });
  const ddl = await sqlite.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='bid_board_items'");
  check("fresh: bid_board_items DDL no longer references marketplace_requests",
    !String((ddl.rows[0] as any)?.sql ?? "").includes("marketplace_requests"), String((ddl.rows[0] as any)?.sql));
  await sqlite.execute("PRAGMA foreign_keys = ON");
  const listingId = await seedListing(db);
  const ctx = makeCtx(dir); ctx.db = () => db;
  const saved = await A.saveBidBoardItem.handler(ctx, {
    id: null, title: "Bid on tile job", listingId, requestId: listingId,
    stage: "interested", dueDate: "", remindAt: null, notes: "",
  });
  check("fresh: saveBidBoardItem succeeds with FK ON", typeof saved.id === "number");
  const items = await A.listBidBoard.handler(ctx, {});
  check("fresh: the saved item lists back with its listing refs",
    items.items.length === 1 && items.items[0].listingId === listingId && items.items[0].requestId === listingId,
    JSON.stringify(items.items));
  const fkCheck = await sqlite.execute("PRAGMA foreign_key_check");
  check("fresh: foreign_key_check is clean", fkCheck.rows.length === 0, JSON.stringify(fkCheck.rows).slice(0, 200));
}

// --- B. Upgrade-shaped database: migrate through 0109 only, then apply 0110 ---------
{
  const dir = await mkdtemp(join(tmpdir(), "crewkat-bidboard-upgrade-"));
  const migDir = join(dir, "drizzle-through-0109");
  await cp("./drizzle", migDir, { recursive: true });
  await rm(join(migDir, "0110_bid_board_request_fk_repair.sql"));
  const journal = JSON.parse(await readFile(join(migDir, "meta", "_journal.json"), "utf8"));
  journal.entries = journal.entries.filter((e: any) => e.tag !== "0110_bid_board_request_fk_repair");
  await writeFile(join(migDir, "meta", "_journal.json"), JSON.stringify(journal, null, 2));

  const sqlite = createClient({ url: `file:${join(dir, "app.db")}` });
  const db = drizzle(sqlite);
  await migrate(db, { migrationsFolder: migDir });
  const ddlBefore = await sqlite.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='bid_board_items'");
  check("upgrade: pre-0110 DDL still has the dangling FK (fixture is faithful)",
    String((ddlBefore.rows[0] as any)?.sql ?? "").includes("marketplace_requests"));
  // A row written while FK enforcement was off (the only way one could
  // exist), with a dangling request_id from the dropped table's era.
  const ts = now.getTime();
  await sqlite.execute("PRAGMA foreign_keys = OFF");
  await sqlite.execute({
    sql: "INSERT INTO bid_board_items (company_id, user_id, listing_id, request_id, title, stage, due_date, notes, created_at, updated_at) VALUES (1, 1, NULL, 4242, 'Legacy bid', 'estimating', '', '', ?, ?)",
    args: [ts, ts],
  });
  await sqlite.execute("PRAGMA foreign_keys = ON");
  await migrate(db, { migrationsFolder: "./drizzle" }); // applies 0110 only
  const rows = await db.select().from(schema.bidBoardItems);
  check("upgrade: the legacy row survives the rebuild", rows.length === 1 && rows[0]?.title === "Legacy bid", JSON.stringify(rows));
  check("upgrade: the dangling request_id is nulled, not fatal", rows[0]?.requestId === null, String(rows[0]?.requestId));
  await sqlite.execute("PRAGMA foreign_keys = ON");
  const listingId = await seedListing(db);
  const ctx = makeCtx(dir); ctx.db = () => db;
  const saved = await A.saveBidBoardItem.handler(ctx, {
    id: null, title: "Post-repair bid", listingId, requestId: null,
    stage: "interested", dueDate: "", remindAt: null, notes: "",
  });
  check("upgrade: saveBidBoardItem succeeds with FK ON after 0110", typeof saved.id === "number");
  const fkCheck = await sqlite.execute("PRAGMA foreign_key_check");
  check("upgrade: foreign_key_check is clean", fkCheck.rows.length === 0, JSON.stringify(fkCheck.rows).slice(0, 200));
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
