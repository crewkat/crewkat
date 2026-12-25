// Crewkat standalone server harness.
//
// Runs the compiled Crewkat action bundle (built from the private web
// artifact's server source) as a plain HTTP server, without any Hatch
// worker/daemon infrastructure. Implements the runtime context the actions
// expect:
//
//   ctx.db()              -> Drizzle/libSQL over file:${DATA_DIR}/app.db
//   ctx.blobs             -> local filesystem blob store under ${DATA_DIR}/blobs
//   ctx.executePrivileged -> in-process dispatch to the compiled privileged
//                            handlers (PDF rendering, Resend email, Stripe)
//   ctx.emit / ctx.invalidateQueries -> no-ops (single instance)
//   ctx.tool.weather      -> Open-Meteo (free, no API key) so appointment
//                            weather badges actually load in production.
//
// Routes:
//   POST /actions          -> action dispatch ({ action, args })
//   POST /stripe-webhook   -> Stripe event ingestion (raw body + signature)
//   GET  /healthz          -> liveness probe for the hosting platform
//   GET  /blobs/<key>     -> blob file serving
//   GET  /*               -> marketing site at /, app bundle at /app/*
//
// Environment:
//   PORT                 HTTP port (Render injects this). Default 3000.
//   DATA_DIR             persistent volume root. Default /data.
//                        Database: ${DATA_DIR}/app.db
//                        Blobs:     ${DATA_DIR}/blobs
//   CREWKAT_PUBLIC_URL   public base URL (https://crewkat.com). Used for
//                        Stripe checkout return URLs and absolute blob links
//                        when available.
//   RESEND_API_KEY / RESEND_FROM_EMAIL
//   STRIPE_SECRET_KEY / STRIPE_PUBLISHABLE_KEY / STRIPE_PREMIUM_PRICE_ID /
//   STRIPE_WEBHOOK_SECRET
//                        consumed by the privileged handlers (email, billing).

import { createServer } from "node:http";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { join, resolve, sep } from "node:path";
import { chmod, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || "/data";
const DB_PATH = join(DATA_DIR, "app.db");
const BLOB_ROOT = join(DATA_DIR, "blobs");
const PUBLIC_URL = (process.env.CREWKAT_PUBLIC_URL || "").replace(/\/+$/, "");
const APP_DIR = new URL("./app/", import.meta.url).pathname;

// ---------------------------------------------------------------------------
// Local filesystem blob store (ctx.blobs compatible)
// ---------------------------------------------------------------------------

function safeBlobPath(key) {
  if (typeof key !== "string" || !key || key.length > 512) {
    throw new Error("Invalid blob key.");
  }
  const parts = key.split("/").map((segment) => {
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      decoded = segment;
    }
    if (!decoded || decoded === "." || decoded === "..") throw new Error("Invalid blob key.");
    return decoded;
  });
  const resolved = resolve(BLOB_ROOT, ...parts);
  if (resolved !== BLOB_ROOT && !resolved.startsWith(BLOB_ROOT + sep)) {
    throw new Error("Invalid blob key.");
  }
  return resolved;
}

const metaPathFor = (filePath) => `${filePath}.meta.json`;

// ---------------------------------------------------------------------------
// Blob URL signing (security audit 2026-12-19, F-05): a non-marketplace
// blob URL is a short-lived signed capability, not a permanent public
// link. getUrl() appends ?exp=&sig= (HMAC-SHA256 over key + expiry);
// serveBlob refuses unsigned, tampered, or expired URLs, so revoking a
// portal/document link now effectively revokes the blob URLs it handed
// out once they age out. Marketplace listing photos are public by
// design and stay unsigned. Payloads regenerate URLs on every fetch, so
// the 30-day TTL never strands a live screen. The signing key comes
// from BLOB_SIGNING_SECRET / SESSION_IP_SALT when set, otherwise a
// random key generated once and persisted on the data disk (deleting
// that file rotates the key and invalidates outstanding URLs).
// ---------------------------------------------------------------------------
const BLOB_URL_TTL_SECONDS = 30 * 24 * 3600;
let blobSigningKey = (process.env.BLOB_SIGNING_SECRET || "").trim() || (process.env.SESSION_IP_SALT || "").trim();
if (!blobSigningKey) {
  const keyPath = join(DATA_DIR, ".blob-signing-key");
  try {
    blobSigningKey = (await readFile(keyPath, "utf8")).trim();
  } catch {
    blobSigningKey = "";
  }
  if (!blobSigningKey) {
    blobSigningKey = randomBytes(32).toString("hex");
    await mkdir(DATA_DIR, { recursive: true });
    await writeFile(keyPath, blobSigningKey, { mode: 0o600 });
    try { await chmod(keyPath, 0o600); } catch { /* best effort */ }
    console.log(`[crewkat] generated a blob URL signing key at ${keyPath}`);
  }
}

function isPublicBlobKey(key) {
  return typeof key === "string" && key.startsWith("marketplace/");
}

function signBlobUrl(key, exp) {
  return createHmac("sha256", blobSigningKey).update(`${key}\n${exp}`).digest("base64url");
}

function verifyBlobSignature(key, expRaw, sigRaw) {
  if (!expRaw || !sigRaw) return false;
  const exp = Number(expRaw);
  if (!Number.isInteger(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const expected = Buffer.from(signBlobUrl(key, exp));
  const given = Buffer.from(String(sigRaw));
  return expected.length === given.length && timingSafeEqual(expected, given);
}

function signedBlobUrl(base, key) {
  if (isPublicBlobKey(key)) return base;
  const exp = Math.floor(Date.now() / 1000) + BLOB_URL_TTL_SECONDS;
  return `${base}?exp=${exp}&sig=${signBlobUrl(key, exp)}`;
}

// Types that may be served from blob storage under their own name
// (mirrors SAFE_SERVE_CONTENT_TYPES in app/server/src/blobTypes.ts).
// Anything else stored — text/html, image/svg+xml, unknown types from
// legacy rows or restored backups — is served as
// application/octet-stream so it can never render as a page or script
// on this origin (F-03).
const SAFE_BLOB_SERVE_TYPES = new Set([
  "image/jpeg", "image/png", "image/webp", "image/gif",
  "application/pdf",
  "audio/webm", "video/webm", "audio/mp4", "audio/x-m4a", "video/mp4", "video/quicktime",
  "audio/mpeg", "audio/ogg", "video/ogg", "audio/wav", "audio/x-wav",
]);

function safeBlobContentType(stored) {
  const normalized = String(stored || "").split(";")[0].trim().toLowerCase();
  return SAFE_BLOB_SERVE_TYPES.has(normalized) ? normalized : "application/octet-stream";
}

function blobResponseHeaders(key, contentType, size) {
  return {
    "content-type": contentType,
    "content-length": size,
    "cache-control": isPublicBlobKey(key) ? "public, max-age=3600" : "private, max-age=3600",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
  };
}

// ---------------------------------------------------------------------------
// F-07 (security audit 2026-12-19): global blob-store guard. Per-company
// quotas live in the action layer; this is the last-resort disk guard —
// the 2 GB Render disk also holds the SQLite DB and the backup rotation,
// so blob writes stop at a hard cap (default 1.2 GB, override with
// CREWKAT_BLOB_CAP_BYTES) and threshold crossings are logged as alerts
// (75% / 90%) for the operator log stream. The counter is seeded from
// disk at boot (below) and maintained incrementally on put/delete.
// ---------------------------------------------------------------------------
const BLOB_STORE_CAP_BYTES = (() => {
  const parsed = Number.parseInt(process.env.CREWKAT_BLOB_CAP_BYTES ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1_200_000_000;
})();
let totalBlobBytes = 0;
let blobStoreAlertLevel = 0;
function noteBlobStoreUsage() {
  const ratio = BLOB_STORE_CAP_BYTES > 0 ? totalBlobBytes / BLOB_STORE_CAP_BYTES : 0;
  const level = ratio >= 0.9 ? 2 : ratio >= 0.75 ? 1 : 0;
  if (level > blobStoreAlertLevel) {
    console.error(`[crewkat][storage] ALERT: blob store at ${Math.round(ratio * 100)}% of its cap (${totalBlobBytes} / ${BLOB_STORE_CAP_BYTES} bytes). Disk pressure threatens the database and backups — prune blobs or raise CREWKAT_BLOB_CAP_BYTES.`);
  }
  blobStoreAlertLevel = level;
}

const blobs = {
  async put(key, data, options = {}) {
    const filePath = safeBlobPath(key);
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    let existingSize = 0;
    try { existingSize = (await stat(filePath)).size; } catch { /* new key */ }
    if (totalBlobBytes - existingSize + bytes.length > BLOB_STORE_CAP_BYTES) {
      console.error(`[crewkat][storage] ALERT: blob write rejected — store cap reached (${totalBlobBytes} / ${BLOB_STORE_CAP_BYTES} bytes, key ${key}).`);
      throw new Error("Server storage is full. Please try again later or contact support.");
    }
    await mkdir(join(filePath, ".."), { recursive: true });
    await writeFile(filePath, bytes);
    totalBlobBytes += bytes.length - existingSize;
    noteBlobStoreUsage();
    await writeFile(
      metaPathFor(filePath),
      JSON.stringify({
        contentType: options.contentType || "application/octet-stream",
        size: bytes.length,
        updatedAt: new Date().toISOString(),
      }),
    );
  },

  async getUrl(key) {
    const filePath = safeBlobPath(key);
    try {
      await stat(filePath);
    } catch {
      throw new Error(`ctx.blobs key not found: ${key}`);
    }
    const encoded = key
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    if (PUBLIC_URL) return signedBlobUrl(`${PUBLIC_URL}/blobs/${encoded}`, key);
    return signedBlobUrl(`/blobs/${encoded}`, key);
  },

  async get(key) {
    return readFile(safeBlobPath(key));
  },

  async delete(key) {
    const filePath = safeBlobPath(key);
    let existingSize = 0;
    try { existingSize = (await stat(filePath)).size; } catch { /* already gone */ }
    await rm(filePath, { force: true });
    await rm(metaPathFor(filePath), { force: true });
    if (existingSize > 0) {
      totalBlobBytes = Math.max(0, totalBlobBytes - existingSize);
      noteBlobStoreUsage();
    }
  },

  async head(key) {
    const filePath = safeBlobPath(key);
    let fileStat;
    try {
      fileStat = await stat(filePath);
    } catch {
      return null;
    }
    let meta = null;
    try {
      meta = JSON.parse(await readFile(metaPathFor(filePath), "utf8"));
    } catch {
      meta = null;
    }
    return {
      contentType: meta?.contentType || "application/octet-stream",
      size: fileStat.size,
      updatedAt: meta?.updatedAt || fileStat.mtime.toISOString(),
    };
  },

  async list(prefix = "") {
    const results = [];
    async function walk(dir, relative) {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const rel = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          await walk(join(dir, entry.name), rel);
        } else if (!entry.name.endsWith(".meta.json")) {
          if (!prefix || rel.startsWith(prefix)) results.push(rel);
        }
      }
    }
    await walk(BLOB_ROOT, "");
    return results;
  },
};

// ---------------------------------------------------------------------------
// Boot: database, migrations, action bundles
// ---------------------------------------------------------------------------

// F-27 (security audit 2026-12-19): app/server/dist is no longer
// committed — the committed copy had silently gone stale (it predated
// the c336321 security fixes) while `bun server.mjs` kept running it.
// The bundle is always built: the Dockerfile runs build:server +
// build:privileged, and locally you run the same two commands in app/
// first. A missing bundle is a hard, loud failure here rather than a
// silent fall back to old code; a bundle older than the server source
// gets a loud warning (in the Docker image the bundle is built after
// the source is copied, so it is always the newer of the two).
{
  const distActions = join(APP_DIR, "server/dist/actions.js");
  let distStat = null;
  try { distStat = await stat(distActions); } catch { distStat = null; }
  if (!distStat) {
    console.error("[crewkat] app/server/dist is missing — the server bundle is not committed. Build it first:  cd app && bun run build:server && bun run build:privileged");
    process.exit(1);
  }
  try {
    const srcDir = join(APP_DIR, "server/src");
    let newestSrc = 0;
    for (const name of await readdir(srcDir)) {
      if (!name.endsWith(".ts")) continue;
      const s = await stat(join(srcDir, name));
      if (s.mtimeMs > newestSrc) newestSrc = s.mtimeMs;
    }
    if (newestSrc > distStat.mtimeMs) {
      console.error("[crewkat] WARNING: app/server/dist is OLDER than app/server/src — you are running a stale bundle. Rebuild:  cd app && bun run build:server && bun run build:privileged");
    }
  } catch { /* freshness warning is best-effort; the missing-bundle check above is the hard gate */ }
}

const { Actions, runScheduledBackup, recoverStaleBackupRuns, runRecurringInvoiceTick, runEstimateNudgeTick, runReviewRequestTick, runWeeklyProgressTick, runOfficeAutomationTick } = await import(join(APP_DIR, "server/dist/actions.js"));
const privilegedBundle = await import(join(APP_DIR, "server/dist/privileged.js"));
const privilegedHandlers = privilegedBundle.privilegedHandlers;

await mkdir(DATA_DIR, { recursive: true });
await mkdir(BLOB_ROOT, { recursive: true });

// F-07: seed the blob-store byte counter from what's already on disk.
{
  async function seedWalk(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await seedWalk(full);
      else if (!entry.name.endsWith(".meta.json")) {
        try { totalBlobBytes += (await stat(full)).size; } catch { /* raced delete */ }
      }
    }
  }
  await seedWalk(BLOB_ROOT);
  console.log(`[crewkat][storage] blob store holds ${totalBlobBytes} bytes (cap ${BLOB_STORE_CAP_BYTES}).`);
  noteBlobStoreUsage();
}

const libsql = createClient({ url: `file:${DB_PATH}` });
await libsql.execute("PRAGMA journal_mode = WAL");
await libsql.execute("PRAGMA foreign_keys = ON");
const db = drizzle(libsql);

console.log(`[crewkat] applying migrations from ${join(APP_DIR, "drizzle")} ...`);
await migrate(db, { migrationsFolder: join(APP_DIR, "drizzle") });
console.log("[crewkat] migrations applied.");

// Repair: migration 0036 (portal link hardening) was skipped on some databases
// because its journal timestamp collided with 0035's (both 1790668800000), and
// Drizzle's libsql migrate() only compares each entry's `when` against the
// single latest applied migration. Ensure its columns and tables exist.
// Idempotent: checks PRAGMA / IF NOT EXISTS first, so it's a no-op when 0036
// already applied (e.g. fresh databases).
console.log("[crewkat] verifying portal link hardening (0036) ...");
{
  const info = await libsql.execute("PRAGMA table_info(`portal_tokens`)");
  const existing = new Set(info.rows.map((r) => r.name));
  const missingColumns = [
    ["expires_at", "ALTER TABLE `portal_tokens` ADD COLUMN `expires_at` integer"],
    ["view_count", "ALTER TABLE `portal_tokens` ADD COLUMN `view_count` integer NOT NULL DEFAULT 0"],
    ["first_viewed_at", "ALTER TABLE `portal_tokens` ADD COLUMN `first_viewed_at` integer"],
    ["last_viewed_at", "ALTER TABLE `portal_tokens` ADD COLUMN `last_viewed_at` integer"],
  ];
  for (const [column, ddl] of missingColumns) {
    if (!existing.has(column)) {
      console.log(`[crewkat] repair: adding missing column portal_tokens.${column}`);
      await libsql.execute(ddl);
    }
  }
  await libsql.execute(`CREATE TABLE IF NOT EXISTS \`portal_link_events\` (
    \`company_id\` integer NOT NULL DEFAULT 1,
    \`id\` integer PRIMARY KEY AUTOINCREMENT,
    \`link_id\` integer NOT NULL REFERENCES \`portal_tokens\`(\`id\`) ON DELETE CASCADE,
    \`event_type\` text NOT NULL,
    \`user_agent\` text NOT NULL DEFAULT '',
    \`occurred_at\` integer NOT NULL
  )`);
  await libsql.execute(
    "CREATE INDEX IF NOT EXISTS `idx_portal_link_events_link` ON `portal_link_events` (`link_id`, `occurred_at` DESC)",
  );
  await libsql.execute(`CREATE TABLE IF NOT EXISTS \`rate_limit_events\` (
    \`id\` integer PRIMARY KEY AUTOINCREMENT,
    \`scope\` text NOT NULL,
    \`key\` text NOT NULL,
    \`occurred_at\` integer NOT NULL
  )`);
  await libsql.execute(
    "CREATE INDEX IF NOT EXISTS `idx_rate_limit_scope_key` ON `rate_limit_events` (`scope`, `key`, `occurred_at`)",
  );
}
console.log("[crewkat] portal link hardening verified.");

// Repair (2026-10-17): migrations 0082 (fill-in fields) and 0083 (portal
// shared files) — same self-heal pattern as the 0036 repair above. If
// either migration was ever skipped on a database (journal `when`
// comparison), every document/job read fails on the missing schema and
// job screens crash for the contractor. Idempotent: PRAGMA /
// IF NOT EXISTS checks first, so this is a no-op when both applied.
console.log("[crewkat] verifying fill fields (0082) + shared files (0083) ...");
{
  const info = await libsql.execute("PRAGMA table_info(`documents`)");
  const existing = new Set(info.rows.map((r) => r.name));
  const missingColumns = [
    ["fill_fields_json", "ALTER TABLE `documents` ADD COLUMN `fill_fields_json` text NOT NULL DEFAULT '[]'"],
    ["fill_values_json", "ALTER TABLE `documents` ADD COLUMN `fill_values_json` text NOT NULL DEFAULT '{}'"],
  ];
  for (const [column, ddl] of missingColumns) {
    if (!existing.has(column)) {
      console.log(`[crewkat] repair: adding missing column documents.${column}`);
      await libsql.execute(ddl);
    }
  }
  await libsql.execute(`CREATE TABLE IF NOT EXISTS \`job_files\` (
    \`id\` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
    \`company_id\` integer NOT NULL DEFAULT 1,
    \`job_id\` integer NOT NULL REFERENCES \`jobs\`(\`id\`) ON DELETE CASCADE,
    \`title\` text NOT NULL DEFAULT '',
    \`filename\` text NOT NULL DEFAULT '',
    \`blob_key\` text NOT NULL,
    \`content_type\` text NOT NULL DEFAULT 'application/pdf',
    \`size_bytes\` integer NOT NULL DEFAULT 0,
    \`shared_with_client\` integer NOT NULL DEFAULT 1,
    \`created_at\` integer NOT NULL
  )`);
}
console.log("[crewkat] fill fields + shared files schema verified.");

// Repair (Track 1c): migration 0088 adds auth_users.deactivated_at (staff
// login deactivation). Same self-heal pattern: if the migration was ever
// skipped, team-role checks in the action layer would fail on the missing
// column for EVERY account. Idempotent PRAGMA check first.
console.log("[crewkat] verifying team roles (0088) ...");
{
  const info = await libsql.execute("PRAGMA table_info(`auth_users`)");
  const existing = new Set(info.rows.map((r) => r.name));
  if (!existing.has("deactivated_at")) {
    console.log("[crewkat] repair: adding missing column auth_users.deactivated_at");
    await libsql.execute("ALTER TABLE `auth_users` ADD COLUMN `deactivated_at` integer");
  }
}
console.log("[crewkat] team roles schema verified.");

// Repair (Tier 2): migration 0089 adds the crew-login columns on
// auth_users (credential_type / pin_hash / pin_salt / access_overrides)
// and the companies table (crew code + tier flag). Same self-heal
// pattern: if the migration was ever skipped, crew sign-in and the
// override checks in the action layer would fail on the missing
// columns for EVERY account. Idempotent PRAGMA / sqlite_master checks
// first; the companies backfill mirrors the migration (every existing
// company starts on the "office" tier so nobody is locked out).
console.log("[crewkat] verifying crew tier2 (0089) ...");
{
  const info = await libsql.execute("PRAGMA table_info(`auth_users`)");
  const existing = new Set(info.rows.map((r) => r.name));
  const additions = [
    ["credential_type", "ALTER TABLE `auth_users` ADD COLUMN `credential_type` text DEFAULT 'email' NOT NULL"],
    ["pin_hash", "ALTER TABLE `auth_users` ADD COLUMN `pin_hash` text"],
    ["pin_salt", "ALTER TABLE `auth_users` ADD COLUMN `pin_salt` text"],
    ["access_overrides", "ALTER TABLE `auth_users` ADD COLUMN `access_overrides` text"],
  ];
  for (const [column, ddl] of additions) {
    if (!existing.has(column)) {
      console.log(`[crewkat] repair: adding missing column auth_users.${column}`);
      await libsql.execute(ddl);
    }
  }
  const tables = await libsql.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='companies'");
  if (tables.rows.length === 0) {
    console.log("[crewkat] repair: creating missing table companies");
    await libsql.execute(`CREATE TABLE \`companies\` (
      \`id\` integer PRIMARY KEY NOT NULL,
      \`crew_code\` text,
      \`tier\` text DEFAULT 'office' NOT NULL,
      \`created_at\` integer NOT NULL,
      \`updated_at\` integer NOT NULL
    )`);
    await libsql.execute("CREATE UNIQUE INDEX `companies_crew_code_unique` ON `companies` (`crew_code`)");
  }
  await libsql.execute("INSERT OR IGNORE INTO `companies` (`id`, `tier`, `created_at`, `updated_at`) SELECT DISTINCT `company_id`, 'office', 0, 0 FROM `auth_users`");
}
console.log("[crewkat] crew tier2 schema verified.");

// Repair (Wave 1): migration 0090 adds jobs.production_stage and the
// follow_ups / job_events / office_automation_settings tables. Same
// self-heal pattern as the repairs above: if the migration was ever
// skipped (journal `when` comparison), the Office Production Board and
// follow-up queue would fail on the missing schema. Idempotent
// PRAGMA / IF NOT EXISTS checks first; the stage backfill mirrors the
// migration (completed jobs -> "complete").
console.log("[crewkat] verifying office wave1 (0090) ...");
{
  const info = await libsql.execute("PRAGMA table_info(`jobs`)");
  const existing = new Set(info.rows.map((r) => r.name));
  if (!existing.has("production_stage")) {
    console.log("[crewkat] repair: adding missing column jobs.production_stage");
    await libsql.execute("ALTER TABLE `jobs` ADD COLUMN `production_stage` text DEFAULT 'scheduled' NOT NULL");
    await libsql.execute("UPDATE `jobs` SET `production_stage` = 'complete' WHERE `completed_at` IS NOT NULL");
  }
  await libsql.execute(`CREATE TABLE IF NOT EXISTS \`follow_ups\` (
    \`company_id\` integer DEFAULT 1 NOT NULL,
    \`id\` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
    \`title\` text DEFAULT '' NOT NULL,
    \`body\` text DEFAULT '' NOT NULL,
    \`due_date\` text DEFAULT '' NOT NULL,
    \`status\` text DEFAULT 'open' NOT NULL,
    \`source\` text DEFAULT 'manual' NOT NULL,
    \`source_key\` text DEFAULT '' NOT NULL,
    \`recipe\` text DEFAULT '' NOT NULL,
    \`assignee_user_id\` integer,
    \`lead_id\` integer REFERENCES \`leads\`(\`id\`) ON DELETE CASCADE,
    \`job_id\` integer REFERENCES \`jobs\`(\`id\`) ON DELETE CASCADE,
    \`client_id\` integer REFERENCES \`clients\`(\`id\`) ON DELETE CASCADE,
    \`invoice_id\` integer REFERENCES \`invoices\`(\`id\`) ON DELETE CASCADE,
    \`created_by_user_id\` integer,
    \`completed_at\` integer,
    \`created_at\` integer NOT NULL,
    \`updated_at\` integer NOT NULL
  )`);
  await libsql.execute("CREATE INDEX IF NOT EXISTS `follow_ups_company_status_idx` ON `follow_ups` (`company_id`, `status`, `due_date`)");
  await libsql.execute("CREATE INDEX IF NOT EXISTS `follow_ups_job_idx` ON `follow_ups` (`job_id`)");
  await libsql.execute("CREATE INDEX IF NOT EXISTS `follow_ups_lead_idx` ON `follow_ups` (`lead_id`)");
  await libsql.execute("CREATE UNIQUE INDEX IF NOT EXISTS `follow_ups_source_key_unique` ON `follow_ups` (`company_id`, `source_key`) WHERE `source_key` <> ''");
  await libsql.execute(`CREATE TABLE IF NOT EXISTS \`job_events\` (
    \`company_id\` integer DEFAULT 1 NOT NULL,
    \`id\` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
    \`job_id\` integer NOT NULL REFERENCES \`jobs\`(\`id\`) ON DELETE CASCADE,
    \`kind\` text DEFAULT 'stage' NOT NULL,
    \`title\` text DEFAULT '' NOT NULL,
    \`body\` text DEFAULT '' NOT NULL,
    \`created_by_user_id\` integer,
    \`created_at\` integer NOT NULL
  )`);
  await libsql.execute("CREATE INDEX IF NOT EXISTS `job_events_job_idx` ON `job_events` (`job_id`, `created_at`)");
  await libsql.execute(`CREATE TABLE IF NOT EXISTS \`office_automation_settings\` (
    \`company_id\` integer PRIMARY KEY NOT NULL,
    \`recipes_json\` text DEFAULT '{}' NOT NULL,
    \`updated_at\` integer NOT NULL
  )`);
}
console.log("[crewkat] office wave1 schema verified.");

// Repair (Office admin console): the founder account — the first account
// ever created, and the only one that can hold subscription_status =
// 'founder' (see signUp in actions.ts) — must always carry the platform
// admin flag. Without it the owner is locked out of the platform admin
// suite (phone Settings panel and the Office Admin console) with no
// in-product way back in. Idempotent: only touches founder rows that are
// not already flagged, so this is a no-op once applied.
console.log("[crewkat] verifying founder platform admin ...");
{
  const granted = await libsql.execute(
    "UPDATE `auth_users` SET `is_platform_admin` = 1 WHERE `subscription_status` = 'founder' AND COALESCE(`is_platform_admin`, 0) = 0",
  );
  if (granted.rowsAffected > 0) {
    console.log(`[crewkat] repair: granted platform admin to ${granted.rowsAffected} founder account(s)`);
  }
}
console.log("[crewkat] founder platform admin verified.");

// ---------------------------------------------------------------------------
// Runtime context
// ---------------------------------------------------------------------------

function executePrivileged(contract, args) {
  const entry = privilegedHandlers.entries.find(
    (candidate) => candidate.contract?.name === contract?.name,
  );
  if (!entry) throw new Error(`Unknown privileged contract: ${contract?.name}`);
  const validatedArgs = entry.contract.request.parse(args);
  return Promise.resolve(entry.handler(validatedArgs)).then((result) =>
    entry.contract.response.parse(result),
  );
}

// ---------------------------------------------------------------------------
// Standalone weather via Open-Meteo (free, no API key). The Hatch runtime
// provides ctx.tool.weather in the private web artifact; the standalone
// harness implements it here so appointment weather badges load in
// production instead of always showing "Forecast unavailable".
// ---------------------------------------------------------------------------
const WEATHER_TIMEOUT_MS = 8000;
// Fallback when a location can't be geocoded: Danny's service area.
const DEFAULT_GEO = { latitude: 28.1731, longitude: -82.6719, name: "Trinity, FL" };

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WEATHER_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { "User-Agent": "Crewkat/1.0" } });
    if (!res.ok) throw new Error(`weather request failed: ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function geocodeLocation(query) {
  const clean = String(query ?? "").trim();
  const attempts = [];
  if (clean) attempts.push(clean);
  // Fallback: trailing "City, ST" portion of a street address.
  const parts = clean.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length >= 2) attempts.push(parts.slice(-2).join(", "));
  for (const q of attempts) {
    try {
      const data = await fetchJson(
        `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=1&language=en&format=json`
      );
      const hit = data?.results?.[0];
      if (hit && typeof hit.latitude === "number" && typeof hit.longitude === "number") {
        return {
          latitude: hit.latitude,
          longitude: hit.longitude,
          name: [hit.name, hit.admin1, hit.country_code].filter(Boolean).join(", "),
        };
      }
    } catch { /* try the next attempt */ }
  }
  return DEFAULT_GEO;
}

const WMO_SUMMARY = {
  0: "Clear sky", 1: "Mainly clear", 2: "Partly cloudy", 3: "Overcast",
  45: "Fog", 48: "Icy fog", 51: "Light drizzle", 53: "Drizzle", 55: "Heavy drizzle",
  56: "Freezing drizzle", 57: "Freezing drizzle", 61: "Light rain", 63: "Rain",
  65: "Heavy rain", 66: "Freezing rain", 67: "Freezing rain", 71: "Light snow",
  73: "Snow", 75: "Heavy snow", 77: "Snow grains", 80: "Light showers",
  81: "Showers", 82: "Heavy showers", 85: "Snow showers", 86: "Snow showers",
  95: "Thunderstorm", 96: "Storm with hail", 99: "Storm with hail",
};

// Shape matches what the getWeatherOutlook action reads:
// content.forecast_days[].{date,precipitation_chance,summary,high,low},
// content.summary, content.location, content.conditions.unit,
// content.sources[0].title
async function lookupWeather(query, opts = {}) {
  const isoDate = (v) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
  const since = isoDate(opts.since) ?? new Date().toISOString().slice(0, 10);
  const until = isoDate(opts.until) ?? since;
  // Callers pass "<location> weather forecast for <date>"; strip the suffix.
  const location = String(query ?? "").replace(/\s+weather forecast for\s+\d{4}-\d{2}-\d{2}\s*$/i, "").trim();
  const geo = await geocodeLocation(location);
  const data = await fetchJson(
    `https://api.open-meteo.com/v1/forecast?latitude=${geo.latitude}&longitude=${geo.longitude}` +
    `&daily=weathercode,temperature_2m_max,temperature_2m_min,precipitation_probability_max` +
    `&temperature_unit=fahrenheit&timezone=auto&start_date=${since}&end_date=${until}`
  );
  const daily = data?.daily ?? {};
  const times = Array.isArray(daily.time) ? daily.time : [];
  const num = (arr, i) => (typeof arr?.[i] === "number" ? Math.round(arr[i]) : null);
  const forecast_days = times.map((date, i) => ({
    date,
    precipitation_chance: typeof daily.precipitation_probability_max?.[i] === "number" ? daily.precipitation_probability_max[i] : null,
    summary: WMO_SUMMARY[daily.weathercode?.[i]] ?? "—",
    high: num(daily.temperature_2m_max, i),
    low: num(daily.temperature_2m_min, i),
  }));
  const first = forecast_days[0];
  return {
    content: {
      forecast_days,
      summary: first ? `${first.summary}, high ${first.high ?? "—"}°F` : "",
      location: geo.name,
      conditions: { unit: "°F" },
      sources: [{ title: "Open-Meteo" }],
    },
  };
}

function makeCtx(reqMeta) {
  return {
    slug: "tradesign",
    invocationId: randomUUID(),
    spaceDir: DATA_DIR,
    db: () => db,
    blobs,
    executePrivileged,
    // Secure persistent login metadata (attached by the /actions handler):
    // refreshToken = raw refresh token from the HttpOnly cookie, if present.
    refreshToken: reqMeta?.refreshToken,
    // F-10: raw TOTP pending proof from the crewkat_tp cookie (Google
    // redirect flow), consumed by verifyTotpLogin.
    totpPendingToken: reqMeta?.totpPendingToken,
    userAgent: reqMeta?.userAgent,
    ipHash: reqMeta?.ipHash,
    isProdCookie: reqMeta?.isProdCookie,
    // Portal rate limiting: best-effort client IP (x-forwarded-for first entry).
    clientIp: reqMeta?.clientIp,
    agent: {
      run: async () => {
        throw new Error("Agent runtime is unavailable in standalone mode.");
      },
    },
    inference: {
      complete: async () => {
        throw new Error("Inference is unavailable in standalone mode.");
      },
    },
    tool: {
      // Standalone weather via Open-Meteo (free, no API key needed).
      weather: (query, opts) => lookupWeather(query, opts),
    },
    emit: () => {},
    invalidateQueries: () => {},
  };
}

// F-32: patterns that mark an error message as internal plumbing rather
// than a message a handler deliberately wrote for the caller.
const INTERNAL_ERROR_PATTERN = /sqlite|drizzle|libsql|no such table|no such column|constraint failed|FOREIGN KEY|UNIQUE constraint|Cannot read properties|is not a function|is not defined|Unexpected token|Failed to parse|at\s+\S+\s+\(|node_modules/i;
function publicHandlerError(actionName, handlerError) {
  const message = handlerError?.message || "Action failed.";
  if (message.length <= 300 && !INTERNAL_ERROR_PATTERN.test(message)) return message;
  console.error(`[crewkat] action ${actionName} failed with an internal error:`, handlerError);
  return "Something went wrong on our end. Please try again.";
}

// Line-item title cap (quoteItemSchema `name`, max 160 — shared by quotes,
// invoices, and templates): when request validation fails because a line
// item's name is too long, the generic "Invalid request" left users staring
// at "Something went wrong" with no idea what to fix (EST0031, Dec 2026).
// Return a machine-readable sentinel instead —
// LINE_ITEM_NAME_TOO_LONG:<line number>:<actual length>:<max> — which the
// clients map to a specific, friendly message. This is the fallback for any
// client whose own pre-save guard is bypassed or stale; every other
// validation failure keeps the generic path.
function lineItemNameTooLongSentinel(args, issues) {
  for (const issue of issues ?? []) {
    if (issue?.code !== "too_big" || issue.maximum !== 160) continue;
    const path = Array.isArray(issue.path) ? issue.path : [];
    const liIdx = path.indexOf("lineItems");
    if (liIdx < 0 || path[path.length - 1] !== "name") continue;
    const itemIdx = path[liIdx + 1];
    if (typeof itemIdx !== "number") continue;
    let node = args;
    for (const key of path.slice(0, liIdx + 1)) node = node?.[key];
    const name = Array.isArray(node) ? node[itemIdx]?.name : undefined;
    const len = typeof name === "string" ? name.trim().length : 0;
    return `LINE_ITEM_NAME_TOO_LONG:${itemIdx + 1}:${len}:160`;
  }
  return null;
}

async function dispatchAction(name, args, reqMeta) {
  const action = Actions[name];
  if (!action) {
    const error = new Error(`Unknown action: ${name}`);
    error.status = 400;
    throw error;
  }
  const parsedArgs = action.request.safeParse(args ?? {});
  if (!parsedArgs.success) {
    const nameSentinel = lineItemNameTooLongSentinel(args ?? {}, parsedArgs.error.issues);
    if (nameSentinel) return { status: 200, body: { error: nameSentinel } };
    const error = new Error("Invalid request for this action.");
    error.status = 400;
    throw error;
  }
  let result;
  try {
    result = await action.handler(makeCtx(reqMeta), parsedArgs.data);
  } catch (handlerError) {
    // The client surfaces body.error for action failures; keep HTTP 200 so
    // the transport treats it as a completed action call.
    // F-32 (security audit 2026-12-19): deliberate, user-facing handler
    // messages pass through, but internal error text (SQL/driver errors,
    // runtime TypeErrors, anything stack-shaped or oversized) stays
    // server-side — the client gets a generic message instead.
    return { status: 200, body: { error: publicHandlerError(name, handlerError) } };
  }
  const parsedResult = action.response.safeParse(result);
  if (!parsedResult.success) {
    console.error(`[crewkat] action ${name} returned an invalid response:`, parsedResult.error.message);
    return { status: 200, body: { error: "The server returned an unexpected result." } };
  }
  return { status: 200, body: { data: parsedResult.data } };
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (name && !(name in out)) out[name] = value;
  }
  return out;
}

// F-36 (security audit 2026-12-19): X-Forwarded-For is honored ONLY when
// the socket peer is a known proxy — a loopback / private / link-local /
// ULA address (a local reverse proxy, or Render's internal proxy hop) or
// an address listed in TRUSTED_PROXY_IPS (comma-separated). If this
// process is ever directly reachable, the peer is the attacker's own
// public address, the header is ignored, and per-IP rate limits key on
// the real socket address instead of a spoofable header value.
// DEPLOYMENT ASSUMPTION (asserted): production runs behind Render's
// proxy (render.yaml), whose hop presents a private address; if the
// platform ever changes that, set TRUSTED_PROXY_IPS to the proxy's
// egress addresses or every client will share one rate-limit bucket.
function isProxyRangeIp(rawIp) {
  const ip = String(rawIp ?? "").replace(/^::ffff:/, "").toLowerCase();
  if (!ip) return false;
  if (ip === "::1" || ip.startsWith("127.") || ip === "0.0.0.0") return true;
  if (ip.startsWith("10.") || ip.startsWith("192.168.") || ip.startsWith("169.254.")) return true;
  const v172 = /^172\.(\d{1,3})\./.exec(ip);
  if (v172 && Number(v172[1]) >= 16 && Number(v172[1]) <= 31) return true;
  if (ip.startsWith("fe80:") || /^f[cd][0-9a-f]{2}:/.test(ip)) return true; // link-local + unique-local IPv6
  return false;
}
function trustedProxyPeer(req) {
  const peer = (req.socket?.remoteAddress ?? "").replace(/^::ffff:/, "");
  const listed = (process.env.TRUSTED_PROXY_IPS || "").split(",").map((value) => value.trim()).filter(Boolean);
  if (listed.includes(peer)) return true;
  return isProxyRangeIp(peer);
}

function clientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  // Behind Render's proxy the LAST entry is the one the proxy appended
  // (the real client IP); earlier entries are client-supplied and
  // spoofable — taking the first defeated every per-IP rate limit
  // (2026-12-19 audit). F-36: only trust the header from a proxy peer.
  if (typeof forwarded === "string" && forwarded.length && trustedProxyPeer(req)) {
    const parts = forwarded.split(",").map((part) => part.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return req.socket?.remoteAddress ?? "";
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Buffer.from(digest).toString("hex");
}

// CSRF guard for POST /actions: browser requests must be same-origin. Clients
// without Origin/Referer (curl, tests, native apps) pass through.
function sameOriginRequest(req) {
  const host = req.headers.host;
  if (!host) return false;
  const hostLower = host.toLowerCase();
  const origin = req.headers.origin;
  const referer = req.headers.referer;
  if (!origin && !referer) return true;
  const matchesHost = (value) => {
    try {
      return new URL(value).host.toLowerCase() === hostLower;
    } catch {
      return false;
    }
  };
  if (origin) return matchesHost(origin);
  return matchesHost(referer);
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
};

function mimeFor(filePath) {
  const dot = filePath.lastIndexOf(".");
  const ext = dot >= 0 ? filePath.slice(dot).toLowerCase() : "";
  return MIME_TYPES[ext] || "application/octet-stream";
}

function jsonResponse(res, status, body, setCookies) {
  const payload = JSON.stringify(body);
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "x-content-type-options": "nosniff",
  };
  if (setCookies && setCookies.length) headers["set-cookie"] = setCookies;
  res.writeHead(status, headers);
  res.end(payload);
}

// Bounded body reads — F-06 (security audit 2026-12-19): the old single
// 210 MB cap applied PRE-AUTH to every route, so an anonymous attacker
// could stream several ~210 MB bodies and OOM the 512 MB instance.
// Per-route caps now, enforced while streaming (count-and-abort):
//   webhooks (Stripe): 5 MB — events are small; the zod payload cap
//     inside the action is 1 MB, this is headroom, not a target.
//   /actions general: 100 MB — the largest legitimate non-restore
//     payload is an 80 MB-base64 slideshow video plus envelope.
//   restoreBackup: 210 MB (200M base64 chars in the action schema) —
//     ONLY after the request is verified as a platform-admin session
//     (see readActionsBody); everyone else gets the general cap.
//   small form posts (Google callback, lead form): 1 MB.
const WEBHOOK_BODY_CAP = 5_000_000;
const ACTIONS_BODY_CAP = 100_000_000;
const RESTORE_BODY_CAP = 210_000_000;
const FORM_BODY_CAP = 1_000_000;
async function readBody(req, { raw = false, cap = FORM_BODY_CAP } = {}) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > cap) {
      const error = new Error("Request body too large.");
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  const buffer = Buffer.concat(chunks);
  return raw ? buffer.toString("utf8") : buffer;
}

// Platform-admin check that runs BEFORE the body is read, using the
// HttpOnly refresh cookie (the session proof itself travels inside the
// body, after the 200 MB dataBase64 field, so it cannot be sniffed from
// the prefix). Mirrors requireSession's rules for refresh rows.
async function requestHasPlatformAdminSession(req) {
  try {
    const cookies = parseCookies(req.headers.cookie);
    const refreshToken = cookies["__Host-crewkat_rt"] || cookies["crewkat_rt"];
    if (!refreshToken) return false;
    const tokenHash = await sha256Hex(refreshToken);
    const rows = await libsql.execute({
      sql: `SELECT u.is_platform_admin AS is_admin FROM auth_sessions s JOIN auth_users u ON u.id = s.user_id
            WHERE s.token_hash = ? AND s.token_type = 'refresh' AND s.revoked_at IS NULL AND s.expires_at > ? LIMIT 1`,
      args: [tokenHash, Date.now()],
    });
    return Number(rows.rows[0]?.is_admin ?? 0) === 1;
  } catch {
    return false;
  }
}

// /actions body reader: streams with the general cap, sniffing the
// action name from the JSON prefix ({"action": "...", ...} — the client
// always serializes action first). Only a restoreBackup call backed by
// a platform-admin refresh cookie earns the 210 MB allowance; the
// restoreBackup handler ALSO enforces requirePlatformAdmin on the
// session proof inside the body, so this gate only sizes the buffer.
async function readActionsBody(req) {
  const chunks = [];
  let total = 0;
  let cap = ACTIONS_BODY_CAP;
  let capDecided = false;
  let prefix = Buffer.alloc(0);
  for await (const chunk of req) {
    total += chunk.length;
    if (!capDecided) {
      prefix = Buffer.concat([prefix, chunk]).subarray(0, 8192);
      const match = /"action"\s*:\s*"([A-Za-z0-9_]+)"/.exec(prefix.toString("latin1"));
      if (match || prefix.length >= 8192) {
        capDecided = true;
        if (match && match[1] === "restoreBackup" && (await requestHasPlatformAdminSession(req))) {
          cap = RESTORE_BODY_CAP;
        }
      }
    }
    if (total > cap) {
      const error = new Error("Request body too large.");
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const CLIENT_DIST = join(APP_DIR, "client/dist");

const OFFICE_DIST = join(APP_DIR, "office/dist");

const MARKETING_DIST = join(CLIENT_DIST, "marketing");

async function sendFile(res, filePath, cacheControl, status = 200) {
  const bytes = await readFile(filePath);
  const headers = {
    "content-type": mimeFor(filePath),
    "content-length": bytes.length,
    "x-content-type-options": "nosniff",
  };
  if (cacheControl) headers["cache-control"] = cacheControl;
  res.writeHead(status, headers);
  res.end(bytes);
}

function safeJoin(root, relative) {
  const filePath = resolve(root, `.${relative}`);
  if (filePath !== root && !filePath.startsWith(root + sep)) return null;
  return filePath;
}

async function serveStatic(res, urlPath) {
  // Marketing site at / ; the app lives at /app.
  if (urlPath === "/" || urlPath === "") {
    return sendFile(res, join(MARKETING_DIST, "index.html"));
  }
  if (urlPath === "/privacy" || urlPath === "/privacy/") {
    return sendFile(res, join(MARKETING_DIST, "privacy.html"));
  }
  if (urlPath === "/terms" || urlPath === "/terms/") {
    return sendFile(res, join(MARKETING_DIST, "terms.html"));
  }
  if (urlPath === "/paperwork" || urlPath === "/paperwork/") {
    return sendFile(res, join(MARKETING_DIST, "paperwork.html"));
  }
  if (urlPath === "/paperwork/sample-estimate" || urlPath === "/paperwork/sample-estimate/") {
    return sendFile(res, join(MARKETING_DIST, "sample-estimate.html"));
  }
  // Office marketing page (2026-11-01): the file is office.html, but the
  // public URL is /office-tour — /office itself is the live desktop CRM
  // app (OFFICE_DIST below; Stripe Connect onboarding also returns there),
  // so the showcase page must never shadow it.
  if (urlPath === "/office-tour" || urlPath === "/office-tour/") {
    return sendFile(res, join(MARKETING_DIST, "office.html"));
  }
  // Trade-solution pages (2026-11-01, Item 4): /for/<trade> serves
  // marketing/for/<trade>.html. A separate pattern on purpose — the
  // phase-1 alternation below stays exactly as pinned, and "office" must
  // never join a slug pattern here either (there is no /for/office).
  const tradePage = /^\/for\/(roofing|plumbing|electrical|hvac|painting|concrete|handyman|remodeling|landscaping|flooring|general-contracting)\/?$/.exec(urlPath);
  if (tradePage) {
    return sendFile(res, join(MARKETING_DIST, "for", `${tradePage[1]}.html`));
  }
  // Trade pages batch 3 (2026-12-22): tile, drywall, excavation. A
  // separate pattern on purpose — the batch-1 alternation above stays
  // exactly as pinned by the marketing suites.
  const tradePage3 = /^\/for\/(tile|drywall|excavation)\/?$/.exec(urlPath);
  if (tradePage3) {
    return sendFile(res, join(MARKETING_DIST, "for", `${tradePage3[1]}.html`));
  }
  // Free-tool pages (2026-12-20, SEO Phase A + D): static calculators and
  // document tools in the marketing dir. Separate patterns on purpose —
  // the phase-1 alternation below stays exactly as pinned. NOTE: /tools
  // and /tools/<slug> are the app bundle's public calculators (below) and
  // are NOT these pages.
  const toolPage = /^\/(hourly-rate-calculator|markup-vs-margin-calculator|invoice-generator|concrete-calculator|paint-calculator|flooring-calculator|job-pricing-calculator|labor-burden-calculator|estimate-generator|roofing-calculator|mulch-calculator|paver-calculator|square-footage-calculator|florida-lien-deadline-calculator)\/?$/.exec(urlPath);
  if (toolPage) {
    return sendFile(res, join(MARKETING_DIST, `${toolPage[1]}.html`));
  }
  // Free-tool pages batch 3 (2026-12-22): gravel + drywall calculators.
  // Separate pattern, same reason as the trade batch above.
  const toolPage3 = /^\/(gravel-calculator|drywall-calculator)\/?$/.exec(urlPath);
  if (toolPage3) {
    return sendFile(res, join(MARKETING_DIST, `${toolPage3[1]}.html`));
  }
  // Comparison pages (2026-12-20, SEO Phase B + D): /compare/<slug> and
  // the /<competitor>-alternative pages, all static marketing files.
  const comparePage = /^\/compare\/(joist|housecall-pro|jobber)\/?$/.exec(urlPath);
  if (comparePage) {
    return sendFile(res, join(MARKETING_DIST, "compare", `${comparePage[1]}.html`));
  }
  // Comparison batch 3 (2026-12-22): FieldPulse. Separate pattern, same
  // reason as above.
  const comparePage3 = /^\/compare\/(fieldpulse)\/?$/.exec(urlPath);
  if (comparePage3) {
    return sendFile(res, join(MARKETING_DIST, "compare", `${comparePage3[1]}.html`));
  }
  const altPage = /^\/(joist-alternative|housecall-pro-alternative)\/?$/.exec(urlPath);
  if (altPage) {
    return sendFile(res, join(MARKETING_DIST, `${altPage[1]}.html`));
  }
  // Template library (2026-12-20, SEO Phase D): /templates/<slug> serves
  // marketing/templates/<slug>.html — fill-and-print document templates.
  const templatePage = /^\/templates\/(invoice-template|estimate-template|change-order-template|work-order-template)\/?$/.exec(urlPath);
  if (templatePage) {
    return sendFile(res, join(MARKETING_DIST, "templates", `${templatePage[1]}.html`));
  }
  // Template library batch 3 (2026-12-22): punch list + subcontractor
  // agreement. Separate pattern, same reason as above.
  const templatePage3 = /^\/templates\/(punch-list-template|subcontractor-agreement-template)\/?$/.exec(urlPath);
  if (templatePage3) {
    return sendFile(res, join(MARKETING_DIST, "templates", `${templatePage3[1]}.html`));
  }
  // Free-tools hub (2026-12-20, SEO Phase E): one index of every public
  // calculator, generator, and template. /tools itself stays the app's.
  if (urlPath === "/free-tools" || urlPath === "/free-tools/") {
    return sendFile(res, join(MARKETING_DIST, "free-tools.html"));
  }
  // Phase 1 marketing feature pages (2026-10-18): one static HTML file per
  // feature in the marketing dir, Invoice Fly-style. Explicit routes are
  // required — unknown paths get the real 404 below, never a homepage
  // soft-duplicate for crawlers.
  const marketingPage = /^\/(pricing|invoicing|estimates|contracts|jobs|clients|marketplace)\/?$/.exec(urlPath);
  if (marketingPage) {
    return sendFile(res, join(MARKETING_DIST, `${marketingPage[1]}.html`));
  }
  // Crawler + browser well-known files live at the root.
  if (urlPath === "/robots.txt" || urlPath === "/sitemap.xml" || urlPath === "/llms.txt" || urlPath === "/favicon.ico") {
    const name = urlPath === "/favicon.ico" ? "favicon.png" : urlPath.slice(1);
    return sendFile(res, join(MARKETING_DIST, name));
  }
  // Digital Asset Links for the Play Store TWA (Trusted Web Activity).
  // Must be served with Content-Type: application/json.
  if (urlPath === "/.well-known/assetlinks.json") {
    const bytes = await readFile(join(MARKETING_DIST, ".well-known", "assetlinks.json"));
    res.writeHead(200, {
      "content-type": "application/json",
      "content-length": bytes.length,
      "cache-control": "public, max-age=3600",
    });
    res.end(bytes);
    return;
  }
  // Public calculator funnel pages (/tools, /tools/<slug>): shareable no-login
  // pages rendered by the app bundle's public tools screen.
  if (urlPath === "/tools" || urlPath === "/tools/" || urlPath.startsWith("/tools/")) {
    return sendFile(res, join(CLIENT_DIST, "index.html"), "no-store");
  }
  if (urlPath === "/app" || urlPath.startsWith("/app/")) {
    const relative = urlPath === "/app" ? "/index.html" : urlPath.slice(4) || "/index.html";
    // Known PWA files that must 404 instead of falling through to the SPA shell.
    const KNOWN_PWA_STATIC = new Set(["/manifest.webmanifest", "/sw.js", "/icon-180.png", "/icon-192.png", "/icon-512.png"]);
    const filePath = safeJoin(CLIENT_DIST, relative);
    if (!filePath) {
      res.writeHead(403);
      res.end();
      return;
    }
    let fileStat;
    try {
      fileStat = await stat(filePath);
    } catch {
      fileStat = null;
    }
    if (!fileStat || !fileStat.isFile()) {
      // SPA fallback: client-side routes resolve to the app index. A missing
      // file under /app/assets/ is a genuine 404 so broken asset URLs fail loudly.
      // Chunk D: same for the known PWA files — a missing manifest, service
      // worker, or icon must never serve HTML by accident.
      if (relative.startsWith("/assets/") || relative.startsWith("/ocr/") || KNOWN_PWA_STATIC.has(relative)) {
        res.writeHead(404, { "x-content-type-options": "nosniff" });
        res.end();
        return;
      }
      return sendFile(res, join(CLIENT_DIST, "index.html"), "no-store");
    }
    // b07: the app shell HTML and service worker must never be HTTP-cached —
    // otherwise a deploy can sit invisible behind a stale shell/SW for hours.
    // Hashed /assets/* files are content-addressed, so they cache for a year.
    const noStore = relative === "/index.html" || relative === "/sw.js"
      ? "no-store"
      : relative.startsWith("/assets/")
        ? "public, max-age=31536000, immutable"
        : undefined;
    return sendFile(res, filePath, noStore);
  }
  // Crewkat Office (desktop CRM): SPA bundle at /office/*, same semantics
  // as /app/* — SPA fallback to the office index for client-side routes,
  // real 404 for missing files under /office/assets/.
  if (urlPath === "/office" || urlPath.startsWith("/office/")) {
    const relative = urlPath === "/office" ? "/index.html" : urlPath.slice(7) || "/index.html";
    const filePath = safeJoin(OFFICE_DIST, relative);
    if (!filePath) {
      res.writeHead(403);
      res.end();
      return;
    }
    let fileStat;
    try {
      fileStat = await stat(filePath);
    } catch {
      fileStat = null;
    }
    if (!fileStat || !fileStat.isFile()) {
      if (relative.startsWith("/assets/")) {
        res.writeHead(404, { "x-content-type-options": "nosniff" });
        res.end();
        return;
      }
      return sendFile(res, join(OFFICE_DIST, "index.html"), "no-store");
    }
    const noStore = relative === "/index.html"
      ? "no-store"
      : relative.startsWith("/assets/")
        ? "public, max-age=31536000, immutable"
        : undefined;
    return sendFile(res, filePath, noStore);
  }
  if (urlPath.startsWith("/marketing/")) {
    const filePath = safeJoin(MARKETING_DIST, urlPath.slice(10) || "/index.html");
    if (!filePath) {
      res.writeHead(403);
      res.end();
      return;
    }
    let fileStat;
    try {
      fileStat = await stat(filePath);
    } catch {
      fileStat = null;
    }
    if (fileStat && fileStat.isFile()) {
      // Cache policy for marketing assets (2026-12-22): images rarely change
      // (7 days), styles/scripts ship with deploys (1 hour so a fix is never
      // stuck behind a stale cache for long). HTML is not served from here.
      const ext = (filePath.match(/\.([a-z0-9]+)$/i)?.[1] ?? "").toLowerCase();
      const assetCache = ["jpg", "jpeg", "png", "webp", "gif", "svg", "ico"].includes(ext)
        ? "public, max-age=604800"
        : ["css", "js"].includes(ext)
          ? "public, max-age=3600"
          : undefined;
      return sendFile(res, filePath, assetCache);
    }
    res.writeHead(404, { "x-content-type-options": "nosniff" });
    res.end();
    return;
  }
  // Unknown paths: a real 404 (Batch 4, 2026-11-06). Every legitimate
  // surface is matched above or earlier in the request handler — the SPA
  // shells (/app/*, /office/*, /tools/*), the token routes (/d/, /p/,
  // /lead/, /u/, /doc/<token>/pdf), /blobs/*, and the API/webhook POSTs —
  // so anything reaching this line is a path that does not exist.
  return sendFile(res, join(MARKETING_DIST, "404.html"), undefined, 404);
}

function blobKeyFromPath(urlPath) {
  const encodedKey = urlPath.slice("/blobs/".length);
  return encodedKey
    .split("/")
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join("/");
}

async function serveBlob(res, urlPath, searchParams) {
  const encodedKey = urlPath.slice("/blobs/".length);
  if (!encodedKey) {
    res.writeHead(400);
    res.end();
    return;
  }
  const key = blobKeyFromPath(urlPath);
  if (!isPublicBlobKey(key) && !verifyBlobSignature(key, searchParams?.get("exp"), searchParams?.get("sig"))) {
    res.writeHead(403, { "x-content-type-options": "nosniff" });
    res.end();
    return;
  }
  let filePath;
  try {
    filePath = safeBlobPath(encodedKey);
  } catch {
    res.writeHead(400);
    res.end();
    return;
  }
  let bytes;
  try {
    bytes = await readFile(filePath);
  } catch {
    res.writeHead(404, { "x-content-type-options": "nosniff" });
    res.end();
    return;
  }
  let storedType = mimeFor(filePath);
  try {
    const meta = JSON.parse(await readFile(metaPathFor(filePath), "utf8"));
    if (meta?.contentType) storedType = meta.contentType;
  } catch {
    // fall back to extension-based type
  }
  res.writeHead(200, blobResponseHeaders(key, safeBlobContentType(storedType), bytes.length));
  res.end(bytes);
}

// ---------------------------------------------------------------------------
// Build 0.6 (item 11): unfurl branding for shared document links (/d/:code).
// Link unfurlers (Messages, WhatsApp, …) fetch the URL without running JS,
// so og:/twitter: tags must be present in the served HTML. Real browsers
// follow the inline script to the client document page instantly.
// ---------------------------------------------------------------------------

function escapeHtmlAttr(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

// Brand + document info for the unfurl tags. Deliberately excludes the
// client name and amounts — the link itself is the credential, but the
// preview shouldn't leak PII into chat threads.
async function documentLinkMeta(linkRow) {
  const kind = linkRow.document_kind;
  const docId = Number(linkRow.document_id);
  let docLabel = "Document";
  let docNumber = "";
  try {
    if (kind === "invoice") {
      const r = await libsql.execute({
        sql: `SELECT invoice_number FROM invoices WHERE id = ? LIMIT 1`,
        args: [docId],
      });
      docLabel = "Invoice";
      docNumber = r.rows[0]?.invoice_number || `INV-${String(docId).padStart(4, "0")}`;
    } else if (kind === "quote") {
      docLabel = "Estimate";
      docNumber = `EST${String(docId).padStart(4, "0")}`;
    } else if (kind === "contract") {
      docLabel = "Contract";
    } else if (kind === "change_order") {
      docLabel = "Change order";
    } else if (kind === "work_summary") {
      docLabel = "Work summary";
    }
  } catch {
    // keep the generic label
  }
  let company = "";
  try {
    const r = await libsql.execute({
      sql: `SELECT company_name FROM settings WHERE company_id = ? LIMIT 1`,
      args: [Number(linkRow.company_id) || 0],
    });
    company = String(r.rows[0]?.company_name ?? "").trim();
  } catch {
    // keep generic
  }
  const title = docNumber
    ? `${docLabel} ${docNumber}${company ? ` — ${company}` : ""}`
    : company
      ? `${docLabel} — ${company}`
      : `${docLabel} · Crewkat`;
  const description = `View your ${docLabel.toLowerCase()}${docNumber ? ` ${docNumber}` : ""}${company ? ` from ${company}` : ""} — sent with Crewkat.`;
  return { title, description };
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

// F-08 (security audit 2026-12-19): the /d/ and /p/ unfurl routes answer
// valid codes with an OG page and invalid ones with a fall-through — an
// enumeration oracle. The action layer rate-limits token resolution
// (checkDocLinkRateLimit / requirePortalAccess); this in-memory limiter
// additionally caps the raw route hits per IP so scripted probing of
// the routes themselves is blunted before any DB work happens.
const UNFURL_RATE_LIMIT_PER_MIN = 60;
const unfurlHitsByIp = new Map();
function unfurlRateLimited(req) {
  const ip = clientIp(req) || "unknown";
  const now = Date.now();
  const hits = (unfurlHitsByIp.get(ip) || []).filter((t) => now - t < 60_000);
  hits.push(now);
  unfurlHitsByIp.set(ip, hits);
  if (unfurlHitsByIp.size > 10_000) {
    for (const [key, value] of unfurlHitsByIp) {
      if (!value.length || now - value[value.length - 1] >= 60_000) unfurlHitsByIp.delete(key);
    }
  }
  return hits.length > UNFURL_RATE_LIMIT_PER_MIN;
}

// F-33 (security audit 2026-12-19): unfurl redirect targets are built
// from the configured public URL ONLY — never from the request's Host /
// X-Forwarded-* headers, which a caller controls. When CREWKAT_PUBLIC_URL
// is unset, fall back to the constant production host.
const FALLBACK_PUBLIC_BASE = "https://www.crewkat.com";
function publicBase() {
  return PUBLIC_URL || FALLBACK_PUBLIC_BASE;
}

const server = createServer(async (req, res) => {
  // Build 0.6: baseline security headers on every response.
  res.setHeader("strict-transport-security", "max-age=31536000; includeSubDomains");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("x-frame-options", "SAMEORIGIN");
  res.setHeader("referrer-policy", "strict-origin-when-cross-origin");
  // F-28 (security audit 2026-12-19): Content-Security-Policy. Shipped
  // Report-Only on 2026-12-19; promoted to ENFORCING on 2026-12-20 after
  // a feature-by-feature audit of every external origin the client app,
  // Office, and marketing pages actually load. Deviations from the
  // original report-only text, each tied to a live feature:
  //   script-src += 'wasm-unsafe-eval' — receipt OCR (tesseract.js WASM
  //     core, self-hosted under /app/ocr/) and pdf.js WASM decoders need
  //     WebAssembly compilation; this permits WASM only, never JS eval.
  //   script-src += https://accounts.google.com/gsi/client and
  //   style-src += https://accounts.google.com/gsi/style — the Google
  //     Identity Services client + button stylesheet (Google sign-in),
  //     the exact URLs Google documents for GIS.
  //   frame-src (new) — without it, default-src 'self' would govern
  //     frames: 'self' for same-origin frames + the Office srcDoc email
  //     preview; blob: for the Office PDF-preview iframe (object URLs);
  //     https://accounts.google.com/gsi/ for the GIS button iframe;
  //     https://maps.google.com + https://www.google.com for the
  //     marketplace Google Maps embed (endpoint may redirect).
  //   form-action += https://accounts.google.com — GIS redirect mode
  //     submits its sign-in form to Google.
  // Stripe needs NO allowance: there is no Stripe.js and no Elements
  // iframe — checkout is Stripe's hosted page via top-level navigation,
  // which CSP does not govern, and Stripe API calls are server-side.
  // Blob responses keep their own stricter CSP (default-src 'none';
  // sandbox — see blobResponseHeaders); writeHead overrides this one.
  res.setHeader("content-security-policy", "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://accounts.google.com/gsi/client; style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style; img-src 'self' data: blob: https:; media-src 'self' data: blob:; connect-src 'self' https:; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self' https://accounts.google.com; frame-src 'self' blob: https://accounts.google.com/gsi/ https://maps.google.com https://www.google.com; frame-ancestors 'self'");
  // Permissions-Policy (2026-12-20): keep self-access for the features
  // the product demonstrably uses — camera (photo capture), microphone
  // (voice notes via getUserMedia/MediaRecorder), geolocation (field
  // location reads), payment (Play Digital Goods via PaymentRequest),
  // clipboard-write (copy-link/share buttons) — and disable only the
  // device APIs nothing in the codebase touches (grep-verified).
  // fullscreen / picture-in-picture / autoplay are deliberately left at
  // browser defaults so native media controls keep working.
  res.setHeader("permissions-policy", "camera=(self), microphone=(self), geolocation=(self), payment=(self), clipboard-write=(self), accelerometer=(), gyroscope=(), magnetometer=(), usb=(), bluetooth=(), serial=(), hid=(), display-capture=(), encrypted-media=(), local-fonts=(), idle-detection=(), screen-wake-lock=()");
  try {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;

    if (req.method === "GET" && path === "/healthz") {
      jsonResponse(res, 200, { ok: true, time: new Date().toISOString() });
      return;
    }

    // Google Sign-In, redirect mode (2026-10-12): the GIS button now sends
    // the browser through Google's full-page account chooser, and Google
    // POSTs the ID token here. The old One Tap/popup flow was blocked
    // outright in browsers with third-party sign-in restrictions, stranding
    // users on an error. Verify via the existing googleSignIn action, set
    // its session cookies on this response, and land the user in the app —
    // the refresh cookie silently restores the session on arrival and the
    // #google=ok flag tells the client to attempt that restore.
    // Requires https://crewkat.com/auth/google/callback (and the www
    // variant) registered as Authorized redirect URIs in the Google Cloud
    // Console OAuth client — without that, Google refuses the redirect.
    if (path === "/auth/google/callback" && req.method === "POST") {
      const fail = (reason) => {
        console.error(`[crewkat] Google sign-in callback failed: ${reason}`);
        res.writeHead(303, { location: "/app/#google=error" });
        res.end();
      };
      try {
        const form = new URLSearchParams(await readBody(req, { raw: true }));
        const credential = form.get("credential") ?? "";
        const csrfBody = form.get("g_csrf_token") ?? "";
        const csrfCookie = parseCookies(req.headers.cookie)["g_csrf_token"] ?? "";
        if (!credential) { fail("missing credential"); return; }
        // Double-submit CSRF check (GIS sets the cookie when the button
        // renders; some browsers withhold it on the cross-site POST, so it
        // is enforced when present and the body token is always required).
        if (!csrfBody || (csrfCookie && csrfCookie !== csrfBody)) { fail("csrf token mismatch"); return; }
        const ipSalt = process.env.SESSION_IP_SALT?.trim();
        const reqMeta = {
          refreshToken: undefined,
          userAgent: req.headers["user-agent"] ?? "",
          ipHash: ipSalt ? await sha256Hex(`${ipSalt}:${clientIp(req)}`) : "",
          clientIp: clientIp(req),
          isProdCookie: process.env.NODE_ENV === "production",
        };
        const signupRef = parseCookies(req.headers.cookie)["ck_signup_ref"] ?? "";
        const source = ["estimate", "invoice", "contract", "changeorder", "portal", "receipt", "photo"].includes(signupRef) ? signupRef : undefined;
        const { body } = await dispatchAction("googleSignIn", { idToken: credential, ...(source ? { signupSource: source } : {}) }, reqMeta);
        if (body?.error || !body?.data) { fail(body?.error ?? "no session issued"); return; }
        const setCookies = Array.isArray(body.data.setCookies) ? body.data.setCookies : [];
        // F-10: an enrolled platform-team member now hits the TOTP gate
        // on Google sign-in too — there is no session yet, only the
        // 5-minute pending proof. Carry it to the app in a short-lived
        // HttpOnly cookie (the redirect can't park it in client state);
        // the app lands on the TOTP prompt and verifyTotpLogin reads
        // the cookie back via reqMeta.totpPendingToken.
        if (body.data.totpRequired) {
          const secure = process.env.NODE_ENV === "production";
          const name = secure ? "__Host-crewkat_tp" : "crewkat_tp";
          const cookie = `${name}=${body.data.sessionToken}; Path=/; Max-Age=300; HttpOnly${secure ? "; Secure" : ""}; SameSite=Lax`;
          res.writeHead(303, { location: "/app/#google=totp", "set-cookie": [cookie] });
          res.end();
          return;
        }
        const headers = { location: "/app/#google=ok" };
        if (setCookies.length) headers["set-cookie"] = setCookies;
        res.writeHead(303, headers);
        res.end();
      } catch (error) {
        fail(error?.message ?? "unexpected error");
      }
      return;
    }

    if (path === "/actions" && req.method === "POST") {
      // CSRF guard: browser POSTs must be same-origin (Origin/Referer check).
      if (!sameOriginRequest(req)) {
        jsonResponse(res, 403, { error: "Cross-origin requests are not allowed." });
        return;
      }
      let payload;
      try {
        payload = JSON.parse((await readActionsBody(req)) || "{}");
      } catch (error) {
        if (error?.status === 413) {
          jsonResponse(res, 413, { error: "Request body too large." });
          return;
        }
        jsonResponse(res, 400, { error: "Request body must be JSON." });
        return;
      }
      try {
        const cookies = parseCookies(req.headers.cookie);
        const refreshToken = cookies["__Host-crewkat_rt"] || cookies["crewkat_rt"];
        const totpPendingToken = cookies["__Host-crewkat_tp"] || cookies["crewkat_tp"];
        const ipSalt = process.env.SESSION_IP_SALT?.trim();
        const reqMeta = {
          refreshToken,
          totpPendingToken,
          userAgent: req.headers["user-agent"] ?? "",
          ipHash: ipSalt ? await sha256Hex(`${ipSalt}:${clientIp(req)}`) : "",
          clientIp: clientIp(req),
          // NOTE: read here (unbundled runtime), not in actions.ts — bun build
          // inlines process.env.NODE_ENV at build time.
          isProdCookie: process.env.NODE_ENV === "production",
        };
        const { status, body } = await dispatchAction(payload.action, payload.args, reqMeta);
        const rawSetCookies = body?.data && Array.isArray(body.data.setCookies) ? body.data.setCookies : undefined;
        if (rawSetCookies) {
          // Redact refresh-token values from the JSON body: the client only
          // needs to know THAT a cookie was set, never the secret itself.
          // The real values travel solely via the HttpOnly Set-Cookie header.
          body.data.setCookies = rawSetCookies.map((c) => String(c).replace(/=[^;]*/, "=<redacted>"));
        }
        jsonResponse(res, status, body, rawSetCookies);
      } catch (error) {
        jsonResponse(res, error.status || 500, { error: error.message || "Action failed." });
      }
      return;
    }

    if (path === "/stripe-webhook" && req.method === "POST") {
      let payload;
      try {
        payload = await readBody(req, { raw: true, cap: WEBHOOK_BODY_CAP });
      } catch (error) {
        jsonResponse(res, error.status || 500, { error: error.message || "Webhook failed." });
        return;
      }
      const signature = req.headers["stripe-signature"];
      if (!signature) {
        jsonResponse(res, 400, { error: "Missing Stripe signature." });
        return;
      }
      try {
        const { status, body } = await dispatchAction("handleStripeWebhook", { payload, signature });
        jsonResponse(res, status === 200 && body.error ? 400 : status, body);
      } catch (error) {
        jsonResponse(res, error.status || 500, { error: error.message || "Webhook failed." });
      }
      return;
    }

    // Two-account Stripe (correction, 2026-11-01): Connect / Pay Now
    // events live on a SEPARATE Stripe account from subscriptions and
    // arrive here, verified against that account's own signing secret.
    if (path === "/stripe-connect-webhook" && req.method === "POST") {
      let payload;
      try {
        payload = await readBody(req, { raw: true, cap: WEBHOOK_BODY_CAP });
      } catch (error) {
        jsonResponse(res, error.status || 500, { error: error.message || "Webhook failed." });
        return;
      }
      const signature = req.headers["stripe-signature"];
      if (!signature) {
        jsonResponse(res, 400, { error: "Missing Stripe signature." });
        return;
      }
      try {
        const { status, body } = await dispatchAction("handleConnectWebhook", { payload, signature });
        jsonResponse(res, status === 200 && body.error ? 400 : status, body);
      } catch (error) {
        jsonResponse(res, error.status || 500, { error: error.message || "Webhook failed." });
      }
      return;
    }

    // Build 0.5 (items 2+3): short public document links (/d/:code).
    // Build 0.6 (item 11): serve a tiny unfurl page (og:/twitter: tags) with
    // a JS redirect instead of a bare 302 — unfurlers read the tags without
    // running JS, while real browsers land on the #doc= client page instantly
    // (the fragment keeps the credential out of server logs). No view
    // counting here — the client's resolveDocumentLink call owns that side
    // effect when the page loads. Unknown/expired codes fall through.
    const shortDocMatch = (req.method === "GET" || req.method === "HEAD") ? /^\/d\/([A-Za-z0-9]{8,24})$/.exec(path) : null;
    if (shortDocMatch) {
      if (unfurlRateLimited(req)) {
        res.writeHead(429, { "x-content-type-options": "nosniff", "cache-control": "private, no-store" });
        res.end();
        return;
      }
      try {
        const code = shortDocMatch[1];
        const rows = await libsql.execute({
          sql: `SELECT document_kind, document_id, company_id FROM document_links WHERE short_code = ? AND revoked_at IS NULL AND expires_at > ? LIMIT 1`,
          args: [code, Date.now()],
        });
        if (rows.rows.length) {
          // F-33: base + target come from the configured public URL (or
          // the constant fallback), never the request's Host header.
          const base = publicBase();
          // og:url is a canonical signal: normalize it to the www host
          // (same replace as imageBase below) — the apex 301s to www, so
          // an apex og:url would point at a redirecting URL.
          const pageUrl = `${base.replace("://crewkat.com", "://www.crewkat.com")}/d/${encodeURIComponent(code)}`;
          // Work summaries (0094) ride this same document_links family;
          // their public page is the summary screen, not the document
          // screen — same /d/:code URL, different #fragment target.
          const target = rows.rows[0].document_kind === "work_summary"
            ? `${base}/app/#summary=${encodeURIComponent(code)}`
            : `${base}/app/#doc=${encodeURIComponent(code)}`;
          const meta = await documentLinkMeta(rows.rows[0]);
          const title = escapeHtmlAttr(meta.title);
          const description = escapeHtmlAttr(meta.description);
          // Preview crawlers (Messages, WhatsApp, etc.) will not follow the
          // apex→www redirect for og:image, so point the image at the
          // canonical www host directly — otherwise texted links unfurl
          // with no Crewkat image.
          const imageBase = base.replace("://crewkat.com", "://www.crewkat.com");
          const image = escapeHtmlAttr(`${imageBase}/marketing/og-image.jpg`);
          const html =
            `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
            `<title>${title}</title>` +
            `<link rel="icon" href="/favicon.ico?v=20261005">` +
            `<meta property="og:type" content="website">` +
            `<meta property="og:site_name" content="Crewkat">` +
            `<meta property="og:title" content="${title}">` +
            `<meta property="og:description" content="${description}">` +
            `<meta property="og:image" content="${image}">` +
            `<meta property="og:url" content="${escapeHtmlAttr(pageUrl)}">` +
            `<meta name="twitter:card" content="summary_large_image">` +
            `<meta name="twitter:title" content="${title}">` +
            `<meta name="twitter:description" content="${description}">` +
            `<meta name="twitter:image" content="${image}">` +
            `<script>location.replace(${JSON.stringify(target)});</script>` +
            `</head><body><p><a href="${escapeHtmlAttr(target)}">${title}</a></p></body></html>`;
          const bytes = Buffer.from(html, "utf8");
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "content-length": bytes.length,
            "x-content-type-options": "nosniff",
            "cache-control": "private, max-age=60",
          });
          if (req.method === "GET") res.end(bytes); else res.end();
          return;
        }
      } catch { /* fall through to the SPA below */ }
    }

    // Client Portal v2: short public portal links (/p/:code).
    // Mirrors /d/:code — unfurlers read the OG tags without JS, real browsers
    // JS-redirect to the #portal= client page (fragment keeps the credential
    // out of server logs). No view counting here; the client's getPortalData
    // call owns that side effect. Unknown/expired/revoked codes fall through.
    // Privacy: no client name, address, or amounts in the OG tags.
    const shortPortalMatch = (req.method === "GET" || req.method === "HEAD") ? /^\/p\/([A-Za-z0-9]{8,24})$/.exec(path) : null;
    if (shortPortalMatch) {
      if (unfurlRateLimited(req)) {
        res.writeHead(429, { "x-content-type-options": "nosniff", "cache-control": "private, no-store" });
        res.end();
        return;
      }
      try {
        const code = shortPortalMatch[1];
        const rows = await libsql.execute({
          sql: `SELECT id, company_id FROM portal_tokens WHERE short_code = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`,
          args: [code, Date.now()],
        });
        if (rows.rows.length) {
          // F-33: configured public URL / constant fallback only.
          const base = publicBase();
          // og:url normalized to the www host (canonical signal; the
          // apex 301s to www) — same replace as imageBase below.
          const pageUrl = `${base.replace("://crewkat.com", "://www.crewkat.com")}/p/${encodeURIComponent(code)}`;
          const target = `${base}/app/#portal=${encodeURIComponent(code)}`;
          let company = "";
          try {
            const r = await libsql.execute({
              sql: `SELECT company_name FROM settings WHERE company_id = ? LIMIT 1`,
              args: [Number(rows.rows[0].company_id) || 0],
            });
            company = String(r.rows[0]?.company_name ?? "").trim();
          } catch { /* keep generic */ }
          const title = escapeHtmlAttr(company ? `${company} — Your project portal` : "Your project portal · Crewkat");
          const description = escapeHtmlAttr("Follow progress, photos, and updates for your project.");
          const imageBase = base.replace("://crewkat.com", "://www.crewkat.com");
          const image = escapeHtmlAttr(`${imageBase}/marketing/og-portal.jpg`);
          const html =
            `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
            `<title>${title}</title>` +
            `<link rel="icon" href="/favicon.ico?v=20261005">` +
            `<meta property="og:type" content="website">` +
            `<meta property="og:site_name" content="Crewkat">` +
            `<meta property="og:title" content="${title}">` +
            `<meta property="og:description" content="${description}">` +
            `<meta property="og:image" content="${image}">` +
            `<meta property="og:url" content="${escapeHtmlAttr(pageUrl)}">` +
            `<meta name="twitter:card" content="summary_large_image">` +
            `<meta name="twitter:title" content="${title}">` +
            `<meta name="twitter:description" content="${description}">` +
            `<meta name="twitter:image" content="${image}">` +
            `<script>location.replace(${JSON.stringify(target)});</script>` +
            `</head><body><p><a href="${escapeHtmlAttr(target)}">${title}</a></p></body></html>`;
          const bytes = Buffer.from(html, "utf8");
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "content-length": bytes.length,
            "x-content-type-options": "nosniff",
            "cache-control": "private, max-age=60",
          });
          if (req.method === "GET") res.end(bytes); else res.end();
          return;
        }
      } catch { /* fall through to the SPA below */ }
    }

    // Wave 2 item 7: QuickBooks OAuth callback. Intuit redirects the
    // browser here with code + realmId + state; the public action
    // validates the state token and stores the tokens server-side,
    // then we bounce the browser back to the Office settings page.
    if (path === "/quickbooks/callback" && req.method === "GET") {
      const code = url.searchParams.get("code") ?? "";
      const realmId = url.searchParams.get("realmId") ?? "";
      const state = url.searchParams.get("state") ?? "";
      let location = "/office?qb=connected";
      try {
        if (!code || !realmId || !state) throw new Error("missing params");
        await dispatchAction("handleQuickBooksCallback", { code, realmId, state }, { userAgent: req.headers["user-agent"] ?? "", clientIp: clientIp(req) });
      } catch {
        location = "/office?qb=failed";
      }
      res.writeHead(303, { location });
      res.end();
      return;
    }

    // Wave 2 item 10: public lead-capture form at /lead/:code. The
    // code (on the company's settings row) names the company and
    // nothing more; the submit goes through the public submitLeadForm
    // action, which applies the honeypot, per-IP rate limit, and
    // duplicate suppression. ?src= picks the source variant (website /
    // google-profile / any label Danny pastes around).
    const leadFormMatch = /^\/lead\/([A-Za-z0-9]{8,40})(\/submit)?$/.exec(path);
    if (leadFormMatch && (req.method === "GET" || req.method === "POST")) {
      const code = leadFormMatch[1];
      const isSubmit = !!leadFormMatch[2];
      const variantRaw = (url.searchParams.get("src") ?? "website").toLowerCase();
      const variant = /^[a-z0-9-]{1,24}$/.test(variantRaw) ? variantRaw : "website";
      const page = (title, inner) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtmlAttr(title)}</title><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="font-family:Arial,Helvetica,sans-serif;background:#f3f4f6;margin:0;padding:32px 16px"><div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;padding:28px">${inner}</div></body></html>`;
      const sendPage = (status, html) => {
        const bytes = Buffer.from(html, "utf8");
        res.writeHead(status, { "content-type": "text/html; charset=utf-8", "content-length": bytes.length, "x-content-type-options": "nosniff", "cache-control": "private, no-store" });
        res.end(bytes);
      };
      let companyName = "";
      let companyPhone = "";
      try {
        const r = await libsql.execute({ sql: `SELECT company_name, phone FROM settings WHERE lead_form_code = ? LIMIT 1`, args: [code] });
        companyName = String(r.rows[0]?.company_name ?? "").trim();
        companyPhone = String(r.rows[0]?.phone ?? "").trim();
      } catch { /* handled below as unavailable */ }
      if (!companyName) {
        sendPage(200, page("Form unavailable · Crewkat", `<h1 style="font-size:20px;margin:0 0 10px;color:#111827">This form isn't available</h1><p style="color:#374151;line-height:1.6;margin:0">Please contact the company directly to request an estimate.</p>`));
        return;
      }
      if (req.method === "POST" && isSubmit) {
        try {
          const form = new URLSearchParams(await readBody(req, { raw: true }));
          await dispatchAction("submitLeadForm", {
            code,
            variant,
            name: form.get("name") ?? "",
            phone: form.get("phone") ?? "",
            email: form.get("email") ?? "",
            address: form.get("address") ?? "",
            serviceType: form.get("serviceType") ?? "",
            message: form.get("message") ?? "",
            company: form.get("company") ?? "",
          }, { userAgent: req.headers["user-agent"] ?? "", clientIp: clientIp(req) });
          sendPage(200, page(`Thanks · ${companyName}`, `<h1 style="font-size:20px;margin:0 0 10px;color:#111827">Thanks — we got it</h1><p style="color:#374151;line-height:1.6;margin:0">${escapeHtmlAttr(companyName)} received your request and will be in touch soon.${companyPhone ? ` Need us sooner? Call <strong>${escapeHtmlAttr(companyPhone)}</strong>.` : ""}</p>`));
        } catch (err) {
          const message = err instanceof Error ? err.message : "Something went wrong.";
          sendPage(200, page(`Not sent · ${companyName}`, `<h1 style="font-size:20px;margin:0 0 10px;color:#111827">That didn't go through</h1><p style="color:#374151;line-height:1.6;margin:0 0 14px">${escapeHtmlAttr(message)}</p><p style="margin:0"><a href="/lead/${code}?src=${variant}" style="color:#1f5a4a;font-weight:700">Back to the form</a></p>`));
        }
        return;
      }
      if (req.method === "GET" && !isSubmit) {
        const input = "width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #d1d5db;border-radius:8px;font-size:15px;margin:4px 0 14px";
        const label = "display:block;font-size:13px;font-weight:700;color:#374151";
        sendPage(200, page(`Request an estimate · ${companyName}`, `
          <h1 style="font-size:22px;margin:0 0 4px;color:#111827">Request an estimate</h1>
          <p style="color:#374151;line-height:1.6;margin:0 0 18px">${escapeHtmlAttr(companyName)}${companyPhone ? ` · ${escapeHtmlAttr(companyPhone)}` : ""}</p>
          <form method="POST" action="/lead/${code}/submit?src=${variant}">
            <label style="${label}">Your name *<input style="${input}" name="name" required maxlength="160" autocomplete="name"></label>
            <label style="${label}">Phone *<input style="${input}" name="phone" required maxlength="40" autocomplete="tel" inputmode="tel"></label>
            <label style="${label}">Email<input style="${input}" name="email" type="email" maxlength="200" autocomplete="email"></label>
            <label style="${label}">Property address / city<input style="${input}" name="address" maxlength="240" autocomplete="street-address"></label>
            <label style="${label}">What kind of project? *<input style="${input}" name="serviceType" required maxlength="120" placeholder="Kitchen remodel, bathroom, painting…"></label>
            <label style="${label}">Tell us about the project<textarea style="${input}" name="message" rows="4" maxlength="3000"></textarea></label>
            <div style="position:absolute;left:-9999px;top:-9999px" aria-hidden="true"><label>Company<input name="company" tabindex="-1" autocomplete="off"></label></div>
            <button type="submit" style="width:100%;padding:12px;border:0;border-radius:9px;background:#1f5a4a;color:#fff;font-size:16px;font-weight:700;cursor:pointer">Send request</button>
            <p style="color:#6b7280;font-size:12px;line-height:1.5;margin:12px 0 0">Your details go only to ${escapeHtmlAttr(companyName)} — no spam, no selling your information.</p>
          </form>`));
        return;
      }
    }

    // Promotions (0092): public unsubscribe for campaign email. The
    // per-recipient token identifies one campaign_recipients row; a hit
    // adds the address to email_suppressions for that company, which
    // every future promotional send excludes in all segment modes.
    // Idempotent — repeat hits just re-render the page, and unknown
    // tokens get the same friendly page (no existence oracle).
    const unsubMatch = (req.method === "GET" || req.method === "HEAD") ? /^\/u\/([A-Za-z0-9]{16,80})$/.exec(path) : null;
    if (unsubMatch) {
      let company = "";
      try {
        const rows = await libsql.execute({
          sql: `SELECT company_id, email, client_id FROM campaign_recipients WHERE unsubscribe_token = ? LIMIT 1`,
          args: [unsubMatch[1]],
        });
        const row = rows.rows[0];
        if (row) {
          await libsql.execute({
            sql: `INSERT OR IGNORE INTO email_suppressions (company_id, email, client_id, source, created_at) VALUES (?, ?, ?, 'unsubscribe', ?)`,
            args: [Number(row.company_id), String(row.email).toLowerCase(), row.client_id == null ? null : Number(row.client_id), Date.now()],
          });
          const r = await libsql.execute({ sql: `SELECT company_name FROM settings WHERE company_id = ? LIMIT 1`, args: [Number(row.company_id)] });
          company = String(r.rows[0]?.company_name ?? "").trim();
        }
      } catch { /* render the generic page either way */ }
      const bodyLine = company ? `You won't receive promotional emails from ${escapeHtmlAttr(company)} anymore.` : "You won't receive these promotional emails anymore.";
      const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Unsubscribed · Crewkat</title><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="font-family:Arial,Helvetica,sans-serif;background:#f3f4f6;margin:0;padding:40px 16px"><div style="max-width:480px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:10px;padding:28px"><h1 style="font-size:20px;margin:0 0 10px;color:#111827">You're unsubscribed</h1><p style="color:#374151;line-height:1.6;margin:0">${bodyLine} This only stops promotional email — messages about your project, invoices, and appointments still come through.</p></div></body></html>`;
      const bytes = Buffer.from(html, "utf8");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": bytes.length, "x-content-type-options": "nosniff", "cache-control": "private, no-store" });
      if (req.method === "GET") res.end(bytes); else res.end();
      return;
    }

    // Build 0.4 (item 2): server-rendered PDF for client document links.
    // Chrome on Android cannot render blob: PDF URLs in an <iframe>, so the
    // client link embeds this endpoint (<object>/<embed> + "Open PDF").
    const docPdfMatch = (req.method === "GET" || req.method === "HEAD") ? /^\/doc\/([^/]+)\/pdf$/.exec(path) : null;
    if (docPdfMatch) {
      let token = "";
      try { token = decodeURIComponent(docPdfMatch[1]); } catch { token = ""; }
      // Build 0.6: HEAD is a lightweight probe — validate the token WITHOUT
      // generating the PDF (jsPDF is memory-heavy; generating for HEAD
      // doubled the cost of every client-link view and OOM'd the instance).
      if (req.method === "HEAD") {
        try {
          const { status } = await dispatchAction("validateDocumentLinkPdf", { token }, {
            userAgent: req.headers["user-agent"] ?? "",
            clientIp: clientIp(req),
          });
          if (status === 200) {
            res.writeHead(200, {
              "content-type": "application/pdf",
              "x-content-type-options": "nosniff",
              "cache-control": "private, max-age=3600",
            });
          } else {
            res.writeHead(404, { "x-content-type-options": "nosniff" });
          }
          res.end();
        } catch {
          res.writeHead(404, { "x-content-type-options": "nosniff" });
          res.end();
        }
        return;
      }
      try {
        const lang = url.searchParams.get("lang") === "es" ? "es" : "en";
        const { status, body } = await dispatchAction("getDocumentLinkPdf", { token, lang }, {
          userAgent: req.headers["user-agent"] ?? "",
          clientIp: clientIp(req),
        });
        const pdfBase64 = status === 200 && body && !body.error ? body.data?.pdfBase64 : null;
        if (typeof pdfBase64 !== "string" || !pdfBase64) {
          res.writeHead(404, { "x-content-type-options": "nosniff" });
          res.end();
          return;
        }
        const bytes = Buffer.from(pdfBase64, "base64");
        const filename = String(body.data?.filename || "document.pdf").replace(/[^A-Za-z0-9._-]+/g, "_");
        res.writeHead(200, {
          "content-type": "application/pdf",
          "content-disposition": `inline; filename="${filename}"`,
          "content-length": bytes.length,
          "x-content-type-options": "nosniff",
          "cache-control": "private, max-age=3600",
        });
        if (req.method === "GET") res.end(bytes); else res.end();
      } catch {
        res.writeHead(404, { "x-content-type-options": "nosniff" });
        res.end();
      }
      return;
    }

    if ((req.method === "GET" || req.method === "HEAD") && path.startsWith("/blobs/")) {
      if (req.method === "HEAD") {
        const encodedKey = path.slice("/blobs/".length);
        const key = blobKeyFromPath(path);
        if (!isPublicBlobKey(key) && !verifyBlobSignature(key, url.searchParams.get("exp"), url.searchParams.get("sig"))) {
          res.writeHead(403, { "x-content-type-options": "nosniff" });
          res.end();
          return;
        }
        try {
          const metadata = await blobs.head(encodedKey);
          if (!metadata) {
            res.writeHead(404);
            res.end();
            return;
          }
          res.writeHead(200, blobResponseHeaders(key, safeBlobContentType(metadata.contentType), metadata.size));
          res.end();
        } catch {
          res.writeHead(400);
          res.end();
        }
        return;
      }
      await serveBlob(res, path, url.searchParams);
      return;
    }

    // b07 dogfood: HEAD must behave like GET on static pages (Node strips the
    // body automatically). Monitors and link checkers HEAD these routes.
    if (req.method === "GET" || req.method === "HEAD") {
      await serveStatic(res, path);
      return;
    }

    res.writeHead(404, { "x-content-type-options": "nosniff" });
    res.end();
  } catch (error) {
    console.error("[crewkat] request failed:", error);
    try {
      jsonResponse(res, 500, { error: "Internal server error." });
    } catch {
      // response already started
    }
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[crewkat] listening on 0.0.0.0:${PORT} (data: ${DATA_DIR})`);
  // F-36 deployment assertion: per-IP rate limits trust X-Forwarded-For
  // only from proxy-range peers (see clientIp). Production is Render's
  // proxy in front of this process (render.yaml); if that ever changes,
  // set TRUSTED_PROXY_IPS — otherwise XFF is ignored and limits key on
  // the socket peer.
  console.log(`[crewkat] XFF trust: proxy-range peers + TRUSTED_PROXY_IPS=${process.env.TRUSTED_PROXY_IPS ? "set" : "unset"} (F-36).`);
});

// ---------------------------------------------------------------------------
// Automated backups: in-process scheduler (single Render instance)
// ---------------------------------------------------------------------------

try {
  const stale = await recoverStaleBackupRuns(makeCtx());
  if (stale > 0) console.log(`[crewkat][backup] marked ${stale} stale backup run(s) as failed.`);
} catch (error) {
  console.error("[crewkat][backup] startup recovery failed:", error);
}

if (!process.env.BACKUP_ALERT_EMAIL) {
  console.error("[crewkat][backup] BACKUP_ALERT_EMAIL is not set — automated backups will not run. Set it in the Render env vars.");
} else {
  const BACKUP_TICK_MS = 5 * 60 * 1000;
  const tick = async () => {
    try {
      const result = await runScheduledBackup(makeCtx());
      if (result.ran) console.log(`[crewkat][backup] ${result.kind} run finished (ok=${result.ok}).`);
    } catch (error) {
      console.error("[crewkat][backup] scheduled run errored:", error);
    }
  };
  setTimeout(tick, 60 * 1000); // catch up shortly after boot in case the hour already passed
  setInterval(tick, BACKUP_TICK_MS).unref();
  console.log(`[crewkat][backup] scheduler armed (hour ${process.env.BACKUP_HOUR || "3"} UTC, tick every ${BACKUP_TICK_MS / 60000} min).`);
}

// ---------------------------------------------------------------------------
// Recurring invoices: in-process scheduler (single Render instance)
// ---------------------------------------------------------------------------
// Independent of the backup scheduler (not gated on BACKUP_ALERT_EMAIL).
// Ticks every 30 minutes; the tick itself only generates for schedules whose
// next_run_date is due, so frequent ticks are cheap and safe.

{
  const RECURRING_TICK_MS = 30 * 60 * 1000;
  const tick = async () => {
    try {
      const result = await runRecurringInvoiceTick(makeCtx());
      if (result.ran) console.log(`[crewkat][recurring] generated invoice(s): ${result.generated.join(", ")}.`);
    } catch (error) {
      console.error("[crewkat][recurring] scheduled run errored:", error);
    }
  };
  setTimeout(tick, 2 * 60 * 1000); // catch up shortly after boot
  setInterval(tick, RECURRING_TICK_MS).unref();
  console.log(`[crewkat][recurring] scheduler armed (tick every ${RECURRING_TICK_MS / 60000} min).`);
}

// ---------------------------------------------------------------------------
// Estimate nudge: in-process scheduler (single Render instance)
// ---------------------------------------------------------------------------
// Ticks hourly; the tick itself only nudges quotes that were sent, viewed,
// and unanswered for 3+ days, exactly once each, so hourly ticks are cheap.

{
  const NUDGE_TICK_MS = 60 * 60 * 1000;
  const tick = async () => {
    try {
      const result = await runEstimateNudgeTick(makeCtx());
      if (result.ran) console.log(`[crewkat][nudge] sent reminder(s) for quote(s): ${result.nudged.join(", ")}.`);
    } catch (error) {
      console.error("[crewkat][nudge] scheduled run errored:", error);
    }
  };
  setTimeout(tick, 5 * 60 * 1000); // catch up shortly after boot
  setInterval(tick, NUDGE_TICK_MS).unref();
  console.log(`[crewkat][nudge] scheduler armed (tick every ${NUDGE_TICK_MS / 60000} min).`);
}

// ---------------------------------------------------------------------------
// Review requests: in-process scheduler (single Render instance)
// ---------------------------------------------------------------------------
// Ticks hourly; the tick only emails jobs completed reviewRequestDelayDays+
// ago (Settings), with review requests enabled and a review URL set, exactly
// once per job (automation_logs kind "review"), so hourly ticks are cheap.

{
  const REVIEWS_TICK_MS = 60 * 60 * 1000;
  const tick = async () => {
    try {
      const result = await runReviewRequestTick(makeCtx());
      if (result.ran) console.log(`[crewkat][reviews] sent review request(s) for job(s): ${result.emailed.join(", ")}.`);
    } catch (error) {
      console.error("[crewkat][reviews] scheduled run errored:", error);
    }
  };
  setTimeout(tick, 6 * 60 * 1000); // catch up shortly after boot
  setInterval(tick, REVIEWS_TICK_MS).unref();
  console.log(`[crewkat][reviews] scheduler armed (tick every ${REVIEWS_TICK_MS / 60000} min).`);
}

// ---------------------------------------------------------------------------
// Weekly progress digests: in-process scheduler (single Render instance)
// ---------------------------------------------------------------------------
// Ticks every 6 hours; the tick only emails jobs with client-shared daily logs
// from the past 7 days, exactly once per job per week (automation_logs kind
// "weekly_progress"), so frequent ticks are cheap and safe.

{
  const PROGRESS_TICK_MS = 6 * 60 * 60 * 1000;
  const tick = async () => {
    try {
      const result = await runWeeklyProgressTick(makeCtx());
      if (result.ran) console.log(`[crewkat][progress] sent weekly digest(s) for job(s): ${result.emailed.join(", ")}.`);
    } catch (error) {
      console.error("[crewkat][progress] scheduled run errored:", error);
    }
  };
  setTimeout(tick, 8 * 60 * 1000); // catch up shortly after boot
  setInterval(tick, PROGRESS_TICK_MS).unref();
  console.log(`[crewkat][progress] scheduler armed (tick every ${PROGRESS_TICK_MS / 3600000} h).`);
}

// ---------------------------------------------------------------------------
// Office automations (Wave 1): in-process scheduler
// ---------------------------------------------------------------------------
// Ticks hourly; the sweep only creates deduped follow-up tasks for
// overdue invoices and stale leads (recipes on/off per company), so
// hourly ticks are cheap. getFollowUpQueue also runs the sweep for
// the caller's company on load.

{
  const OFFICE_AUTOMATION_TICK_MS = 60 * 60 * 1000;
  const tick = async () => {
    try {
      const result = await runOfficeAutomationTick(makeCtx());
      if (result.ran) console.log(`[crewkat][office-automation] queued ${result.created} follow-up(s).`);
    } catch (error) {
      console.error("[crewkat][office-automation] scheduled run errored:", error);
    }
  };
  setTimeout(tick, 7 * 60 * 1000); // catch up shortly after boot
  setInterval(tick, OFFICE_AUTOMATION_TICK_MS).unref();
  console.log(`[crewkat][office-automation] scheduler armed (tick every ${OFFICE_AUTOMATION_TICK_MS / 60000} min).`);
}

function shutdown(signal) {
  console.log(`[crewkat] received ${signal}; shutting down...`);
  server.close(() => {
    try {
      libsql.close();
    } catch {
      // ignore
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
