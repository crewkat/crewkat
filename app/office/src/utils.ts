import type { Invoice, Money, Quote } from "./types";

/** Parse a money value stored as text ("$12,500", "12500") or a number. */
export function parseMoney(value: Money): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (!value) return 0;
  const n = Number(String(value).replace(/[^0-9.-]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

const moneyFmtCents = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** Money is always shown in full with two decimals, matching the phone/PDF (audit A.12/A.13). */
export function formatMoney(value: Money): string {
  return moneyFmtCents.format(parseMoney(value));
}

export function formatDate(value: string | null | undefined): string {
  if (!value) return "—";
  const d = new Date(value.length <= 10 ? `${value}T12:00:00` : value);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return `${d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })} · ${d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
}

export function ageInDays(createdAt: string): number {
  const t = new Date(createdAt).getTime();
  if (Number.isNaN(t)) return 0;
  return Math.max(0, Math.floor((Date.now() - t) / 86_400_000));
}

export function ageLabel(createdAt: string): string {
  const days = ageInDays(createdAt);
  if (days <= 0) return "Today";
  if (days === 1) return "1 day";
  return `${days} days`;
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const first = parts[0]?.[0] ?? "?";
  const second = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? "") : "";
  return (first + second).toUpperCase();
}

/** Billing amounts arrive as integer cents; rendered via the same 2-decimal formatter. */
export function formatCents(amountCents: number, currency: string): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: (currency || "usd").toUpperCase(), minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amountCents / 100);
  } catch {
    return `$${(amountCents / 100).toFixed(2)}`;
  }
}

/** Trigger a browser download for a server-issued blob URL (job photos). */
export function downloadUrl(url: string, filename: string) {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename || "photo";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** Line-item title cap shared by every document editor (server schema max). */
export const LINE_ITEM_NAME_MAX = 160;

/** Turn an SDK action error into a short human message. */
export function cleanError(caught: unknown): string {
  const raw = caught instanceof Error ? caught.message : String(caught ?? "Something went wrong.");
  // Line-item title cap (server sentinel, Dec 2026): map it to the same
  // specific message the phone editors show.
  const nameTooLong = raw.match(/LINE_ITEM_NAME_TOO_LONG:(\d+):(\d+):(\d+)/);
  if (nameTooLong) {
    return `Line ${nameTooLong[1]} title is too long (${nameTooLong[2]}/${nameTooLong[3]} characters). Shorten it, or move the detail into the description.`;
  }
  // SDK wraps server errors as `action <name> error: <message>` or
  // `action <name> failed: <status> <body-json>`.
  const bodyMatch = raw.match(/failed: \d+ (\{.*\})\s*$/s);
  if (bodyMatch?.[1]) {
    try {
      const parsed = JSON.parse(bodyMatch[1]) as { error?: unknown };
      if (typeof parsed.error === "string" && parsed.error) return parsed.error;
    } catch { /* fall through */ }
  }
  return raw.replace(/^action \S+ (?:error: |failed: \d+ )/, "").trim() || "Something went wrong.";
}

/* ---------- Document money math ----------
   Mirrors app/client/src/financialPdf.ts (money / lineItemsTotal /
   financialTotals) line for line, so a document written from Office
   carries exactly the subtotal/total the phone editor would compute. */

/** Multi-token search (mirrors the server's searchMatches): a record
 *  matches when EVERY whitespace-separated query token appears in its
 *  combined searchable text — tokens may hit different fields, so
 *  "6410 lomand" works. A token carrying 3+ digits also matches on
 *  digits alone, so "813784" finds "(813) 784-6164". */
export function matchesSearch(text: string, rawQuery: string): boolean {
  const tokens = rawQuery.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const haystack = text.toLowerCase();
  const digits = haystack.replace(/\D/g, "");
  return tokens.every((token) => {
    if (haystack.includes(token)) return true;
    const tokenDigits = token.replace(/\D/g, "");
    return tokenDigits.length >= 3 && digits.includes(tokenDigits);
  });
}

export function moneyOf(value: string | null | undefined): number {
  const parsed = Number(String(value ?? "").replace(/[^0-9.-]/g, ""));
  return Number.isFinite(parsed) ? parsed : 0;
}

export interface TotalsItem {
  amount: string;
  quantity?: number;
  discount?: string;
  optional?: boolean;
}

export function lineTotal(item: TotalsItem): number {
  return Math.max(0, moneyOf(item.amount) * (item.quantity ?? 1) - moneyOf(item.discount ?? "0"));
}

export function lineItemsTotal(items: TotalsItem[]): number {
  return items.reduce((sum, item) => sum + lineTotal(item), 0);
}

export interface FinancialTotals {
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
}

/** Optional lines never enter the base subtotal (estimate options, 0076). */
export function financialTotals(
  items: TotalsItem[],
  discountType: "percent" | "fixed",
  discountValue: string,
  taxType: "percent" | "fixed",
  taxValue: string,
): FinancialTotals {
  const subtotal = lineItemsTotal(items.filter((item) => !item.optional));
  const discountRaw = Math.max(0, moneyOf(discountValue));
  const discount = Math.min(subtotal, discountType === "percent" ? (subtotal * discountRaw) / 100 : discountRaw);
  const taxable = Math.max(0, subtotal - discount);
  const taxRaw = Math.max(0, moneyOf(taxValue));
  const tax = taxType === "percent" ? (taxable * taxRaw) / 100 : taxRaw;
  return { subtotal, discount, tax, total: taxable + tax };
}

/** Plain "1234.56" money string — the server's normalizeMoney stores this form. */
export function moneyString(value: number): string {
  return (Math.round(value * 100) / 100).toFixed(2);
}

/**
 * Document status labels for compact feeds (Jobs / Clients document
 * lists). These mirror the Documents view's own status derivation
 * (Documents.tsx quoteStatus/invoiceStatus) so the same record reads
 * identically everywhere in Office — the feeds previously printed the
 * raw stored invoice status ("sent" / "overdue") and a reduced
 * Accepted/Sent/Draft derivation for estimates that never showed
 * Lost / Superseded / Invoiced (Office audit 2026-12-21).
 */
export function invoiceStatusLabel(inv: Invoice): string {
  if (inv.status === "paid") return "Paid";
  const overdue = inv.status === "overdue" || (inv.status === "sent" && !!inv.dueDate && inv.dueDate < todayIso() && parseMoney(inv.balanceRemaining) > 0);
  if (overdue) return "Overdue";
  if (inv.status === "sent") return "Sent";
  return "Draft";
}

export function quoteStatusLabel(q: Quote): string {
  if (q.superseded) return "Superseded";
  if (q.accepted) return "Accepted";
  if (q.automationStatus === "lost") return "Lost";
  if (q.convertedToInvoiceId) return "Invoiced";
  if (q.automationStatus === "won") return "Accepted";
  if (q.sentAt) return "Sent";
  return "Draft";
}

/** Local calendar day (matches the phone's localToday) — never UTC (audit A.16). */
export function todayIso(): string {
  return new Date().toLocaleDateString("en-CA");
}

export function isoPlusDays(days: number): string {
  const d = new Date(); d.setDate(d.getDate() + days);
  return d.toLocaleDateString("en-CA");
}

/** Read a File as raw base64 (no data: prefix) — the actions' expected form. */
export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      resolve(result.split(",")[1] ?? "");
    };
    reader.onerror = () => reject(reader.error ?? new Error("Could not read the file."));
    reader.readAsDataURL(file);
  });
}

/** Trigger a browser download for base64 bytes (canonical PDFs from getDocumentPdf). */
export function downloadBase64(base64: string, filename: string, contentType = "application/pdf") {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const blob = new Blob([bytes], { type: contentType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/** Object URL for base64 bytes (document preview iframes). Caller revokes. */
export function base64ToObjectUrl(base64: string, contentType = "application/pdf") {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  return URL.createObjectURL(new Blob([bytes], { type: contentType }));
}

/** Defensive field pickers for the loosely-typed office dashboard rows. */
export function pickString(row: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const v = row[key];
    if (typeof v === "string" && v.trim()) return v;
    if (typeof v === "number") return String(v);
  }
  return "";
}

export function pickNumber(row: Record<string, unknown>, keys: string[]): number {
  for (const key of keys) {
    const v = row[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim()) {
      const n = parseMoney(v);
      if (n !== 0 || v.trim() === "0") return n;
    }
  }
  return 0;
}

export function asRecordArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is Record<string, unknown> => !!v && typeof v === "object");
}

/* ---------- Estimate/Quote terminology (audit A.6) ---------- */
export interface EstimateTerms { singular: string; plural: string; Singular: string; Plural: string; newDoc: string; saveDoc: string; }
export function estimateTerms(convertToQuote: boolean | undefined): EstimateTerms {
  const q = convertToQuote === true;
  const singular = q ? "quote" : "estimate";
  const plural = q ? "quotes" : "estimates";
  const cap = (v: string) => v.charAt(0).toUpperCase() + v.slice(1);
  return { singular, plural, Singular: cap(singular), Plural: cap(plural), newDoc: `New ${singular}`, saveDoc: `Save ${singular}` };
}

/* ---------- Appearance (Decision 3) ---------- */
export type ThemeMode = "light" | "dark" | "system";
export type BgTheme = "none" | "ocean" | "sunset" | "forest" | "slate";
export type BgEffect = "none" | "snow" | "rain" | "clouds";
export interface AppearancePrefs { bg: BgTheme; effect: BgEffect; }
const APPEARANCE_KEY = "crewkat-office-appearance";
export function loadAppearancePrefs(): AppearancePrefs {
  try { const raw = JSON.parse(window.localStorage.getItem(APPEARANCE_KEY) ?? "{}") as Partial<AppearancePrefs>;
    return { bg: (["none","ocean","sunset","forest","slate"] as const).includes(raw.bg as BgTheme) ? raw.bg as BgTheme : "none",
             effect: (["none","snow","rain","clouds"] as const).includes(raw.effect as BgEffect) ? raw.effect as BgEffect : "none" };
  } catch { return { bg: "none", effect: "none" }; }
}
export function saveAppearancePrefs(p: AppearancePrefs) { try { window.localStorage.setItem(APPEARANCE_KEY, JSON.stringify(p)); } catch {} }
export function resolveTheme(mode: ThemeMode): "light" | "dark" {
  if (mode === "dark") return "dark";
  if (mode === "system" && typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches) return "dark";
  return "light";
}
export function applyOfficeTheme(mode: ThemeMode) {
  const resolved = resolveTheme(mode);
  if (resolved === "dark") document.documentElement.dataset.theme = "dark"; else document.documentElement.removeAttribute("data-theme");
  document.documentElement.style.colorScheme = resolved;
  return resolved;
}
export function downloadText(text: string, filename: string, type = "text/csv") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a"); a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}
