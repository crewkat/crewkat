// UX fix-all (Danny, 2026-12-09): the 14 items from the Dec 9 UX
// observations pass (crewkat-ux-observations.md). Static assertions on
// App.tsx / theme.css / financialPdf.ts, plus a logic check on the PDF
// item-label dedupe.
// Run from app/:  bun test ux-fix-all-2026-12-09.behavior.test.ts
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { itemLabelRuns } from "./client/src/financialPdf.ts";

const APP = readFileSync(join(import.meta.dir, "client/src/App.tsx"), "utf8");
const CSS = readFileSync(join(import.meta.dir, "client/src/theme.css"), "utf8");
const PDF = readFileSync(join(import.meta.dir, "client/src/financialPdf.ts"), "utf8");

const slice = (src: string, startMarker: string, endMarker: string) => {
  const start = src.indexOf(startMarker);
  expect(start).toBeGreaterThan(-1);
  return src.slice(start, src.indexOf(endMarker, start));
};

describe("item 1: line-item text never prints twice", () => {
  test("itemLabelRuns renders name once when the description duplicates it", () => {
    const runs = itemLabelRuns({ name: "Demo and haul-off", description: "Demo and haul-off" });
    expect(runs.map((r) => r.text).join("")).toBe("Demo and haul-off");
  });

  test("itemLabelRuns keeps a distinct description after the name", () => {
    const runs = itemLabelRuns({ name: "Demo", description: "Haul-off included" });
    expect(runs.map((r) => r.text).join("")).toBe("Demo — Haul-off included");
  });

  test("itemLabelRuns still renders a name-only item", () => {
    const runs = itemLabelRuns({ name: "Demo", description: "" });
    expect(runs.map((r) => r.text).join("")).toBe("Demo");
  });

  test("the paper label dedupes too", () => {
    const paper = slice(APP, "function PaperItemLabel", "function QuotePaper");
    expect(paper).toContain('description !== (item.name ?? "").trim()');
  });

  test("save paths no longer copy the name into a blank description", () => {
    expect(APP).not.toContain("description: i.description.trim() || (i.name");
    expect(APP).not.toContain("(item.description.trim()||(item.name");
    expect(APP).not.toContain("description: item.description.trim() || item.name.trim()");
  });
});

describe("item 2: bill-to block — separate lines, no truncation", () => {
  test("paper renders each bill-to part on its own line", () => {
    const paper = slice(APP, "function QuotePaper", "function QuotePreview");
    expect(paper).toContain("paper-for-line");
    expect(paper).not.toContain('join(" · ") || (lang === "es" ? "Dirección" : "Address")');
  });

  test("PDF wraps each bill-to part separately with no 3-line cap", () => {
    const block = slice(PDF, "const clientLines", "const metaDueDate");
    expect(block).toContain("flatMap");
    expect(block).not.toContain("slice(0, 3)");
  });
});

describe("items 3+5: inline name/price editing, no placeholder labels", () => {
  test("all three editors render inline name and price inputs", () => {
    expect(APP.split("doc-line-name-input").length - 1).toBeGreaterThanOrEqual(3);
    expect(APP.split("doc-line-price-input").length - 1).toBeGreaterThanOrEqual(3);
  });

  test("inline inputs are carved out of the card's tap-to-open-modal guard", () => {
    const helper = slice(APP, "function lineCardTapOpens", "function lineItemSummary");
    expect(helper).toContain(".doc-line-inline");
  });

  test("the Item N chip only renders while the item is unnamed, and blank rows hide the $0.00 total", () => {
    expect(APP.split("isBlankLine").length - 1).toBeGreaterThanOrEqual(3);
    expect(APP).toContain('!itemNamed ? <span className="doc-line-index">');
  });

  test("the description still opens the edit sheet from the summary row", () => {
    expect(APP.split('className="doc-line-summary"').length - 1).toBeGreaterThanOrEqual(3);
    expect(APP).toContain("doc-line-desc-hint");
  });

  test("adding a row no longer forces the edit modal open", () => {
    expect(APP).not.toContain("setEditingItem(form.lineItems.length)");
  });
});

describe("item 4: long names wrap instead of truncating", () => {
  test("summary text rules no longer force nowrap/ellipsis", () => {
    const start = CSS.indexOf(".doc-line-summary-text strong");
    const rule = CSS.slice(start, CSS.indexOf("}", start));
    expect(rule).not.toContain("ellipsis");
    expect(rule).not.toContain("nowrap");
    expect(rule).toContain("overflow-wrap");
  });
});

describe("items 6+7: sticky save bar; new estimates save as an explicit draft", () => {
  test("a sticky save bar exists in the quote builder, invoice builder, and document editor", () => {
    expect(APP.split('className="doc-save-bar"').length - 1).toBe(3);
    const start = CSS.indexOf(".doc-save-bar {");
    expect(CSS.slice(start, CSS.indexOf("}", start))).toContain("position: sticky");
  });

  test("the quote builder's save is labeled Save draft in header and bar", () => {
    const builder = slice(APP, "function QuoteBuilder", "function InvoiceBuilder");
    expect(builder).toContain("saveLabel={t.saveDraft}");
    expect(builder).toContain("{save.isPending ? t.saving : t.saveDraft}");
  });
});

describe("item 8: send confirmation on the estimate detail page", () => {
  test("Send opens a confirmation popup before the send sheet", () => {
    const preview = slice(APP, "function QuotePreview", "function InvoicesScreen");
    expect(preview).toContain("setConfirmSendOpen(true)");
    expect(preview).toContain("Send this");
    expect(preview).toContain("setSendSheetOpen(true)");
  });
});

describe("item 9: create-link explainer", () => {
  test("the no-link branch explains creating does not send", () => {
    expect(APP).toContain("createLinkNote");
    expect(APP).toContain("nothing is sent to your client until you share it");
    const panel = slice(APP, "function DocumentLinkPanel", "function ClientPortalScreen");
    expect(panel).toContain("t.createLinkNote");
  });
});

describe("item 10: clients search empty state names the query", () => {
  test("searching with no match shows 'No clients match', true empty state kept", () => {
    const screen = slice(APP, "function ClientsScreen", "function ClientDetail");
    expect(screen).toContain("No clients match '");
    expect(screen).toContain("searchingClients");
    expect(screen).toContain("trueEmpty");
  });
});

describe("item 11: client Jobs tab stays client-scoped", () => {
  test("the Jobs nav button always scrolls to the client's own jobs group", () => {
    const detail = slice(APP, "function ClientDetail", "function FollowupsScreen");
    expect(detail).toContain('onClick={() => scrollToHistoryGroup("jobs", historyJobsRef)}');
    expect(detail).not.toContain('setScreen({ name: "jobs" })');
    expect(detail).toContain("No jobs for this client yet.");
  });
});

describe("item 12: client address label clarified, below the address", () => {
  test("address input precedes the label input and the label explains itself", () => {
    const form = slice(APP, "function ClientForm", "function ClientsScreen");
    const addressIdx = form.indexOf("client-address-text");
    const labelIdx = form.indexOf("client-address-label");
    expect(addressIdx).toBeGreaterThan(-1);
    expect(labelIdx).toBeGreaterThan(addressIdx);
    expect(form).toContain("Label (optional)");
    expect(form).toContain("client-address-label-hint");
  });
});

describe("item 13: job form field renamed to Job title", () => {
  test("JobFields labels the jobType input 'Job title'", () => {
    const fields = slice(APP, "function JobFields", "function JobFormScreen");
    expect(fields).toContain('"Job title"');
    expect(fields).not.toContain("<span>{t.type} *</span>");
  });
});

describe("item 14: one create-estimate action on the job overview", () => {
  test("the progress step no longer duplicates the Next-step card's Create estimate", () => {
    const detail = slice(APP, "function JobDetail", "function JobsScreen");
    expect(detail).toContain(': { key: "estimate", label: capFirst(estTerms.singular), state: flowState(1) },');
    expect(detail).toContain('"Create estimate"');
    // The step still opens the estimate once one exists.
    expect(detail).toContain('onTap: () => setScreen({ name: "quotePreview", quoteId: flowQuote.id })');
  });
});
