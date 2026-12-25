// Line-item title limit (Dec 2026, EST0031) — end-to-end through the real
// server.mjs dispatch. A line item's `name` is capped at 160 characters by
// quoteItemSchema (shared by quotes, invoices, templates). Before this fix,
// an over-limit title failed the WHOLE save and the server returned only
// "Invalid request for this action.", which the builders rendered as
// "Something went wrong. Try again." — the user never learned what to fix.
//
// This suite boots the production server against a scratch DATA_DIR and
// proves:
//   (a) an over-160 name is rejected with the SPECIFIC sentinel error
//       (LINE_ITEM_NAME_TOO_LONG:<line>:<actual>:160) on saveQuote,
//       saveInvoice, and updateQuoteDocument — including when the long line
//       sits next to a valid one (the whole save is rejected, but the
//       message names the offending line);
//   (b) a valid save (a 125-char title, the EST0031 line that was fine on
//       its own) still works;
//   (c) an unrelated validation failure still gets the generic message —
//       other validation paths are untouched;
//   (d) the client surfaces exist (live counter + save guards in the phone
//       editors, sentinel mapping in both clients).
//
// Run from app/:  bun line-item-name-limit.behavior.test.ts
import { spawn } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failures = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) console.log(`ok   ${name}`);
  else { failures++; console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}

const NAME_125 = "Careful demolition and disposal of damaged drywall, insulation, and rotted framing in the affected wall section at the window";
const NAME_210 = "Remove and replace rotted 2x6 wall studs (10-12 ft) and damaged exterior plywood sheathing, replaced from the interior; includes framing hardware and antimicrobial treatment of remaining framing and wall cavity";
check("fixture lengths are 125 and 210", NAME_125.length === 125 && NAME_210.length === 210, `${NAME_125.length}/${NAME_210.length}`);

// --- Source pins ---------------------------------------------------------------
const serverSrc = await readFile(join(import.meta.dir, "..", "server.mjs"), "utf8");
check("server.mjs maps the too-long line-item name to the specific sentinel", serverSrc.includes("lineItemNameTooLongSentinel") && serverSrc.includes("LINE_ITEM_NAME_TOO_LONG:"));
const appSrc = await readFile(join(import.meta.dir, "client", "src", "App.tsx"), "utf8");
check("phone client defines the shared limit + guard", appSrc.includes("const LINE_ITEM_NAME_MAX = 160") && appSrc.includes("firstTooLongLineItem"));
check("phone client renders the live name counter", appSrc.includes("function LineItemNameCount"));
check("phone client maps the server sentinel to the friendly message", appSrc.includes("function lineItemNameServerMessage"));
check("edit sheet blocks an over-limit title with the specific message", appSrc.includes("setNameBlocked(true)"));
const officeUtils = await readFile(join(import.meta.dir, "office", "src", "utils.ts"), "utf8");
check("office cleanError maps the sentinel too", officeUtils.includes("LINE_ITEM_NAME_TOO_LONG"));

// --- Boot the real server on a scratch data dir --------------------------------
const serveDir = await mkdtemp(join(tmpdir(), "crewkat-namelimit-"));
const servePort = 18941 + Math.floor(Math.random() * 200);
const serverProc = spawn("bun", [join(import.meta.dir, "..", "server.mjs")], {
  env: { ...process.env, DATA_DIR: serveDir, PORT: String(servePort) },
  stdio: "ignore",
});
const base = `http://127.0.0.1:${servePort}`;
async function act(action: string, args: Record<string, unknown>) {
  const res = await fetch(`${base}/actions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action, args }),
  });
  const body = (await res.json().catch(() => null)) as { data?: Record<string, unknown>; error?: string } | null;
  return { status: res.status, body };
}
try {
  let up = false;
  for (let i = 0; i < 90 && !up; i++) {
    try { up = (await fetch(`${base}/healthz`)).ok; } catch { await new Promise((r) => setTimeout(r, 1000)); }
  }
  check("test server booted", up);

  const email = "namelimit@test.com";
  const password = "namelimit-password-1";
  const su = await act("signUp", { name: "Name Limit", email, password, marketplaceTermsAccepted: true });
  const code = su.body?.data?.verificationCode as string | undefined;
  check("signUp returned a verification code (standalone fallback)", typeof code === "string" && code.length === 6, JSON.stringify(su.body).slice(0, 200));
  if (code) await act("verifyEmail", { email, code });
  const li = await act("login", { email, password });
  const token = li.body?.data?.sessionToken as string | undefined;
  check("login issued a session token", typeof token === "string" && token.length > 0);

  const docFields = {
    clientId: null, jobId: null, clientName: "Limit Client", clientPhone: "", clientEmail: "",
    jobAddress: "1 Limit Way", shippingAddress: "", jobType: "Remodel",
    discountType: "percent", discountValue: "0", taxType: "percent", taxValue: "0",
    footnote: "", theme: "bold", font: "Inter", accentColor: "#174f7a", customizeJson: "{}",
    depositType: "none", depositValue: "0", materials: [],
    showTaxLine: true, showDiscountLine: true, showPaidLine: true, showPaymentTerms: true,
    showFooterNotes: true, showLogo: true, showCompanyInfo: true,
    subtotal: "100.00", total: "100.00", expiryDate: "", sentAt: "",
  };
  const line = (name: string) => ({ name, description: "Scope detail", amount: "50.00", quantity: 1, discount: "0", unit: "none" });

  // (a1) The EST0031 shape: a fine 125-char line + a 210-char line. The whole
  // save is rejected, but the error names line 2 with its real length.
  const mixed = await act("saveQuote", { _sessionToken: token, ...docFields, lineItems: [line(NAME_125), line(NAME_210)] });
  check("saveQuote with a 210-char line-2 title returns the specific sentinel",
    mixed.body?.error === "LINE_ITEM_NAME_TOO_LONG:2:210:160", JSON.stringify(mixed.body).slice(0, 200));
  check("…and is NOT the old generic rejection", mixed.body?.error !== "Invalid request for this action.");

  // (a2) The long title alone, on line 1.
  const onlyLong = await act("saveQuote", { _sessionToken: token, ...docFields, lineItems: [line(NAME_210)] });
  check("saveQuote with only the 210-char title names line 1",
    onlyLong.body?.error === "LINE_ITEM_NAME_TOO_LONG:1:210:160", JSON.stringify(onlyLong.body).slice(0, 200));

  // (b) The 125-char title on its own saves fine (it was never the problem).
  const valid = await act("saveQuote", { _sessionToken: token, ...docFields, lineItems: [line(NAME_125)] });
  const savedId = valid.body?.data?.id as number | undefined;
  check("saveQuote with the 125-char title succeeds", valid.status === 200 && typeof savedId === "number", JSON.stringify(valid.body).slice(0, 200));

  // (a3) The document editor's save path (updateQuoteDocument) gets the same
  // specific error.
  if (savedId) {
    const upd = await act("updateQuoteDocument", {
      _sessionToken: token, id: savedId, lineItems: [line(NAME_210)],
      discountType: "percent", discountValue: "0", taxType: "percent", taxValue: "0",
      subtotal: "50.00", total: "50.00", footnote: "", depositType: "none", depositValue: "0",
    });
    check("updateQuoteDocument with a 210-char title returns the specific sentinel",
      upd.body?.error === "LINE_ITEM_NAME_TOO_LONG:1:210:160", JSON.stringify(upd.body).slice(0, 200));
  }

  // (a4) Invoices share the schema via invoiceItemSchema — same sentinel.
  const inv = await act("saveInvoice", {
    _sessionToken: token, ...docFields, invoiceNumber: "", quoteId: null,
    issueDate: "2026-12-25", dueDate: "2027-01-24", status: "draft",
    lineItems: [line(NAME_125), line(NAME_210)],
  });
  check("saveInvoice with a 210-char line-2 title returns the specific sentinel",
    inv.body?.error === "LINE_ITEM_NAME_TOO_LONG:2:210:160", JSON.stringify(inv.body).slice(0, 200));

  // (c) An unrelated validation failure (malformed client email) still gets
  // the generic message — the sentinel path is name-specific only.
  const badEmail = await act("saveQuote", { _sessionToken: token, ...docFields, clientEmail: "not-an-email", lineItems: [line(NAME_125)] });
  check("unrelated validation failure keeps the generic rejection",
    badEmail.status === 400 && badEmail.body?.error === "Invalid request for this action.", JSON.stringify(badEmail.body).slice(0, 200));
} finally {
  serverProc.kill();
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
