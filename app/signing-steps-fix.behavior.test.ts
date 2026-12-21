// Signing-steps fix (Danny, Dec 16 2026): walking the Round 2 draft flow
// on a demo account took five screens to find signing, the editor called
// an unsigned draft "signed", the job's next-step card claimed the
// contract was awaiting the CLIENT, and the Docs tab stayed stale after
// a save. Follow-ups from the same day: the PRO badge overlapped the
// Pro-gate explainer text, What's New had gone stale since Nov 1, and
// the approved terms updates (Marketplace Terms 1.1 + Terms of Service)
// landed. These pins keep all of it from regressing.
//
// Run from app/:  bun test signing-steps-fix.behavior.test.ts
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const APP = readFileSync(join(import.meta.dir, "client/src/App.tsx"), "utf8");
const CSS = readFileSync(join(import.meta.dir, "client/src/app.css"), "utf8");
const LEGAL = readFileSync(join(import.meta.dir, "client/src/LegalPages.tsx"), "utf8");
const TERMS_HTML = readFileSync(join(import.meta.dir, "client/marketing/terms.html"), "utf8");
const MKT_TERMS = readFileSync(join(import.meta.dir, "server/src/marketplace-terms.ts"), "utf8");
const ACTIONS = readFileSync(join(import.meta.dir, "server/src/actions.ts"), "utf8");

const slice = (src: string, from: string, to: string) => {
  const a = src.indexOf(from);
  const b = src.indexOf(to, a);
  expect(a).toBeGreaterThanOrEqual(0);
  expect(b).toBeGreaterThan(a);
  return src.slice(a, b);
};

const detail = slice(APP, "function DocumentDetailScreen", "function PunchList");
const editForm = slice(APP, "function DocumentEditForm", "function DocumentSignSheet");
const signer = slice(APP, "function DocumentSigner", "function LazyPdfPageImage");
const pdfBuilder = slice(APP, "async function buildSignedDocumentPdf", "async function buildCanonicalDocumentPdf");
const docsPanel = slice(APP, "function WorkspaceDocumentsPanel", "function FinModuleShell");
const nextStep = slice(APP, "const contractDocs = query.data.documents.filter", "const progressPill");
const pill = APP.slice(APP.indexOf("const progressPill"), APP.indexOf("const progressPill") + 700);

describe("Sign action where users look for it", () => {
  test("detail action bar carries a draft-only Sign action that opens the sign sheet", () => {
    expect(detail).toContain('doc.status === "draft" ? (');
    expect(detail).toContain("t.actSign");
    expect(detail).toContain("setSignSheetOpen(true)");
  });

  test("Sign label exists in EN + ES copy", () => {
    expect(APP).toContain('actSign: "Sign"');
    expect(APP).toContain('actSign: "Firmar"');
  });

  test("document view page's ⋯ menu offers Sign for drafts and routes with the sign intent", () => {
    // Dec 21 2026: the Docs-tab action sheet is gone — tapping a document
    // opens DocumentViewScreen (inside this slice, right after the panel),
    // whose ⋯ menu carries the draft Sign entry with the same sign intent.
    expect(docsPanel).toContain('doc.status === "draft"');
    expect(docsPanel).toContain("documentId, sign: true");
  });

  test("the document screen accepts the sign intent and auto-opens the sheet once for a draft", () => {
    expect(APP).toContain('documentId: number; sign?: boolean');
    expect(detail).toContain('autoSign && doc?.status === "draft"');
    expect(detail).toContain("autoSignOpened");
  });

  test("signing still goes through the existing drawn-signature action", () => {
    expect(detail).toContain("api.signDocumentWithDrawnSignature");
  });
});

describe("Drafts are never shown as signed", () => {
  test("the edit form derives contractor-signed from status, not the NOT NULL signedAt", () => {
    expect(editForm).toContain('const contractorSigned = doc.status !== "draft";');
    expect(editForm).not.toContain("!!doc.signedAt");
  });

  test("the generated document PDF stamps no signature block onto a draft", () => {
    const gate = pdfBuilder.indexOf('if (document.status !== "draft") {');
    const heading = pdfBuilder.indexOf("page.text(t.signature, 42, y)");
    expect(gate).toBeGreaterThanOrEqual(0);
    expect(heading).toBeGreaterThan(gate);
  });

  test("the sign sheet's already-signed note is status-gated too", () => {
    expect(detail).toContain('doc.status !== "draft" && doc.signedAt && doc.signerName');
  });
});

describe("Job Overview next step tells the truth about drafts", () => {
  test("drafts are separated from client-awaiting contracts", () => {
    expect(nextStep).toContain('draftContractDoc = contractDocs.find((doc) => doc.status === "draft")');
    expect(nextStep).toContain('doc.status !== "draft" && !doc.clientSignedAt');
  });

  test("the draft next step says sign it, in EN + ES, and opens the sign flow", () => {
    expect(nextStep).toContain('"Sign contract"');
    expect(nextStep).toContain('"Firmar contrato"');
    expect(nextStep).toContain("The contract is saved as a draft — you haven't signed it yet. Sign it when you're ready.");
    expect(nextStep).toContain("El contrato está guardado como borrador — aún no lo has firmado. Fírmalo cuando estés listo.");
    expect(nextStep).toContain("documentId: draftContractDoc.id, sign: true");
  });

  test("the progress pill has a draft state in EN + ES", () => {
    expect(pill).toContain('"Contract draft"');
    expect(pill).toContain('"Contrato en borrador"');
  });
});

describe("Docs tab is fresh after a save", () => {
  test("both document save paths invalidate the documents list query", () => {
    const hits = signer.split('invalidateQueries({ queryKey: ["documents"] })').length - 1;
    expect(hits).toBeGreaterThanOrEqual(2);
  });
});

describe("PRO badge no longer overlaps the explainer", () => {
  test("the showcase badge is in-flow on its own line, not an absolute overlay", () => {
    expect(CSS).toContain(".pro-showcase-badge { display: block; width: fit-content;");
    expect(CSS).not.toContain(".pro-showcase-badge { position: absolute");
    // The showcase component and its pinned positioning contract stay.
    expect(APP).toContain("pro-badge is-locked pro-showcase-badge");
    expect(CSS).toContain(".pro-showcase { position: relative;");
  });
});

describe("What's New covers the December releases", () => {
  const data = APP.slice(APP.indexOf("const WHATS_NEW_ENTRIES"), APP.indexOf("function WhatsNewCard"));
  test("Dec 16, Dec 9 and Dec 5 entries exist, newest first, above Nov 1", () => {
    const d16 = data.indexOf('"2026-12-16"');
    const d9 = data.indexOf('"2026-12-09"');
    const d5 = data.indexOf('"2026-12-05"');
    const nov = data.indexOf('"2026-11-01"');
    expect(d16).toBeGreaterThanOrEqual(0);
    expect(d9).toBeGreaterThan(d16);
    expect(d5).toBeGreaterThan(d9);
    expect(nov).toBeGreaterThan(d5);
  });
  test("headline lines exist in EN + ES", () => {
    for (const line of [
      "Save contracts as drafts: start a contract or change order now and sign it later",
      "Guarda contratos como borrador: empieza un contrato u orden de cambio ahora y fírmalo después",
      "Your Stripe dashboard is one tap away",
      "Tu panel de Stripe está a un toque",
      "Progress invoices: bill part of an estimate",
      "Facturas parciales: cobra parte de un estimado",
    ]) expect(data).toContain(line);
  });
});

describe("Marketplace Terms 1.1 (approved Dec 16 draft, section A)", () => {
  test("version and effective date bumped", () => {
    expect(MKT_TERMS).toContain('MARKETPLACE_TERMS_VERSION = "1.1"');
    expect(MKT_TERMS).toContain('MARKETPLACE_TERMS_EFFECTIVE_DATE = "December 16, 2026"');
  });

  test("the own-risk section lands before Changes, which renumbers to 7", () => {
    const risk = MKT_TERMS.indexOf('"6. Deals between users are your own risk"');
    const changes = MKT_TERMS.indexOf('"7. Changes to these terms"');
    expect(risk).toBeGreaterThanOrEqual(0);
    expect(changes).toBeGreaterThan(risk);
    expect(MKT_TERMS).toContain("release Crewkat, its owner, employees, and agents");
    expect(MKT_TERMS).toContain("your recourse is against the other user, not Crewkat");
  });

  test("the re-acceptance notice fires on the version bump", () => {
    // Client: the notice compares the stored version against the constant
    // (since Dec 16 2026 it is a subtle in-shell notice, not a blocking
    // gate — see marketplace-terms-notice.behavior.test.ts).
    expect(APP).toContain("user.marketplaceTermsVersion !== MARKETPLACE_TERMS_VERSION");
    // Server: accepting any version other than the current one is rejected,
    // so a stored "1.0" acceptance cannot satisfy the 1.1 notice.
    expect(ACTIONS).toContain("args.version !== MARKETPLACE_TERMS_VERSION");
  });
});

describe("Terms of Service updates land on both surfaces", () => {
  for (const [name, doc] of [["marketing terms.html", TERMS_HTML], ["in-app LegalPages", LEGAL]] as const) {
    test(`${name}: effective date and new sections`, () => {
      expect(doc).toContain("December 16, 2026");
      expect(doc).toContain("Payments through Crewkat");
      expect(doc).toContain("Electronic signatures");
      expect(doc).toContain("17. Contact");
    });
    test(`${name}: section B marketplace paragraph, unsoftened`, () => {
      expect(doc).toContain("solely between you and that user");
      expect(doc).toContain("You release Crewkat from claims connected with your interactions with other users");
    });
    test(`${name}: payments (C) and signatures (D) substance`, () => {
      expect(doc).toContain("seller and merchant of record");
      expect(doc).toContain("Stripe Connected Account Agreement");
      expect(doc).toContain("federal ESIGN Act");
    });
    test(`${name}: app-store billing (E) and Office/founding offers (F) in the plans section`, () => {
      expect(doc).toContain("billed by the app store (Google Play or Apple)");
      expect(doc).toContain("Crewkat Office is a multi-user plan for companies, currently $49 per month");
      expect(doc).toContain("Founding and promotional plans");
    });
  }
});
