import { defineAction, z, type ActionDefinition, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, getTableColumns, gte, inArray, isNull, isTable, like, lt, lte, ne, or, sql } from "drizzle-orm";
import { gzipSync, gunzipSync, strFromU8, strToU8, zipSync } from "fflate";
import { execFile } from "node:child_process";
import { createHash, createHmac, randomInt } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { OAuth2Client } from "google-auth-library";
import * as schema from "./schema";
import { currentWeekStart, etDateString, lastWeekStart, weekDates } from "./craneWeek";
import { buildChangeOrderPdfForDocument, buildDocumentLinkPdf, type DocumentLinkPdfPayload } from "./docPdf";
import {
  changeOrderChain,
  changeOrderDisplayTitle,
  contractSummaryForJob,
  jobDocumentsOrdered,
  moneyString,
  parseMoneyLoose,
  referenceContractTitle,
} from "./changeOrders";
import {
  AUTOMATION_RECIPES,
  PRODUCTION_STAGE_LABELS,
  PRODUCTION_STAGES,
  automationEnabled,
  buildClientTimeline,
  buildJobTimeline,
  createFollowUp,
  getRecipeSettings,
  jobBudget,
  jobLastActivity,
  recordJobEvent,
  runAutomationSweep,
  shiftDateKey,
  todayKey,
} from "./wave1";
import { getQbConnection, runQuickBooksSync } from "./quickbooks";
import {
  buildWorkSummaryContent,
  buildWorkSummaryNarrative,
  parseWorkSummaryContent,
  resolveWorkSummaryRange,
  type WorkSummaryContent,
} from "./workSummaries";
import {
  buildPromoAiPrompt,
  buildSummaryPolishAiPrompt,
  buildWeeklyUpdateAiPrompt,
  buildWeeklyUpdateTemplate,
  parseAiPromoContent,
  type AiAudience,
  type AiLang,
} from "./aiPrompts";
import {
  SAFETY_TALKS,
  buildSafetySessionPdf,
  credentialBucket,
  daysUntilExpiry,
  getSafetyTalk,
  MEMBER_CREDENTIAL_TYPES,
  MEMBER_CREDENTIAL_TYPE_LABELS,
  type CredentialBucket,
} from "./safety";
import { authCodeClientResult } from "./auth-email";
import {
  OFFICE_FOUNDING_TOTAL,
  assertOfficeBillingAllows,
  officeBillingConfigured,
  officeBillingEnabled,
  officeFoundingQualification,
  officePriceIds,
} from "./officeBilling";
import { privileged } from "@space/privileged";
import { playBillingActions } from "./play-billing";
import { checkSendCap, isFeatureEnabled, platformAdminActions, recordSendAttempt, requireTeamRole } from "./platform-admin";
import {
  ACCESS_SWITCHES,
  assertAccessAllowed,
  assertRoleCan,
  effectiveAccess,
  parseAccessOverrides,
  productRoleOf,
  serializeAccessOverrides,
  type AccessOverrides,
  type EffectiveAccess,
  type ProductRole,
} from "./permissions";
import { platformAdminPhase1Actions } from "./platform-admin-phase1";
import { platformAdminPhase2Actions } from "./platform-admin-phase2";
import { invoiceFlyImportActions, canonicalInvoiceNumber, invoiceNumberNumericValue, normalizeInvoiceNumberKey } from "./invoiceImport";
import { scanListingText } from "./moderation";
import { MARKETPLACE_TERMS_VERSION } from "./marketplace-terms";
import { TERMS_OF_SERVICE_VERSION } from "./terms-of-service";
import { getVapidPublicKey, sendPushToCompany, sendPushToUser } from "./push";
import { compositeFillFields, compositeSignatureStamps, parseFillFields, parseFillValues, parseSignatureFields, serializeFillFields, serializeSignatureFields, type FillField, type FillValues, type SignatureFields, type SignatureStamp } from "../../client/src/signatureComposite";

const stageSchema = z.enum(["before", "during", "after"]);
const languageSchema = z.enum(["en", "es"]);
const loopSurfaceSchema = z.enum(["estimate", "invoice", "contract", "changeorder", "portal", "receipt", "photo"]);
const quoteThemeSchema = z.enum(["classic", "modern", "bold", "minimal"]);
const documentFontSchema = z.enum(["Inter", "helvetica", "times", "courier", "palatino"]);
const adjustmentTypeSchema = z.enum(["percent", "fixed"]);
const depositTypeSchema = z.enum(["none", "percent", "fixed"]);
const invoiceStatusSchema = z.enum(["draft", "sent", "paid", "overdue"]);
const documentKindSchema = z.enum(["invoice", "quote", "contract", "change_order", "work_summary"]);
// Work summaries (0094): the frozen snapshot shape stored on the
// work_summaries row and served verbatim on the public summary page.
const workSummaryLoadSchema = z.object({ date: z.string(), kind: z.string(), quantity: z.string(), unit: z.string(), cost: z.string(), vendor: z.string(), notes: z.string() });
const workSummaryContentSchema = z.object({
  version: z.literal(1),
  job: z.object({ id: z.number(), jobType: z.string(), clientName: z.string(), jobAddress: z.string() }),
  rangeStart: z.string(), rangeEnd: z.string(), generatedAt: z.string(),
  logs: z.array(z.object({ logDate: z.string(), crew: z.string(), hours: z.string(), notes: z.string(), blockers: z.string(), clientSummary: z.string() })),
  notes: z.array(z.object({ note: z.string(), at: z.string() })),
  photos: z.array(z.object({ id: z.number(), stage: stageSchema, caption: z.string(), url: z.string(), capturedAt: z.string() })),
  loads: z.object({ items: z.array(workSummaryLoadSchema), count: z.number(), totalCost: z.string() }),
  // AI (0098): optional composed narrative + whether it went through
  // the AI polish. Defaults keep pre-0098 snapshots parsing unchanged.
  narrative: z.string().default(""),
  polishedWithAi: z.boolean().default(false),
});
// Job loads (0095): a load / dump-run row as served to both clients.
// cost is null for a proof-only load (no linked expense row); expenseId
// points at the business_expenses row the load's cost posted through.
const jobLoadKindSchema = z.enum(["debris_haul", "concrete", "dirt", "delivery", "other"]);
const jobLoadUnitSchema = z.enum(["loads", "yards", "tons"]);
const jobLoadSchema = z.object({
  id: z.number(), jobId: z.number(), expenseId: z.number().nullable(),
  date: z.string(), kind: jobLoadKindSchema, quantity: z.string(), unit: jobLoadUnitSchema,
  cost: z.string().nullable(), vendor: z.string(), notes: z.string(),
  photoUrl: z.string().nullable(), photoFilename: z.string(),
  loggedByUserId: z.number().nullable(), loggedByName: z.string(),
  attested: z.boolean(), attestedAt: z.string().nullable(),
  createdAt: z.string(), updatedAt: z.string(),
});
const jobLoadPhotoFields = {
  photoFilename: z.string().max(240).default(""),
  photoContentType: z.enum(["", "image/jpeg", "image/png", "image/webp"]).default(""),
  photoDataBase64: z.string().max(20_000_000).default(""),
};
const jobLoadInputSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  kind: jobLoadKindSchema,
  quantity: z.string().trim().min(1).max(80),
  unit: jobLoadUnitSchema,
  cost: z.string().trim().max(80).default(""),
  vendor: z.string().trim().max(160).default(""),
  notes: z.string().trim().max(1000).default(""),
  attested: z.boolean().default(false),
  ...jobLoadPhotoFields,
});
const workSummarySummarySchema = z.object({
  id: z.number(), jobId: z.number(), rangeStart: z.string(), rangeEnd: z.string(),
  preset: z.enum(["today", "this_week", "custom"]), createdAt: z.string(),
  logCount: z.number(), photoCount: z.number(), loadCount: z.number(),
  link: z.object({ hint: z.string(), shortCode: z.string().nullable(), expiresAt: z.string(), expired: z.boolean(), viewCount: z.number(), firstViewedAt: z.string().nullable(), lastViewedAt: z.string().nullable(), createdAt: z.string() }).nullable(),
});
// 0081: one saved address on a client profile. `primary` marks the entry
// whose address mirrors into the legacy single `address` field.
const clientAddressSchema = z.object({ label: z.string(), address: z.string(), primary: z.boolean() });
const clientSchema = z.object({ id: z.number(), name: z.string(), phone: z.string(), email: z.string(), address: z.string(), addresses: z.array(clientAddressSchema), notes: z.string(), tags: z.array(z.string()), referredByClientId: z.number().nullable(), referredByName: z.string().nullable(), referralCount: z.number(), jobCount: z.number(), quoteCount: z.number(), totalInvoiced: z.number(), totalPaid: z.number(), balanceDue: z.number(), invoiceCount: z.number(), paymentPercent: z.number(), lastInvoiceAt: z.string(), lastPaymentAt: z.string(), createdAt: z.string(), updatedAt: z.string() });
const jobSchema = z.object({
  id: z.number(), clientId: z.number().nullable(), clientName: z.string(), clientPhone: z.string(), clientEmail: z.string(), jobAddress: z.string(), jobType: z.string(), notes: z.string(), jobDate: z.string(), appointmentAt: z.string(), amountDue: z.string(), contractSum: z.string(), dueDate: z.string(), depositAmount: z.string(), paymentNotes: z.string(), galleryPick: z.boolean(), photoCount: z.number(), requiredPhotoStages: z.array(stageSchema), photoCompleteness: z.number(), completedAt: z.string().nullable(), completionOverrideNote: z.string(), productionStage: z.enum(["scheduled", "in_progress", "punch_list", "complete", "paid_in_full"]).default("scheduled"), createdAt: z.string(), updatedAt: z.string(),
});
const photoSchema = z.object({
  id: z.number(), jobId: z.number(), stage: stageSchema, caption: z.string(), filename: z.string(), contentType: z.string(), url: z.string(), galleryPick: z.boolean(), excludeFromSocial: z.boolean(), annotatedFromId: z.number().nullable(), capturedAt: z.string(), createdAt: z.string(),
});
// Signature placement (0078): page-relative field boxes on an uploaded
// PDF. Shared shape for document payloads, the public link (client fields
// only), and the save action.
const signaturePlacementSchema = z.object({
  page: z.number().int().min(1).max(500),
  xPct: z.number().min(0).max(1), yPct: z.number().min(0).max(1),
  wPct: z.number().gt(0).max(1), hPct: z.number().gt(0).max(1),
});
const signatureFieldsSchema = z.object({
  clientSignature: signaturePlacementSchema.optional(),
  clientDate: signaturePlacementSchema.optional(),
  contractorSignature: signaturePlacementSchema.optional(),
  contractorDate: signaturePlacementSchema.optional(),
});
// Fill-in fields (0082): sender-placed text / initials / checkbox fields
// on an uploaded PDF. Same placement numbers as the signature fields;
// `value` / `checked` carry the contractor-role prefill.
const fillFieldSchema = z.object({
  id: z.string().min(1).max(40).regex(/^[a-z0-9-]+$/),
  kind: z.enum(["text", "initials", "checkbox"]),
  role: z.enum(["client", "contractor"]),
  label: z.string().trim().max(80),
  required: z.boolean(),
  page: signaturePlacementSchema.shape.page,
  xPct: signaturePlacementSchema.shape.xPct,
  yPct: signaturePlacementSchema.shape.yPct,
  wPct: signaturePlacementSchema.shape.wPct,
  hPct: signaturePlacementSchema.shape.hPct,
  value: z.string().max(500).optional(),
  checked: z.boolean().optional(),
});
const fillFieldsSchema = z.array(fillFieldSchema).max(30);
const fillValuesSchema = z.record(z.string().max(40), z.union([z.string().max(500), z.boolean()]));
const documentSchema = z.object({
  id: z.number(), jobId: z.number(), kind: z.enum(["contract", "change_order"]), status: z.enum(["draft", "signed"]).default("signed"), title: z.string(), bodyText: z.string(), originalFilename: z.string(), originalUrl: z.string().nullable(), description: z.string(), amount: z.string(), signerName: z.string(), signatureUrl: z.string(), signedAt: z.string(), clientSignerName: z.string(), clientSignedAt: z.string().nullable(), clientSignatureHash: z.string(), signedPdfUrl: z.string().nullable(),
  // Change-order documents (Danny 2026-10-21): the CO's derived number,
  // its formal display title ("Change Order #N — <scope>"; the plain
  // title for contracts), and its contract-sum chain lines — all
  // computed server-side in changeOrders.ts (null/"" for contracts).
  coNumber: z.number().nullable().default(null),
  displayTitle: z.string().default(""),
  contractSumBefore: z.string().default(""),
  newContractSum: z.string().default(""),
  signatureFields: signatureFieldsSchema,
  fillFields: fillFieldsSchema.default([]),
  fillValues: fillValuesSchema.default({}),
  // Link view state (Danny 2026-10-18): the document's ACTIVE client link
  // (latest non-revoked document_links row), or null when no link exists —
  // list rows show Opened/Awaiting from this without opening the detail.
  linkView: z.object({ viewCount: z.number(), firstViewedAt: z.string().nullable() }).nullable(),
});
const punchItemSchema = z.object({ id: z.number(), jobId: z.number(), text: z.string(), completed: z.boolean() });
const punchSignoffSchema = z.object({ id: z.number(), jobId: z.number(), customerName: z.string(), customerSignatureUrl: z.string(), contractorName: z.string(), contractorSignatureUrl: z.string(), signedAt: z.string() });
// Wave 1 (Office): shared payload shapes for the Production Board,
// the follow-up queue, budget-vs-actual, and the unified timeline.
const productionStageSchema = z.enum(["scheduled", "in_progress", "punch_list", "complete", "paid_in_full"]);
const boardJobSchema = z.object({
  id: z.number(), clientId: z.number().nullable(), clientName: z.string(), jobType: z.string(), jobAddress: z.string(), jobDate: z.string(),
  productionStage: productionStageSchema,
  contractSum: z.string(), invoiced: z.string(), paid: z.string(),
  marginPercent: z.number().nullable(), lowMargin: z.boolean(), hasCosts: z.boolean(),
  lastActivityAt: z.string(), idleDays: z.number(), stuck: z.boolean(),
  reviewRequestedAt: z.string().nullable(),
});
const followUpItemSchema = z.object({
  id: z.number(), title: z.string(), body: z.string(), dueDate: z.string(),
  status: z.enum(["open", "done"]), source: z.enum(["manual", "automation"]), recipe: z.string(),
  assigneeUserId: z.number().nullable(), assigneeName: z.string(),
  leadId: z.number().nullable(), leadName: z.string(),
  jobId: z.number().nullable(), jobLabel: z.string(),
  clientId: z.number().nullable(), clientName: z.string(),
  invoiceId: z.number().nullable(), invoiceNumber: z.string(), amount: z.string().nullable(),
  overdue: z.boolean(), createdAt: z.string(), completedAt: z.string().nullable(),
});
const jobBudgetSchema = z.object({
  contract: z.string(), invoiced: z.string(), paid: z.string(), costs: z.string(),
  materials: z.string(), labor: z.string(), expenses: z.string(), subcontractors: z.string(),
  hasCosts: z.boolean(), marginPercent: z.number().nullable(), lowMargin: z.boolean(),
});
const timelineEventSchema = z.object({ id: z.string(), kind: z.string(), title: z.string(), body: z.string(), at: z.string() });
const automationRecipeSchema = z.object({ key: z.string(), label: z.string(), description: z.string(), enabled: z.boolean() });
const progressSchema = z.object({ id: z.number(), jobId: z.number(), dayNumber: z.number(), note: z.string(), photoIds: z.array(z.number()), status: z.enum(["draft", "sent"]), createdAt: z.string(), updatedAt: z.string() });
// amount may be blank: a description-only line (e.g. a materials list the
// contractor does not price out) is valid and normalizes to "0.00" in
// normalizeLineItems. Requiring min(1) here rejected the whole save with a
// generic error (field report 2026-10-14, EST0016).
// Estimate options (0076): a line may carry a stable `id` and an `optional`
// flag. Optional lines are real priced line items (never lump sums) that sit
// outside the quote's base total until the client selects them on the client
// page. Both fields are optional in the schema so every pre-0076 payload and
// stored document keeps validating exactly as before.
const quoteItemSchema = z.object({ description: z.string().trim().max(5000), amount: z.string().trim().max(80), name: z.string().trim().max(160).optional(), quantity: z.number().min(0).max(100000).optional(), discount: z.string().trim().max(80).optional(), unit: z.enum(["none", "days", "hours"]).optional(), id: z.string().trim().max(80).optional(), optional: z.boolean().optional(), isTitle: z.boolean().optional() });
// Headline lines (Danny 2026-11-09): a line with isTitle carries its text
// in `name` and an empty description — the one case where a description
// may be empty, which is why the base schema no longer mins description
// at 1. The content rule (a line needs a name, a description, or headline
// text — the builders' own save gate) rides on the REQUEST schemas only;
// response schemas stay unrefined so stored documents always parse.
const lineItemContentCheck = (item: { name?: string; description: string }, ctx: z.RefinementCtx) => {
  if ((item.name ?? "").trim() || item.description.trim()) return;
  ctx.addIssue({ code: "custom", message: "A line item needs a name, a description, or headline text." });
};
const quoteItemRequestSchema = quoteItemSchema.superRefine(lineItemContentCheck);
const materialItemSchema = z.object({ name: z.string().trim().min(1).max(300), qty: z.string().trim().max(40), unit: z.string().trim().max(40), checked: z.boolean() });
const invoiceItemSchema = quoteItemSchema.extend({
  name: z.string().trim().max(160).default(""),
  quantity: z.number().min(0).max(100000).default(1),
  discount: z.string().trim().max(80).default("0"),
  unit: z.enum(["none", "days", "hours"]).default("none"),
});
const invoiceItemRequestSchema = invoiceItemSchema.superRefine(lineItemContentCheck);
const documentVisibilitySchema = z.object({ showTaxLine: z.boolean(), showDiscountLine: z.boolean(), showPaidLine: z.boolean(), showPaymentTerms: z.boolean(), showFooterNotes: z.boolean(), showLogo: z.boolean(), showCompanyInfo: z.boolean() });
const customizeJsonSchema = z.string().max(5_000_000).refine((value) => { try { JSON.parse(value); return true; } catch { return false; } }, "Invalid document customization.");
// Estimate options (0076): shared shapes for the accepted-options snapshot
// and the client-facing option rows (doc link + portal payloads).
const acceptedOptionsSchema = z.object({ items: z.array(z.object({ key: z.string(), name: z.string(), description: z.string(), amount: z.string(), quantity: z.number(), discount: z.string(), unit: z.string() })), optionsTotal: z.string(), totalWithOptions: z.string(), acceptedAt: z.string() });
const quoteOptionRowSchema = z.object({ key: z.string(), name: z.string(), description: z.string(), amount: z.string(), quantity: z.number(), lineTotal: z.string() });
const financialFieldsSchema = z.object({ subtotal: z.string(), discountType: adjustmentTypeSchema, discountValue: z.string(), taxType: adjustmentTypeSchema, taxValue: z.string(), total: z.string(), depositType: depositTypeSchema, depositValue: z.string(), footnote: z.string(), theme: quoteThemeSchema, font: documentFontSchema, accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/), customizeJson: customizeJsonSchema }).extend(documentVisibilitySchema.shape);
const quoteSchema = z.object({ id: z.number(), clientId: z.number().nullable(), clientName: z.string(), clientPhone: z.string(), clientEmail: z.string(), jobAddress: z.string(), shippingAddress: z.string(), jobType: z.string(), lineItems: z.array(quoteItemSchema), optionSelection: z.object({ selectedKeys: z.array(z.string()), accepted: acceptedOptionsSchema.nullable() }), materials: z.array(materialItemSchema), expiryDate: z.string(), sentAt: z.string(), automationStatus: z.enum(["awaiting", "won", "lost"]), lostReason: z.enum(["price", "timing", "competitor", "no_response", "other"]).nullable(), lostNote: z.string(), jobId: z.number().nullable(), seriesId: z.number(), parentQuoteId: z.number().nullable(), versionNumber: z.number(), superseded: z.boolean(), accepted: z.boolean(), convertedToInvoiceId: z.number().nullable(), createdAt: z.string(), updatedAt: z.string() }).extend(financialFieldsSchema.shape);
const paymentSchema = z.object({ id: z.number(), invoiceId: z.number(), amount: z.string(), paymentDate: z.string(), method: z.string(), note: z.string(), createdAt: z.string(), online: z.boolean() });
const invoiceSchema = z.object({ id: z.number(), invoiceNumber: z.string(), quoteId: z.number().nullable(), jobId: z.number().nullable(), clientId: z.number().nullable(), clientName: z.string(), clientPhone: z.string(), clientEmail: z.string(), jobAddress: z.string(), shippingAddress: z.string(), jobType: z.string(), lineItems: z.array(invoiceItemSchema), issueDate: z.string(), dueDate: z.string(), status: invoiceStatusSchema, recurringFrequency: z.enum(["none", "daily", "weekly", "monthly", "quarterly"]), nextDueDate: z.string(), seriesId: z.number(), parentInvoiceId: z.number().nullable(), recurringEndDate: z.string(), recurringCancelled: z.boolean(), paidToDate: z.string(), paidApplied: z.string(), credit: z.string(), balanceRemaining: z.string(), lateFeeAccrued: z.string(), totalWithLateFee: z.string(), cardPaymentsEnabled: z.boolean(), cardFeeEnabled: z.boolean(), cardFeeCents: z.number(), payments: z.array(paymentSchema), createdAt: z.string(), updatedAt: z.string() }).extend(financialFieldsSchema.shape);
const timeEntrySchema = z.object({ id: z.number(), jobId: z.number(), crewMember: z.string(), startedAt: z.string(), endedAt: z.string().nullable(), note: z.string(), durationSeconds: z.number() });
const receiptSchema = z.object({ id: z.number(), jobId: z.number(), vendor: z.string(), amount: z.string(), purchaseDate: z.string(), note: z.string(), filename: z.string(), url: z.string(), createdAt: z.string() });
// Portal shared files (0083): view-only job files. sharedWithClient is the
// contractor-side flag; the portal payload carries its own slimmer shape.
const jobFileSchema = z.object({ id: z.number(), jobId: z.number(), title: z.string(), filename: z.string(), contentType: z.string(), sizeBytes: z.number(), sharedWithClient: z.boolean(), url: z.string(), createdAt: z.string() });
const crewTaskSchema = z.object({ id: z.number(), jobId: z.number(), text: z.string(), completed: z.boolean(), createdAt: z.string(), updatedAt: z.string() });
const voiceNoteSchema = z.object({ id: z.number(), jobId: z.number(), title: z.string(), url: z.string(), durationSeconds: z.number(), createdAt: z.string() });
const certificateSchema = z.object({ id: z.number(), jobId: z.number(), completionDate: z.string(), warrantyTerms: z.string(), createdAt: z.string(), updatedAt: z.string() });
const settingsInputSchema = z.object({ companyName: z.string().trim().max(180), licenseNumber: z.string().trim().max(80), phone: z.string().trim().max(80), email: z.string().trim().email().max(200).or(z.literal("")), website: z.string().trim().max(300), address: z.string().trim().max(500), profileDescription: z.string().trim().max(3000), services: z.string().trim().max(1000).default(""), serviceArea: z.string().trim().max(500), facebookUrl: z.string().trim().max(600), instagramUrl: z.string().trim().max(600), youtubeUrl: z.string().trim().max(600), reviewUrl: z.string().trim().max(600), paymentInstructions: z.string().trim().max(1500), quoteFollowUpDays: z.number().int().min(1).max(60), offersFreeEstimates: z.boolean(), socialWatermark: z.boolean(), language: languageSchema, accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/), themeMode: z.enum(["light", "dark", "system"]), uiAccent: z.enum(["orange", "blue", "green", "purple", "red"]), defaultQuoteTheme: quoteThemeSchema, defaultDocumentFont: documentFontSchema, defaultShowTaxLine: z.boolean(), defaultShowDiscountLine: z.boolean(), defaultShowPaidLine: z.boolean(), defaultShowPaymentTerms: z.boolean(), defaultShowFooterNotes: z.boolean(), defaultShowLogo: z.boolean(), defaultShowCompanyInfo: z.boolean(), defaultCustomizeJson: customizeJsonSchema, defaultFootnote: z.string().trim().max(3000), warrantyTerms: z.string().trim().max(5000), hourlyCostRate: z.string().trim().max(80), lateFeeType: z.enum(["flat","percent"]), lateFeeValue: z.string().trim().max(80), lateFeeGraceDays: z.number().int().min(0).max(365), costAlertPercent: z.number().int().min(50).max(100), paymentRemindersEnabled: z.boolean(), onlineSignatureEnabled: z.boolean(), overdueInvoiceRemindersEnabled: z.boolean(), overdueReminderDays: z.number().int().min(1).max(90), invoiceGroupBy: z.enum(["creation_date", "due_date", "client"]), addShippingAddress: z.boolean(), addJobSiteAddress: z.boolean(), convertToQuote: z.boolean(), notificationsEnabled: z.boolean(), notifyNewMessage: z.boolean().default(true), notifyDocSigned: z.boolean().default(true), notifyInvoiceViewed: z.boolean().default(true), notifyEstimateViewed: z.boolean().default(true), notifyContractViewed: z.boolean().default(true), reviewRequestsEnabled: z.boolean().default(false), reviewRequestDelayDays: z.number().int().min(0).max(30).default(3), weeklyProgressEnabled: z.boolean().default(false), simpleMode: z.boolean() });
const settingsSchema = settingsInputSchema.extend({ logoUrl: z.string().nullable(), coverUrl: z.string().nullable() });
const clientAddressInputSchema = z.object({ label: z.string().trim().max(60).default(""), address: z.string().trim().max(240).default(""), primary: z.boolean().default(false) });
const clientInputSchema = z.object({ name: z.string().trim().min(1).max(160), phone: z.string().trim().max(80), email: z.string().trim().email().max(200).or(z.literal("")), address: z.string().trim().max(240), addresses: z.array(clientAddressInputSchema).max(20).default([]), notes: z.string().trim().max(2000), tags: z.array(z.string().trim().min(1).max(40)).max(12).default([]), referredByClientId: z.number().int().positive().nullable().default(null) });

// Client tags are stored as a JSON array in clients.tags. Normalizes to
// unique, trimmed tags (case-insensitive dedupe, first-seen casing kept).
function normalizeClientTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    if (typeof raw !== "string") continue;
    const tag = raw.trim();
    if (!tag || tag.length > 40) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= 12) break;
  }
  return out;
}
function parseClientTags(raw: unknown): string[] {
  if (Array.isArray(raw)) return normalizeClientTags(raw);
  if (typeof raw !== "string" || !raw) return [];
  try { return normalizeClientTags(JSON.parse(raw)); } catch { return []; }
}
/** Name hygiene on save (audit Batch 2): trim + collapse whitespace
 * always; title-case ONLY an ALL-CAPS name (one with cased letters but
 * no lowercase at all), so "DEBBIE JONES ANDREWS" becomes "Debbie Jones
 * Andrews" while "McDonald", "O'Brien", and "de la Cruz" pass through
 * untouched. */
function normalizeClientName(raw: string): string {
  const collapsed = raw.trim().replace(/\s+/g, " ");
  if (!collapsed || !/[A-Za-z]/.test(collapsed) || /[a-z]/.test(collapsed)) return collapsed;
  return collapsed.toLowerCase().replace(/(^|[\s\-'])(\p{L})/gu, (_m, sep: string, ch: string) => sep + ch.toUpperCase());
}

/** List/global search (Danny 2026-11-01): a record matches when EVERY
 *  whitespace-separated query token appears somewhere in its combined
 *  searchable text — tokens may hit different fields, so "6410 lomand"
 *  and "eric tampa" work. A token carrying 3+ digits also matches on
 *  digits alone, so "813784" or "784-6164" finds "(813) 784-6164".
 *  Single-token queries behave like the old substring search, plus the
 *  phone-digit bonus. An empty query matches everything. */
function searchMatches(values: (string | null | undefined)[], rawQuery: string): boolean {
  const tokens = rawQuery.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const text = values.filter(Boolean).join(" ").toLowerCase();
  const digits = text.replace(/\D/g, "");
  return tokens.every((token) => {
    if (text.includes(token)) return true;
    const tokenDigits = token.replace(/\D/g, "");
    return tokenDigits.length >= 3 && digits.includes(tokenDigits);
  });
}
type ClientAddress = { label: string; address: string; primary: boolean };
// Dedup/comparison key for saved addresses: case-insensitive, whitespace
// collapsed. Two entries with the same key are the same address.
function clientAddressKey(address: string): string {
  return address.trim().replace(/\s+/g, " ").toLowerCase();
}
// Client saved addresses (0081) live as a JSON array in clients.addresses_json.
// Normalizes to: trimmed entries, empty addresses dropped, exact-address
// duplicates removed (first label wins), capped at 20, and exactly one
// primary whenever the list is non-empty (the first flagged entry wins;
// if none is flagged the first entry becomes primary).
function normalizeClientAddresses(list: unknown): ClientAddress[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: ClientAddress[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as { label?: unknown; address?: unknown; primary?: unknown };
    const address = typeof entry.address === "string" ? entry.address.trim().slice(0, 240) : "";
    if (!address) continue;
    const key = clientAddressKey(address);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ label: typeof entry.label === "string" ? entry.label.trim().slice(0, 60) : "", address, primary: entry.primary === true });
    if (out.length >= 20) break;
  }
  if (out.length > 0) {
    const primaryIndex = out.findIndex((entry) => entry.primary);
    out.forEach((entry, index) => { entry.primary = index === (primaryIndex >= 0 ? primaryIndex : 0); });
  }
  return out;
}
// Reads a client row's saved addresses. Rows written before 0081 (or with
// an empty/corrupt list) fall back to the legacy single address as the one
// primary entry, so readers always see the profile's address in the list.
function parseClientAddresses(raw: unknown, legacyAddress: string): ClientAddress[] {
  let parsed: unknown = null;
  if (typeof raw === "string" && raw) { try { parsed = JSON.parse(raw); } catch { parsed = null; } }
  const list = normalizeClientAddresses(parsed);
  if (list.length > 0) return list;
  const legacy = (legacyAddress ?? "").trim();
  return legacy ? [{ label: "", address: legacy, primary: true }] : [];
}
function clientAddressesOf(row: { addressesJson?: string | null; address: string }): ClientAddress[] {
  return parseClientAddresses(row.addressesJson ?? "[]", row.address);
}
/** The ONE overdue definition (audit Batch 2): not paid, a due date in
 * the past, and money still owed. Surfaces that skipped the balance
 * check flagged settled invoices as overdue. */
function isInvoiceOverdue(row: { status: string; dueDate: string; total: string }, paidSum: number, today: string): boolean {
  return row.status !== "paid" && row.dueDate !== "" && row.dueDate < today && Number(String(row.total).replace(/[^0-9.-]/g, "") || 0) - paidSum > 0.005;
}

/**
 * Batch 5 #3: client money totals under the ONE money rule (Batch 2) —
 * every figure is summed from invoiceShape, so a client's numbers can
 * only agree with the invoice list: invoiced = totalWithLateFee,
 * paid = paidApplied (an overpayment becomes credit on the invoice,
 * never inflated "paid" here), balance = balanceRemaining. Also
 * surfaces the most recent invoice / payment dates for the client
 * screen's at-a-glance strip.
 */
function clientMoneyTotals(
  invoiceRows: Array<typeof schema.invoices.$inferSelect>,
  paymentRows: Array<typeof schema.payments.$inferSelect>,
  fee: { type: "flat" | "percent"; value: number; graceDays: number },
): { totalInvoiced: number; totalPaid: number; balanceDue: number; lastInvoiceAt: string; lastPaymentAt: string } {
  const round = (n: number) => Math.round(n * 100) / 100;
  let totalInvoiced = 0;
  let totalPaid = 0;
  let balanceDue = 0;
  let lastInvoiceAt = "";
  let lastPaymentAt = "";
  for (const row of invoiceRows) {
    const shaped = invoiceShape(row, paymentRows.filter((p) => p.invoiceId === row.id), fee);
    totalInvoiced += Number(shaped.totalWithLateFee);
    totalPaid += Number(shaped.paidApplied);
    balanceDue += Number(shaped.balanceRemaining);
    const issued = row.issueDate || row.createdAt.toISOString().slice(0, 10);
    if (issued > lastInvoiceAt) lastInvoiceAt = issued;
  }
  for (const p of paymentRows) if (p.paymentDate > lastPaymentAt) lastPaymentAt = p.paymentDate;
  return { totalInvoiced: round(totalInvoiced), totalPaid: round(totalPaid), balanceDue: round(balanceDue), lastInvoiceAt, lastPaymentAt };
}

/** The late-fee config listInvoices uses (settings row 1) — shared so
 * client totals are computed with the same fee as the invoice list. */
async function lateFeeConfig(db: AiDb): Promise<{ type: "flat" | "percent"; value: number; graceDays: number }> {
  const setting = (await db.select().from(schema.settings).where(eq(schema.settings.id, 1)).limit(1))[0];
  return { type: setting?.lateFeeType ?? "flat", value: Number(setting?.lateFeeValue ?? 0), graceDays: setting?.lateFeeGraceDays ?? 0 } as { type: "flat" | "percent"; value: number; graceDays: number };
}
const leadStageSchema = z.enum(["new", "contacted", "quoted", "won", "lost"]);
const appointmentSchema = z.object({ id: z.number(), jobId: z.number().nullable(), clientId: z.number().nullable(), clientName: z.string(), clientPhone: z.string(), startsAt: z.string(), notes: z.string(), exteriorWork: z.boolean(), status: z.enum(["scheduled", "confirmed", "on_my_way", "arrived", "completed", "cancelled"]), crewMember: z.string(), etaMinutes: z.number().nullable(), hasShareLink: z.boolean() });
const priceBookSchema = z.object({ id: z.number(), name: z.string(), description: z.string(), unitPrice: z.string(), createdAt: z.string() });
const templateSchema = z.object({ id: z.number(), name: z.string(), lineItems: z.array(quoteItemSchema), isStarter: z.boolean(), createdAt: z.string() });
const mileageSchema = z.object({ id: z.number(), tripDate: z.string(), fromLocation: z.string(), toLocation: z.string(), miles: z.string(), jobId: z.number().nullable(), jobName: z.string().nullable(), purpose: z.string(), createdAt: z.string() });
const expenseSchema = z.object({ id: z.number(), expenseDate: z.string(), vendor: z.string(), amount: z.string(), category: z.string(), jobId: z.number().nullable(), jobName: z.string().nullable(), supplierId: z.number().nullable(), note: z.string(), createdAt: z.string() });
const subcontractorSchema = z.object({ id: z.number(), jobId: z.number(), name: z.string(), trade: z.string(), phone: z.string(), agreedAmount: z.string(), paidToDate: z.string(), balance: z.number(), createdAt: z.string() });
const shareImageSchema = z.object({ id: z.number(), jobId: z.number(), beforePhotoId: z.number(), afterPhotoId: z.number(), branded: z.boolean(), filename: z.string(), url: z.string(), createdAt: z.string() });
// Photo Proof Pack (0080): a Before/After pair hydrated with both photos.
const photoPairPhotoSchema = z.object({ id: z.number(), stage: stageSchema, caption: z.string(), url: z.string() });
const photoPairSchema = z.object({ id: z.number(), jobId: z.number(), label: z.string(), before: photoPairPhotoSchema, after: photoPairPhotoSchema, createdAt: z.string() });
const leadSchema = z.object({ id: z.number(), name: z.string(), phone: z.string(), email: z.string(), address: z.string(), serviceType: z.string(), preferredContactTime: z.string(), source: z.string(), notes: z.string(), stage: leadStageSchema, estimatedValue: z.string(), projectSize: z.enum(["small","medium","large"]), engagement: z.enum(["slow","normal","fast"]), score: z.number(), clientId: z.number().nullable(), quoteId: z.number().nullable(), createdAt: z.string() });
// 0087 (Office CRM): one entry on a lead's activity timeline.
const leadActivityKindSchema = z.enum(["note", "call", "email", "text", "stage", "system"]);
const leadActivitySchema = z.object({ id: z.number(), leadId: z.number(), kind: leadActivityKindSchema, body: z.string(), createdAt: z.string() });
const selectionSchema = z.object({ id: z.number(), jobId: z.number(), category: z.string(), item: z.string(), vendor: z.string(), photoUrl: z.string().nullable(), approvalStatus: z.enum(["pending", "approved", "rejected"]), leadTimeDays: z.number(), estimatedCost: z.string(), actualCost: z.string(), createdAt: z.string() });
const dailyLogSchema = z.object({ id: z.number(), jobId: z.number(), logDate: z.string(), crew: z.string(), hours: z.string(), photoIds: z.array(z.number()), notes: z.string(), blockers: z.string(), clientSummary: z.string(), sharedWithClient: z.boolean(), createdAt: z.string() });
const internalNoteSchema = z.object({ id: z.number(), jobId: z.number().nullable(), clientId: z.number().nullable(), note: z.string(), reminderDate: z.string(), completed: z.boolean(), createdAt: z.string() });
const milestoneSchema = z.object({ id: z.number(), jobId: z.number(), invoiceId: z.number().nullable(), invoiceNumber: z.string().nullable(), invoiceStatus: invoiceStatusSchema.nullable(), label: z.string(), amount: z.string(), percentage: z.string(), dueDate: z.string(), status: z.enum(["pending", "paid"]), createdAt: z.string() });
const marketplaceCategorySchema = z.enum(["kitchens", "bathrooms", "plumbing", "electrical", "hvac", "roofing", "tile_flooring", "painting", "concrete", "landscaping", "handyman", "equipment", "materials", "other"]);
const moderationStatusSchema = z.enum(["active", "auto_rejected", "pending_review", "removed"]);
type ModerationStatus = z.infer<typeof moderationStatusSchema>;
const marketplacePhotoSchema = z.object({ id: z.number(), url: z.string(), filename: z.string() });
// Build 0.7: ZIP code is required on every marketplace listing (drives the
// radius filter). Accepts ZIP+4, normalized to 5 digits by normalizeZipCode.
export const marketplaceZipCodeSchema = z.string().trim().regex(/^\d{5}(-\d{4})?$/, "Enter a valid 5-digit ZIP code.");
export function normalizeZipCode(zip: string): string { return zip.trim().slice(0, 5); }
const marketplaceListingSchema = z.object({ id: z.number(), title: z.string(), category: marketplaceCategorySchema, intent: z.enum(["need", "offer"]), neededBy: z.string(), employmentType: z.enum(["full_time", "part_time", "temporary"]), payUnit: z.enum(["hourly", "salary"]), priceKind: z.enum(["amount", "free", "contact"]), price: z.string(), originalPrice: z.string(), description: z.string(), serviceArea: z.string(), zipCode: z.string(), companyName: z.string(), companyPhone: z.string(), contactUnlocked: z.boolean(), verified: z.boolean(), bookable: z.boolean(), dailyRate: z.string(), promoted: z.boolean(), featured: z.boolean(), featuredUntil: z.string().nullable(), isMine: z.boolean(), moderationStatus: moderationStatusSchema, photos: z.array(marketplacePhotoSchema), justListed: z.boolean(), createdAt: z.string(), updatedAt: z.string() });
const marketplaceMessageSchema = z.object({ id: z.number(), conversationId: z.number(), body: z.string(), imageUrl: z.string().nullable(), imageFilename: z.string(), outgoing: z.boolean(), senderName: z.string(), createdAt: z.string() });
const marketplaceInboxRowSchema = z.object({ id: z.number(), listingId: z.number(), listingTitle: z.string(), otherPartyName: z.string(), lastMessage: z.string(), lastMessageAt: z.string(), unreadCount: z.number(), isInquiry: z.boolean().default(false) });
const marketplaceBookingSchema = z.object({ id: z.number(), listingId: z.number(), startDate: z.string(), endDate: z.string(), note: z.string(), status: z.enum(["requested", "confirmed", "declined"]), createdAt: z.string() });

function jobShape(row: typeof schema.jobs.$inferSelect, photoCount = 0, photoStages: string[] = []) {
  const requiredPhotoStages = row.requiredPhotoStages.split(",").filter((stage): stage is "before"|"during"|"after" => stage === "before" || stage === "during" || stage === "after");
  const complete = requiredPhotoStages.filter((stage) => photoStages.includes(stage)).length;
  return { id: row.id, clientId: row.clientId, clientName: row.clientName, clientPhone: row.clientPhone, clientEmail: row.clientEmail, jobAddress: row.jobAddress, jobType: row.jobType, notes: row.notes, jobDate: row.jobDate, appointmentAt: row.appointmentAt, amountDue: row.amountDue, contractSum: row.contractSum, dueDate: row.dueDate, depositAmount: row.depositAmount, paymentNotes: row.paymentNotes, galleryPick: row.galleryPick, photoCount, requiredPhotoStages, photoCompleteness: requiredPhotoStages.length ? Math.round(complete / requiredPhotoStages.length * 100) : 100, completedAt: row.completedAt?.toISOString() ?? null, completionOverrideNote: row.completionOverrideNote, productionStage: row.productionStage ?? "scheduled", createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() };
}
function normalizedPhone(value: string) { return value.replace(/\D/g, ""); }
function normalizeMoney(value: string, emptyValue = "") {
  const cleaned = value.replace(/[$,\s]/g, "");
  if (!cleaned) return emptyValue;
  const amount = Number(cleaned);
  if (!Number.isFinite(amount)) throw new Error("Enter a valid amount.");
  return amount.toFixed(2);
}

// Defensive coercions for reporting queries: legacy or hand-edited rows can
// carry nulls or full ISO timestamps where the client expects plain strings.
// Used by getAutomationCenter so Home can never fail on odd row shapes.
function safeText(value: unknown): string { return value == null ? "" : String(value); }
function safeMoney(value: unknown): number { const n = Number(safeText(value).replace(/[^0-9.-]/g, "") || 0); return Number.isFinite(n) ? n : 0; }
function dateOnlyString(value: unknown): string { const m = /^(\d{4}-\d{2}-\d{2})/.exec(safeText(value)); return m?.[1] ?? ""; }
// Optional client-supplied calendar day (YYYY-MM-DD in the user's timezone)
// for actions that stamp user-visible dates. Falls back to the server UTC day
// only when the client does not send one.
const clientTodaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional();
function clientToday(args: { today?: string }): string {
  return args.today ?? new Date().toISOString().slice(0, 10);
}
function normalizeLineItems(items: Array<{ name?: string; description: string; amount: string; quantity?: number; discount?: string; unit?: "none" | "days" | "hours"; id?: string; optional?: boolean; isTitle?: boolean }>) {
  return items.map((item) => ({
    name: item.name?.trim() ?? "",
    // Headline lines store an empty description by definition — their
    // text is the name — so a stray description never survives on one.
    description: item.isTitle ? "" : item.description.trim(),
    amount: normalizeMoney(item.amount, "0.00"),
    quantity: Number.isFinite(item.quantity) ? Math.max(0, item.quantity ?? 1) : 1,
    discount: normalizeMoney(item.discount ?? "0", "0.00"),
    unit: item.unit ?? "none",
    // Estimate options (0076): only optional lines carry the flag/id into
    // storage, so plain lines keep their exact pre-0076 stored shape. An
    // optional line without an id gets one minted here — the id is the
    // stable identity client selections key on (indexes shift on reorder).
    ...(item.optional ? { optional: true as const, id: item.id?.trim() ? item.id.trim() : globalThis.crypto.randomUUID() } : (item.id?.trim() ? { id: item.id.trim() } : {})),
    // Headline lines (2026-11-09): the flag rides only on title lines,
    // same stored-shape discipline as optional above.
    ...(item.isTitle ? { isTitle: true as const } : {}),
  }));
}
/**
 * Client-record writer for the JOB and LEAD paths only (createJob /
 * updateJob / prepareLeadQuote): those flows own the client record, so they
 * resolve-or-create and keep it current. Document saves (saveQuote /
 * saveInvoice) must NEVER call this — documents are doc-only (Danny
 * 2026-10-15): a document keeps the picked clientId as a link only, plus its
 * own snapshot fields exactly as entered, and saving one neither updates nor
 * creates a client record. Client records are born/edited on the Clients
 * screen (saveClient) and via the job/lead paths above.
 */
async function upsertClient(ctx: Ctx, input: { clientId?: number | null; name: string; phone: string; email: string; address: string }) {
  const db = ctx.db<typeof schema>(); const rows = await db.select().from(schema.clients); const phone = normalizedPhone(input.phone); const match = rows.find((c) => input.clientId ? c.id === input.clientId : (phone && normalizedPhone(c.phone) === phone) || c.name.trim().toLowerCase() === input.name.trim().toLowerCase()); const now = new Date();
  // 0081: the job/lead paths own the record, so their address stays the
  // profile's primary entry (promoted in place — the entry keeps its
  // label and any other saved addresses are left alone). An empty input
  // address (e.g. prepareLeadQuote) leaves the saved list untouched.
  const syncPrimary = (row: typeof schema.clients.$inferSelect, address: string): string => {
    const current = clientAddressesOf(row);
    const key = clientAddressKey(address);
    const existing = current.find((entry) => clientAddressKey(entry.address) === key);
    const next = existing
      ? current.map((entry) => ({ ...entry, primary: entry === existing }))
      : current.length > 0
        ? current.map((entry) => entry.primary ? { ...entry, address } : entry)
        : [{ label: "", address, primary: true }];
    return JSON.stringify(next);
  };
  if (match) { await db.update(schema.clients).set({ name: input.name, phone: input.phone, email: input.email, address: input.address, ...(input.address.trim() ? { addressesJson: syncPrimary(match, input.address.trim()) } : {}), updatedAt: now }).where(eq(schema.clients.id, match.id)); return match.id; }
  const made = await db.insert(schema.clients).values({ name: input.name, phone: input.phone, email: input.email, address: input.address, addressesJson: input.address.trim() ? JSON.stringify([{ label: "", address: input.address.trim(), primary: true }]) : "[]", notes: "", createdAt: now, updatedAt: now }).returning({ id: schema.clients.id }); return made[0]?.id ?? null;
}
// 0087 (Office CRM): append one entry to a lead's activity timeline.
async function logLeadActivity(db: ReturnType<Ctx["db"]>, leadId: number, kind: "note" | "call" | "email" | "text" | "stage" | "system", body: string) {
  await db.insert(schema.leadActivities).values({ leadId, kind, body, createdAt: new Date() });
}
async function hashPortalToken(token: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(bytes)).map((value) => value.toString(16).padStart(2, "0")).join("");
}
async function hashLinkToken(token: string) {
  return hashPortalToken(token);
}
async function documentLinkTargetExists(ctx: Ctx, kind: "invoice" | "quote" | "contract" | "change_order" | "work_summary", id: number) {
  const db = ctx.db<typeof schema>();
  if (kind === "invoice") return !!(await db.select({ id: schema.invoices.id }).from(schema.invoices).where(eq(schema.invoices.id, id)).limit(1))[0];
  if (kind === "quote") return !!(await db.select({ id: schema.quotes.id }).from(schema.quotes).where(eq(schema.quotes.id, id)).limit(1))[0];
  if (kind === "work_summary") return !!(await db.select({ id: schema.workSummaries.id }).from(schema.workSummaries).where(eq(schema.workSummaries.id, id)).limit(1))[0];
  const doc = (await db.select({ kind: schema.documents.kind }).from(schema.documents).where(eq(schema.documents.id, id)).limit(1))[0];
  return !!doc && doc.kind === kind;
}
async function getActiveDocumentLinkRow(ctx: Ctx, kind: "invoice" | "quote" | "contract" | "change_order" | "work_summary", id: number) {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.documentLinks).where(and(eq(schema.documentLinks.documentKind, kind), eq(schema.documentLinks.documentId, id), isNull(schema.documentLinks.revokedAt))).orderBy(desc(schema.documentLinks.createdAt));
  return rows[0] ?? null;
}
// Batch version of getActiveDocumentLinkRow for document lists (Danny
// 2026-10-18): one query returns each document's active-link view state,
// keyed `${kind}:${id}`. Rows arrive newest first, so the first row per
// key is the active link — the same semantics as the single-row helper.
async function getDocumentLinkViews(ctx: Ctx, docs: { id: number; kind: "contract" | "change_order" }[]) {
  const views = new Map<string, { viewCount: number; firstViewedAt: string | null }>();
  if (!docs.length) return views;
  const db = ctx.db<typeof schema>();
  const rows = await db.select({ documentKind: schema.documentLinks.documentKind, documentId: schema.documentLinks.documentId, viewCount: schema.documentLinks.viewCount, firstViewedAt: schema.documentLinks.firstViewedAt })
    .from(schema.documentLinks)
    .where(and(inArray(schema.documentLinks.documentKind, [...new Set(docs.map((d) => d.kind))]), inArray(schema.documentLinks.documentId, docs.map((d) => d.id)), isNull(schema.documentLinks.revokedAt)))
    .orderBy(desc(schema.documentLinks.createdAt));
  for (const r of rows) {
    const key = `${r.documentKind}:${r.documentId}`;
    if (!views.has(key)) views.set(key, { viewCount: r.viewCount, firstViewedAt: r.firstViewedAt?.toISOString() ?? null });
  }
  return views;
}
async function resolveDocumentLinkToken(ctx: Ctx, token: string) {
  const db = ctx.db<typeof schema>();
  const hash = await hashLinkToken(token);
  // Build 0.5 (items 2+3): the token may be the full 64-char secret or the
  // short /d/:code alias — try the hash first, then the short code.
  const link = (await db.select().from(schema.documentLinks).where(eq(schema.documentLinks.tokenHash, hash)).limit(1))[0]
    ?? (await db.select().from(schema.documentLinks).where(eq(schema.documentLinks.shortCode, token)).limit(1))[0];
  if (!link || link.revokedAt) throw new Error("This link is no longer active.");
  if (link.expiresAt.getTime() < Date.now()) throw new Error("This link has expired. Please ask for a new one.");
  return link;
}

// Build 0.5 (items 2+3): short public alias for document links
// (e.g. crewkat.com/d/a3f9k2x8q1). Unambiguous alphabet, 10 chars (~59 bits);
// the alias is a bearer credential for one document, 30-day expiry.
const SHORT_CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
function randomShortCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  let out = "";
  for (const b of bytes) out += SHORT_CODE_ALPHABET[b % SHORT_CODE_ALPHABET.length];
  return out;
}
async function uniqueDocumentShortCode(ctx: Ctx): Promise<string> {
  const db = ctx.db<typeof schema>();
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = randomShortCode();
    const existing = (await db.select({ id: schema.documentLinks.id }).from(schema.documentLinks).where(eq(schema.documentLinks.shortCode, code)).limit(1))[0];
    if (!existing) return code;
  }
  // Astronomically unlikely; fall back to a longer code.
  return randomShortCode() + randomShortCode();
}
// Client Portal v2: unique short codes for portal_tokens.short_code
// (e.g. crewkat.com/p/a3f9k2x8q1). Same alphabet + retry pattern as documents.
async function uniquePortalShortCode(ctx: Ctx): Promise<string> {
  const db = ctx.db<typeof schema>();
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = randomShortCode();
    const existing = (await db.select({ id: schema.portalTokens.id }).from(schema.portalTokens).where(eq(schema.portalTokens.shortCode, code)).limit(1))[0];
    if (!existing) return code;
  }
  return randomShortCode() + randomShortCode();
}

// ---- Client-portal share-link hardening (migration 0036) ----
const PORTAL_RATE_LIMIT_IP_PER_MIN = 30;
const PORTAL_RATE_LIMIT_TOKEN_PER_MIN = 120;
const PORTAL_VIEW_EVENT_THROTTLE_MS = 60 * 60_000;

type PortalMetaCtx = Ctx & { clientIp?: string; userAgent?: string };
function portalMeta(ctx: Ctx): PortalMetaCtx {
  return ctx as PortalMetaCtx;
}

async function checkPortalRateLimit(ctx: Ctx, tokenHash: string): Promise<void> {
  const db = ctx.db<typeof schema>();
  const now = Date.now();
  const ip = (portalMeta(ctx).clientIp ?? "").trim() || "unknown";
  // Prune rows older than 1 hour so the table stays bounded.
  await db.delete(schema.rateLimitEvents).where(lt(schema.rateLimitEvents.occurredAt, new Date(now - 3_600_000)));
  const windowStart = new Date(now - 60_000);
  const [ipHits, tokenHits] = await Promise.all([
    db.select({ id: schema.rateLimitEvents.id }).from(schema.rateLimitEvents).where(and(eq(schema.rateLimitEvents.scope, "portal:ip"), eq(schema.rateLimitEvents.key, ip), gte(schema.rateLimitEvents.occurredAt, windowStart))),
    db.select({ id: schema.rateLimitEvents.id }).from(schema.rateLimitEvents).where(and(eq(schema.rateLimitEvents.scope, "portal:token"), eq(schema.rateLimitEvents.key, tokenHash), gte(schema.rateLimitEvents.occurredAt, windowStart))),
  ]);
  if (ipHits.length >= PORTAL_RATE_LIMIT_IP_PER_MIN || tokenHits.length >= PORTAL_RATE_LIMIT_TOKEN_PER_MIN) {
    throw new Error("Too many requests. Try again shortly.");
  }
  await db.batch([
    db.insert(schema.rateLimitEvents).values({ scope: "portal:ip", key: ip, occurredAt: new Date() }),
    db.insert(schema.rateLimitEvents).values({ scope: "portal:token", key: tokenHash, occurredAt: new Date() }),
  ]);
}

// ---- Auth hardening (build 0.6) ----
// Per-IP login rate limit: the per-email lockout stops targeted guessing,
// but an attacker could spray one password across many accounts. Cap each
// IP to 30 login attempts per 15 minutes (generous for shared office IPs).
const LOGIN_IP_LIMIT_PER_15MIN = 30;
async function checkLoginIpRateLimit(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const now = Date.now();
  const ip = ((ctx as { clientIp?: string }).clientIp ?? "").trim() || "unknown";
  const windowStart = new Date(now - 15 * 60_000);
  const hits = await db.select({ id: schema.rateLimitEvents.id }).from(schema.rateLimitEvents)
    .where(and(eq(schema.rateLimitEvents.scope, "login:ip"), eq(schema.rateLimitEvents.key, ip), gte(schema.rateLimitEvents.occurredAt, windowStart)));
  if (hits.length >= LOGIN_IP_LIMIT_PER_15MIN) {
    throw new Error("Too many sign-in attempts from this network. Try again in 15 minutes.");
  }
  await db.insert(schema.rateLimitEvents).values({ scope: "login:ip", key: ip, occurredAt: new Date() });
}

// Wave 2 item 10: public lead-form submissions — 10 per IP per 15
// minutes (a household NAT shares an IP; a bot does not need more).
const LEAD_FORM_IP_LIMIT_PER_15MIN = 10;
async function checkLeadFormRateLimit(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const now = Date.now();
  const ip = ((ctx as { clientIp?: string }).clientIp ?? "").trim() || "unknown";
  const windowStart = new Date(now - 15 * 60_000);
  const hits = await db.select({ id: schema.rateLimitEvents.id }).from(schema.rateLimitEvents)
    .where(and(eq(schema.rateLimitEvents.scope, "leadform:ip"), eq(schema.rateLimitEvents.key, ip), gte(schema.rateLimitEvents.occurredAt, windowStart)));
  if (hits.length >= LEAD_FORM_IP_LIMIT_PER_15MIN) {
    throw new Error("Too many submissions from this network. Please call the office instead.");
  }
  await db.insert(schema.rateLimitEvents).values({ scope: "leadform:ip", key: ip, occurredAt: new Date() });
}

// Google Sign-In rate limit: same shape as the password-login limiter but on
// its own scope, so a burst of Google attempts can't eat the password-login
// budget for a shared office IP (and vice versa).
const GOOGLE_SIGNIN_IP_LIMIT_PER_15MIN = 30;
async function checkGoogleSignInRateLimit(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const now = Date.now();
  const ip = ((ctx as { clientIp?: string }).clientIp ?? "").trim() || "unknown";
  const windowStart = new Date(now - 15 * 60_000);
  const hits = await db.select({ id: schema.rateLimitEvents.id }).from(schema.rateLimitEvents)
    .where(and(eq(schema.rateLimitEvents.scope, "google-signin:ip"), eq(schema.rateLimitEvents.key, ip), gte(schema.rateLimitEvents.occurredAt, windowStart)));
  if (hits.length >= GOOGLE_SIGNIN_IP_LIMIT_PER_15MIN) {
    throw new Error("Too many sign-in attempts from this network. Try again in 15 minutes.");
  }
  await db.insert(schema.rateLimitEvents).values({ scope: "google-signin:ip", key: ip, occurredAt: new Date() });
}

// ---- Google Sign-In (Identity Services ID tokens) ----
// The OAuth client ID is public by design (it ships in the web client), but
// the ID token is only trusted after full server-side verification:
// signature against Google's certs, audience == our client ID, valid issuer,
// not expired. The client-provided email is never trusted on its own.
export interface GoogleIdTokenPayload { sub: string; email: string; emailVerified: boolean; name: string; }
function googleClientId(): string { return (process.env.GOOGLE_CLIENT_ID ?? "").trim(); }
// Exported as a mutable object so tests can stub verification without
// touching Google's servers.
export const googleAuth = {
  async verifyIdToken(idToken: string): Promise<GoogleIdTokenPayload> {
    const clientId = googleClientId();
    if (!clientId) throw new Error("Google sign-in is not configured.");
    const client = new OAuth2Client(clientId);
    let payload;
    try {
      const ticket = await client.verifyIdToken({ idToken, audience: clientId });
      payload = ticket.getPayload();
    } catch {
      throw new Error("Google sign-in failed. Try again.");
    }
    if (!payload?.sub) throw new Error("Google sign-in failed. Try again.");
    const iss = payload.iss ?? "";
    if (iss !== "accounts.google.com" && iss !== "https://accounts.google.com") throw new Error("Google sign-in failed. Try again.");
    const email = (payload.email ?? "").trim().toLowerCase();
    if (!email) throw new Error("Google sign-in failed. Try again.");
    const name = (payload.name ?? "").trim().slice(0, 120) || email.split("@")[0] || email;
    return { sub: payload.sub, email, emailVerified: payload.email_verified === true, name };
  },
};

type PortalTokenRow = typeof schema.portalTokens.$inferSelect;

async function requirePortalAccess(ctx: Ctx, token: string, opts: { logView: boolean }): Promise<PortalTokenRow> {
  const db = ctx.db<typeof schema>();
  // Client Portal v2: the token may be the full 64-char secret or the short
  // /p/:code alias — try the short code when the format matches, else the
  // hash. (Mirrors resolveDocumentLinkToken.) Length discriminates: full
  // tokens are 64 chars, short codes are 10 (20 on retry fallback).
  let access: PortalTokenRow | undefined;
  if (/^[A-Za-z0-9]{8,24}$/.test(token) && token.length < 32) {
    await checkPortalRateLimit(ctx, `portal-short:${token}`);
    access = (await db.select().from(schema.portalTokens).where(eq(schema.portalTokens.shortCode, token)).limit(1))[0];
  } else {
    const hash = await hashPortalToken(token);
    await checkPortalRateLimit(ctx, hash);
    access = (await db.select().from(schema.portalTokens).where(eq(schema.portalTokens.tokenHash, hash)).limit(1))[0];
  }
  if (!access || access.revokedAt) throw new Error("This portal link is no longer active.");
  if (access.expiresAt && access.expiresAt.getTime() < Date.now()) throw new Error("This portal link has expired. Ask your contractor for a new one.");
  if (opts.logView) {
    const now = new Date();
    await db.update(schema.portalTokens).set({ viewCount: access.viewCount + 1, firstViewedAt: access.firstViewedAt ?? now, lastViewedAt: now }).where(eq(schema.portalTokens.id, access.id));
    // Throttle view events: at most one per token per hour (getPortalData polls).
    const lastView = (await db.select({ occurredAt: schema.portalLinkEvents.occurredAt }).from(schema.portalLinkEvents).where(and(eq(schema.portalLinkEvents.linkId, access.id), eq(schema.portalLinkEvents.eventType, "view"))).orderBy(desc(schema.portalLinkEvents.occurredAt)).limit(1))[0];
    if (!lastView || now.getTime() - lastView.occurredAt.getTime() >= PORTAL_VIEW_EVENT_THROTTLE_MS) {
      await db.insert(schema.portalLinkEvents).values({ linkId: access.id, eventType: "view", userAgent: (portalMeta(ctx).userAgent ?? "").slice(0, 300), occurredAt: now });
      // Chunk D push: a client viewed the portal (throttled to 1/hour per link).
      try {
        const job = (await db.select({ companyId: schema.jobs.companyId, jobType: schema.jobs.jobType, jobAddress: schema.jobs.jobAddress }).from(schema.jobs).where(eq(schema.jobs.id, access.jobId)).limit(1))[0];
        if (job) {
          await sendPushToCompany(db, job.companyId, {
            titleEn: "Client viewed your portal", titleEs: "Un cliente vio tu portal",
            bodyEn: `${job.jobType} — ${job.jobAddress}`, bodyEs: `${job.jobType} — ${job.jobAddress}`,
            url: "/app/",
          });
        }
      } catch { /* push is best-effort */ }
    }
  }
  return access;
}

async function logPortalEvent(ctx: Ctx, linkId: number, eventType: "view" | "approve_selection" | "reject_selection" | "sign"): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db.insert(schema.portalLinkEvents).values({ linkId, eventType, userAgent: (portalMeta(ctx).userAgent ?? "").slice(0, 300), occurredAt: new Date() });
}
function advanceRecurringDate(value: string, frequency: "daily" | "weekly" | "monthly" | "quarterly") {
  const date = new Date(`${value}T12:00:00`);
  if (Number.isNaN(date.getTime())) throw new Error("Enter a valid recurring date.");
  if (frequency === "daily") date.setDate(date.getDate() + 1);
  else if (frequency === "weekly") date.setDate(date.getDate() + 7);
  else date.setMonth(date.getMonth() + (frequency === "quarterly" ? 3 : 1));
  return date.toISOString().slice(0, 10);
}
function quoteDiff(previous: typeof schema.quotes.$inferSelect, next: typeof schema.quotes.$inferSelect) {
  const before = JSON.parse(previous.lineItemsJson) as Array<{ description: string; amount: string }>;
  const after = JSON.parse(next.lineItemsJson) as Array<{ description: string; amount: string }>;
  const beforeMap = new Map(before.map((item) => [item.description.trim().toLowerCase(), Number(item.amount)]));
  const afterMap = new Map(after.map((item) => [item.description.trim().toLowerCase(), Number(item.amount)]));
  const added = after.filter((item) => !beforeMap.has(item.description.trim().toLowerCase())).map((item) => item.description);
  const removed = before.filter((item) => !afterMap.has(item.description.trim().toLowerCase())).map((item) => item.description);
  const priceChanges = after.flatMap((item) => { const old = beforeMap.get(item.description.trim().toLowerCase()); return old !== undefined && old !== Number(item.amount) ? [`${item.description}: ${old.toFixed(2)} → ${Number(item.amount).toFixed(2)}`] : []; });
  return { added, removed, priceChanges, totalChange: (Number(next.total) - Number(previous.total)).toFixed(2) };
}
function parseMaterials(json: string | null | undefined): Array<{ name: string; qty: string; unit: string; checked: boolean }> {
  try {
    const raw = JSON.parse(json ?? "[]") as Array<Record<string, unknown>>;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((m) => m && typeof m.name === "string" && m.name.trim())
      .map((m) => ({ name: String(m.name), qty: typeof m.qty === "string" ? m.qty : "", unit: typeof m.unit === "string" ? m.unit : "", checked: m.checked === true }));
  } catch { return []; }
}
// ---- Estimate options (0076) ----
// A quote's line items may flag `optional: true` (with a stable `id` minted
// by normalizeLineItems). Optional lines are excluded from the stored base
// total everywhere; clients tick them on the client page and the selection
// persists in quotes.option_selection_json:
//   { selected: string[],                       // live tick state (line ids)
//     accepted: null | { items: StoredLine[],   // frozen at acceptance
//                        optionsTotal, totalWithOptions, acceptedAt } }
type StoredQuoteLine = { name: string; description: string; amount: string; quantity: number; discount: string; unit: string; id?: string; optional?: boolean; isTitle?: boolean };
type AcceptedOptionsSnapshot = { items: Array<{ key: string; name: string; description: string; amount: string; quantity: number; discount: string; unit: string }>; optionsTotal: string; totalWithOptions: string; acceptedAt: string };
type OptionSelectionState = { selected: string[]; accepted: AcceptedOptionsSnapshot | null };
function parseStoredQuoteLines(json: string): StoredQuoteLine[] {
  try {
    const raw = JSON.parse(json) as Array<Record<string, unknown>>;
    if (!Array.isArray(raw)) return [];
    return normalizeLineItems(raw as Array<{ description: string; amount: string }>);
  } catch { return []; }
}
function optionalQuoteLines(q: { lineItemsJson: string }): Array<StoredQuoteLine & { id: string }> {
  return parseStoredQuoteLines(q.lineItemsJson).filter((line): line is StoredQuoteLine & { id: string } => line.optional === true && typeof line.id === "string" && line.id.length > 0);
}
function quoteLineTotal(line: { amount: string; quantity?: number; discount?: string }): number {
  return Math.max(0, safeMoney(line.amount) * (line.quantity ?? 1) - safeMoney(line.discount ?? "0"));
}
function parseOptionSelection(json: string | null | undefined): OptionSelectionState {
  try {
    const raw = JSON.parse(json ?? "{}") as { selected?: unknown; accepted?: unknown };
    const selected = Array.isArray(raw?.selected) ? raw.selected.filter((k): k is string => typeof k === "string" && k.length > 0).slice(0, 100) : [];
    const acc = raw?.accepted as AcceptedOptionsSnapshot | null | undefined;
    const accepted = acc && Array.isArray(acc.items) && typeof acc.optionsTotal === "string" && typeof acc.totalWithOptions === "string" && typeof acc.acceptedAt === "string"
      ? { items: acc.items, optionsTotal: acc.optionsTotal, totalWithOptions: acc.totalWithOptions, acceptedAt: acc.acceptedAt }
      : null;
    return { selected, accepted };
  } catch { return { selected: [], accepted: null }; }
}
function serializeOptionSelection(state: OptionSelectionState): string {
  return JSON.stringify({ selected: state.selected, accepted: state.accepted });
}
// Public payload for one quote's options: the tickable lines, the live
// selection, the accepted snapshot, and the derived totals. Shared by the
// document-link payload and the client portal payload.
function quoteOptionsPayload(q: { lineItemsJson: string; total: string; optionSelectionJson: string }) {
  const state = parseOptionSelection(q.optionSelectionJson);
  const options = optionalQuoteLines(q).map((line) => ({ key: line.id, name: line.name, description: line.description, amount: line.amount, quantity: line.quantity, lineTotal: quoteLineTotal(line).toFixed(2) }));
  const selectedKeys = state.selected.filter((key) => options.some((o) => o.key === key));
  const optionsTotal = options.filter((o) => selectedKeys.includes(o.key)).reduce((sum, o) => sum + Number(o.lineTotal), 0);
  return {
    options,
    selectedOptionKeys: selectedKeys,
    acceptedOptions: state.accepted,
    optionsTotal: optionsTotal.toFixed(2),
    totalWithOptions: (safeMoney(q.total) + optionsTotal).toFixed(2),
  };
}
// Freeze the client's current selection as the accepted snapshot. Returns
// null when nothing is selected (acceptance with zero options is just the
// base quote — no snapshot needed).
function buildAcceptedOptionsSnapshot(q: { lineItemsJson: string; total: string; optionSelectionJson: string }): AcceptedOptionsSnapshot | null {
  const state = parseOptionSelection(q.optionSelectionJson);
  const picked = optionalQuoteLines(q).filter((line) => state.selected.includes(line.id));
  if (!picked.length) return null;
  const optionsTotal = picked.reduce((sum, line) => sum + quoteLineTotal(line), 0);
  return {
    items: picked.map((line) => ({ key: line.id, name: line.name, description: line.description, amount: line.amount, quantity: line.quantity, discount: line.discount, unit: line.unit })),
    optionsTotal: optionsTotal.toFixed(2),
    totalWithOptions: (safeMoney(q.total) + optionsTotal).toFixed(2),
    acceptedAt: new Date().toISOString(),
  };
}
function quoteShape(q: typeof schema.quotes.$inferSelect) { return { id: q.id, clientId: q.clientId, clientName: q.clientName, clientPhone: q.clientPhone, clientEmail: q.clientEmail, jobAddress: q.jobAddress, shippingAddress: q.shippingAddress, jobType: q.jobType, lineItems: JSON.parse(q.lineItemsJson) as Array<{ description: string; amount: string }>, optionSelection: (() => { const s = parseOptionSelection(q.optionSelectionJson); return { selectedKeys: s.selected, accepted: s.accepted }; })(), materials: parseMaterials(q.materialsJson), subtotal: q.subtotal, discountType: q.discountType, discountValue: q.discountValue, taxType: q.taxType, taxValue: q.taxValue, total: q.total, footnote: q.footnote, depositType: q.depositType, depositValue: q.depositValue, expiryDate: q.expiryDate, sentAt: q.sentAt, automationStatus: q.automationStatus, lostReason: q.lostReason, lostNote: q.lostNote, theme: q.theme, font: q.font, accentColor: q.accentColor, showTaxLine: q.showTaxLine, showDiscountLine: q.showDiscountLine, showPaidLine: q.showPaidLine, showPaymentTerms: q.showPaymentTerms, showFooterNotes: q.showFooterNotes, showLogo: q.showLogo, showCompanyInfo: q.showCompanyInfo, customizeJson: q.customizeJson, jobId: q.jobId, seriesId: q.seriesId ?? q.id, parentQuoteId: q.parentQuoteId, versionNumber: q.versionNumber, superseded: q.superseded, accepted: q.accepted, convertedToInvoiceId: q.convertedToInvoiceId, createdAt: q.createdAt.toISOString(), updatedAt: q.updatedAt.toISOString() }; }
// ---------------------------------------------------------------------
// Exports (accountant-grade): shared helpers for the export* actions.
// Periods mirror the export UX contractors already know (Invoice Fly):
// all time, last month, a specific month, a specific quarter, or a year.
// Dates are the codebase's UTC YYYY-MM-DD keys; a range is [from, to).
// ---------------------------------------------------------------------
const exportPeriodSchema = z.enum(["all", "lastMonth", "month", "quarter", "year"]);
const exportRequestSchema = z.object({
  period: exportPeriodSchema.default("all"),
  year: z.number().int().min(2000).max(2100).optional(),
  month: z.number().int().min(1).max(12).optional(),
  quarter: z.number().int().min(1).max(4).optional(),
});
type ExportRequest = z.infer<typeof exportRequestSchema>;
const exportFileResponseSchema = z.object({ filename: z.string(), dataBase64: z.string(), rowCount: z.number() });
const EXPORT_PDF_ZIP_MAX = 200;

function exportPeriodRange(args: ExportRequest): { from: string; to: string } | null {
  const now = new Date();
  const cy = now.getUTCFullYear();
  const cm = now.getUTCMonth(); // 0-based
  const key = (y: number, m0: number) => `${y}-${String(m0 + 1).padStart(2, "0")}-01`;
  const nextMonth = (y: number, m0: number) => (m0 === 11 ? key(y + 1, 0) : key(y, m0 + 1));
  switch (args.period) {
    case "all": return null;
    case "lastMonth": {
      const y = cm === 0 ? cy - 1 : cy;
      const m = cm === 0 ? 11 : cm - 1;
      return { from: key(y, m), to: nextMonth(y, m) };
    }
    case "month": {
      const y = args.year ?? cy;
      const m = (args.month ?? cm + 1) - 1;
      return { from: key(y, m), to: nextMonth(y, m) };
    }
    case "quarter": {
      const y = args.year ?? cy;
      const m = ((args.quarter ?? Math.floor(cm / 3) + 1) - 1) * 3;
      return { from: key(y, m), to: m + 3 > 11 ? key(y + 1, 0) : key(y, m + 3) };
    }
    case "year": {
      const y = args.year ?? cy;
      return { from: key(y, 0), to: key(y + 1, 0) };
    }
  }
}

function exportPeriodSuffix(args: ExportRequest, range: { from: string; to: string } | null): string {
  if (!range) return "all-time";
  const y = range.from.slice(0, 4);
  const m = Number(range.from.slice(5, 7));
  if (args.period === "quarter") return `${y}-Q${Math.ceil(m / 3)}`;
  if (args.period === "year") return y;
  return `${y}-${String(m).padStart(2, "0")}`;
}

function inExportRange(dateKey: string, range: { from: string; to: string } | null): boolean {
  return !range || (dateKey >= range.from && dateKey < range.to);
}

const moneyNum = (value: string | number): number => Number(String(value).replace(/[^0-9.-]/g, "") || 0);
const round2 = (n: number): number => Math.round(n * 100) / 100;
const fmtMoneyNum = (value: string | number): string => moneyNum(value).toFixed(2);

// RFC 4180 CSV: quote any cell containing a quote, comma, or newline.
function csvCell(value: string | number): string {
  const s = String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function toCsv(headers: string[], rows: Array<Array<string | number>>): string {
  return [headers, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

// An invoice's export date: its issue date, falling back to the creation
// date for legacy drafts saved without one.
function effectiveDateKey(row: typeof schema.invoices.$inferSelect): string {
  return row.issueDate || row.createdAt.toISOString().slice(0, 10);
}

type ExportInvoiceRow = {
  row: typeof schema.invoices.$inferSelect;
  shaped: ReturnType<typeof invoiceShape>;
  jobLabel: string;
};

/** Company-scoped, period-filtered invoice rows shared by the CSV + ZIP exports. */
async function exportInvoiceRows(ctx: Ctx, args: ExportRequest): Promise<{ rows: ExportInvoiceRow[]; suffix: string }> {
  const db = ctx.db<typeof schema>();
  const companyId = workspaceIdentity(ctx).workspaceCompanyId;
  const range = exportPeriodRange(args);
  const invoiceRows = await db.select().from(schema.invoices).where(eq(schema.invoices.companyId, companyId));
  const ids = new Set(invoiceRows.map((r) => r.id));
  const paymentRows = (await db.select().from(schema.payments).where(eq(schema.payments.companyId, companyId))).filter((p) => ids.has(p.invoiceId));
  const jobRows = await db.select().from(schema.jobs).where(eq(schema.jobs.companyId, companyId));
  const jobById = new Map(jobRows.map((j) => [j.id, j]));
  const setting = (await db.select().from(schema.settings).where(eq(schema.settings.id, 1)).limit(1))[0];
  const fee = { type: setting?.lateFeeType ?? "flat", value: Number(setting?.lateFeeValue ?? 0), graceDays: setting?.lateFeeGraceDays ?? 0 } as { type: "flat" | "percent"; value: number; graceDays: number };
  const rows = invoiceRows
    .filter((row) => inExportRange(effectiveDateKey(row), range))
    .map((row) => {
      const job = row.jobId ? jobById.get(row.jobId) : undefined;
      return { row, shaped: invoiceShape(row, paymentRows.filter((p) => p.invoiceId === row.id), fee), jobLabel: job?.jobType || row.jobType || "" };
    })
    .sort((a, b) => effectiveDateKey(a.row).localeCompare(effectiveDateKey(b.row)) || a.row.id - b.row.id);
  return { rows, suffix: exportPeriodSuffix(args, range) };
}

function invoiceShape(row: typeof schema.invoices.$inferSelect, paymentRows: Array<typeof schema.payments.$inferSelect> = [], fee: {type:"flat"|"percent";value:number;graceDays:number} = {type:"flat",value:0,graceDays:0}) { const paid = paymentRows.reduce((sum, p) => sum + Number(p.amount.replace(/[^0-9.-]/g, "") || 0), 0); const total = Number(row.total.replace(/[^0-9.-]/g, "") || 0); const due=row.dueDate?new Date(`${row.dueDate}T12:00:00`).getTime():0; const daysLate=due?Math.floor((Date.now()-due)/86400000)-fee.graceDays:0; const monthsLate=Math.max(0,Math.ceil(daysLate/30)); const lateFee=row.status!=="paid"&&monthsLate>0?(fee.type==="percent"?total*fee.value/100*monthsLate:fee.value):0; /* Numbers integrity (audit Batch 2): paidToDate stays the true ledger sum of payment rows, but money APPLIED to the invoice caps at the amount owed — the excess is the client's credit, surfaced explicitly instead of silently inflating "paid" past the total. Every surface (app, Office, portal, PDFs) derives from these fields so the numbers can only agree. */ const credit = Math.max(0, paid - (total + lateFee)); const paidApplied = paid - credit; return { id: row.id, invoiceNumber: row.invoiceNumber || `INV-${String(row.id).padStart(4, "0")}`, quoteId: row.quoteId, jobId: row.jobId, clientId: row.clientId, clientName: row.clientName, clientPhone: row.clientPhone, clientEmail: row.clientEmail, jobAddress: row.jobAddress, shippingAddress: row.shippingAddress, jobType: row.jobType, lineItems: normalizeLineItems(JSON.parse(row.lineItemsJson) as Array<{ name?: string; description: string; amount: string; quantity?: number; discount?: string; unit?: "none" | "days" | "hours" }>), subtotal: row.subtotal, discountType: row.discountType, discountValue: row.discountValue, taxType: row.taxType, taxValue: row.taxValue, total: row.total, footnote: row.footnote, depositType: row.depositType, depositValue: row.depositValue, cardPaymentsEnabled: row.cardPaymentsEnabled, cardFeeEnabled: row.cardFeeEnabled, cardFeeCents: row.cardFeeCents, issueDate: row.issueDate, dueDate: row.dueDate, status: row.status, recurringFrequency: row.recurringFrequency, nextDueDate: row.nextDueDate, seriesId: row.seriesId ?? row.id, parentInvoiceId: row.parentInvoiceId, recurringEndDate: row.recurringEndDate, recurringCancelled: row.recurringCancelled, paidToDate: paid.toFixed(2), paidApplied: paidApplied.toFixed(2), credit: credit.toFixed(2), balanceRemaining: Math.max(0, total + lateFee - paid).toFixed(2), lateFeeAccrued: lateFee.toFixed(2), totalWithLateFee:(total+lateFee).toFixed(2), payments: paymentRows.map((p) => ({ id: p.id, invoiceId: p.invoiceId, amount: p.amount, paymentDate: p.paymentDate, method: p.method, note: p.note, createdAt: p.createdAt.toISOString(), online: !!p.stripePaymentIntentId })), theme: row.theme, font: row.font, accentColor: row.accentColor, showTaxLine: row.showTaxLine, showDiscountLine: row.showDiscountLine, showPaidLine: row.showPaidLine, showPaymentTerms: row.showPaymentTerms, showFooterNotes: row.showFooterNotes, showLogo: row.showLogo, showCompanyInfo: row.showCompanyInfo, customizeJson: row.customizeJson, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() }; }
// Build 0.6 item 22: marketplace contact unlock quotas (hybrid model).
const MARKETPLACE_FREE_UNLOCKS_TOTAL = 3;
const MARKETPLACE_PRO_UNLOCKS_PER_MONTH = 10;

function monthStartUtc(d = new Date()): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

type UnlockStatusDb = ReturnType<Ctx["db"]>;
async function getMarketplaceUnlockStatus(db: UnlockStatusDb, companyId: number, userId: number) {
  const user = (await db.select({ tier: schema.authUsers.tier }).from(schema.authUsers).where(eq(schema.authUsers.id, userId)).limit(1))[0];
  const isPro = user?.tier === "premium";
  const freeUsed = (await db.select({ id: schema.marketplaceUnlocks.id }).from(schema.marketplaceUnlocks)
    .where(and(eq(schema.marketplaceUnlocks.companyId, companyId), eq(schema.marketplaceUnlocks.source, "free")))).length;
  const freeRemaining = Math.max(0, MARKETPLACE_FREE_UNLOCKS_TOTAL - freeUsed);
  // Pro quota resets on calendar-month boundaries.
  const cycleStart = monthStartUtc();
  let quota = (await db.select().from(schema.marketplaceProQuota).where(eq(schema.marketplaceProQuota.companyId, companyId)).limit(1))[0];
  if (quota && quota.cycleStart.getTime() < cycleStart.getTime()) {
    await db.update(schema.marketplaceProQuota).set({ usedThisCycle: 0, cycleStart }).where(eq(schema.marketplaceProQuota.companyId, companyId));
    quota = { ...quota, usedThisCycle: 0, cycleStart };
  }
  const proQuotaRemaining = isPro ? Math.max(0, MARKETPLACE_PRO_UNLOCKS_PER_MONTH - (quota?.usedThisCycle ?? 0)) : 0;
  const creditRow = (await db.select().from(schema.marketplaceCredits).where(eq(schema.marketplaceCredits.companyId, companyId)).limit(1))[0];
  return {
    freeRemaining,
    freeTotal: MARKETPLACE_FREE_UNLOCKS_TOTAL,
    proQuotaRemaining,
    proQuotaTotal: MARKETPLACE_PRO_UNLOCKS_PER_MONTH,
    creditBalance: creditRow?.balance ?? 0,
    isPro,
  };
}

// Build 0.6 item 22: shared unlock consumption. Idempotent — if this company
// already unlocked this listing, returns the existing source without charging.
// Otherwise consumes free -> pro quota -> credit, in that order. Throws
// NO_UNLOCKS_REMAINING when exhausted.
// Build 0.7: monetization is PAUSED, so nothing calls this right now. It is
// exported (and kept, with its tables) so Danny can re-enable the model later
// without reconstructing it.
export async function consumeMarketplaceUnlock(db: UnlockStatusDb, companyId: number, userId: number, listingId: number): Promise<"free" | "pro_quota" | "credit"> {
  const existing = (await db.select().from(schema.marketplaceUnlocks).where(and(eq(schema.marketplaceUnlocks.companyId, companyId), eq(schema.marketplaceUnlocks.listingId, listingId))).limit(1))[0];
  if (existing) return existing.source;
  // Rate limit: max 20 unlocks/hour per company (spam protection).
  const hourAgo = new Date(Date.now() - 3_600_000);
  const recentUnlocks = await db.select({ id: schema.rateLimitEvents.id }).from(schema.rateLimitEvents)
    .where(and(eq(schema.rateLimitEvents.scope, "marketplace_unlock"), eq(schema.rateLimitEvents.key, String(companyId)), gte(schema.rateLimitEvents.occurredAt, hourAgo)));
  if (recentUnlocks.length >= 20) throw new Error("You're unlocking contacts too fast. Try again in a bit.");
  const status = await getMarketplaceUnlockStatus(db, companyId, userId);
  const now = new Date();
  let source: "free" | "pro_quota" | "credit";
  if (status.freeRemaining > 0) {
    source = "free";
  } else if (status.proQuotaRemaining > 0) {
    source = "pro_quota";
    await db.insert(schema.marketplaceProQuota).values({ companyId, usedThisCycle: 1, cycleStart: monthStartUtc() })
      .onConflictDoUpdate({ target: schema.marketplaceProQuota.companyId, set: { usedThisCycle: sql`used_this_cycle + 1` } });
  } else if (status.creditBalance > 0) {
    source = "credit";
    const updated = await db.update(schema.marketplaceCredits).set({ balance: sql`balance - 1`, updatedAt: now })
      .where(and(eq(schema.marketplaceCredits.companyId, companyId), sql`balance > 0`));
    if (Number((updated as unknown as { rowsAffected?: number }).rowsAffected ?? 0) === 0) throw new Error("NO_UNLOCKS_REMAINING");
  } else {
    throw new Error("NO_UNLOCKS_REMAINING");
  }
  await db.batch([
    db.insert(schema.marketplaceUnlocks).values({ companyId, unlockedByUserId: userId, listingId, source, unlockedAt: now }),
    db.insert(schema.rateLimitEvents).values({ scope: "marketplace_unlock", key: String(companyId), occurredAt: now }),
  ]);
  return source;
}

// Platform admin suite: companies whose business license was verified.
export async function verifiedCompanyIdSet(db: ReturnType<Ctx["db"]>): Promise<Set<number>> {
  try {
    const rows = await db.select({ companyId: schema.businessVerifications.companyId }).from(schema.businessVerifications).where(eq(schema.businessVerifications.status, "verified"));
    return new Set(rows.map((r) => r.companyId));
  } catch {
    return new Set(); // pre-migration DB
  }
}

async function marketplaceListingShape(ctx: Ctx, row: typeof schema.marketplaceListings.$inferSelect, photoRows: Array<typeof schema.marketplaceListingPhotos.$inferSelect>, unlockedListingIds?: Set<number>, verifiedCompanyIds?: Set<number>) {
  const photos = await Promise.all(photoRows.filter((photo) => photo.listingId === row.id).sort((a, b) => a.sortOrder - b.sortOrder).map(async (photo) => ({ id: photo.id, url: await ctx.blobs.getUrl(photo.blobKey), filename: photo.filename })));
  const featuredUntil = row.featuredUntil && row.featuredUntil.getTime() > Date.now() ? row.featuredUntil : null;
  const myCompanyId = workspaceIdentity(ctx).workspaceCompanyId;
  const isMine = row.companyId === myCompanyId;
  // Build 0.6 item 22: contact phone is gated behind unlocks. Owners always
  // see their own number; everyone else must unlock first.
  const contactUnlocked = isMine || (unlockedListingIds?.has(row.id) ?? false);
  return { id: row.id, title: row.title, category: row.category, intent: row.intent, neededBy: row.neededBy, employmentType: row.employmentType, payUnit: row.payUnit, priceKind: row.priceKind, price: row.price, originalPrice: row.originalPrice, description: row.description, serviceArea: row.serviceArea, zipCode: row.zipCode, companyName: row.companyName, companyPhone: contactUnlocked ? row.companyPhone : "", contactUnlocked, verified: verifiedCompanyIds?.has(row.companyId) ?? false, bookable: row.bookable, dailyRate: row.dailyRate, promoted: row.promoted, featured: featuredUntil !== null, featuredUntil: featuredUntil?.toISOString() ?? null, isMine, moderationStatus: row.moderationStatus as ModerationStatus, photos, justListed: Date.now() - row.createdAt.getTime() < 7 * 86400000, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() };
}

type BackupScalar = string | number | null;
type BackupRow = Record<string, BackupScalar>;
type BackupPayload = {
  format: "crewkat-backup" | "fieldhq-backup";
  version: 1;
  createdAt: string;
  tables: Record<string, BackupRow[]>;
  blobs: Record<string, { contentType: string; dataBase64: string }>;
};

const BACKUP_TABLES = [
  "clients", "jobs", "photos", "photo_pairs", "documents", "job_files", "quotes", "invoices", "financial_document_signatures",
  "punch_items", "punch_signoffs", "progress_updates", "settings", "time_entries", "receipts", "crew_tasks",
  "voice_notes", "payments", "completion_certificates", "appointments", "leads", "lead_activities", "selections", "daily_logs",
  "internal_notes", "payment_milestones", "automation_logs", "support_reports", "price_book_items", "quote_templates",
  "mileage_trips", "business_expenses", "subcontractors", "share_images", "warranties", "slideshow_videos",
  "scanned_documents", "suppliers", "maintenance_plans", "app_users", "admin_parameters", "portal_tokens",
  "material_cost_items", "supplier_quotes", "purchase_orders", "equipment", "safety_talks", "incidents",
  "credentials", "crew_pay_rates", "completion_overrides", "marketplace_listings", "marketplace_listing_photos",
  "marketplace_requests", "marketplace_messages", "marketplace_booking_requests",
  "document_links", "document_link_events", "work_summaries", "job_loads",
  "safety_sessions", "safety_session_attendees", "member_credentials"
] as const;

function sqlValue(value: BackupScalar) {
  if (value === null) return "NULL";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Backup contains an invalid number.");
    return String(value);
  }
  return `'${value.replace(/'/g, "''")}'`;
}

function validBackup(value: unknown): value is BackupPayload {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<BackupPayload>;
  return (candidate.format === "crewkat-backup" || candidate.format === "fieldhq-backup") && candidate.version === 1 && typeof candidate.tables === "object" && candidate.tables !== null && typeof candidate.blobs === "object" && candidate.blobs !== null;
}

async function createBackup(ctx: Ctx): Promise<BackupPayload> {
  const db = ctx.db<typeof schema>();
  const tables: Record<string, BackupRow[]> = {};
  const blobKeys = new Set<string>();
  for (const table of BACKUP_TABLES) {
    const rows = await db.all(sql.raw(`SELECT * FROM "${table}"`)) as BackupRow[];
    tables[table] = rows;
    for (const row of rows) for (const [column, value] of Object.entries(row)) {
      if (column.endsWith("_blob_key") && typeof value === "string" && value) blobKeys.add(value);
    }
  }
  return { format: "crewkat-backup", version: 1, createdAt: new Date().toISOString(), tables, blobs: {} };
}

async function restoreBackup(ctx: Ctx, backup: BackupPayload) {
  const db = ctx.db<typeof schema>();
  const allowedTables = new Set<string>(BACKUP_TABLES);
  for (const table of Object.keys(backup.tables)) if (!allowedTables.has(table)) throw new Error("This backup contains an unknown data section.");
  for (const table of BACKUP_TABLES) if (!Array.isArray(backup.tables[table])) throw new Error("This backup is incomplete.");

  const allowedColumns = new Map<string, Set<string>>();
  for (const table of BACKUP_TABLES) {
    const columns = await db.all(sql.raw(`PRAGMA table_info("${table}")`)) as Array<{ name: string }>;
    allowedColumns.set(table, new Set(columns.map((column) => column.name)));
    for (const row of backup.tables[table] ?? []) {
      if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("This backup contains an invalid record.");
      for (const [column, value] of Object.entries(row)) {
        if (!allowedColumns.get(table)?.has(column)) throw new Error("This backup was made by an incompatible version.");
        if (value !== null && typeof value !== "string" && typeof value !== "number") throw new Error("This backup contains an invalid value.");
      }
    }
  }
  for (const [key, blob] of Object.entries(backup.blobs)) {
    if (!key || typeof blob?.dataBase64 !== "string" || typeof blob?.contentType !== "string") throw new Error("This backup contains an invalid attachment.");
    await ctx.blobs.put(key, Buffer.from(blob.dataBase64, "base64"), { contentType: blob.contentType });
  }

  await db.run(sql.raw("PRAGMA foreign_keys = OFF"));
  await db.run(sql.raw("BEGIN IMMEDIATE"));
  try {
    for (const table of [...BACKUP_TABLES].reverse()) await db.run(sql.raw(`DELETE FROM "${table}"`));
    for (const table of BACKUP_TABLES) {
      for (const row of backup.tables[table] ?? []) {
        const entries = Object.entries(row);
        if (!entries.length) continue;
        const columns = entries.map(([column]) => `"${column}"`).join(",");
        const values = entries.map(([, value]) => sqlValue(value)).join(",");
        await db.run(sql.raw(`INSERT INTO "${table}" (${columns}) VALUES (${values})`));
      }
    }
    await db.run(sql.raw("COMMIT"));
  } catch (error) {
    await db.run(sql.raw("ROLLBACK"));
    throw error;
  } finally {
    await db.run(sql.raw("PRAGMA foreign_keys = ON"));
  }
  ctx.invalidateQueries();
}

const AUTH_SESSION_DAYS = 30;
const AUTH_CODE_MINUTES = 30;
const AUTH_PASSWORD_ITERATIONS = 210_000;
// Secure persistent login: 15-minute in-memory session proof + 30-day absolute
// HttpOnly refresh-token cookie with rotation + reuse theft detection.
const AUTH_PROOF_MINUTES = 15;
const TOTP_PENDING_MINUTES = 5; // pending proof lifetime for the login 2FA step
const AUTH_REFRESH_DAYS = 30;
const AUTH_REFRESH_ROTATE_MINUTES = 60; // rotate a refresh token at most once per hour
const AUTH_REFRESH_REUSE_GRACE_MS = 120_000; // concurrent-refresh race window
const AUTH_REFRESH_RATE_LIMIT = 10; // max refresh attempts per IP per minute
// _surface (0097, Item 5): the client surface tag. The Office desktop
// client sends "office" on every call (app/office/src/api.ts); the
// phone client never sends it. It exists for ONE purpose: Office
// billing enforcement (officeBilling.ts) applies to Office-surface
// mutations only, so the phone app can never be blocked by it.
const authEnvelopeSchema = z.object({ _sessionToken: z.string().min(32).max(300), _surface: z.enum(["office", "app"]).optional() });
export { authEnvelopeSchema };
// Tier 2 (0089): the five per-member access switches. In requests, each
// switch is optional (absent = inherit the role preset); in
// setMemberAccess, null clears an override back to the preset.
const accessOverridesSchema = z.object({
  seeMoney: z.boolean().optional(),
  seeClientContact: z.boolean().optional(),
  sendDocuments: z.boolean().optional(),
  seeAllJobs: z.boolean().optional(),
  recordPayments: z.boolean().optional(),
});
const accessOverridesPatchSchema = z.object({
  seeMoney: z.boolean().nullable().optional(),
  seeClientContact: z.boolean().nullable().optional(),
  sendDocuments: z.boolean().nullable().optional(),
  seeAllJobs: z.boolean().nullable().optional(),
  recordPayments: z.boolean().nullable().optional(),
});
const effectiveAccessSchema = z.object({
  seeMoney: z.boolean(), seeClientContact: z.boolean(), sendDocuments: z.boolean(), seeAllJobs: z.boolean(), recordPayments: z.boolean(),
});
const authUserSchema = z.object({ id: z.number(), name: z.string(), email: z.string(), companyId: z.number(), role: z.enum(["owner", "admin", "office", "field"]), teamRole: z.enum(["admin", "office", "field"]), tier: z.enum(["free", "premium"]), isPlatformAdmin: z.boolean(), marketplaceTermsAcceptedAt: z.string().nullable(), marketplaceTermsVersion: z.string().nullable(), termsAcceptedAt: z.string().nullable(), termsVersion: z.string().nullable(), announcementBanner: z.string(), createdAt: z.string(),
  // Tier 2: how this login authenticates ("crew_pin" = company code +
  // PIN, no email) and the member's EFFECTIVE access switches (role
  // preset + admin overrides resolved server-side). The phone client
  // keys its crew-shaped home off these two fields.
  credentialType: z.enum(["email", "crew_pin"]), access: effectiveAccessSchema });
// Track 1c: one row of the company team list (Office Team section).
// Tier 2 adds the credential type, the stored overrides, and the
// resolved effective access so the Team section can render the switch
// panel and a plain-language access summary per member.
const teamMemberSchema = z.object({ id: z.number(), name: z.string(), email: z.string(), role: z.enum(["owner", "admin", "office", "field"]), teamRole: z.enum(["admin", "office", "field"]), active: z.boolean(), isSelf: z.boolean(), createdAt: z.string(), credentialType: z.enum(["email", "crew_pin"]), overrides: accessOverridesSchema, access: effectiveAccessSchema });
const authCodeDeliverySchema = z.enum(["sent", "fallback", "failed"]);
// The standalone harness (server.mjs) attaches these to the action context:
// refreshToken = raw refresh token from the HttpOnly cookie (if present).
type AuthCtx = Ctx & { refreshToken?: string; userAgent?: string; ipHash?: string; isProdCookie?: boolean };
function authMeta(ctx: Ctx): AuthCtx {
  return ctx as AuthCtx;
}

function cookieSecure(ctx: Ctx): boolean {
  // server.mjs (unbundled, so process.env reads happen at runtime) passes
  // isProdCookie in the request metadata. NOTE: do NOT read
  // process.env.NODE_ENV directly here — `bun build` inlines it at build
  // time, which would bake the wrong cookie mode into the shipped bundle.
  return authMeta(ctx).isProdCookie === true;
}
const REFRESH_COOKIE_NAME_DEV = "crewkat_rt";
const REFRESH_COOKIE_NAME_PROD = "__Host-crewkat_rt"; // __Host- blocks subdomain cookie tossing
function refreshCookieName(secure: boolean): string {
  return secure ? REFRESH_COOKIE_NAME_PROD : REFRESH_COOKIE_NAME_DEV;
}
function refreshCookieHeader(secure: boolean, token: string): string {
  // Secure is omitted outside production so http://localhost dev keeps working.
  return `${refreshCookieName(secure)}=${token}; Path=/; Max-Age=${AUTH_REFRESH_DAYS * 24 * 60 * 60}; HttpOnly${secure ? "; Secure" : ""}; SameSite=Lax`;
}
function clearRefreshCookieHeader(secure: boolean): string {
  return `${refreshCookieName(secure)}=; Path=/; Max-Age=0; HttpOnly${secure ? "; Secure" : ""}; SameSite=Lax`;
}

// In-memory sliding-window rate limiter for refreshSession (single instance).
const refreshAttempts = new Map<string, number[]>();
function refreshRateLimited(key: string): boolean {
  const now = Date.now();
  const windowStart = now - 60_000;
  const times = (refreshAttempts.get(key) ?? []).filter((t) => t >= windowStart);
  times.push(now);
  refreshAttempts.set(key, times);
  if (refreshAttempts.size > 10_000) refreshAttempts.clear();
  return times.length > AUTH_REFRESH_RATE_LIMIT;
}

export async function issueSession(ctx: Ctx, userId: number) {
  const meta = authMeta(ctx);
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const familyId = crypto.randomUUID();
  // Short-lived proof: returned in the JSON body, kept in client memory only.
  const proof = randomHex(48);
  const proofExpiresAt = new Date(now.getTime() + AUTH_PROOF_MINUTES * 60_000);
  await db.insert(schema.authSessions).values({
    userId, tokenHash: await sha256(proof), tokenType: "proof", familyId,
    expiresAt: proofExpiresAt, lastSeenAt: now, createdAt: now,
    userAgent: (meta.userAgent ?? "").slice(0, 300), ipHash: meta.ipHash ?? "",
  });
  // Long-lived refresh token: HttpOnly cookie, 30-day absolute cap.
  const refreshToken = randomHex(48);
  const absoluteExpiresAt = new Date(now.getTime() + AUTH_REFRESH_DAYS * 24 * 60 * 60_000);
  await db.insert(schema.authSessions).values({
    userId, tokenHash: await sha256(refreshToken), tokenType: "refresh", familyId,
    absoluteExpiresAt, expiresAt: absoluteExpiresAt, lastSeenAt: now, createdAt: now,
    userAgent: (meta.userAgent ?? "").slice(0, 300), ipHash: meta.ipHash ?? "",
  });
  return { proof, proofExpiresAt, setCookies: [refreshCookieHeader(cookieSecure(ctx), refreshToken)] };
}
export async function requireSession(ctx: Ctx, token: string) {
  const db = ctx.db<typeof schema>();
  const session = (await db.select().from(schema.authSessions).where(eq(schema.authSessions.tokenHash, await sha256(token))).limit(1))[0];
  if (!session || session.revokedAt || session.expiresAt.getTime() <= Date.now()) throw new Error("Your session has expired. Sign in again.");
  // Admin panel Phase 2: a TOTP-pending proof is not a usable session until
  // verifyTotpLogin completes it.
  if (session.totpPending) throw new Error("Enter your authenticator code to finish signing in.");
  // Refresh tokens are never valid as general API credentials (cookie-only).
  if (session.tokenType === "refresh") throw new Error("Sign in to continue.");
  const user = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.id, session.userId)).limit(1))[0];
  if (!user?.emailVerifiedAt) throw new Error("Sign in to continue.");
  if (user.suspendedAt) throw new Error("This account has been suspended. Contact support for help.");
  // Track 1c: a company admin can deactivate a staff login. Enforced here
  // (not just at login) so an already-issued proof dies on its next call.
  if (user.deactivatedAt) throw new Error("This login has been deactivated by your company's admin. Contact them if this is a mistake.");
  // Dual-mode: legacy 30-day tokens keep their sliding renewal. Proof tokens
  // have a hard 15-minute expiry and are never extended.
  const stale = Date.now() - session.lastSeenAt.getTime() > 5 * 60_000;
  if (stale && session.tokenType === "legacy") {
    await db.update(schema.authSessions).set({ lastSeenAt: new Date(), expiresAt: new Date(Date.now() + AUTH_SESSION_DAYS * 24 * 60 * 60_000) }).where(eq(schema.authSessions.id, session.id));
  } else if (stale) {
    await db.update(schema.authSessions).set({ lastSeenAt: new Date() }).where(eq(schema.authSessions.id, session.id));
  }
  return user;
}
async function revokeSessionFamily(db: ReturnType<Ctx["db"]>, familyId: string | null, userId: number) {
  const now = new Date();
  if (familyId) {
    await db.update(schema.authSessions).set({ revokedAt: now }).where(and(eq(schema.authSessions.familyId, familyId), isNull(schema.authSessions.revokedAt)));
  } else {
    // Legacy rows have no family: revoke the user's legacy rows.
    await db.update(schema.authSessions).set({ revokedAt: now }).where(and(eq(schema.authSessions.userId, userId), eq(schema.authSessions.tokenType, "legacy"), isNull(schema.authSessions.revokedAt)));
  }
}
async function issueProofForRefresh(
  ctx: Ctx,
  db: ReturnType<Ctx["db"]>,
  refreshRow: typeof schema.authSessions.$inferSelect,
  rotate: boolean,
): Promise<{ proof: string; proofExpiresAt: Date; setCookies: string[] }> {
  const meta = authMeta(ctx);
  const now = new Date();
  const proof = randomHex(48);
  const proofExpiresAt = new Date(now.getTime() + AUTH_PROOF_MINUTES * 60_000);
  await db.insert(schema.authSessions).values({
    userId: refreshRow.userId, tokenHash: await sha256(proof), tokenType: "proof",
    familyId: refreshRow.familyId, expiresAt: proofExpiresAt, lastSeenAt: now, createdAt: now,
    userAgent: (meta.userAgent ?? "").slice(0, 300), ipHash: meta.ipHash ?? "",
  });
  if (!rotate) return { proof, proofExpiresAt, setCookies: [] };
  const successor = randomHex(48);
  await db.batch([
    db.update(schema.authSessions).set({ revokedAt: now, replacedBy: await sha256(successor) }).where(eq(schema.authSessions.id, refreshRow.id)),
    db.insert(schema.authSessions).values({
      userId: refreshRow.userId, tokenHash: await sha256(successor), tokenType: "refresh",
      familyId: refreshRow.familyId, absoluteExpiresAt: refreshRow.absoluteExpiresAt,
      expiresAt: refreshRow.absoluteExpiresAt ?? new Date(now.getTime() + AUTH_REFRESH_DAYS * 24 * 60 * 60_000),
      lastSeenAt: now, createdAt: now,
      userAgent: (meta.userAgent ?? "").slice(0, 300), ipHash: meta.ipHash ?? "",
    }),
  ]);
  return { proof, proofExpiresAt, setCookies: [refreshCookieHeader(cookieSecure(ctx), successor)] };
}

function normalizedEmail(value: string) {
  return value.trim().toLowerCase();
}
function randomHex(bytes = 32) {
  const values = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(values).map((value) => value.toString(16).padStart(2, "0")).join("");
}
function randomCode() {
  const value = crypto.getRandomValues(new Uint32Array(1))[0] ?? 0;
  return String(value % 1_000_000).padStart(6, "0");
}
async function sha256(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes)).map((item) => item.toString(16).padStart(2, "0")).join("");
}
async function derivePassword(password: string, saltHex: string, iterations: number) {
  const salt = Uint8Array.from(saltHex.match(/.{1,2}/g) ?? [], (value) => Number.parseInt(value, 16));
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, material, 256);
  return Array.from(new Uint8Array(bits)).map((item) => item.toString(16).padStart(2, "0")).join("");
}
export function authUserShape(row: typeof schema.authUsers.$inferSelect, announcementBanner: string) {
  return { id: row.id, name: row.name, email: row.email, companyId: row.companyId, role: row.role, teamRole: productRoleOf(row.role), tier: row.tier, isPlatformAdmin: row.isPlatformAdmin, marketplaceTermsAcceptedAt: row.marketplaceTermsAcceptedAt ? row.marketplaceTermsAcceptedAt.toISOString() : null, marketplaceTermsVersion: row.marketplaceTermsVersion, termsAcceptedAt: row.termsAcceptedAt ? row.termsAcceptedAt.toISOString() : null, termsVersion: row.termsVersion, announcementBanner, createdAt: row.createdAt.toISOString(), credentialType: row.credentialType ?? "email", access: effectiveAccess(productRoleOf(row.role), parseAccessOverrides(row.accessOverrides)) };
}
async function issueAuthCode(ctx: Ctx, userId: number, purpose: "verify_email" | "reset_password") {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const recent = (await db.select({ createdAt: schema.authTokens.createdAt }).from(schema.authTokens).where(and(eq(schema.authTokens.userId, userId), eq(schema.authTokens.purpose, purpose))).orderBy(desc(schema.authTokens.createdAt)).limit(1))[0];
  if (recent && now.getTime() - recent.createdAt.getTime() < 60_000) throw new Error("Please wait one minute before requesting another code.");
  const code = randomCode();
  await db.update(schema.authTokens).set({ consumedAt: now }).where(and(eq(schema.authTokens.userId, userId), eq(schema.authTokens.purpose, purpose), isNull(schema.authTokens.consumedAt)));
  await db.insert(schema.authTokens).values({ userId, purpose, tokenHash: await sha256(code), expiresAt: new Date(now.getTime() + AUTH_CODE_MINUTES * 60_000), createdAt: now });
  return code;
}
async function deliverAuthCode(ctx: Ctx, email: string, code: string, purpose: "verify_email" | "reset_password") {
  const result = await ctx.executePrivileged(privileged.sendAuthEmail, { to: email, code, purpose });
  return authCodeClientResult(code, result.delivery);
}

// ---------------------------------------------------------------------------
// Chunk D: referral loop. Each user gets an 8-char referral code; when a
// referred user completes email verification, the referrer's company earns
// +5 bonus marketplace listings (settings.listing_bonus, added on top of
// the free_listing_limit platform setting).
// ---------------------------------------------------------------------------

const REFERRAL_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function makeReferralCode(): string {
  let code = "";
  for (let i = 0; i < 8; i++) code += REFERRAL_CODE_ALPHABET[randomInt(REFERRAL_CODE_ALPHABET.length)];
  return code;
}

async function uniqueReferralCode(db: ReturnType<Ctx["db"]>): Promise<string> {
  for (let attempt = 0; attempt < 25; attempt++) {
    const code = makeReferralCode();
    const existing = (await db.select({ id: schema.authUsers.id }).from(schema.authUsers).where(eq(schema.authUsers.referralCode, code)).limit(1))[0];
    if (!existing) return code;
  }
  throw new Error("Could not generate a referral code. Try again.");
}

function normalizeReferralCode(raw: string | undefined): string | null {
  const code = (raw ?? "").trim().toUpperCase();
  return /^[A-Z0-9]{8}$/.test(code) ? code : null;
}

async function getCompanyListingBonus(db: ReturnType<Ctx["db"]>): Promise<number> {
  const row = (await db.select({ listingBonus: schema.settings.listingBonus }).from(schema.settings).limit(1))[0];
  return row?.listingBonus ?? 0;
}

async function getEffectiveListingLimit(db: ReturnType<Ctx["db"]>): Promise<{ base: number; bonus: number; effective: number }> {
  const base = await getIntPlatformSetting(db, "free_listing_limit");
  const bonus = await getCompanyListingBonus(db);
  return { base, bonus, effective: base + bonus };
}

function appPublicUrl(): string {
  const configured = (process.env.CREWKAT_PUBLIC_URL ?? "").trim().replace(/\/$/, "");
  return configured || "https://crewkat.com";
}

type WorkspaceCtx = Ctx & { workspaceCompanyId: number; workspaceUserId: number; workspaceTier: "free" | "premium"; workspaceRole?: ProductRole; unscopedDb?: () => ReturnType<Ctx["db"]> };
const GLOBAL_MARKETPLACE_READ_TABLES = new Set<unknown>([
  schema.marketplaceListings,
  schema.marketplaceListingPhotos,
  schema.marketplaceMessages,
]);

function wrapScopedQuery(target: any, scope: unknown, state = { applied: false }): any {
  return new Proxy(target, {
    get(current, property) {
      if (property === "where") return (condition: unknown) => {
        state.applied = true;
        return wrapScopedQuery(current.where(and(scope as any, condition as any)), scope, state);
      };
      if (property === "then" || property === "execute" || property === "all" || property === "get") {
        const scoped = state.applied ? current : current.where(scope);
        state.applied = true;
        const value = Reflect.get(scoped, property);
        return typeof value === "function" ? value.bind(scoped) : value;
      }
      const value = Reflect.get(current, property);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => wrapScopedQuery(value.apply(current, args), scope, state);
    },
  });
}

function workspaceDb(rawDb: any, companyId: number): any {
  return new Proxy(rawDb, {
    get(target, property) {
      if (property === "select") return (...selectionArgs: unknown[]) => {
        const selectBuilder = target.select(...selectionArgs);
        return new Proxy(selectBuilder, {
          get(selectTarget, selectProperty) {
            if (selectProperty !== "from") {
              const value = Reflect.get(selectTarget, selectProperty);
              return typeof value === "function" ? value.bind(selectTarget) : value;
            }
            return (table: any) => {
              const query = selectTarget.from(table);
              const companyColumn = table?.companyId;
              if (!companyColumn || GLOBAL_MARKETPLACE_READ_TABLES.has(table)) return query;
              return wrapScopedQuery(query, eq(companyColumn, companyId));
            };
          },
        });
      };
      if (property === "insert") return (table: any) => {
        const insertBuilder = target.insert(table);
        const companyColumn = table?.companyId;
        if (!companyColumn) return insertBuilder;
        return new Proxy(insertBuilder, {
          get(insertTarget, insertProperty) {
            if (insertProperty !== "values") {
              const value = Reflect.get(insertTarget, insertProperty);
              return typeof value === "function" ? value.bind(insertTarget) : value;
            }
            return (values: Record<string, unknown> | Array<Record<string, unknown>>) => insertTarget.values(
              Array.isArray(values)
                ? values.map((value) => ({ companyId, ...value }))
                : { companyId, ...values },
            );
          },
        });
      };
      if (property === "update" || property === "delete") return (table: any) => {
        const builder = target[property](table);
        const companyColumn = table?.companyId;
        return companyColumn ? wrapScopedQuery(builder, eq(companyColumn, companyId)) : builder;
      };
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function withWorkspace(ctx: Ctx, user: typeof schema.authUsers.$inferSelect): WorkspaceCtx {
  const scoped = Object.create(ctx) as WorkspaceCtx;
  const rawDb = () => ctx.db<typeof schema>();
  Object.defineProperties(scoped, {
    db: { value: () => workspaceDb(rawDb(), user.companyId) },
    unscopedDb: { value: rawDb },
    workspaceCompanyId: { value: user.companyId },
    workspaceUserId: { value: user.id },
    workspaceTier: { value: user.tier },
    workspaceRole: { value: productRoleOf(user.role) },
  });
  return scoped;
}

export function workspaceIdentity(ctx: Ctx) {
  const scoped = ctx as WorkspaceCtx;
  if (!scoped.workspaceCompanyId || !scoped.workspaceUserId) throw new Error("Sign in to continue.");
  return scoped;
}

// ---------------------------------------------------------------------------
// Platform admin (Danny): guard + audit log + platform settings.
// ---------------------------------------------------------------------------

export async function requirePlatformAdmin(ctx: Ctx) {
  const identity = workspaceIdentity(ctx);
  const db = ctx.db<typeof schema>();
  const user = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.id, identity.workspaceUserId)).limit(1))[0];
  if (!user?.isPlatformAdmin) throw new Error("Platform admin access required.");
  return { identity, admin: user };
}

// Track 1c: company-admin guard for the team-management actions. The
// role map in protectActions already gates these action names to Admin;
// this is the in-handler second lock (same pattern as the legacy
// app_users owner checks), re-resolving the caller from the database so
// a stale workspace role can never slip a team change through.
export async function requireCompanyAdmin(ctx: Ctx) {
  const identity = workspaceIdentity(ctx);
  const db = platformDb(ctx);
  const user = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.id, identity.workspaceUserId)).limit(1))[0];
  if (!user || user.companyId !== identity.workspaceCompanyId || productRoleOf(user.role) !== "admin") {
    throw new Error("Admin access required. Only your company's admin can manage the team.");
  }
  return { identity, admin: user };
}

// ---------------------------------------------------------------------------
// Tier 2 (0089): companies, crew PIN credentials, tier gating, and the
// payload shaping that enforces the per-member access switches.
// ---------------------------------------------------------------------------

export type CompanyTier = "app" | "office";

// Crew codes use the referral-code alphabet (no confusable 0/O/1/I/L).
const CREW_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export function normalizeCrewCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function crewCodeDisplay(normalized: string): string {
  return normalized.length === 8 ? `${normalized.slice(0, 4)}-${normalized.slice(4)}` : normalized;
}

function makeCrewCode(): string {
  let code = "";
  for (let i = 0; i < 8; i++) code += CREW_CODE_ALPHABET[randomInt(CREW_CODE_ALPHABET.length)];
  return crewCodeDisplay(code);
}

async function uniqueCrewCode(db: ReturnType<Ctx["db"]>): Promise<string> {
  for (let attempt = 0; attempt < 25; attempt++) {
    const code = makeCrewCode();
    const existing = (await db.select({ id: schema.companies.id }).from(schema.companies).where(eq(schema.companies.crewCode, code)).limit(1))[0];
    if (!existing) return code;
  }
  throw new Error("Could not generate a crew code. Try again.");
}

// Companies were implicit before 0089 (just a company_id integer), so
// rows are created lazily: the first Team-surface call for a company
// mints its row (tier "office" — the grandfathered default) and its
// crew code. signUp also calls this for brand-new companies.
export async function ensureCompanyRow(db: ReturnType<Ctx["db"]>, companyId: number): Promise<typeof schema.companies.$inferSelect> {
  const existing = (await db.select().from(schema.companies).where(eq(schema.companies.id, companyId)).limit(1))[0];
  if (existing) {
    if (existing.crewCode) return existing;
    const crewCode = await uniqueCrewCode(db);
    await db.update(schema.companies).set({ crewCode, updatedAt: new Date() }).where(eq(schema.companies.id, companyId));
    return { ...existing, crewCode };
  }
  const now = new Date();
  const crewCode = await uniqueCrewCode(db);
  const made = (await db.insert(schema.companies).values({ id: companyId, crewCode, tier: "office", createdAt: now, updatedAt: now }).returning())[0];
  if (!made) throw new Error("The company record could not be created.");
  return made;
}

// Tier gate for the Office-tier capabilities (staff accounts, crew
// logins, override switches — the whole Team surface). Companies on the
// "app" tier are single-user: creating or re-scoping logins is refused
// with an upgrade message. Deactivation is deliberately NOT gated (see
// updateStaffMember) — an off switch must always work.
export async function assertOfficeTier(db: ReturnType<Ctx["db"]>, companyId: number): Promise<void> {
  const company = await ensureCompanyRow(db, companyId);
  if (company.tier !== "office") {
    throw new Error("Team logins are part of the Crewkat Office plan. Upgrade this company to Office to add staff and crew logins.");
  }
}

// --- Crew PINs -------------------------------------------------------------
// A PIN identifies a member only together with the company code, and
// must be unique among the company's crew logins (the login supplies
// nothing else). PINs are 6 digits, PBKDF2-hashed like passwords.

async function pinMatches(pin: string, row: { pinHash: string | null; pinSalt: string | null }): Promise<boolean> {
  if (!row.pinHash || !row.pinSalt) return false;
  return (await derivePassword(pin, row.pinSalt, AUTH_PASSWORD_ITERATIONS)) === row.pinHash;
}

async function generateUniqueCrewPin(db: ReturnType<Ctx["db"]>, companyId: number, excludeUserId?: number): Promise<string> {
  const members = await db.select({ id: schema.authUsers.id, pinHash: schema.authUsers.pinHash, pinSalt: schema.authUsers.pinSalt })
    .from(schema.authUsers)
    .where(and(eq(schema.authUsers.companyId, companyId), eq(schema.authUsers.credentialType, "crew_pin")));
  for (let attempt = 0; attempt < 50; attempt++) {
    const pin = randomCode();
    let clash = false;
    for (const member of members) {
      if (excludeUserId !== undefined && member.id === excludeUserId) continue;
      if (await pinMatches(pin, member)) { clash = true; break; }
    }
    if (!clash) return pin;
  }
  throw new Error("Could not generate a crew PIN. Try again.");
}

// Crew sign-in lockout: failed attempts are recorded per company in
// rate_limit_events (scope "crew-login:fail"); 10 failures inside 15
// minutes locks crew sign-in for the whole company until they age out.
// A successful sign-in clears the counter. Per-company (not per-member)
// because the login attempt itself doesn't say which member it targets
// until the PIN matches.
const CREW_LOGIN_MAX_FAILURES = 10;
const CREW_LOGIN_WINDOW_MS = 15 * 60_000;

async function crewLoginLocked(db: ReturnType<Ctx["db"]>, companyId: number): Promise<boolean> {
  const windowStart = new Date(Date.now() - CREW_LOGIN_WINDOW_MS);
  const hits = await db.select({ id: schema.rateLimitEvents.id }).from(schema.rateLimitEvents)
    .where(and(eq(schema.rateLimitEvents.scope, "crew-login:fail"), eq(schema.rateLimitEvents.key, String(companyId)), gte(schema.rateLimitEvents.occurredAt, windowStart)));
  return hits.length >= CREW_LOGIN_MAX_FAILURES;
}

async function recordCrewLoginFailure(db: ReturnType<Ctx["db"]>, companyId: number): Promise<void> {
  await db.insert(schema.rateLimitEvents).values({ scope: "crew-login:fail", key: String(companyId), occurredAt: new Date() });
}

async function clearCrewLoginFailures(db: ReturnType<Ctx["db"]>, companyId: number): Promise<void> {
  await db.delete(schema.rateLimitEvents).where(and(eq(schema.rateLimitEvents.scope, "crew-login:fail"), eq(schema.rateLimitEvents.key, String(companyId))));
}

// --- Access shaping ----------------------------------------------------------
// The jobs a member "has": jobs with an appointment whose crewMember
// text names them (the app's existing free-text crew assignment), plus
// jobs they have clocked time on. Used when seeAllJobs is off.
export async function assignedJobIds(db: ReturnType<Ctx["db"]>, user: { name: string; companyId: number }): Promise<Set<number>> {
  const ids = new Set<number>();
  const nameKey = user.name.trim().toLowerCase();
  if (!nameKey) return ids;
  const appts = await db.select({ jobId: schema.appointments.jobId, crewMember: schema.appointments.crewMember })
    .from(schema.appointments).where(eq(schema.appointments.companyId, user.companyId));
  for (const a of appts) {
    if (a.jobId != null && a.crewMember.trim().toLowerCase() === nameKey) ids.add(a.jobId);
  }
  const times = await db.select({ jobId: schema.timeEntries.jobId, crewMember: schema.timeEntries.crewMember })
    .from(schema.timeEntries).where(eq(schema.timeEntries.companyId, user.companyId));
  for (const t of times) {
    if (t.crewMember.trim().toLowerCase() === nameKey) ids.add(t.jobId);
  }
  return ids;
}

type AnyRecord = Record<string, any>;

function stripLineItemAmounts(holder: AnyRecord): void {
  if (Array.isArray(holder.lineItems)) {
    holder.lineItems = holder.lineItems.map((item: AnyRecord) => ({ ...item, amount: "" }));
  }
  if (Array.isArray(holder.materials)) {
    holder.materials = holder.materials.map((item: any) => (
      item && typeof item === "object" && "amount" in item ? { ...item, amount: "" } : item
    ));
  }
}

// Money VALUES are blanked/zeroed in place (payload shapes — and the
// clients' zod response contracts — stay identical; the numbers simply
// never reach a member whose seeMoney switch is off).
function stripQuoteMoney(quote: AnyRecord): AnyRecord {
  const out = { ...quote, subtotal: "", total: "", discountValue: "", taxValue: "" };
  // Line items include the tickable option rows — their amounts are
  // money too, so they blank with the rest.
  stripLineItemAmounts(out);
  return out;
}

function stripInvoiceMoney(invoice: AnyRecord): AnyRecord {
  const out = {
    ...invoice,
    subtotal: "", total: "", discountValue: "", taxValue: "",
    paidToDate: "", balanceRemaining: "", lateFeeAccrued: "", totalWithLateFee: "",
    payments: Array.isArray(invoice.payments) ? invoice.payments.map((p: AnyRecord) => ({ ...p, amount: "" })) : invoice.payments,
  };
  stripLineItemAmounts(out);
  return out;
}

function stripJobMoney(job: AnyRecord): AnyRecord {
  return { ...job, amountDue: "", contractSum: "", depositAmount: "", paymentNotes: "" };
}

function stripContact(holder: AnyRecord): AnyRecord {
  return { ...holder, clientPhone: "", clientEmail: "" };
}

// Post-handler payload shaping for the access switches, run inside
// protectActions. Only the payloads a Field/Office member can already
// reach are shaped; role-gated surfaces never get here for them.
export async function applyAccessShaping(
  db: ReturnType<Ctx["db"]>,
  user: typeof schema.authUsers.$inferSelect,
  access: EffectiveAccess,
  actionName: string,
  result: unknown,
): Promise<unknown> {
  if (!result || typeof result !== "object") return result;
  const out = result as AnyRecord;

  if (actionName === "listInvoices" && Array.isArray(out.invoices)) {
    if (!access.seeMoney) out.invoices = out.invoices.map(stripInvoiceMoney);
    if (!access.seeClientContact) out.invoices = out.invoices.map(stripContact);
    return out;
  }
  if (actionName === "listQuotes" && Array.isArray(out.quotes)) {
    if (!access.seeMoney) out.quotes = out.quotes.map(stripQuoteMoney);
    if (!access.seeClientContact) out.quotes = out.quotes.map(stripContact);
    return out;
  }
  if (actionName === "listClients" && Array.isArray(out.clients)) {
    out.clients = out.clients.map((client: AnyRecord) => {
      let shaped = client;
      if (!access.seeClientContact) shaped = { ...shaped, phone: "", email: "" };
      if (!access.seeMoney) shaped = { ...shaped, totalInvoiced: 0, totalPaid: 0, balanceDue: 0, paymentPercent: 0, lastInvoiceAt: "", lastPaymentAt: "" };
      return shaped;
    });
    return out;
  }
  if (actionName === "getClient") {
    if (out.client) {
      if (!access.seeClientContact) out.client = { ...out.client, phone: "", email: "" };
      if (!access.seeMoney) out.client = { ...out.client, totalInvoiced: 0, totalPaid: 0, balanceDue: 0, paymentPercent: 0, lastInvoiceAt: "", lastPaymentAt: "" };
    }
    if (Array.isArray(out.jobs)) {
      out.jobs = out.jobs.map((job: AnyRecord) => {
        let shaped = job;
        if (!access.seeMoney) shaped = stripJobMoney(shaped);
        if (!access.seeClientContact) shaped = stripContact(shaped);
        return shaped;
      });
    }
    if (Array.isArray(out.quotes) && !access.seeMoney) out.quotes = out.quotes.map(stripQuoteMoney);
    return out;
  }
  if (actionName === "listJobs" && Array.isArray(out.jobs)) {
    let jobs = out.jobs as AnyRecord[];
    if (!access.seeAllJobs) {
      const mine = await assignedJobIds(db, user);
      jobs = jobs.filter((job) => mine.has(job.id));
    }
    if (!access.seeMoney) jobs = jobs.map(stripJobMoney);
    if (!access.seeClientContact) jobs = jobs.map(stripContact);
    out.jobs = jobs;
    return out;
  }
  if (actionName === "listAppointments" && Array.isArray(out.appointments)) {
    let appts = out.appointments as AnyRecord[];
    if (!access.seeAllJobs) {
      const mine = await assignedJobIds(db, user);
      const nameKey = user.name.trim().toLowerCase();
      appts = appts.filter((a) => (a.jobId != null && mine.has(a.jobId)) || (typeof a.crewMember === "string" && a.crewMember.trim().toLowerCase() === nameKey && nameKey !== ""));
    }
    if (!access.seeClientContact) {
      appts = appts.map((a) => ({ ...a, clientPhone: "" }));
    }
    out.appointments = appts;
    return out;
  }
  if (actionName === "getJob") {
    if (out.job) {
      if (!access.seeAllJobs) {
        const mine = await assignedJobIds(db, user);
        if (!mine.has(out.job.id)) {
          throw new Error("That job isn't on your schedule. Ask your admin or office if it should be.");
        }
      }
      if (!access.seeMoney) {
        out.job = stripJobMoney(out.job);
        if (Array.isArray(out.documents)) {
          out.documents = out.documents.map((doc: AnyRecord) => ({ ...doc, amount: "" }));
        }
        if (Array.isArray(out.receipts)) {
          out.receipts = out.receipts.map((receipt: AnyRecord) => ({ ...receipt, amount: "" }));
        }
        out.contractSummary = null;
      }
      if (!access.seeClientContact) out.job = stripContact(out.job);
    }
    return out;
  }
  // Wave 1 surfaces: the Production Board, the follow-up queue, the job
  // budget and the timelines carry money too — same rules as above.
  if (actionName === "getProductionBoard" && Array.isArray(out.jobs)) {
    let jobs = out.jobs as AnyRecord[];
    if (!access.seeAllJobs) {
      const mine = await assignedJobIds(db, user);
      jobs = jobs.filter((job) => mine.has(job.id));
    }
    if (!access.seeMoney) {
      jobs = jobs.map((job) => ({ ...job, contractSum: "", invoiced: "", paid: "", marginPercent: null, lowMargin: false, hasCosts: false }));
    }
    out.jobs = jobs;
    return out;
  }
  if (actionName === "getJobBudget" && out.budget) {
    if (!access.seeMoney) {
      out.budget = { contract: "", invoiced: "", paid: "", costs: "", materials: "", labor: "", expenses: "", subcontractors: "", hasCosts: false, marginPercent: null, lowMargin: false };
    }
    return out;
  }
  if (actionName === "getFollowUpQueue" && Array.isArray(out.items)) {
    if (!access.seeMoney) {
      out.items = out.items.map((item: AnyRecord) => ({ ...item, amount: null }));
    }
    return out;
  }
  if ((actionName === "getJobTimeline" || actionName === "getClientTimeline") && Array.isArray(out.events)) {
    if (!access.seeMoney) {
      const scrub = (text: string) => text.replace(/\$[\d,]+(\.\d{2})?/g, "$—");
      out.events = out.events.map((event: AnyRecord) => ({ ...event, title: scrub(String(event.title ?? "")), body: scrub(String(event.body ?? "")) }));
    }
    return out;
  }
  return result;
}

// Admin panel Phase 2: platform-team membership = is_platform_admin OR a row
// in admin_team_roles (used by the login TOTP gate).
export async function isPlatformTeamMember(db: ReturnType<Ctx["db"]>, user: { id: number; isPlatformAdmin: boolean }): Promise<boolean> {
  if (user.isPlatformAdmin) return true;
  const row = (await db.select({ userId: schema.adminTeamRoles.userId }).from(schema.adminTeamRoles).where(eq(schema.adminTeamRoles.userId, user.id)).limit(1))[0];
  return !!row;
}

// Platform-admin actions must see and change rows across ALL companies.
// The workspace ctx's `db` proxy auto-filters every table that has a
// company_id column down to the admin's own company, so admin handlers
// use this unscoped db instead.
// Support-report screenshots: the report row stores blob keys as JSON
// (migration 0084); thread views hydrate them to viewable URLs. A blob that
// can't be resolved yields a null URL instead of failing the whole thread.
export function parseScreenshotKeys(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((key): key is string => typeof key === "string" && key.length > 0).slice(0, 4) : [];
  } catch {
    return [];
  }
}

export async function hydrateScreenshots(ctx: Ctx, json: string | null | undefined): Promise<{ key: string; url: string | null }[]> {
  const keys = parseScreenshotKeys(json);
  return Promise.all(keys.map(async (key) => {
    let url: string | null = null;
    try { url = await ctx.blobs.getUrl(key); } catch { url = null; }
    return { key, url };
  }));
}

export function platformDb(ctx: Ctx): ReturnType<Ctx["db"]> {
  const scoped = ctx as WorkspaceCtx;
  if (typeof scoped.unscopedDb === "function") return scoped.unscopedDb();
  return ctx.db<typeof schema>();
}

export async function logAdminAction(db: ReturnType<Ctx["db"]>, adminUserId: number, action: string, targetType: string, targetId: string, details: string) {
  await db.insert(schema.adminAuditLog).values({ adminUserId, action, targetType, targetId, details, createdAt: new Date() });
}

// Admin panel Phase 1: shared account-deletion core (extracted from the
// self-service deleteMyAccount flow). Cancels an active Stripe subscription
// (best effort), wipes company-scoped tables when the user is the sole login
// on their company (otherwise only their personal rows), then deletes sessions
// and the user row. Returns counts for the caller to audit-log.
export async function deleteUserAccount(
  db: ReturnType<Ctx["db"]>,
  user: { id: number; companyId: number; stripeSubscriptionId: string | null; subscriptionStatus: string },
): Promise<{ tablesCleared: number; soleUser: boolean }> {
  // 1. Stop billing immediately: cancel an active Stripe subscription.
  if (user.stripeSubscriptionId && ["active", "trialing", "past_due"].includes(user.subscriptionStatus)) {
    const secretKey = process.env.STRIPE_SECRET_KEY?.trim();
    if (secretKey) {
      try {
        await fetch(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(user.stripeSubscriptionId)}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${secretKey}` },
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        });
      } catch {
        // Best effort: continue with deletion even if Stripe is unreachable.
      }
    }
  }
  // 2. Wipe data: every company-scoped table via the schema column map
  // (future-proof), plus personal userId rows. Sole login -> whole
  // company goes; shared company -> only this user's rows.
  const companyId = user.companyId;
  const others = await db.select({ id: schema.authUsers.id }).from(schema.authUsers)
    .where(and(eq(schema.authUsers.companyId, companyId), ne(schema.authUsers.id, user.id))).limit(1);
  const soleUser = others.length === 0;
  let tablesCleared = 0;
  for (const table of Object.values(schema)) {
    if (!isTable(table) || table === schema.authUsers || table === schema.adminAuditLog) continue;
    const cols = getTableColumns(table) as Record<string, unknown>;
    try {
      if (soleUser && "companyId" in cols) {
        await db.delete(table).where(eq(cols.companyId as never, companyId));
        tablesCleared++;
      } else if ("userId" in cols) {
        await db.delete(table).where(eq(cols.userId as never, user.id));
        tablesCleared++;
      }
    } catch (e) {
      // Schema drift: schema.ts still defines tables/columns dropped by
      // old migrations. Drizzle wraps the sqlite error, so check the
      // cause chain. Skip drift; rethrow real errors.
      const msg = e instanceof Error ? `${e.message} ${(e as { cause?: { message?: string } }).cause?.message ?? ""}` : "";
      if (/no such (table|column)/.test(msg)) continue;
      throw e;
    }
  }
  // 3. Sessions + the login itself.
  await db.delete(schema.authSessions).where(eq(schema.authSessions.userId, user.id));
  await db.delete(schema.authUsers).where(eq(schema.authUsers.id, user.id));
  return { tablesCleared, soleUser };
}

export async function getPlatformSetting(db: ReturnType<Ctx["db"]>, key: string, fallback: string): Promise<string> {
  const row = (await db.select().from(schema.platformSettings).where(eq(schema.platformSettings.key, key)).limit(1))[0];
  return row?.value ?? fallback;
}

async function getFlagThreshold(db: ReturnType<Ctx["db"]>): Promise<number> {
  const raw = await getPlatformSetting(db, "flag_threshold", "3");
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 1 && parsed <= 10 ? parsed : 3;
}

type PlatformSettingType = "boolean" | "int" | "text";
interface PlatformSettingDef { type: PlatformSettingType; labelEn: string; labelEs: string; min?: number; max?: number; maxLength?: number; fallback: string }
const PLATFORM_SETTING_DEFS: Record<string, PlatformSettingDef> = {
  auto_moderation_enabled: { type: "boolean", labelEn: "Automatic listing moderation", labelEs: "Moderación automática de publicaciones", fallback: "1" },
  flag_threshold: { type: "int", labelEn: "Flags before review", labelEs: "Reportes antes de revisión", min: 1, max: 10, fallback: "3" },
  free_listing_limit: { type: "int", labelEn: "Free plan active listings", labelEs: "Publicaciones activas del plan gratis", min: 1, max: 100, fallback: "3" },
  announcement_banner: { type: "text", labelEn: "Announcement banner", labelEs: "Anuncio (banner)", maxLength: 300, fallback: "" },
  default_max_sms_per_day: { type: "int", labelEn: "Default max SMS per day", labelEs: "Máx. SMS por día (defecto)", min: 1, max: 100000, fallback: "50" },
  default_max_push_per_day: { type: "int", labelEn: "Default max pushes per day", labelEs: "Máx. notificaciones por día (defecto)", min: 1, max: 100000, fallback: "100" },
  // Admin panel Phase 2: managed through the dedicated Platform section of
  // the admin Settings tab (adminMaintenanceSet, branding, 2FA actions), not
  // the generic settings list.
  maintenance_mode: { type: "boolean", labelEn: "Maintenance mode", labelEs: "Modo de mantenimiento", fallback: "0" },
  maintenance_message: { type: "text", labelEn: "Maintenance message", labelEs: "Mensaje de mantenimiento", maxLength: 300, fallback: "" },
  brand_primary_color: { type: "text", labelEn: "Brand primary color", labelEs: "Color primario de marca", maxLength: 7, fallback: "#e8590c" },
  platform_logo_blob_key: { type: "text", labelEn: "Platform logo (blob key)", labelEs: "Logotipo de la plataforma (blob)", maxLength: 500, fallback: "" },
  admin_2fa_required: { type: "boolean", labelEn: "Require 2FA for platform team", labelEs: "Exigir 2FA al equipo de la plataforma", fallback: "0" },
};

function normalizePlatformSetting(key: string, raw: string): string {
  const def = PLATFORM_SETTING_DEFS[key];
  if (!def) throw new Error(`Unknown platform setting: ${key}`);
  if (def.type === "boolean") {
    if (raw !== "0" && raw !== "1") throw new Error(`Invalid value for ${key}: expected 0 or 1.`);
    return raw;
  }
  if (def.type === "int") {
    const trimmed = raw.trim();
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(parsed) || String(parsed) !== trimmed) throw new Error(`Invalid value for ${key}: expected a whole number.`);
    if (parsed < (def.min ?? 0) || parsed > (def.max ?? Number.MAX_SAFE_INTEGER)) throw new Error(`Invalid value for ${key}: expected ${def.min}–${def.max}.`);
    return String(parsed);
  }
  const text = raw.trim();
  if (text.length > (def.maxLength ?? 1000)) throw new Error(`Invalid value for ${key}: keep it under ${def.maxLength} characters.`);
  return text;
}

async function getIntPlatformSetting(db: ReturnType<Ctx["db"]>, key: string): Promise<number> {
  const fallback = Number.parseInt(PLATFORM_SETTING_DEFS[key]?.fallback ?? "0", 10);
  const parsed = Number.parseInt(await getPlatformSetting(db, key, String(fallback)), 10);
  if (!Number.isFinite(parsed)) return fallback;
  const def = PLATFORM_SETTING_DEFS[key];
  if (def?.min !== undefined && parsed < def.min) return def.min;
  if (def?.max !== undefined && parsed > def.max) return def.max;
  return parsed;
}

async function requireMarketplaceEnabled(db: ReturnType<Ctx["db"]>): Promise<void> {
  if (!(await isFeatureEnabled(db, "marketplace_enabled"))) throw new Error("MARKETPLACE_DISABLED");
}

async function isAutoModerationEnabled(db: ReturnType<Ctx["db"]>): Promise<boolean> {
  return (await getPlatformSetting(db, "auto_moderation_enabled", "1")) === "1";
}

// ---------------------------------------------------------------------------
// Automated backups (in-process scheduler; Tier A snapshots + Tier B weekly
// full archives, offsite via Resend email attachments, monthly restore test).
// ---------------------------------------------------------------------------

const BACKUP_DIR_NAME = "backups";
const BACKUP_RESEND_LIMIT_BYTES = 40_000_000; // Resend total email size ceiling
const execFileAsync = promisify(execFile);

type BackupKind = "daily-db" | "weekly-full" | "manual";

interface BackupS3Config {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  prefix: string;
  /** True only when endpoint, bucket, and both keys are all set. */
  configured: boolean;
  /** True when some but not all of the required vars are set. */
  partial: boolean;
  /** Names of the required env vars that are missing (never values). */
  missing: string[];
}

interface BackupConfig {
  alertEmail: string;
  hour: number;
  diskCapMB: number;
  fullSizeAlertMB: number;
  s3: BackupS3Config;
}

function backupConfig(): BackupConfig {
  const int = (value: string | undefined, fallback: number) => {
    const parsed = Number.parseInt(value ?? "", 10);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  // Phase 2 offsite (dev-briefs/automated-backups.md §2.5): S3-compatible
  // object storage (Cloudflare R2 / Backblaze B2) via BACKUP_S3_* env vars.
  const s3Endpoint = (process.env.BACKUP_S3_ENDPOINT || "").trim().replace(/\/+$/, "");
  const s3Bucket = (process.env.BACKUP_S3_BUCKET || "").trim();
  const s3AccessKeyId = (process.env.BACKUP_S3_ACCESS_KEY_ID || "").trim();
  const s3SecretAccessKey = (process.env.BACKUP_S3_SECRET_ACCESS_KEY || "").trim();
  const s3Required: Array<[string, string]> = [
    ["BACKUP_S3_ENDPOINT", s3Endpoint],
    ["BACKUP_S3_BUCKET", s3Bucket],
    ["BACKUP_S3_ACCESS_KEY_ID", s3AccessKeyId],
    ["BACKUP_S3_SECRET_ACCESS_KEY", s3SecretAccessKey],
  ];
  const s3Missing = s3Required.filter(([, value]) => !value).map(([name]) => name);
  let s3Prefix = (process.env.BACKUP_S3_PREFIX || "backups/").trim();
  if (s3Prefix && !s3Prefix.endsWith("/")) s3Prefix += "/";
  const s3: BackupS3Config = {
    endpoint: s3Endpoint,
    bucket: s3Bucket,
    accessKeyId: s3AccessKeyId,
    secretAccessKey: s3SecretAccessKey,
    region: (process.env.BACKUP_S3_REGION || "auto").trim() || "auto",
    prefix: s3Prefix,
    configured: s3Missing.length === 0,
    partial: s3Missing.length > 0 && s3Missing.length < s3Required.length,
    missing: s3Missing,
  };
  return {
    alertEmail: (process.env.BACKUP_ALERT_EMAIL || "").trim(),
    hour: Math.min(23, Math.max(0, int(process.env.BACKUP_HOUR, 3))),
    diskCapMB: Math.max(128, int(process.env.BACKUP_DISK_CAP_MB, 1024)),
    fullSizeAlertMB: Math.max(5, int(process.env.BACKUP_FULL_SIZE_ALERT_MB, 30)),
    s3,
  };
}

function utcStamp(date = new Date()) {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function sendBackupAlert(ctx: Ctx, cfg: BackupConfig, subject: string, text: string) {
  if (!cfg.alertEmail) {
    console.error(`[crewkat][backup] ALERT (no BACKUP_ALERT_EMAIL configured): ${subject}\n${text}`);
    return;
  }
  try {
    await ctx.executePrivileged(privileged.sendBackupEmail, { to: cfg.alertEmail, subject, text, attachments: [] });
  } catch (error) {
    console.error("[crewkat][backup] alert email failed:", error);
  }
}

// ---------------------------------------------------------------------------
// Phase 2 offsite: S3-compatible upload (Cloudflare R2 / Backblaze B2).
// Hand-rolled AWS Signature Version 4 using only node:crypto — no AWS SDK.
// Path-style URLs (`<endpoint>/<bucket>/<key>`) work for both R2 and B2.
// The file is read into memory for hashing + upload, consistent with the
// existing email path (which base64-loads the same archive); archives are
// tens of MB, so this stays well within the server's memory envelope.
// ---------------------------------------------------------------------------

function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function signS3Request(s3: BackupS3Config, method: "PUT" | "HEAD", key: string, payloadHash: string): { url: string; headers: Record<string, string> } {
  const amzDate = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const dateStamp = amzDate.slice(0, 8);
  const canonicalUri = "/" + [s3.bucket, ...key.split("/")].map((segment) => encodeURIComponent(segment)).join("/");
  const host = new URL(s3.endpoint).host;
  const signedHeaders: Record<string, string> = {
    host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  const headerNames = Object.keys(signedHeaders).sort();
  const canonicalHeaders = headerNames.map((name) => `${name}:${signedHeaders[name]}\n`).join("");
  const canonicalRequest = [method, canonicalUri, "", canonicalHeaders, headerNames.join(";"), payloadHash].join("\n");
  const scope = `${dateStamp}/${s3.region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const kDate = hmacSha256(`AWS4${s3.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, s3.region);
  const kService = hmacSha256(kRegion, "s3");
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");
  return {
    url: `${s3.endpoint}${canonicalUri}`,
    headers: {
      ...signedHeaders,
      Authorization: `AWS4-HMAC-SHA256 Credential=${s3.accessKeyId}/${scope}, SignedHeaders=${headerNames.join(";")}, Signature=${signature}`,
    },
  };
}

/**
 * Uploads one file to the configured bucket and verifies the stored size via
 * a signed HEAD. Throws an Error with a safe (secret-free) message on any
 * HTTP or size-mismatch failure.
 */
async function uploadBackupToS3(s3: BackupS3Config, filePath: string, key: string, contentType: string): Promise<{ key: string; bytes: number }> {
  const body = await readFile(filePath);
  const put = signS3Request(s3, "PUT", key, sha256Hex(body));
  const putRes = await fetch(put.url, {
    method: "PUT",
    headers: { ...put.headers, "content-type": contentType },
    body,
  });
  if (!putRes.ok) {
    const detail = (await putRes.text().catch(() => "")).slice(0, 300).trim();
    throw new Error(`S3 PUT ${key} failed with HTTP ${putRes.status}${detail ? `: ${detail}` : ""}`);
  }
  const head = signS3Request(s3, "HEAD", key, sha256Hex(""));
  const headRes = await fetch(head.url, { method: "HEAD", headers: head.headers });
  if (!headRes.ok) throw new Error(`S3 HEAD ${key} failed with HTTP ${headRes.status}`);
  const remoteSize = Number(headRes.headers.get("content-length"));
  if (!Number.isFinite(remoteSize) || remoteSize !== body.length) {
    throw new Error(`S3 size mismatch for ${key}: uploaded ${body.length} bytes but the bucket reports ${headRes.headers.get("content-length") ?? "no size"}.`);
  }
  return { key, bytes: body.length };
}

async function pruneBackups(dir: string, cfg: BackupConfig, notes: string[]) {
  let entries: Array<{ name: string; path: string; mtimeMs: number; size: number }> = [];
  try {
    const names = await readdir(dir);
    for (const name of names) {
      if (!/^app-\d{8}-\d{6}-[0-9a-f]{6}\.db$/.test(name) && !/^crewkat-full-\d{8}-\d{6}\.tar\.gz$/.test(name)) continue;
      const path = join(dir, name);
      const st = await stat(path);
      if (st.isFile()) entries.push({ name, path, mtimeMs: st.mtimeMs, size: st.size });
    }
  } catch {
    return;
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs); // newest first
  const dailies = entries.filter((e) => e.name.endsWith(".db"));
  const weeklies = entries.filter((e) => e.name.endsWith(".tar.gz"));
  const keep = new Set<string>([...dailies.slice(0, 7), ...weeklies.slice(0, 4)].map((e) => e.path));
  // Never delete the newest daily or newest weekly, even under disk pressure.
  const protectedPaths = new Set<string>([...dailies.slice(0, 1), ...weeklies.slice(0, 1)].map((e) => e.path));
  const cap = cfg.diskCapMB * 1024 * 1024;
  let total = entries.filter((e) => keep.has(e.path)).reduce((sum, e) => sum + e.size, 0);
  const capVictims = entries.filter((e) => keep.has(e.path) && !protectedPaths.has(e.path)).sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const victim of capVictims) {
    if (total <= cap) break;
    await rm(victim.path, { force: true });
    keep.delete(victim.path);
    total -= victim.size;
    notes.push(`Pruned ${victim.name} (disk cap).`);
  }
  for (const entry of entries) {
    if (keep.has(entry.path)) continue;
    await rm(entry.path, { force: true });
    notes.push(`Pruned ${entry.name} (retention).`);
  }
}

interface BackupResult {
  ok: boolean;
  runId: number | null;
  kind: BackupKind;
  filePath: string | null;
  totalBytes: number | null;
  offsiteSent: boolean;
  integrityOk: boolean;
  error: string | null;
  /** Phase 2 S3 offsite outcome (absent/false when S3 is not configured). */
  s3Uploaded?: boolean;
  s3Key?: string | null;
  s3Error?: string | null;
}

export async function performBackup(ctx: Ctx, kind: BackupKind, notes = ""): Promise<BackupResult> {
  const cfg = backupConfig();
  const db = ctx.db<typeof schema>();
  const dir = join(ctx.spaceDir, BACKUP_DIR_NAME);
  const startedAt = new Date();
  let runId: number | null = null;

  const fail = async (error: string): Promise<BackupResult> => {
    if (runId) {
      await db.update(schema.backupRuns).set({ status: "failed", finishedAt: new Date(), error: error.slice(0, 2000) }).where(eq(schema.backupRuns.id, runId));
    }
    await sendBackupAlert(ctx, cfg, `[Crewkat backup] backup FAILED (${kind})`, `An automated Crewkat backup failed.\n\nKind: ${kind}\nTime: ${new Date().toISOString()}\nError: ${error}\nBackup run row: ${runId ?? "n/a"}\n\nOpen Crewkat → Settings → Backups to retry manually.`);
    return { ok: false, runId, kind, filePath: null, totalBytes: null, offsiteSent: false, integrityOk: false, error, s3Uploaded: false, s3Key: null, s3Error: null };
  };

  try {
    await mkdir(dir, { recursive: true });
    const claimed = await db.insert(schema.backupRuns).values({ kind, status: "running", startedAt, notes: notes || null }).returning({ id: schema.backupRuns.id });
    runId = claimed[0]?.id ?? null;
    if (!runId) throw new Error("Could not claim a backup run row.");

    // Tier A: consistent SQLite snapshot via VACUUM INTO.
    const stamp = utcStamp(startedAt);
    const snapshotName = `app-${stamp}-${crypto.randomUUID().slice(0, 6)}.db`;
    if (!/^app-\d{8}-\d{6}-[0-9a-f]{6}\.db$/.test(snapshotName)) throw new Error("Invalid snapshot name.");
    const snapshotPath = join(dir, snapshotName);
    const escapedSnapshot = snapshotPath.replace(/'/g, "''");
    await db.run(sql.raw(`VACUUM INTO '${escapedSnapshot}'`));
    const dbBytes = (await stat(snapshotPath)).size;

    // Verify the snapshot: ATTACH + integrity_check + row counts vs live.
    let integrityOk = false;
    await db.run(sql.raw(`ATTACH DATABASE '${escapedSnapshot}' AS __snap`));
    try {
      const check = await db.all(sql.raw(`PRAGMA __snap.integrity_check`));
      integrityOk = (check ?? []).every((row) => String((row as Record<string, unknown>).integrity_check).toLowerCase() === "ok");
      const counts = await db.all(sql.raw(
        `SELECT 'jobs' AS t, (SELECT count(*) FROM main.jobs) AS live, (SELECT count(*) FROM __snap.jobs) AS snap ` +
        `UNION ALL SELECT 'invoices', (SELECT count(*) FROM main.invoices), (SELECT count(*) FROM __snap.invoices) ` +
        `UNION ALL SELECT 'auth_users', (SELECT count(*) FROM main.auth_users), (SELECT count(*) FROM __snap.auth_users)`
      ));
      const mismatched = (counts ?? []).filter((row) => Number((row as Record<string, unknown>).live) !== Number((row as Record<string, unknown>).snap));
      if (!integrityOk) throw new Error("Snapshot integrity_check did not return ok.");
      if (mismatched.length > 0) throw new Error(`Row-count mismatch in snapshot: ${mismatched.map((row) => String((row as Record<string, unknown>).t)).join(", ")}.`);
    } finally {
      await db.run(sql.raw(`DETACH DATABASE __snap`));
    }

    // Tier B: weekly-full (or manual) also ships a tar.gz of the snapshot + blobs.
    let totalBytes = dbBytes;
    let blobBytes: number | null = null;
    let tarPath: string | null = null;
    let filePath = snapshotPath;
    if (kind === "weekly-full" || kind === "manual") {
      const tarName = `crewkat-full-${stamp}.tar.gz`;
      tarPath = join(dir, tarName);
      await mkdir(join(ctx.spaceDir, "blobs"), { recursive: true });
      await execFileAsync("tar", ["-czf", tarPath, "-C", dir, snapshotName, "-C", ctx.spaceDir, "blobs"]);
      totalBytes = (await stat(tarPath)).size;
      blobBytes = Math.max(0, totalBytes - dbBytes);
      filePath = tarPath;
    }

    // Retention + disk-cap pruning.
    const pruneNotes: string[] = [];
    await pruneBackups(dir, cfg, pruneNotes);

    // Phase 2 offsite: S3-compatible upload (R2/B2) when configured. Runs
    // before the email step so a successful upload is noted in the completion
    // email. An S3 failure never fails the backup itself (disk + email are
    // intact) — it is recorded in the run notes and alerted on below.
    let s3Key: string | null = null;
    let s3Bytes = 0;
    let s3Error: string | null = null;
    if (cfg.s3.partial) {
      pruneNotes.push(`S3 offsite partially configured (missing env: ${cfg.s3.missing.join(", ")}); upload skipped.`);
    } else if (cfg.s3.configured) {
      const target = tarPath
        ? { path: tarPath, key: `${cfg.s3.prefix}${basename(tarPath)}`, contentType: "application/gzip" }
        : { path: snapshotPath, key: `${cfg.s3.prefix}${snapshotName}`, contentType: "application/x-sqlite3" };
      try {
        const uploaded = await uploadBackupToS3(cfg.s3, target.path, target.key, target.contentType);
        s3Key = uploaded.key;
        s3Bytes = uploaded.bytes;
        pruneNotes.push(`S3 offsite upload ok: ${uploaded.key} (${formatBytes(uploaded.bytes)}).`);
      } catch (error) {
        s3Error = error instanceof Error ? error.message : String(error);
        pruneNotes.push(`S3 offsite upload FAILED: ${s3Error}`);
      }
    }

    // Offsite: email the snapshot (always) and the full archive when it fits.
    let offsiteSent = false;
    const dateLabel = startedAt.toISOString().slice(0, 10);
    if (cfg.alertEmail) {
      const attachments = [{
        filename: snapshotName,
        contentType: "application/x-sqlite3",
        dataBase64: (await readFile(snapshotPath)).toString("base64"),
      }];
      let subject = `[Crewkat backup] ${dateLabel} — app.db (${formatBytes(dbBytes)}) OK`;
      let text =
        `Automated Crewkat backup completed.\n\n` +
        `Kind: ${kind}\n` +
        `Snapshot: ${snapshotName} (${formatBytes(dbBytes)})\n` +
        `Integrity check: ok\n` +
        `Row counts: jobs / invoices / auth_users match the live database.\n` +
        `\nRestore: extract the attachment, verify it with PRAGMA integrity_check, and copy it over /data/app.db while the service is suspended. Full procedure: DEPLOY-RUNBOOK.md section 10.`;
      if (tarPath && totalBytes < BACKUP_RESEND_LIMIT_BYTES) {
        attachments.push({
          filename: basename(tarPath),
          contentType: "application/gzip",
          dataBase64: (await readFile(tarPath)).toString("base64"),
        });
        subject = `[Crewkat backup] ${dateLabel} — full (${formatBytes(totalBytes)}) OK`;
        text += `\nFull snapshot: ${basename(tarPath)} (${formatBytes(totalBytes)}) — database plus all job photos/blobs.`;
      } else if (tarPath) {
        text += `\nFull snapshot: ${basename(tarPath)} (${formatBytes(totalBytes)}) was NOT emailed (over the ${formatBytes(BACKUP_RESEND_LIMIT_BYTES)} email limit) — it is retained on the server disk.`;
      }
      if (s3Key) {
        text += tarPath
          ? `\nFull snapshot also uploaded to S3 offsite: ${s3Key} (${formatBytes(s3Bytes)}).`
          : `\nDatabase snapshot also uploaded to S3 offsite: ${s3Key} (${formatBytes(s3Bytes)}).`;
      }
      const delivery = await ctx.executePrivileged(privileged.sendBackupEmail, { to: cfg.alertEmail, subject, text, attachments });
      offsiteSent = delivery.delivery === "sent";
      if (!offsiteSent) pruneNotes.push("Offsite email failed to send.");
    }

    // S3 offsite problems get their own alert (throttled for the partial-
    // config case, which would otherwise repeat on every run).
    if (cfg.s3.partial && Date.now() - lastS3ConfigAlertAt > 24 * 3600 * 1000) {
      lastS3ConfigAlertAt = Date.now();
      await sendBackupAlert(ctx, cfg,
        "[Crewkat backup] S3 offsite is partially configured",
        `Backup Phase 2 (S3 offsite) is partially configured, so no S3 upload was attempted.\n\nMissing env vars: ${cfg.s3.missing.join(", ")}\n\nSet BACKUP_S3_ENDPOINT, BACKUP_S3_BUCKET, BACKUP_S3_ACCESS_KEY_ID and BACKUP_S3_SECRET_ACCESS_KEY in the Render env to enable S3 offsite, or clear all BACKUP_S3_* vars to disable it.`);
    }
    if (s3Error) {
      await sendBackupAlert(ctx, cfg,
        "[Crewkat backup] S3 offsite upload FAILED",
        `The backup itself completed — the on-disk copy and the email offsite are intact — but the S3 offsite upload failed.\n\nKind: ${kind}\nTime: ${new Date().toISOString()}\nError: ${s3Error}\n\nCheck the BACKUP_S3_* env vars and the bucket's availability.`);
    }

    // Warn as the weekly full approaches the email size ceiling — but only
    // when this run did not land the archive in S3 offsite. Once S3 is
    // configured and uploading, the email ceiling no longer threatens the
    // offsite copy, so the weekly alert would be a false alarm. (An S3
    // upload failure leaves s3Key null, so the alert still fires then —
    // alongside the dedicated S3-failure alert above.)
    if (tarPath && !s3Key && totalBytes >= cfg.fullSizeAlertMB * 1024 * 1024) {
      await sendBackupAlert(ctx, cfg,
        `[Crewkat backup] weekly full is ${formatBytes(totalBytes)}`,
        `The weekly full snapshot has reached ${formatBytes(totalBytes)} (alert threshold ${cfg.fullSizeAlertMB} MB).\nEmail offsite stops working at ${formatBytes(BACKUP_RESEND_LIMIT_BYTES)}.\nSet up the S3 offsite option (see dev-briefs/automated-backups.md section 2.5) before then.`);
      pruneNotes.push(`Size alert sent (${formatBytes(totalBytes)}).`);
    }

    await db.update(schema.backupRuns).set({
      status: "ok", finishedAt: new Date(), dbBytes, blobBytes, totalBytes,
      filePath, offsiteSent, integrityOk: true, notes: pruneNotes.join(" ") || null,
    }).where(eq(schema.backupRuns.id, runId));
    return { ok: true, runId, kind, filePath, totalBytes, offsiteSent, integrityOk: true, error: null, s3Uploaded: Boolean(s3Key), s3Key, s3Error };
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

export async function performMonthlyVerify(ctx: Ctx, cfg: BackupConfig) {
  const db = ctx.db<typeof schema>();
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  const recent = await db.select({ id: schema.backupRuns.id }).from(schema.backupRuns)
    .where(and(eq(schema.backupRuns.kind, "monthly-verify"), eq(schema.backupRuns.status, "ok"), gte(schema.backupRuns.startedAt, thirtyDaysAgo)))
    .limit(1);
  if (recent.length > 0) return;

  const claimed = await db.insert(schema.backupRuns).values({ kind: "monthly-verify", status: "running", startedAt: new Date() }).returning({ id: schema.backupRuns.id });
  const runId = claimed[0]?.id ?? null;
  const fail = async (error: string) => {
    if (runId) await db.update(schema.backupRuns).set({ status: "failed", finishedAt: new Date(), error: error.slice(0, 2000) }).where(eq(schema.backupRuns.id, runId));
    await sendBackupAlert(ctx, cfg, "[Crewkat backup] monthly restore test FAILED",
      `The automated monthly restore test failed — backups may not be restorable.\n\nTime: ${new Date().toISOString()}\nError: ${error}\n\nInvestigate before the next weekly run.`);
  };

  let workDir: string | null = null;
  try {
    const latest = await db.select().from(schema.backupRuns)
      .where(and(eq(schema.backupRuns.kind, "weekly-full"), eq(schema.backupRuns.status, "ok")))
      .orderBy(desc(schema.backupRuns.startedAt)).limit(1);
    const tarPath = latest[0]?.filePath;
    if (!tarPath) throw new Error("No successful weekly full backup found to verify.");

    workDir = await mkdtemp(join(tmpdir(), "crewkat-restore-test-"));
    await execFileAsync("tar", ["-xzf", tarPath, "-C", workDir]);
    const dbName = (await readdir(workDir)).find((n) => /^app-\d{8}-\d{6}-[0-9a-f]{6}\.db$/.test(n));
    if (!dbName) throw new Error("Extracted archive is missing the database snapshot.");
    const escapedDb = join(workDir, dbName).replace(/'/g, "''");

    await db.run(sql.raw(`ATTACH DATABASE '${escapedDb}' AS __verify`));
    try {
      const check = await db.all(sql.raw(`PRAGMA __verify.integrity_check`));
      const ok = (check ?? []).every((row) => String((row as Record<string, unknown>).integrity_check).toLowerCase() === "ok");
      if (!ok) throw new Error("Restored snapshot integrity_check failed.");
      const counts = await db.all(sql.raw(
        `SELECT 'jobs' AS t, (SELECT count(*) FROM main.jobs) AS live, (SELECT count(*) FROM __verify.jobs) AS snap ` +
        `UNION ALL SELECT 'invoices', (SELECT count(*) FROM main.invoices), (SELECT count(*) FROM __verify.invoices)`
      ));
      const mismatched = (counts ?? []).filter((row) => Number((row as Record<string, unknown>).live) !== Number((row as Record<string, unknown>).snap));
      if (mismatched.length > 0) throw new Error("Row counts differ between the live DB and the restored snapshot.");
      // Spot-check 5 random blob keys exist in the extracted blobs dir.
      const keys = await db.all(sql.raw(`SELECT blob_key AS k FROM main.photos WHERE blob_key IS NOT NULL AND blob_key != '' ORDER BY RANDOM() LIMIT 5`));
      const missing: string[] = [];
      for (const row of (keys ?? [])) {
        const key = String((row as Record<string, unknown>).k);
        if (!key || key.includes("..")) continue;
        try { await stat(join(workDir, "blobs", key)); } catch { missing.push(key); }
      }
      if (missing.length > 0) throw new Error(`Restored archive is missing ${missing.length} blob file(s).`);
    } finally {
      await db.run(sql.raw(`DETACH DATABASE __verify`));
    }

    if (runId) {
      await db.update(schema.backupRuns).set({ status: "ok", finishedAt: new Date(), integrityOk: true, notes: "Monthly restore test passed: latest weekly full extracts, integrity_check ok, row counts match, 5 random blob keys present." }).where(eq(schema.backupRuns.id, runId));
    }
  } catch (error) {
    await fail(error instanceof Error ? error.message : String(error));
  } finally {
    if (workDir) await rm(workDir, { recursive: true, force: true });
  }
}

let backupInProgress = false;
let lastMissedRunAlertAt = 0;
let lastS3ConfigAlertAt = 0;

async function checkMissedRuns(ctx: Ctx, cfg: BackupConfig) {
  const db = ctx.db<typeof schema>();
  const cutoff = new Date(Date.now() - 48 * 3600 * 1000);
  const recentOk = await db.select({ id: schema.backupRuns.id }).from(schema.backupRuns)
    .where(and(eq(schema.backupRuns.status, "ok"), gte(schema.backupRuns.startedAt, cutoff))).limit(1);
  if (recentOk.length === 0 && Date.now() - lastMissedRunAlertAt > 24 * 3600 * 1000) {
    lastMissedRunAlertAt = Date.now();
    await sendBackupAlert(ctx, cfg, "[Crewkat backup] no successful backup in 48h",
      "The backup scheduler is running but no backup has succeeded in the last 48 hours.\nCheck Crewkat → Settings → Backups for failed runs and investigate.");
  }
}

/**
 * Scheduler entry point (called from server.mjs). Runs at most once per UTC
 * day, at/after BACKUP_HOUR (default 03:00 UTC). Sundays take a weekly-full
 * tar.gz; other days a daily-db VACUUM INTO snapshot. Triggers the monthly
 * restore test after a weekly run when one is due.
 */
export async function runScheduledBackup(ctx: Ctx): Promise<{ ran: boolean; kind?: BackupKind; ok?: boolean }> {
  const cfg = backupConfig();
  if (!cfg.alertEmail) {
    console.error("[crewkat][backup] BACKUP_ALERT_EMAIL is not set — automated backups are disabled. Set it in the Render env vars.");
    return { ran: false };
  }
  if (backupInProgress) return { ran: false };
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const todays = await db.select({ id: schema.backupRuns.id }).from(schema.backupRuns)
    .where(gte(schema.backupRuns.startedAt, dayStart)).limit(1);
  if (todays.length > 0) return { ran: false };
  if (now.getUTCHours() < cfg.hour) return { ran: false };

  backupInProgress = true;
  try {
    const kind: BackupKind = now.getUTCDay() === 0 ? "weekly-full" : "daily-db";
    const result = await performBackup(ctx, kind);
    if (result.ok && kind === "weekly-full") await performMonthlyVerify(ctx, cfg);
    await checkMissedRuns(ctx, cfg);
    return { ran: true, kind, ok: result.ok };
  } finally {
    backupInProgress = false;
  }
}

/** Marks runs left in "running" by a crashed/restarted process as failed. */
export async function recoverStaleBackupRuns(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  const stale = await db.select({ id: schema.backupRuns.id }).from(schema.backupRuns).where(eq(schema.backupRuns.status, "running"));
  for (const row of stale) {
    await db.update(schema.backupRuns).set({ status: "failed", finishedAt: new Date(), error: "Server restarted mid-run; marked failed at startup." }).where(eq(schema.backupRuns.id, row.id));
  }
  return stale.length;
}

/**
 * Recurring-invoice scheduler entry point (called from server.mjs alongside
 * the backup tick). Uses the UNSCOPED db: the tick runs without a session and
 * must process schedules for every company. Finds active schedules with
 * next_run_date <= today (UTC), clones each template invoice with a fresh
 * INV number + new issue/due dates (same client, job, line items, amounts),
 * links the clone via parentInvoiceId/seriesId, notes the generated id on the
 * schedule, and advances next_run_date by one period. Never throws for a
 * single bad schedule: failures are logged and skipped.
 */
export async function runRecurringInvoiceTick(ctx: Ctx): Promise<{ ran: boolean; generated: number[] }> {
  const db = ctx.db<typeof schema>();
  const today = new Date().toISOString().slice(0, 10);
  const due = await db.select().from(schema.recurringInvoiceSchedules)
    .where(and(eq(schema.recurringInvoiceSchedules.active, true), lte(schema.recurringInvoiceSchedules.nextRunDate, today)));
  const generated: number[] = [];
  for (const schedule of due) {
    try {
      const template = (await db.select().from(schema.invoices).where(eq(schema.invoices.id, schedule.invoiceId)).limit(1))[0];
      if (!template) {
        await db.update(schema.recurringInvoiceSchedules).set({ active: false }).where(eq(schema.recurringInvoiceSchedules.id, schedule.id));
        console.error(`[crewkat][recurring] schedule ${schedule.id}: template invoice ${schedule.invoiceId} missing; deactivating.`);
        continue;
      }
      const now = new Date();
      const invoiceNumber = await nextInvoiceNumber(db, template.companyId);
      const issueDate = schedule.nextRunDate;
      const dueDate = shiftDateByTemplateOffset(template.dueDate, template.issueDate, issueDate);
      const madeRows = await db.insert(schema.invoices).values({
        quoteId: template.quoteId, jobId: template.jobId, clientId: template.clientId,
        clientName: template.clientName, clientPhone: template.clientPhone, clientEmail: template.clientEmail,
        jobAddress: template.jobAddress, shippingAddress: template.shippingAddress, jobType: template.jobType,
        lineItemsJson: template.lineItemsJson, subtotal: template.subtotal,
        discountType: template.discountType, discountValue: template.discountValue,
        taxType: template.taxType, taxValue: template.taxValue, total: template.total, footnote: template.footnote,
        invoiceNumber, issueDate, dueDate, status: "draft",
        parentInvoiceId: template.id, seriesId: template.seriesId ?? template.id,
        theme: template.theme, font: template.font, accentColor: template.accentColor,
        showTaxLine: template.showTaxLine, showDiscountLine: template.showDiscountLine,
        showPaidLine: template.showPaidLine, showPaymentTerms: template.showPaymentTerms,
        showFooterNotes: template.showFooterNotes, showLogo: template.showLogo,
        showCompanyInfo: template.showCompanyInfo, customizeJson: template.customizeJson,
        createdAt: now, updatedAt: now,
      }).returning({ id: schema.invoices.id });
      const made = madeRows[0];
      if (!made) continue;
      await db.update(schema.recurringInvoiceSchedules).set({
        nextRunDate: advanceRecurringDate(schedule.nextRunDate, schedule.frequency),
        lastGeneratedInvoiceId: made.id,
      }).where(eq(schema.recurringInvoiceSchedules.id, schedule.id));
      generated.push(made.id);
      console.log(`[crewkat][recurring] schedule ${schedule.id}: generated invoice ${made.id} (${invoiceNumber}) for company ${schedule.companyId}.`);
    } catch (error) {
      console.error(`[crewkat][recurring] schedule ${schedule.id} failed:`, error);
    }
  }
  return { ran: generated.length > 0, generated };
}

// ---------------------------------------------------------------------------
// Estimate nudge scheduler entry point (called from server.mjs alongside the
// other ticks). Finds estimates that were sent, VIEWED (document link
// first_viewed_at), but not accepted within 3 days, and nudges exactly once
// per quote: a polite Resend email to the client when an email address is on
// file, otherwise an in-app notification telling the contractor to follow up.
// Never throws for a single bad quote: failures are logged and skipped.
// ---------------------------------------------------------------------------
export async function runEstimateNudgeTick(ctx: Ctx): Promise<{ ran: boolean; nudged: number[] }> {
  const db = ctx.db<typeof schema>();
  const cutoff = Date.now() - 3 * 86400000;
  const candidates = await db.select().from(schema.quotes).where(
    and(
      ne(schema.quotes.sentAt, ""),
      eq(schema.quotes.accepted, false),
      eq(schema.quotes.superseded, false),
      isNull(schema.quotes.estimateNudgeSentAt),
    ),
  );
  const nudged: number[] = [];
  for (const quote of candidates) {
    try {
      // Viewed? The client-facing document link for this quote tracks views.
      const link = (await db.select({ firstViewedAt: schema.documentLinks.firstViewedAt })
        .from(schema.documentLinks)
        .where(and(eq(schema.documentLinks.documentKind, "quote"), eq(schema.documentLinks.documentId, quote.id), isNull(schema.documentLinks.revokedAt)))
        .orderBy(desc(schema.documentLinks.createdAt))
        .limit(1))[0];
      const viewedAt = link?.firstViewedAt?.getTime() ?? null;
      if (!viewedAt || viewedAt > cutoff) continue;
      const now = new Date();
      const clientName = quote.clientName || "there";
      const companyName = await companyNameForNudge(db, quote.companyId);
      if (quote.clientEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(quote.clientEmail)) {
        const subject = `Still interested? Your estimate from ${companyName}`;
        const text = `Hi ${clientName},\n\nJust checking in — you viewed your estimate of $${quote.total} on ${new Date(viewedAt).toLocaleDateString()} and we wanted to make sure you had everything you need.\n\nReply to this email or give us a call and we'll take care of the rest.\n\nThanks!`;
        try {
          const result = await ctx.executePrivileged(privileged.sendNudgeEmail, { to: quote.clientEmail, subject, text });
          if (result.delivery !== "sent") throw new Error("email not sent");
        } catch (error) {
          console.error(`[crewkat][nudge] quote ${quote.id}: email failed, falling back to in-app notice:`, error);
          await notifyNudgeFallback(db, quote);
        }
      } else {
        await notifyNudgeFallback(db, quote);
      }
      await db.update(schema.quotes).set({ estimateNudgeSentAt: now }).where(eq(schema.quotes.id, quote.id));
      nudged.push(quote.id);
      console.log(`[crewkat][nudge] quote ${quote.id}: reminder sent.`);
    } catch (error) {
      console.error(`[crewkat][nudge] quote ${quote.id} failed:`, error);
    }
  }
  return { ran: nudged.length > 0, nudged };
}

async function companyNameForNudge(db: ReturnType<Ctx["db"]>, companyId: number): Promise<string> {
  try {
    const row = (await db.select({ companyName: schema.settings.companyName }).from(schema.settings).where(eq(schema.settings.companyId, companyId)).limit(1))[0];
    return row?.companyName?.trim() || "Crewkat";
  } catch {
    return "Crewkat";
  }
}

async function notifyNudgeFallback(db: ReturnType<Ctx["db"]>, quote: typeof schema.quotes.$inferSelect): Promise<void> {
  const users = await db.select({ id: schema.authUsers.id }).from(schema.authUsers).where(eq(schema.authUsers.companyId, quote.companyId));
  for (const user of users) {
    try {
      await createUserNotification(db, user.id, "estimate-nudge", `Estimate viewed, no reply — follow up with ${quote.clientName}`, `Presupuesto visto sin respuesta — haz seguimiento con ${quote.clientName}`, `estimate:${quote.id}`);
    } catch { /* best-effort */ }
  }
}

// ---------------------------------------------------------------------------
// Phase 1: review-request scheduler entry point (called from server.mjs
// alongside the estimate-nudge tick). For jobs completed at least
// `reviewRequestDelayDays` ago (Settings, default 3), with review requests
// enabled and a review URL configured, emails the client a polite review ask
// exactly once per job — tracked in automation_logs (kind "review", channel
// "email"). Email-only: no SMS/Twilio. One bad job never throws the tick.
// ---------------------------------------------------------------------------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Human title for an automation_logs review stage code. The stage is a
 * machine key ("auto" from the completion automation/scheduler, "manual"
 * from a hand send, "next_day" from the phone follow-up flow) — the
 * Reputation inbox must never render the raw code (audit 2026-11-04).
 * Unknown codes fall back to a de-snaked, capitalized label instead of
 * leaking snake_case. */
const REVIEW_STAGE_TITLES: Record<string, string> = {
  auto: "Automatic",
  manual: "Manual",
  next_day: "Next day",
};
export function reviewStageTitle(stage: string): string {
  const known = REVIEW_STAGE_TITLES[stage];
  if (known) return known;
  const words = stage.replace(/_/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "—";
}

/** The shared "review requested" record for a job: the latest review email
 * logged in automation_logs (kind "review", channel "email"). The completion
 * automation, the scheduler tick, and the manual Office send all key off
 * this one record, so a job is never double-sent for the same completion. */
export async function reviewRequestedAtForJob(db: ReturnType<Ctx["db"]>, jobId: number): Promise<Date | null> {
  const row = (await db.select({ sentAt: schema.automationLogs.sentAt }).from(schema.automationLogs)
    .where(and(eq(schema.automationLogs.kind, "review"), eq(schema.automationLogs.channel, "email"), eq(schema.automationLogs.entityId, jobId)))
    .orderBy(desc(schema.automationLogs.sentAt)).limit(1))[0];
  return row?.sentAt ?? null;
}

export async function sendJobReviewEmail(ctx: Ctx, db: ReturnType<Ctx["db"]>, job: typeof schema.jobs.$inferSelect, stage: "auto" | "manual", force = false): Promise<boolean> {
  const setting = (await db.select().from(schema.settings).where(eq(schema.settings.companyId, job.companyId)).limit(1))[0];
  const reviewUrl = (setting?.reviewUrl || "").trim();
  if (!reviewUrl) throw new Error("Add your review link in Settings first.");
  if (!job.clientEmail || !EMAIL_RE.test(job.clientEmail)) throw new Error("No client email on file for this job.");
  const already = (await db.select({ id: schema.automationLogs.id }).from(schema.automationLogs)
    .where(and(eq(schema.automationLogs.kind, "review"), eq(schema.automationLogs.channel, "email"), eq(schema.automationLogs.entityId, job.id)))
    .limit(1))[0];
  // Exactly-once per job unless a human explicitly resends (force): the
  // resend still logs a fresh row, so "requested at" always reflects the
  // most recent ask and the automation stays deduped against it.
  if (already && !force) return false;
  const companyName = await companyNameForNudge(db, job.companyId);
  const clientName = job.clientName || "there";
  const subject = `How did we do? A quick review helps ${companyName}`;
  const text = `Hi ${clientName},\n\nThanks for trusting ${companyName} with your project. If you were happy with the work, a quick Google review would mean a lot to us — it takes less than a minute:\n\n${reviewUrl}\n\nThanks so much,\n${companyName}`;
  try {
    const result = await ctx.executePrivileged(privileged.sendNudgeEmail, { to: job.clientEmail, subject, text });
    if (result.delivery !== "sent") throw new Error("email not sent");
  } catch (error) {
    console.error(`[crewkat][reviews] job ${job.id}: email failed:`, error);
    throw error;
  }
  await db.insert(schema.automationLogs).values({ kind: "review", entityId: job.id, stage, channel: "email", sentAt: new Date() });
  return true;
}

export async function runReviewRequestTick(ctx: Ctx): Promise<{ ran: boolean; emailed: number[] }> {
  const db = ctx.db<typeof schema>();
  const emailed: number[] = [];
  const settingsRows = await db.select().from(schema.settings).where(eq(schema.settings.reviewRequestsEnabled, true));
  for (const setting of settingsRows) {
    try {
      if (!(setting.reviewUrl || "").trim()) continue;
      const delayDays = setting.reviewRequestDelayDays ?? 3;
      const cutoff = Date.now() - Math.max(0, delayDays) * 86400000;
      const jobs = await db.select().from(schema.jobs).where(
        and(
          eq(schema.jobs.companyId, setting.companyId),
          lte(schema.jobs.completedAt, new Date(cutoff)),
        ),
      );
      for (const job of jobs) {
        try {
          if (await sendJobReviewEmail(ctx, db, job, "auto")) {
            emailed.push(job.id);
            console.log(`[crewkat][reviews] job ${job.id}: review request emailed.`);
          }
        } catch (error) {
          console.error(`[crewkat][reviews] job ${job.id} failed:`, error);
        }
      }
    } catch (error) {
      console.error("[crewkat][reviews] company tick failed:", error);
    }
  }
  return { ran: emailed.length > 0, emailed };
}

// ---------------------------------------------------------------------------
// Promotions (0092, Danny 2026-11-01): Office email campaigns.
//
// Recipient resolution is shared by the preview and the send so the count
// the office confirms is the count that goes out. Suppressed addresses
// (email_suppressions — the unsubscribe list) are excluded from EVERY
// mode. Review-request email never comes through here: it is not
// marketing and is never suppressed.
// ---------------------------------------------------------------------------

export type CampaignRecipientMode = "individual" | "never_closed" | "all";

/** The "Estimate, never closed" segment, precisely: a client is IN when
 * they have at least one quote that was sent (sentAt non-empty) and not
 * superseded, AND they have no job, AND no invoice, AND no quote that
 * closed — accepted, automationStatus "won", or converted to an invoice.
 * Contracts/COs ride on jobs, so the job check covers signed contracts. */
export async function neverClosedClientIds(db: ReturnType<Ctx["db"]>, companyId: number): Promise<Set<number>> {
  const [quoteRows, jobRows, invoiceRows] = await Promise.all([
    db.select({ clientId: schema.quotes.clientId, sentAt: schema.quotes.sentAt, accepted: schema.quotes.accepted, automationStatus: schema.quotes.automationStatus, convertedToInvoiceId: schema.quotes.convertedToInvoiceId, superseded: schema.quotes.superseded }).from(schema.quotes).where(eq(schema.quotes.companyId, companyId)),
    db.select({ clientId: schema.jobs.clientId }).from(schema.jobs).where(eq(schema.jobs.companyId, companyId)),
    db.select({ clientId: schema.invoices.clientId }).from(schema.invoices).where(eq(schema.invoices.companyId, companyId)),
  ]);
  const withJob = new Set(jobRows.map((r) => r.clientId).filter((x): x is number => x != null));
  const withInvoice = new Set(invoiceRows.map((r) => r.clientId).filter((x): x is number => x != null));
  const closed = new Set<number>();
  for (const q of quoteRows) {
    if (q.clientId != null && (q.accepted || q.automationStatus === "won" || q.convertedToInvoiceId != null)) closed.add(q.clientId);
  }
  const out = new Set<number>();
  for (const q of quoteRows) {
    if (q.clientId == null || !q.sentAt || q.superseded) continue;
    if (closed.has(q.clientId) || withJob.has(q.clientId) || withInvoice.has(q.clientId)) continue;
    out.add(q.clientId);
  }
  return out;
}

export async function resolveCampaignRecipients(
  db: ReturnType<Ctx["db"]>,
  companyId: number,
  mode: CampaignRecipientMode,
  clientIds: number[],
): Promise<{ recipients: Array<{ clientId: number; clientName: string; email: string }>; suppressedCount: number; noEmailCount: number }> {
  const [clientRows, suppressionRows] = await Promise.all([
    db.select().from(schema.clients).where(eq(schema.clients.companyId, companyId)),
    db.select({ email: schema.emailSuppressions.email }).from(schema.emailSuppressions).where(eq(schema.emailSuppressions.companyId, companyId)),
  ]);
  const suppressed = new Set(suppressionRows.map((s) => s.email.toLowerCase()));
  let pool = clientRows;
  if (mode === "individual") {
    const wanted = new Set(clientIds);
    pool = clientRows.filter((c) => wanted.has(c.id));
  } else if (mode === "never_closed") {
    const ids = await neverClosedClientIds(db, companyId);
    pool = clientRows.filter((c) => ids.has(c.id));
  }
  let suppressedCount = 0;
  let noEmailCount = 0;
  const seen = new Set<string>();
  const recipients: Array<{ clientId: number; clientName: string; email: string }> = [];
  for (const client of pool) {
    const email = (client.email || "").trim();
    if (!email || !EMAIL_RE.test(email)) { noEmailCount++; continue; }
    const key = email.toLowerCase();
    if (suppressed.has(key)) { suppressedCount++; continue; }
    if (seen.has(key)) continue;
    seen.add(key);
    recipients.push({ clientId: client.id, clientName: client.name, email });
  }
  return { recipients, suppressedCount, noEmailCount };
}

// ---------------------------------------------------------------------------
// Campaign content generation. The default mode is a template composer:
// it parses the user's prompt for an offer (percent off, financing, a
// blog topic) and assembles a structured, branded email from the
// company's own settings. The office edits the result before sending.
// Mode "ai" (0098, first AI hookup) writes the same draft shape from
// the user's brief via the privileged aiComplete op — see the AI
// section below composeCampaignContent. Templates stay the fallback
// and are never gated.
// ---------------------------------------------------------------------------

const BLOG_POINT_SETS: Array<{ match: RegExp; points: string[] }> = [
  { match: /bath|shower|tub|vanity/i, points: [
    "Water stains, soft spots, or a musty smell around the tub or shower — moisture is getting where it shouldn't.",
    "Grout that keeps cracking and caulking that won't stay sealed, no matter how often you redo it.",
    "Water pressure that has dropped, or drains that have slowed to a crawl.",
    "Fixtures that waste water and date the whole room every time you look at them.",
    "A layout that fights you every morning — too little storage, bad lighting, no counter space.",
    "Tile or flooring that feels spongy underfoot, a classic sign of subfloor damage underneath.",
  ] },
  { match: /kitchen|cabinet|counter/i, points: [
    "Cabinet doors that won't close right and drawers that stick or sag.",
    "Counter space that disappears the moment you start cooking for more than two.",
    "Water damage under the sink or around the dishwasher that keeps coming back.",
    "Lighting that leaves your work areas in shadow.",
    "Appliances older than the layout — the kitchen was designed around a different life.",
    "Flooring that is lifting, stained, or impossible to keep clean.",
  ] },
  { match: /paint|exterior|siding/i, points: [
    "Paint that is peeling, bubbling, or chalking when you run a hand over it.",
    "Bare wood or caulk gaps showing at joints and trim — water's invitation in.",
    "Fading that has gone uneven, especially on the sun side of the house.",
    "Stains bleeding through from inside the wall or the substrate.",
    "It has simply been 7–10 years — Florida sun and storms shorten every paint clock.",
  ] },
];
const BLOG_POINTS_GENERAL: string[] = [
  "Small problems you have started working around instead of fixing — they only get more expensive.",
  "Water where it doesn't belong: stains, bubbling paint, soft spots, or a musty smell.",
  "Doors, drawers, or windows that no longer open, close, or seal the way they should.",
  "Surfaces that date the room and drag down how the whole home feels.",
  "A layout that no longer fits how your family actually lives.",
];

export function composeCampaignContent(args: {
  type: "promotion" | "blog";
  prompt: string;
  companyName: string;
  phone: string;
  website: string;
  reviewUrl: string;
  serviceArea: string;
}): { subject: string; headline: string; bodyText: string; ctaLabel: string; ctaUrl: string } {
  const company = args.companyName.trim() || "Our team";
  const area = args.serviceArea.trim();
  const clean = args.prompt.trim().replace(/\s+/g, " ").replace(/[.!]+$/, "");
  const capitalized = clean ? clean.charAt(0).toUpperCase() + clean.slice(1) : "";
  const estimateUrl = args.website.trim();
  const ctaUrl = estimateUrl || (args.phone.trim() ? `tel:${args.phone.replace(/[^0-9+]/g, "")}` : "");

  if (args.type === "blog") {
    const topic = capitalized || "Home improvement tips from our crew";
    const countMatch = /^(\d{1,2})\s+/.exec(topic);
    const wanted = countMatch ? Math.min(8, Math.max(3, Number(countMatch[1]))) : 5;
    const set = BLOG_POINT_SETS.find((s) => s.match.test(topic))?.points ?? BLOG_POINTS_GENERAL;
    const points = set.slice(0, wanted).map((p, i) => `${i + 1}. ${p}`).join("\n");
    return {
      subject: topic,
      headline: topic,
      bodyText:
        `Thinking about your home lately? Our latest post — ${topic.charAt(0).toLowerCase() + topic.slice(1)} — pulls together what our crews see every week${area ? ` around ${area}` : ""}: the small signs that tell you it's time to act before a repair turns into a project.\n\n${points}\n\nIf any of these sound familiar, ${company} is happy to take a look and give you a straight, no-pressure assessment. Most estimates are free, and you'll know exactly what we'd do and what it would cost before you decide anything.`,
      ctaLabel: "Get my free estimate",
      ctaUrl,
    };
  }

  const discount = /(\d{1,3})\s*%\s*off/i.exec(clean);
  const financing = /financ/i.test(clean);
  const headline = discount
    ? `Save ${discount[1]}% — ${capitalized.replace(/^\d{1,3}\s*%\s*off\s*/i, "").trim() || "on your next project"}`
    : capitalized || `News from ${company}`;
  const subject = discount ? `${discount[1]}% off — ${capitalized.replace(/^\d{1,3}\s*%\s*off\s*/i, "").trim() || "your next project"} | ${company}` : headline;
  const offerLine = discount
    ? `Book now and take ${discount[1]}% off. ${capitalized}.`
    : capitalized ? `${capitalized}.` : `Here's what's new at ${company}.`;
  const financingLine = financing
    ? "\n\nAnd if budget timing is the only thing holding you back: we now offer financing options, so you can spread the cost out instead of putting the project off. Ask us how it works when we talk — no obligation."
    : "";
  return {
    subject,
    headline,
    bodyText:
      `${offerLine}${financingLine}\n\n${company} is a local, licensed crew${area ? ` serving ${area}` : ""}. We give free, written estimates, show up when we say we will, and leave your home cleaner than we found it. Spots on the schedule fill quickly — reach out today and we'll find a time that works for you.${args.reviewUrl.trim() ? `\n\nSee what your neighbors say about working with us: ${args.reviewUrl.trim()}` : ""}`,
    ctaLabel: discount ? "Claim this offer" : financing ? "Ask about financing" : "Get my free estimate",
    ctaUrl,
  };
}

// ---------------------------------------------------------------------------
// AI features (0098, first AI hookup, Danny 2026-11-01): the Promotions
// AI writer (generateCampaignContent mode "ai") and the work-summary
// polish (polishWorkSummary) share ONE provider integration (the
// privileged aiComplete op — OpenAI-compatible, server-side only), ONE
// entitlement rule, and ONE monthly usage counter (ai_usage).
//
//   Entitlement rule: a company is AI-entitled when its owner is
//   Premium (companyProActive — the same owner-row resolution Pay Now
//   uses) OR its Office plan state is "active" / "founding"
//   (companies.office_plan_state, Item 5). Everyone else gets the
//   upgrade error below; templates and manual flows are never gated.
//
//   Cap: AI_MONTHLY_CAP successful generations per company per month
//   (default 200, reported by the privileged getAiStatus). The counter
//   increments ONLY after a successful generation — config refusals,
//   entitlement refusals, cap refusals and provider failures never
//   consume quota.
//
//   Config: without AI_API_KEY the privileged status reports
//   configured:false and the AI paths refuse cleanly; every non-AI
//   behavior is byte-identical to before the hookup.
// ---------------------------------------------------------------------------

type AiDb = ReturnType<Ctx["db"]>;

/** Current month key ("YYYY-MM", UTC) for the ai_usage counter. */
export function aiMonthKey(now = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

async function aiUsageCount(db: AiDb, companyId: number): Promise<number> {
  const row = (await db.select({ count: schema.aiUsage.count }).from(schema.aiUsage)
    .where(and(eq(schema.aiUsage.companyId, companyId), eq(schema.aiUsage.month, aiMonthKey()))).limit(1))[0];
  return row?.count ?? 0;
}

async function recordAiUsage(db: AiDb, companyId: number): Promise<void> {
  const now = new Date();
  await db.insert(schema.aiUsage)
    .values({ companyId, month: aiMonthKey(now), count: 1, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: [schema.aiUsage.companyId, schema.aiUsage.month],
      set: { count: sql`count + 1`, updatedAt: now },
    });
}

/** The AI entitlement rule (see the section comment above). */
export async function companyAiEntitled(db: AiDb, companyId: number): Promise<boolean> {
  if (await companyProActive(db, companyId)) return true;
  const company = (await db.select({ officePlanState: schema.companies.officePlanState })
    .from(schema.companies).where(eq(schema.companies.id, companyId)).limit(1))[0];
  return company?.officePlanState === "active" || company?.officePlanState === "founding";
}

export const AI_NOT_CONFIGURED_ERROR = "AI writing isn't set up on this Crewkat server yet — the built-in templates still work.";
export const AI_UPGRADE_ERROR = "AI writing is a Crewkat Premium / Office feature. Upgrade to write with AI — the built-in templates still work.";
export function aiCapError(cap: number): string {
  return `This company has reached its monthly AI limit (${cap} generations). It resets on the 1st — the built-in templates still work.`;
}

/**
 * The shared gate for every AI generation: configured? entitled?
 * under the cap? — in that order, each with its clean user-facing
 * refusal. Callers invoke the provider only after this passes and
 * record usage only after a successful generation.
 */
async function requireAiReady(ctx: Ctx, db: AiDb, companyId: number): Promise<void> {
  const status = await ctx.executePrivileged(privileged.getAiStatus, {});
  if (!status.configured) throw new Error(AI_NOT_CONFIGURED_ERROR);
  if (!(await companyAiEntitled(db, companyId))) throw new Error(AI_UPGRADE_ERROR);
  if ((await aiUsageCount(db, companyId)) >= status.monthlyCap) throw new Error(aiCapError(status.monthlyCap));
}

function escapeHtmlText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Render the branded campaign email. When the user supplied custom HTML
 * it is sent as-is, with only the compliance footer (sender + working
 * unsubscribe link) appended. Otherwise the structured template renders:
 * accent header, optional hero image, headline, body, CTA button,
 * footer with the per-recipient unsubscribe link. */
export function renderCampaignEmail(args: {
  companyName: string;
  phone: string;
  serviceArea: string;
  accentColor: string;
  headline: string;
  bodyText: string;
  ctaLabel: string;
  ctaUrl: string;
  imageUrl: string | null;
  customHtml: string;
  unsubscribeUrl: string;
}): { html: string; text: string } {
  const footerText = `\n\n—\n${args.companyName}${args.phone ? ` · ${args.phone}` : ""}${args.serviceArea ? ` · Serving ${args.serviceArea}` : ""}\nDon't want these emails? Unsubscribe: ${args.unsubscribeUrl}`;
  const footerHtml = `<div style="margin-top:32px;padding-top:16px;border-top:1px solid #e5e7eb;color:#6b7280;font-size:12px;line-height:1.5">${escapeHtmlText(args.companyName)}${args.phone ? ` · ${escapeHtmlText(args.phone)}` : ""}${args.serviceArea ? ` · Serving ${escapeHtmlText(args.serviceArea)}` : ""}<br><a href="${escapeHtmlText(args.unsubscribeUrl)}" style="color:#6b7280;text-decoration:underline">Unsubscribe</a> from these emails.</div>`;
  if (args.customHtml.trim()) {
    return { html: `${args.customHtml}\n${footerHtml}`, text: `${args.headline}\n\n${args.bodyText}${footerText}` };
  }
  const accent = /^#[0-9a-fA-F]{6}$/.test(args.accentColor) ? args.accentColor : "#1f5a4a";
  const paragraphs = args.bodyText.split(/\n{2,}/).map((p) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.65;color:#1f2937">${escapeHtmlText(p.trim()).replace(/\n/g, "<br>")}</p>`).join("");
  const html =
    `<div style="margin:0;padding:24px 12px;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif">` +
    `<div style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:10px;overflow:hidden;border:1px solid #e5e7eb">` +
    `<div style="background:${accent};padding:18px 24px;color:#ffffff;font-size:18px;font-weight:bold">${escapeHtmlText(args.companyName)}</div>` +
    (args.imageUrl ? `<img src="${escapeHtmlText(args.imageUrl)}" alt="" style="display:block;width:100%;max-height:340px;object-fit:cover">` : "") +
    `<div style="padding:24px">` +
    (args.headline ? `<h1 style="margin:0 0 14px;font-size:23px;line-height:1.3;color:#111827">${escapeHtmlText(args.headline)}</h1>` : "") +
    paragraphs +
    (args.ctaLabel && args.ctaUrl ? `<div style="margin:22px 0 6px"><a href="${escapeHtmlText(args.ctaUrl)}" style="display:inline-block;background:${accent};color:#ffffff;text-decoration:none;font-weight:bold;font-size:15px;padding:12px 22px;border-radius:8px">${escapeHtmlText(args.ctaLabel)}</a></div>` : "") +
    footerHtml +
    `</div></div></div>`;
  const text = `${args.headline}\n\n${args.bodyText}${args.ctaLabel && args.ctaUrl ? `\n\n${args.ctaLabel}: ${args.ctaUrl}` : ""}${footerText}`;
  return { html, text };
}

// ---------------------------------------------------------------------------
// Wave 2 Item 6: Pay Now (Stripe Connect). Clients pay an invoice's
// balance by card/ACH from the portal link or the shared invoice link;
// the charge lands on the CONTRACTOR's connected account (direct
// charge). Platform fee: STRIPE_APPLICATION_FEE_PERCENT env, default 0
// (Danny has set no fee policy — unset means no fee, ever).
// ---------------------------------------------------------------------------

// Card processing fee pass-through (0100, Danny 2026-11-05): when the
// contractor passes the Stripe card fee to the client, the fee is part
// of the invoice total: fee = round((base + 30) / 0.971) - base (Stripe
// card pricing 2.9% + 30c), so a card payment of the full balance nets
// the pre-fee amount. baseCents is always the PRE-fee total — a caller
// holding a fee-inclusive total strips the stored cardFeeCents first,
// so a fee can never stack on a fee.
export function cardProcessingFeeCents(baseCents: number, feeOn: boolean): number {
  if (!feeOn || baseCents <= 0) return 0;
  return Math.max(0, Math.round((baseCents + 30) / 0.971) - baseCents);
}
function moneyStringToCents(value: string): number {
  return Math.round((Number(String(value).replace(/[^0-9.-]/g, "")) || 0) * 100);
}
function centsToMoneyString(cents: number): string {
  return (cents / 100).toFixed(2);
}

export function stripeApplicationFeeCents(amountCents: number): number {
  const pct = Number(process.env.STRIPE_APPLICATION_FEE_PERCENT ?? "");
  if (!Number.isFinite(pct) || pct <= 0) return 0;
  return Math.max(0, Math.round((amountCents * Math.min(100, pct)) / 100));
}

async function invoiceBalanceRemaining(db: ReturnType<Ctx["db"]>, invoice: typeof schema.invoices.$inferSelect): Promise<number> {
  const setting = (await db.select().from(schema.settings).where(eq(schema.settings.companyId, invoice.companyId)).limit(1))[0];
  const paymentRows = await db.select().from(schema.payments).where(eq(schema.payments.invoiceId, invoice.id));
  const fee = { type: setting?.lateFeeType ?? "flat", value: Number(setting?.lateFeeValue ?? 0), graceDays: setting?.lateFeeGraceDays ?? 0 } as { type: "flat" | "percent"; value: number; graceDays: number };
  return Number(invoiceShape(invoice, paymentRows, fee).balanceRemaining);
}

async function startInvoiceCheckout(ctx: Ctx, db: ReturnType<Ctx["db"]>, invoice: typeof schema.invoices.$inferSelect, returnUrl: string): Promise<{ url: string }> {
  const setting = (await db.select().from(schema.settings).where(eq(schema.settings.companyId, invoice.companyId)).limit(1))[0];
  if (!setting?.stripeConnectAccountId || !setting.stripeChargesEnabled) throw new Error("Online payments are not set up for this company yet.");
  // Pro-only (Danny 2026-11-01): a lapsed/free company cannot START a new
  // client payment even with Connect still connected. (Payments already
  // in flight still record via the Connect webhook — it is not gated.)
  if (!(await companyProActive(db, invoice.companyId))) throw new Error("Online payments are not available for this company.");
  // Per-invoice switch (0100): card payments turned off for THIS invoice
  // refuse checkout server-side, whatever the link or portal offers.
  if (!invoice.cardPaymentsEnabled) throw new Error("Card payments are turned off for this invoice.");
  const balance = await invoiceBalanceRemaining(db, invoice);
  if (balance <= 0) throw new Error("This invoice is already paid.");
  const amountCents = Math.round(balance * 100);
  const result = await ctx.executePrivileged(privileged.createInvoiceCheckout, {
    accountId: setting.stripeConnectAccountId,
    companyId: invoice.companyId,
    invoiceId: invoice.id,
    amountCents,
    description: `Invoice ${invoice.invoiceNumber || invoice.id} — ${setting.companyName}`,
    customerEmail: invoice.clientEmail ?? "",
    successUrl: returnUrl,
    cancelUrl: returnUrl,
    applicationFeeCents: stripeApplicationFeeCents(amountCents),
  });
  if (!result.configured || !result.url || !result.sessionId) throw new Error("Online payments are not configured on the server yet.");
  const now = new Date();
  // A fresh checkout supersedes any still-pending attempts for this invoice.
  await db.update(schema.invoicePaymentAttempts).set({ status: "expired", updatedAt: now }).where(and(eq(schema.invoicePaymentAttempts.invoiceId, invoice.id), eq(schema.invoicePaymentAttempts.status, "pending")));
  await db.insert(schema.invoicePaymentAttempts).values({ companyId: invoice.companyId, invoiceId: invoice.id, stripeSessionId: result.sessionId, amount: balance.toFixed(2), status: "pending", createdAt: now, updatedAt: now });
  return { url: result.url };
}

/** Record a completed online payment against its invoice — the same
 * bookkeeping as a manual payment (insert + status flip when covered),
 * plus attempt + timeline updates. Idempotent on the PaymentIntent: a
 * redelivered webhook never records the money twice. */
export async function recordOnlineInvoicePayment(db: ReturnType<Ctx["db"]>, attempt: typeof schema.invoicePaymentAttempts.$inferSelect, event: { paymentIntentId: string | null; paymentMethodType: string | null }): Promise<boolean> {
  const invoice = (await db.select().from(schema.invoices).where(eq(schema.invoices.id, attempt.invoiceId)).limit(1))[0];
  if (!invoice) return false;
  const now = new Date();
  const method = event.paymentMethodType === "us_bank_account" ? "ACH (online payment)" : "Card (online payment)";
  const existing = event.paymentIntentId ? (await db.select({ id: schema.payments.id }).from(schema.payments).where(eq(schema.payments.stripePaymentIntentId, event.paymentIntentId)).limit(1))[0] : undefined;
  if (!existing) {
    await db.insert(schema.payments).values({ companyId: invoice.companyId, invoiceId: invoice.id, amount: attempt.amount, paymentDate: now.toISOString().slice(0, 10), method, note: "Paid online via the invoice link", stripePaymentIntentId: event.paymentIntentId, createdAt: now });
  }
  const balanceAfter = await invoiceBalanceRemaining(db, invoice);
  const nowPaid = balanceAfter <= 0;
  await db.update(schema.invoices).set({ status: nowPaid ? "paid" : invoice.status, updatedAt: now }).where(eq(schema.invoices.id, invoice.id));
  await db.update(schema.invoicePaymentAttempts).set({ status: "paid", method, stripePaymentIntentId: event.paymentIntentId, updatedAt: now }).where(eq(schema.invoicePaymentAttempts.id, attempt.id));
  if (invoice.jobId) {
    await recordJobEvent(db, { companyId: invoice.companyId, jobId: invoice.jobId, kind: "note", title: nowPaid ? "Invoice paid online — paid in full" : "Online payment received", body: `${invoice.clientName} paid $${attempt.amount} by ${event.paymentMethodType === "us_bank_account" ? "ACH" : "card"} on invoice ${invoice.invoiceNumber || invoice.id}.` });
  }
  return true;
}

// Pay Now is Pro-only (Danny 2026-11-01): taking client payments via
// Stripe Connect requires an active Premium entitlement. The entitlement
// lives on the company OWNER's account row (tier === "premium" — founders
// carry tier "premium" with subscriptionStatus "founder") because billing
// is per-account while Connect state is per-company settings. Company-
// level Pay Now checks therefore resolve the owner: the role="owner"
// row, falling back to the company's earliest account (every company
// starts with its owner). Same canonical determination as the per-user
// gates (user?.tier === "premium"), resolved at company scope.
export async function companyProActive(db: ReturnType<Ctx["db"]>, companyId: number): Promise<boolean> {
  const users = await db.select({ tier: schema.authUsers.tier, role: schema.authUsers.role })
    .from(schema.authUsers)
    .where(eq(schema.authUsers.companyId, companyId))
    .orderBy(asc(schema.authUsers.id));
  const owner = users.find((u) => u.role === "owner") ?? users[0];
  return owner?.tier === "premium";
}

async function connectSetupShape(ctx: Ctx, db: ReturnType<Ctx["db"]>, companyId: number) {
  const setting = (await db.select().from(schema.settings).where(eq(schema.settings.companyId, companyId)).limit(1))[0];
  const platform = await ctx.executePrivileged(privileged.getStripePlatformStatus, {});
  return {
    platformConfigured: platform.configured,
    status: (setting?.stripeConnectStatus ?? "not_connected") as "not_connected" | "onboarding" | "connected",
    accountHint: setting?.stripeConnectAccountId ? setting.stripeConnectAccountId.slice(-4) : null,
    chargesEnabled: setting?.stripeChargesEnabled ?? false,
    payoutsEnabled: setting?.stripePayoutsEnabled ?? false,
    // Pro-only gate state (Danny 2026-11-01): both setup UIs render the
    // upsell from this flag instead of guessing from the plan elsewhere.
    proActive: await companyProActive(db, companyId),
  };
}

const listingModerationResultSchema = z.object({ flagged: z.boolean(), status: moderationStatusSchema, reasons: z.array(z.string()) });

async function scanListingForModeration(db: ReturnType<Ctx["db"]>, input: { title: string; description: string; companyName: string; serviceArea: string }) {
  if (!(await isAutoModerationEnabled(db))) return { clean: true, held: false, flagBump: 0, reasons: [] as string[] };
  const base = scanListingText(input);
  // Admin panel Phase 1: DB keyword rules. "hold" -> pending_review (hidden
  // until a moderator approves); "flag" -> +1 flag_count each so the
  // threshold review path picks repeat offenders up.
  let held = false;
  let flagBump = 0;
  const reasons = [...base.reasons];
  try {
    const rules = await db.select().from(schema.moderationKeywordRules);
    if (rules.length) {
      const haystack = `${input.title}\n${input.description}\n${input.companyName}\n${input.serviceArea}`.toLowerCase();
      for (const rule of rules) {
        const pattern = rule.pattern.trim().toLowerCase();
        if (!pattern || !haystack.includes(pattern)) continue;
        if (rule.action === "hold") {
          held = true;
          reasons.push(`Keyword rule: "${rule.pattern}"`);
        } else {
          flagBump += 1;
          reasons.push(`Keyword flag: "${rule.pattern}"`);
        }
      }
    }
  } catch {
    // Keyword table missing on pre-migration DBs — base scan still applies.
  }
  return { clean: base.clean, held, flagBump, reasons };
}

/** Admin panel Phase 1: new-user listing cap. Accounts younger than
 * automod_new_user_days may create at most automod_new_user_listing_cap
 * listings per rolling 24h. */
async function checkNewUserListingCap(db: ReturnType<Ctx["db"]>, userCreatedAt: Date, companyId: number): Promise<void> {
  const daysRaw = await getPlatformSetting(db, "automod_new_user_days", "7");
  const capRaw = await getPlatformSetting(db, "automod_new_user_listing_cap", "3");
  const days = Number.parseInt(daysRaw, 10);
  const cap = Number.parseInt(capRaw, 10);
  if (!Number.isFinite(days) || !Number.isFinite(cap) || days < 1 || cap < 1) return;
  const ageMs = Date.now() - userCreatedAt.getTime();
  if (ageMs > days * 24 * 60 * 60_000) return;
  const dayAgo = new Date(Date.now() - 24 * 60 * 60_000);
  const recent = await db.select({ id: schema.marketplaceListings.id }).from(schema.marketplaceListings)
    .where(and(eq(schema.marketplaceListings.companyId, companyId), gte(schema.marketplaceListings.createdAt, dayAgo)));
  if (recent.length >= cap) {
    throw new Error(`New accounts can post ${cap} listings per day for their first ${days} days. Try again tomorrow.`);
  }
}

// ---------------------------------------------------------------------------
// Pinnable tools registry: tool ids match the Tools screen directory
// (ToolsHomeScreen). toolId format is `<screenName>` or `<screenName>:<tab>`.
// ---------------------------------------------------------------------------

type ToolRegistryEntry = { screen: string; tab: string | null; titleEn: string; titleEs: string; iconPath: string };

const TOOL_REGISTRY: Record<string, ToolRegistryEntry> = {
  // Tools cleanup (2026-11-03): one Calculators door opens the tabbed
  // toolbox; the per-calculator entries below stay valid and land on
  // their tab. The standalone Material prices list merged into Saved
  // prices (migration 0099), so the legacy materials id repoints there.
  "toolbox": { screen: "toolbox", tab: null, titleEn: "Calculators", titleEs: "Calculadoras", iconPath: "M5 3h14v18H5zM8 7h8M8 12h.01M12 12h.01M16 12h.01M8 16h.01M12 16h.01M16 16h.01" },
  "toolbox:loan": { screen: "toolbox", tab: "loan", titleEn: "Loan payment", titleEs: "Pago de préstamo", iconPath: "M6 3h12v18H6zM9 8h6M9 12h6M9 16h4" },
  "toolbox:materials": { screen: "businessTools", tab: "price", titleEn: "Saved prices", titleEs: "Precios guardados", iconPath: "M4 18h16M6 18V7h12v11M9 7V4h6v3" },
  "toolbox:angle": { screen: "toolbox", tab: "angle", titleEn: "Angles", titleEs: "Ángulos", iconPath: "M4 19h16L4 5zM8 15h5" },
  "toolbox:convert": { screen: "toolbox", tab: "convert", titleEn: "Unit converter", titleEs: "Convertidor de unidades", iconPath: "M5 8h13M15 5l3 3-3 3M19 16H6M9 13l-3 3 3 3" },
  "toolbox:area": { screen: "toolbox", tab: "area", titleEn: "Measurements", titleEs: "Medidas", iconPath: "M4 4h16v16H4zM8 4v16M4 10h16" },
  "toolbox:yards": { screen: "toolbox", tab: "yards", titleEn: "Concrete", titleEs: "Concreto", iconPath: "M4 8h16v10H4zM4 12h16M9 8v10M15 8v10" },
  "toolbox:board": { screen: "toolbox", tab: "board", titleEn: "Lumber", titleEs: "Madera", iconPath: "M4 7h16v10H4zM8 7v10M13 7v10" },
  "toolbox:drywall": { screen: "toolbox", tab: "drywall", titleEn: "Drywall sheets", titleEs: "Paneles de yeso", iconPath: "M5 4h14v16H5zM9 4v16M5 10h14" },
  "toolbox:roofing": { screen: "toolbox", tab: "roofing", titleEn: "Roofing squares", titleEs: "Techos", iconPath: "M3 13 12 4l9 9M6 11v9h12v-9" },
  "toolbox:tile": { screen: "toolbox", tab: "tile", titleEn: "Tile boxes", titleEs: "Cajas de loseta", iconPath: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z" },
  "toolbox:margin": { screen: "toolbox", tab: "margin", titleEn: "Markup & margin", titleEs: "Margen y recargo", iconPath: "M6 18 18 6M7 7h.01M17 17h.01" },
  "toolbox:paint": { screen: "toolbox", tab: "paint", titleEn: "Paint estimator", titleEs: "Estimador de pintura", iconPath: "M4 4h13v4H4zM17 6v5h3M7 10v10h3V10" },
  "toolbox:flooring": { screen: "toolbox", tab: "flooring", titleEn: "Flooring boxes", titleEs: "Cajas de piso", iconPath: "M4 4h16v16H4zM4 9h16M4 14h16M9 4v16M14 4v16" },
  "toolbox:fence": { screen: "toolbox", tab: "fence", titleEn: "Fence & deck", titleEs: "Cerca y deck", iconPath: "M4 20V6M8 20V6M12 20V6M16 20V6M20 20V6M3 10h18M3 15h18" },
  "toolbox:block": { screen: "toolbox", tab: "block", titleEn: "Block & pavers", titleEs: "Bloques y adoquines", iconPath: "M4 10h7V4H4zM13 10h7V4h-7zM4 20h7v-6H4zM13 20h7v-6h-7z" },
  "toolbox:gravel": { screen: "toolbox", tab: "gravel", titleEn: "Gravel & soil", titleEs: "Grava y tierra", iconPath: "M4 15 9 6l5 6 3-4 3 7zM4 20h16" },
  "toolbox:stairs": { screen: "toolbox", tab: "stairs", titleEn: "Stair stringer", titleEs: "Zanca de escalera", iconPath: "M4 20h4v-4h4v-4h4V8h4V4" },
  "toolbox:insulation": { screen: "toolbox", tab: "insulation", titleEn: "Insulation batts", titleEs: "Aislante en rollos", iconPath: "M5 20c3-2 3-6 0-8 3-2 3-6 0-8M12 20c3-2 3-6 0-8 3-2 3-6 0-8M19 20c3-2 3-6 0-8 3-2 3-6 0-8" },
  "toolbox:gutter": { screen: "toolbox", tab: "gutter", titleEn: "Gutter & downspouts", titleEs: "Canalones y bajantes", iconPath: "M4 6h16v4H4zM17 10v8h-4M17 18H6" },
  "toolbox:rate": { screen: "toolbox", tab: "rate", titleEn: "Billable rate", titleEs: "Tarifa facturable", iconPath: "M12 3v18M7 7h7a2 2 0 0 1 0 4H9a2 2 0 0 0 0 4h8" },
  "businessTools:price": { screen: "businessTools", tab: "price", titleEn: "Saved prices", titleEs: "Precios guardados", iconPath: "M5 5h14v14H5zM8 9h8M8 13h5" },
  "businessTools:templates": { screen: "businessTools", tab: "templates", titleEn: "Estimate templates", titleEs: "Plantillas de estimados", iconPath: "M6 3h12v18H6zM9 8h6M9 12h6M9 16h4" },
  "businessTools:mileage": { screen: "businessTools", tab: "mileage", titleEn: "Mileage", titleEs: "Millaje", iconPath: "M5 18c4-8 10-8 14-12M5 18h5M19 6h-5" },
  "businessTools:expenses": { screen: "businessTools", tab: "expenses", titleEn: "Expenses & receipts", titleEs: "Gastos y recibos", iconPath: "M4 6h16v14H4zM8 3v6M16 3v6" },
  "expansion:warranties": { screen: "expansion", tab: "warranties", titleEn: "Warranties", titleEs: "Garantías", iconPath: "M12 3l7 3v6c0 4-3 7-7 9-4-2-7-5-7-9V6zM9 12l2 2 4-5" },
  "reports": { screen: "reports", tab: null, titleEn: "Reports", titleEs: "Informes", iconPath: "M4 20V10M10 20V4M16 20v-7M22 20V7" },
  "operations:calendar": { screen: "operations", tab: "calendar", titleEn: "Schedule", titleEs: "Calendario", iconPath: "M5 5h14v15H5zM8 3v4M16 3v4M8 11h3M13 11h3" },
  // Tools cleanup (2026-11-03): Lead scoring and Crew day get registry
  // entries (both were unpinnable before).
  "operations:leads": { screen: "operations", tab: "leads", titleEn: "Lead scoring", titleEs: "Puntaje de prospectos", iconPath: "M4 5h16l-6 7v6l-4 2v-8z" },
  // Document scanner standalone (2026-11-24): the scanner is its own
  // door again (it lived only inside Expenses & receipts after the
  // 2026-11-03 cleanup), so its pin target is back in the registry.
  "documentScanner": { screen: "documentScanner", tab: null, titleEn: "Document scanner", titleEs: "Escáner de documentos", iconPath: "M5 4h14v16H5zM8 8h8M8 12h8M8 16h5" },
  "crewDay": { screen: "crewDay", tab: null, titleEn: "Crew day", titleEs: "Día del equipo", iconPath: "M12 3v3M12 18v3M3 12h3M18 12h3M6 6l2 2M16 16l2 2M18 6l-2 2M8 16l-2 2" },
  "followups": { screen: "followups", tab: null, titleEn: "Collections & follow-ups", titleEs: "Cobros y seguimientos", iconPath: "M12 7v5l3 2M4 12a8 8 0 1 0 2-5" },
  "fieldIntelligence:purchasing": { screen: "fieldIntelligence", tab: "purchasing", titleEn: "Orders & suppliers", titleEs: "Pedidos y proveedores", iconPath: "M5 4h14v16H5zM8 8h8M8 12h8M8 16h5" },
  "fieldIntelligence:equipment": { screen: "fieldIntelligence", tab: "equipment", titleEn: "Equipment", titleEs: "Equipo", iconPath: "M7 7h10v10H7zM4 10h3M17 10h3M10 4v3M10 17v3" },
  // Legacy id repointed to its folded home (2026-11-03): the upkeep
  // plans now live inside Equipment.
  "expansion:plans": { screen: "fieldIntelligence", tab: "equipment", titleEn: "Equipment", titleEs: "Equipo", iconPath: "M4 18h16M7 18v-5l5-4 5 4v5M9 8V4h6v4" },
  "fieldIntelligence:safety": { screen: "fieldIntelligence", tab: "safety", titleEn: "Safety & incidents", titleEs: "Seguridad e incidentes", iconPath: "M12 3l8 4v5c0 5-3 8-8 10-5-2-8-5-8-10V7zM9 12l2 2 4-5" },
  "fieldIntelligence:credentials": { screen: "fieldIntelligence", tab: "credentials", titleEn: "Licenses & certificates", titleEs: "Licencias y certificados", iconPath: "M6 3h12v18H6zM9 8h6M9 12h6M9 16h4" },
  "fieldIntelligence:payroll": { screen: "fieldIntelligence", tab: "payroll", titleEn: "Time & payroll", titleEs: "Tiempo y nómina", iconPath: "M4 7h16v12H4zM8 11h8M8 15h5" },
  // Legacy id repointed to its folded home (2026-11-03): crew hours now
  // live inside Time & payroll.
  "expansion:crew": { screen: "fieldIntelligence", tab: "payroll", titleEn: "Time & payroll", titleEs: "Tiempo y nómina", iconPath: "M12 7v5l3 2M4 12a8 8 0 1 0 2-5" },
};

// INV-0001+ sequence: the next invoice number derives from the company's
// OWN invoices — the highest numeric value among stored numbers, falling
// back to the row id for legacy rows with no stored number (exactly what
// invoiceShape displays for them) — so numbering is per-company and can
// never reissue a number already on display. (Audit Batch 2: the old
// rule used max(invoice id) + 1 across ALL companies and ignored stored
// numbers, letting the native sequence walk into numbers an import had
// already used. Shared by manual creation, quote→invoice conversion,
// duplication, milestones, and the recurring-invoice scheduler.)
async function nextInvoiceNumber(db: ReturnType<Ctx["db"]>, companyId: number): Promise<string> {
  const rows = await db.select({ id: schema.invoices.id, invoiceNumber: schema.invoices.invoiceNumber }).from(schema.invoices).where(eq(schema.invoices.companyId, companyId));
  let max = 0;
  for (const row of rows) {
    const value = invoiceNumberNumericValue(row.invoiceNumber);
    const candidate = value ?? (row.invoiceNumber.trim() === "" ? row.id : 0);
    if (candidate > max) max = candidate;
  }
  return canonicalInvoiceNumber(max + 1);
}

/** A user-typed "INV0015" is the same number as "INV-0015": store the canonical form. */
function canonicalizeInvoiceNumberInput(raw: string): string {
  const value = invoiceNumberNumericValue(raw);
  return value != null ? canonicalInvoiceNumber(value) : raw.trim();
}

/** Reject a number whose normalized key another invoice in the company already displays. */
async function assertInvoiceNumberFree(db: ReturnType<Ctx["db"]>, companyId: number, candidate: string, excludeId?: number): Promise<void> {
  const key = normalizeInvoiceNumberKey(candidate);
  if (!key) return;
  const rows = await db.select({ id: schema.invoices.id, invoiceNumber: schema.invoices.invoiceNumber }).from(schema.invoices).where(eq(schema.invoices.companyId, companyId));
  for (const row of rows) {
    if (excludeId != null && row.id === excludeId) continue;
    const display = row.invoiceNumber.trim() !== "" ? row.invoiceNumber : canonicalInvoiceNumber(row.id);
    if (normalizeInvoiceNumberKey(display) === key) throw new Error(`Invoice number ${candidate} is already in use. Pick a different number.`);
  }
}


// Keep the template's issue→due offset when cloning an invoice for a new run.
function shiftDateByTemplateOffset(templateDue: string, templateIssue: string, newIssue: string): string {
  if (!templateDue || !templateIssue) return "";
  const offsetMs = new Date(`${templateDue}T12:00:00`).getTime() - new Date(`${templateIssue}T12:00:00`).getTime();
  if (!Number.isFinite(offsetMs)) return "";
  return new Date(new Date(`${newIssue}T12:00:00`).getTime() + offsetMs).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Chunk D: marketplace alerts, in-app notifications, web push triggers.
// ---------------------------------------------------------------------------

interface AlertListingInfo {
  id: number;
  title: string;
  description: string;
  category: string;
  serviceArea: string;
  authorUserId: number;
}

/** True when an alert matches a listing (keyword substring, case-insensitive). */
export function alertMatchesListing(alert: { keyword: string; category: string | null; serviceArea: string | null }, listing: { title: string; description: string; category: string; serviceArea: string }): boolean {
  const keyword = alert.keyword.trim().toLowerCase();
  if (!keyword) return false;
  const haystack = `${listing.title}\n${listing.description}`.toLowerCase();
  if (!haystack.includes(keyword)) return false;
  if (alert.category && alert.category !== listing.category) return false;
  if (alert.serviceArea && !listing.serviceArea.toLowerCase().includes(alert.serviceArea.trim().toLowerCase())) return false;
  return true;
}

async function createUserNotification(db: ReturnType<Ctx["db"]>, userId: number, kind: string, titleEn: string, titleEs: string, link: string): Promise<number | null> {
  const existing = (await db.select({ id: schema.userNotifications.id }).from(schema.userNotifications)
    .where(and(eq(schema.userNotifications.userId, userId), eq(schema.userNotifications.kind, kind), eq(schema.userNotifications.link, link))).limit(1))[0];
  if (existing) return null;
  const rows = await db.insert(schema.userNotifications).values({ userId, kind, titleEn, titleEs, link, isRead: false, createdAt: new Date() }).returning({ id: schema.userNotifications.id });
  return rows[0]?.id ?? null;
}

// ---- Build 2: per-company notification preferences ----
// Reads the company's settings row; every event defaults to enabled so
// existing behavior is preserved for companies that never touch the toggles.
type NotifyPrefKey = "notifyNewMessage" | "notifyDocSigned" | "notifyInvoiceViewed" | "notifyEstimateViewed" | "notifyContractViewed";

async function getNotifyPrefs(db: ReturnType<Ctx["db"]>, companyId: number): Promise<Record<NotifyPrefKey, boolean> & { language: "en" | "es" }> {
  const row = (await db.select().from(schema.settings).where(eq(schema.settings.companyId, companyId)).limit(1))[0];
  return {
    notifyNewMessage: row?.notifyNewMessage ?? true,
    notifyDocSigned: row?.notifyDocSigned ?? true,
    notifyInvoiceViewed: row?.notifyInvoiceViewed ?? true,
    notifyEstimateViewed: row?.notifyEstimateViewed ?? true,
    notifyContractViewed: row?.notifyContractViewed ?? true,
    language: row?.language === "es" ? "es" : "en",
  };
}

// Notifies every user of a company about an event: in-app notification +
// web push. Gated on the company's notification preference. Best-effort:
// never throws, and push no-ops when VAPID keys aren't configured.
async function notifyCompanyEvent(
  ctx: Ctx,
  companyId: number,
  pref: NotifyPrefKey,
  kind: string,
  titleEn: string,
  titleEs: string,
  link: string,
): Promise<void> {
  try {
    const db = ctx.db<typeof schema>();
    const prefs = await getNotifyPrefs(db, companyId);
    if (!prefs[pref]) return;
    const users = await db.select({ id: schema.authUsers.id }).from(schema.authUsers).where(eq(schema.authUsers.companyId, companyId));
    for (const user of users) {
      try { await createUserNotification(db, user.id, kind, titleEn, titleEs, link); } catch { /* best-effort */ }
    }
    await sendPushToCompany(db, companyId, { titleEn: "Crewkat", titleEs: "Crewkat", bodyEn: titleEn, bodyEs: titleEs, url: "/" });
  } catch { /* best-effort: notification failures must never break the triggering action */ }
}

/**
 * Matches a newly-visible listing against every user's saved alerts and
 * notifies matches: in-app notification + web push + Resend email.
 * Only `approved`/visible listings trigger — callers gate on that.
 * Best-effort: never throws.
 */
export async function notifyAlertMatches(ctx: Ctx, listing: AlertListingInfo): Promise<void> {
  try {
    const db = ctx.db<typeof schema>();
    const alerts = await db.select().from(schema.marketplaceAlerts);
    const matched = alerts.filter((alert) => alert.userId !== listing.authorUserId && alertMatchesListing(alert, listing));
    if (!matched.length) return;
    const link = `marketplace:${listing.id}`;
    const userIds = [...new Set(matched.map((alert) => alert.userId))];
    for (const userId of userIds) {
      try {
        const titleEn = `New match: ${listing.title}`;
        const titleEs = `Nueva coincidencia: ${listing.title}`;
        const created = await createUserNotification(db, userId, "alert_match", titleEn, titleEs, link);
        if (!created) continue;
        await sendPushToUser(db, userId, {
          titleEn, titleEs,
          bodyEn: listing.serviceArea, bodyEs: listing.serviceArea,
          url: "/app/", listingId: listing.id,
        });
        const user = (await db.select({ email: schema.authUsers.email }).from(schema.authUsers).where(eq(schema.authUsers.id, userId)).limit(1))[0];
        if (user?.email) {
          await ctx.executePrivileged(privileged.sendSecurityAlert, {
            to: user.email,
            subject: titleEn,
            text: `${titleEn}\n${titleEs}\n\n${listing.title}\n${listing.serviceArea}\n\nView it in Crewkat: ${appPublicUrl()}/app`,
          });
        }
      } catch { /* per-user notification is best-effort */ }
    }
  } catch { /* alert matching never fails the listing flow */ }
}

// ---------------------------------------------------------------------------
// Phase 2: per-job messaging + Bid Board helpers.
// ---------------------------------------------------------------------------
const bidBoardStageSchema = z.enum(["interested", "estimating", "submitted", "won", "lost"]);

async function requireJobCompany(ctx: Ctx, db: ReturnType<Ctx["db"]>, jobId: number) {
  const identity = workspaceIdentity(ctx);
  const job = (await db.select().from(schema.jobs).where(eq(schema.jobs.id, jobId)).limit(1))[0];
  if (!job || job.companyId !== identity.workspaceCompanyId) throw new Error("Job not found.");
  return { identity, job };
}

// Job deletion (Danny 2026-10-24): swipe-to-delete on the Jobs list.
// The cascade model follows the schema's FK design: rows that are
// job-OWNED (job_id NOT NULL, onDelete cascade) die with the job —
// documents (contracts + change orders), photos, shared files, portal
// tokens, messages, and the job's operational records. Rows the schema
// models as INDEPENDENT client documents (quotes, invoices, schedule
// appointments, expenses, mileage, supplier paperwork — job_id nullable,
// onDelete set null) survive, unlinked: invoices carry their payments
// with them, since payments hang off invoices, not jobs. The deletes
// are written out explicitly inside one transaction rather than left
// to FK enforcement, so the result is identical whether or not the
// connection has PRAGMA foreign_keys on.
async function jobAttachmentSummary(db: ReturnType<Ctx["db"]>, jobId: number) {
  const [docRows, photoRows, fileRows, invoiceRows, quoteRows, tokenRows] = await Promise.all([
    db.select({ id: schema.documents.id, clientSignedAt: schema.documents.clientSignedAt }).from(schema.documents).where(eq(schema.documents.jobId, jobId)),
    db.select({ id: schema.photos.id }).from(schema.photos).where(eq(schema.photos.jobId, jobId)),
    db.select({ id: schema.jobFiles.id }).from(schema.jobFiles).where(eq(schema.jobFiles.jobId, jobId)),
    db.select({ id: schema.invoices.id }).from(schema.invoices).where(eq(schema.invoices.jobId, jobId)),
    db.select({ id: schema.quotes.id }).from(schema.quotes).where(eq(schema.quotes.jobId, jobId)),
    db.select({ id: schema.portalTokens.id, revokedAt: schema.portalTokens.revokedAt }).from(schema.portalTokens).where(eq(schema.portalTokens.jobId, jobId)),
  ]);
  const paymentRows = invoiceRows.length
    ? await db.select({ id: schema.payments.id }).from(schema.payments).where(inArray(schema.payments.invoiceId, invoiceRows.map((row) => row.id)))
    : [];
  return {
    documents: docRows.length,
    signedDocuments: docRows.filter((row) => row.clientSignedAt).length,
    photos: photoRows.length,
    files: fileRows.length,
    invoices: invoiceRows.length,
    payments: paymentRows.length,
    estimates: quoteRows.length,
    portalLink: tokenRows.some((row) => !row.revokedAt),
  };
}

// Free tier usage ceilings — the conversion engine. Free users get a complete
// experience for a small operation; the paywall hits exactly when they're busy.
const FREE_TIER_LIMITS = { maxActiveJobs: 3, maxInvoicesPerMonth: 5 } as const;

async function getFreeTierUsage(db: ReturnType<Ctx["db"]>, companyId: number) {
  const now = new Date();
  // Month boundary is UTC (server time). Simple, deterministic, and documented.
  // A per-company business timezone can replace this later without changing callers.
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const [activeJobs, monthlyInvoices] = await Promise.all([
    db.select({ id: schema.jobs.id }).from(schema.jobs).where(and(eq(schema.jobs.companyId, companyId), isNull(schema.jobs.completedAt), eq(schema.jobs.isSample, false))),
    db.select({ id: schema.invoices.id }).from(schema.invoices).where(and(eq(schema.invoices.companyId, companyId), gte(schema.invoices.createdAt, monthStart))),
  ]);
  return {
    activeJobs: activeJobs.length,
    invoicesThisMonth: monthlyInvoices.length,
    maxActiveJobs: FREE_TIER_LIMITS.maxActiveJobs,
    maxInvoicesPerMonth: FREE_TIER_LIMITS.maxInvoicesPerMonth,
  };
}

function assertFreeTierLimit(usage: { activeJobs: number; invoicesThisMonth: number }, kind: "job" | "invoice") {
  if (kind === "job" && usage.activeJobs >= FREE_TIER_LIMITS.maxActiveJobs) {
    throw new Error("FREE_JOB_LIMIT:You've reached 3 active jobs on the free plan. Upgrade to Pro for unlimited jobs.");
  }
  if (kind === "invoice" && usage.invoicesThisMonth >= FREE_TIER_LIMITS.maxInvoicesPerMonth) {
    throw new Error("FREE_INVOICE_LIMIT:You've sent 5 invoices this month on the free plan. Upgrade to Pro for unlimited invoicing.");
  }
}

// Reusable: throws for free-tier users at their invoice ceiling. Used by every
// user-initiated invoice creation path (save, convert, duplicate). The recurring
// scheduler is deliberately excluded — it fulfills existing commitments.
async function assertInvoiceLimit(ctx: Ctx, db: ReturnType<Ctx["db"]>) {
  const identity = workspaceIdentity(ctx);
  const tierRow = (await db.select({ tier: schema.authUsers.tier }).from(schema.authUsers).where(eq(schema.authUsers.id, identity.workspaceUserId)).limit(1))[0];
  if ((tierRow?.tier ?? "free") !== "premium") {
    assertFreeTierLimit(await getFreeTierUsage(db, identity.workspaceCompanyId), "invoice");
  }
}

async function assertJobLimit(ctx: Ctx, db: ReturnType<Ctx["db"]>) {
  const identity = workspaceIdentity(ctx);
  const tierRow = (await db.select({ tier: schema.authUsers.tier }).from(schema.authUsers).where(eq(schema.authUsers.id, identity.workspaceUserId)).limit(1))[0];
  if ((tierRow?.tier ?? "free") !== "premium") {
    assertFreeTierLimit(await getFreeTierUsage(db, identity.workspaceCompanyId), "job");
  }
}

async function jobMessageShape(ctx: Ctx, m: typeof schema.jobMessages.$inferSelect) {
  return {
    id: m.id,
    jobId: m.jobId,
    sender: m.sender,
    body: m.body,
    imageUrl: m.imageBlobKey ? await ctx.blobs.getUrl(m.imageBlobKey) : null,
    voiceUrl: m.voiceBlobKey ? await ctx.blobs.getUrl(m.voiceBlobKey) : null,
    voiceDurationSeconds: m.voiceDurationSeconds,
    createdAt: m.createdAt.toISOString(),
  };
}

// Server-side helper: append a system row to a job's message thread. Used on
// lifecycle events (job created/completed, estimate sent). Never throws.
async function logJobSystemMessage(db: ReturnType<Ctx["db"]>, jobId: number, bodyEn: string, bodyEs: string) {
  try {
    await db.insert(schema.jobMessages).values({ jobId, sender: "system", body: `${bodyEn} / ${bodyEs}`, createdAt: new Date() });
  } catch { /* system events are best-effort */ }
}

// ---------------------------------------------------------------------------
// Phase 2: weekly progress email tick (called from server.mjs alongside the
// review-request tick). For companies with weekly_progress_enabled, emails the
// client a digest of the past 7 days of client-shared daily logs, exactly once
// per job per week — tracked in automation_logs (kind "weekly_progress").
// Email-only. One bad job never throws the tick.
// ---------------------------------------------------------------------------
/**
 * Wave 1 automation sweep tick: the time-based recipes (overdue
 * invoice follow-ups + stale-lead alerts) for every company. Deduped
 * by sourceKey, so hourly ticks and queue loads can both run it.
 * Invoked hourly by server.mjs and on demand by getFollowUpQueue.
 */
export async function runOfficeAutomationTick(ctx: Ctx): Promise<{ ran: boolean; created: number }> {
  const db = ctx.db<typeof schema>();
  const settingsRows = await db.select({ companyId: schema.settings.companyId }).from(schema.settings);
  const companyIds = [...new Set(settingsRows.map((row) => row.companyId))];
  let created = 0;
  for (const companyId of companyIds) {
    try {
      const result = await runAutomationSweep(db, companyId);
      created += result.created;
    } catch (error) {
      console.error(`[crewkat][office-automation] company ${companyId} sweep failed:`, error);
    }
  }
  return { ran: created > 0, created };
}

export async function runWeeklyProgressTick(ctx: Ctx): Promise<{ ran: boolean; emailed: number[] }> {
  const db = ctx.db<typeof schema>();
  const emailed: number[] = [];
  const settingsRows = await db.select().from(schema.settings).where(eq(schema.settings.weeklyProgressEnabled, true));
  const weekAgo = Date.now() - 7 * 86400000;
  const sentCutoff = new Date(Date.now() - 6 * 86400000);
  for (const setting of settingsRows) {
    try {
      const jobs = await db.select().from(schema.jobs).where(eq(schema.jobs.companyId, setting.companyId));
      for (const job of jobs) {
        try {
          if (!job.clientEmail || !EMAIL_RE.test(job.clientEmail)) continue;
          const already = (await db.select({ id: schema.automationLogs.id }).from(schema.automationLogs)
            .where(and(eq(schema.automationLogs.kind, "weekly_progress"), eq(schema.automationLogs.entityId, job.id), gte(schema.automationLogs.sentAt, sentCutoff)))
            .limit(1))[0];
          if (already) continue;
          const logs = (await db.select().from(schema.dailyLogs).where(eq(schema.dailyLogs.jobId, job.id)))
            .filter((l) => l.sharedWithClient && l.createdAt.getTime() >= weekAgo)
            .sort((a, b) => a.logDate.localeCompare(b.logDate));
          if (!logs.length) continue;
          const companyName = await companyNameForNudge(db, job.companyId);
          const lines = logs.map((l) => {
            const parts = [`${l.logDate}: ${l.clientSummary || l.notes || ""}`.trim()];
            if (l.hours && l.hours !== "0") parts.push(`(${l.hours}h)`);
            return `- ${parts.join(" ")}`;
          });
          const subject = `Weekly progress update — ${job.jobType} at ${job.jobAddress}`;
          const text = `Hi ${job.clientName || "there"},\n\nHere's what happened on your project this week with ${companyName}:\n\n${lines.join("\n")}\n\nQuestions? Just reply to this email.\n\nThanks,\n${companyName}`;
          const result = await ctx.executePrivileged(privileged.sendNudgeEmail, { to: job.clientEmail, subject, text });
          if (result.delivery !== "sent") throw new Error("email not sent");
          await db.insert(schema.automationLogs).values({ kind: "weekly_progress", entityId: job.id, stage: "auto", channel: "email", sentAt: new Date() });
          emailed.push(job.id);
          console.log(`[crewkat][progress] job ${job.id}: weekly digest emailed.`);
        } catch (error) {
          console.error(`[crewkat][progress] job ${job.id} failed:`, error);
        }
      }
    } catch (error) {
      console.error("[crewkat][progress] company tick failed:", error);
    }
  }
  return { ran: emailed.length > 0, emailed };
}

// ---------------------------------------------------------------------------
// Marketplace private conversations.
// One thread per (listing, inquirer company). Participants are the listing's
// owner company and the inquiring company; anyone else gets a generic
// "not found" so conversation ids can't be probed. Read state is
// per-participant on the conversation row and is never exposed to the other
// party — there are deliberately no read receipts anywhere in this flow.
// ---------------------------------------------------------------------------
type MarketplaceConversationRow = typeof schema.marketplaceConversations.$inferSelect;

async function marketplaceConversationOrThrow(db: ReturnType<Ctx["db"]>, conversationId: number, myCompanyId: number): Promise<MarketplaceConversationRow> {
  const conversation = (await db.select().from(schema.marketplaceConversations).where(eq(schema.marketplaceConversations.id, conversationId)).limit(1))[0];
  if (!conversation || (conversation.ownerCompanyId !== myCompanyId && conversation.inquirerCompanyId !== myCompanyId)) {
    throw new Error("Conversation not found.");
  }
  return conversation;
}

async function marketplaceCompanyNames(db: ReturnType<Ctx["db"]>, companyIds: number[]): Promise<Map<number, string>> {
  const unique = [...new Set(companyIds.filter((id) => Number.isInteger(id) && id > 0))];
  if (!unique.length) return new Map();
  const rows = await db.select({ companyId: schema.settings.companyId, companyName: schema.settings.companyName }).from(schema.settings).where(inArray(schema.settings.companyId, unique));
  return new Map(rows.map((row) => [row.companyId, row.companyName || `Company ${row.companyId}`]));
}

// Build 0.4: document-link payload assembly, shared by resolveDocumentLink
// (which adds view counting + company notify) and getDocumentLinkPdf (the
// server-rendered PDF endpoint — no side effects here).
// Public attachment images for shared document links (images only, no PDFs).
async function publicAttachmentImages(ctx: Ctx, db: ReturnType<Ctx["db"]>, docType: "quote" | "invoice", docId: number, companyId: number) {
  try {
    const rows = await db
      .select()
      .from(schema.documentAttachments)
      .where(and(eq(schema.documentAttachments.docType, docType), eq(schema.documentAttachments.docId, docId), eq(schema.documentAttachments.companyId, companyId), eq(schema.documentAttachments.kind, "image")))
      .orderBy(schema.documentAttachments.sortOrder, schema.documentAttachments.id);
    const out: Array<{ fileName: string; url: string }> = [];
    for (const r of rows) {
      try {
        const url = await ctx.blobs.getUrl(r.blobKey);
        if (url) out.push({ fileName: r.fileName, url });
      } catch { /* skip */ }
    }
    return out;
  } catch {
    return [];
  }
}

type DocumentLinkLike = { documentKind: "quote" | "invoice" | "contract" | "change_order" | "work_summary"; documentId: number; companyId: number; expiresAt: Date; shortCode: string | null };

async function getDocumentLinkPayload(ctx: Ctx, token: string) {
  const link = await resolveDocumentLinkToken(ctx, token);
  return { link, payload: await buildDocumentPayload(ctx, link) };
}

// The payload builder behind getDocumentLinkPayload, factored out
// 2026-11-09 so the owner-side getFinancialDocumentPdf action can render
// the exact client PDF for a quote/invoice by id — no public link token
// needed and no link row created.
async function buildDocumentPayload(ctx: Ctx, link: DocumentLinkLike) {
  const db = ctx.db<typeof schema>();
  const settings = (await db.select().from(schema.settings).where(eq(schema.settings.id, 1)).limit(1))[0];
  const company = { name: settings?.companyName ?? "", phone: settings?.phone ?? "", email: settings?.email ?? "", website: settings?.website ?? "", address: settings?.address ?? "", licenseNumber: settings?.licenseNumber ?? "", accentColor: settings?.accentColor ?? "#1f5a4a", logoUrl: settings?.logoBlobKey ? await ctx.blobs.getUrl(settings.logoBlobKey) : null };
  const base = { kind: link.documentKind, documentId: link.documentId, signable: false, alreadySigned: false, company, title: "", clientName: "", jobAddress: "", jobType: "", lineItems: [] as Array<{ description: string; amount: string }>, subtotal: "", total: "", dateLabel: "", dateValue: "", footnote: "", bodyText: "", description: "", amount: "", contractorSignerName: "", linkExpiresAt: link.expiresAt.toISOString(), shortCode: link.shortCode ?? null, attachedImages: [] as Array<{ fileName: string; url: string }>,
    // Wave 2 Item 6: true only for an invoice link with a balance due
    // while the company's Stripe Connect can take charges — the client
    // page renders its Pay button from this (absent = no dead buttons).
    payNowAvailable: false,
    // Card fee (0100): cents of processing fee inside `total`; 0 on the
    // non-invoice branches (the resolveDocumentLink schema declares it,
    // so the response safeParse cannot strip the invoice branch's value).
    cardFeeCents: 0,
    // Invoice money defaults for the non-invoice branches (fix
    // 2026-11-01): the invoice branch below overrides these with the
    // real invoiceShape values. They live on every branch because
    // resolveDocumentLink's response schema declares them — before the
    // schema declared them at all, the runtime's response safeParse
    // stripped the invoice branch's real values in production and the
    // client page's Pay gate collapsed (see the schema comment).
    paidToDate: "", credit: "0.00", lateFeeAccrued: "", totalWithLateFee: "",
    // Signatures fix (2026-10-14): uploaded-PDF contracts expose their real
    // pages on the link (empty/false for everything else).
    hasOriginalPdf: false, originalFilename: "",
    // Signature placement (0078): only the CLIENT fields are public — the
    // contractor's own field positions never leave the account.
    signatureFields: {} as SignatureFields,
    // Fill-in fields (0082): only CLIENT-role definitions are public;
    // stored values ride along so a signed page can show what was filled.
    fillFields: [] as FillField[],
    fillValues: {} as FillValues,
    // Signing flow v2 (2026-10-17): the completion panel names the client
    // signer and when they signed. The signer's own name on their own
    // bearer link — no new exposure beyond the link itself.
    clientSignerName: "",
    clientSignedAt: null as string | null,
    // Change-order documents (Danny 2026-10-21): the formal CO data —
    // number, contract-sum chain, reference — computed server-side for
    // change_order links; null for every other kind.
    changeOrder: null as null | {
      number: number;
      displayTitle: string;
      scopeLabel: string;
      dateIso: string;
      referenceContract: string;
      contractSumBefore: string;
      amount: string;
      newContractSum: string;
      contractorSignatureUrl: string | null;
      contractorSignedAt: string | null;
      clientSignatureUrl: string | null;
    },
    // Build 0.3 (item 8): document design defaults (overridden below for invoices/quotes).
    invoiceNumber: "", issueDate: "", dueDate: "", expiryDate: "", status: "", discountType: "percent", discountValue: "0", taxType: "percent", taxValue: "0", theme: "classic", font: "helvetica", accentColor: "#1f5a4a", showTaxLine: true, showDiscountLine: true, showPaidLine: true, showPaymentTerms: true, showFooterNotes: true, showLogo: true, showCompanyInfo: true, customizeJson: "{}",
    // Estimate options (0076): empty defaults; the quote branch fills them.
    options: [] as Array<{ key: string; name: string; description: string; amount: string; quantity: number; lineTotal: string }>, selectedOptionKeys: [] as string[], acceptedOptions: null as AcceptedOptionsSnapshot | null, optionsTotal: "0.00", totalWithOptions: "" };
  const designOf = (row: { discountType: string; discountValue: string; taxType: string; taxValue: string; theme: string; font: string; accentColor: string; showTaxLine: boolean; showDiscountLine: boolean; showPaidLine: boolean; showPaymentTerms: boolean; showFooterNotes: boolean; showLogo: boolean; showCompanyInfo: boolean; customizeJson: string }) => ({ discountType: row.discountType, discountValue: row.discountValue, taxType: row.taxType, taxValue: row.taxValue, theme: row.theme, font: row.font, accentColor: row.accentColor, showTaxLine: row.showTaxLine, showDiscountLine: row.showDiscountLine, showPaidLine: row.showPaidLine, showPaymentTerms: row.showPaymentTerms, showFooterNotes: row.showFooterNotes, showLogo: row.showLogo, showCompanyInfo: row.showCompanyInfo, customizeJson: row.customizeJson });
  if (link.documentKind === "invoice") {
    const row = (await db.select().from(schema.invoices).where(eq(schema.invoices.id, link.documentId)).limit(1))[0];
    if (!row) throw new Error("This document is no longer available.");
    const attachedImages = await publicAttachmentImages(ctx, db, "invoice", link.documentId, link.companyId);
    // Client-link PDF parity (Danny 2026-10-12): the in-app PDF is built
    // from invoiceShape(), which derives paidToDate / lateFeeAccrued /
    // totalWithLateFee from the payments table. The link payload never
    // carried them, so buildDocumentLinkPdf rendered every invoice as
    // unpaid — no "Amount paid" row and Balance due = the full total, even
    // for a fully paid invoice (INV-0011). Compute them the same way here.
    const paymentRows = await db.select().from(schema.payments).where(eq(schema.payments.invoiceId, row.id));
    const fee = { type: settings?.lateFeeType ?? "flat", value: Number(settings?.lateFeeValue ?? 0), graceDays: settings?.lateFeeGraceDays ?? 0 };
    const shaped = invoiceShape(row, paymentRows, fee);
    const companySettings = (await db.select().from(schema.settings).where(eq(schema.settings.companyId, link.companyId)).limit(1))[0];
    const payNowAvailable = !!companySettings?.stripeConnectAccountId && !!companySettings.stripeChargesEnabled && Number(shaped.balanceRemaining) > 0 && row.cardPaymentsEnabled && (await companyProActive(db, link.companyId));
    return { ...base, ...designOf(row), updatedAtMs: row.updatedAt instanceof Date ? row.updatedAt.getTime() : Number(row.updatedAt) || 0, title: `Invoice ${shaped.invoiceNumber}`, clientName: row.clientName, jobAddress: row.jobAddress, jobType: row.jobType, lineItems: JSON.parse(row.lineItemsJson), subtotal: row.subtotal, total: row.total, dateLabel: "Due date", dateValue: row.dueDate, footnote: row.footnote, invoiceNumber: row.invoiceNumber, issueDate: row.issueDate, dueDate: row.dueDate, status: row.status, paidToDate: shaped.paidToDate, credit: shaped.credit, lateFeeAccrued: shaped.lateFeeAccrued, totalWithLateFee: shaped.totalWithLateFee, depositType: (row.depositType === "percent" || row.depositType === "fixed" ? row.depositType : "none") as "none" | "percent" | "fixed", depositValue: row.depositValue, cardFeeCents: row.cardFeeCents, attachedImages, payNowAvailable };
  }
  if (link.documentKind === "quote") {
    const row = (await db.select().from(schema.quotes).where(eq(schema.quotes.id, link.documentId)).limit(1))[0];
    if (!row) throw new Error("This document is no longer available.");
    const attachedImages = await publicAttachmentImages(ctx, db, "quote", link.documentId, link.companyId);
    return { ...base, ...designOf(row), ...quoteOptionsPayload(row), updatedAtMs: row.updatedAt instanceof Date ? row.updatedAt.getTime() : Number(row.updatedAt) || 0, title: `Estimate #${row.id}`, clientName: row.clientName, jobAddress: row.jobAddress, jobType: row.jobType, lineItems: JSON.parse(row.lineItemsJson), subtotal: row.subtotal, total: row.total, dateLabel: "Valid until", dateValue: row.expiryDate, footnote: row.footnote, expiryDate: row.expiryDate, depositType: (row.depositType === "percent" || row.depositType === "fixed" ? row.depositType : "none") as "none" | "percent" | "fixed", depositValue: row.depositValue, attachedImages };
  }
  const doc = (await db.select().from(schema.documents).where(eq(schema.documents.id, link.documentId)).limit(1))[0];
  if (!doc || doc.kind !== link.documentKind) throw new Error("This document is no longer available.");
  const job = (await db.select().from(schema.jobs).where(eq(schema.jobs.id, doc.jobId)).limit(1))[0];
  // Change-order documents (Danny 2026-10-21): a CO link presents the
  // FORMAL document — its title is "Change Order #N — <scope>", and the
  // payload carries the server-computed number + contract-sum chain so
  // the page, the PDF, and the portal can never disagree. A signed
  // generated CO whose canonical PDF predates this build gets it
  // backfilled here (best-effort) so the signed-copy paths work.
  let changeOrder: typeof base.changeOrder = null;
  let payloadPdfVersion = doc.clientSignedPdfBlobKey ?? "";
  if (doc.kind === "change_order" && job) {
    const docs = await jobDocumentsOrdered(db, job.id);
    const math = changeOrderChain(job, docs).get(doc.id);
    if (math) {
      // NOTE: payload.title stays the document's stored title — the
      // first-open notification and other existing copy quote it. The
      // FORMAL title ("Change Order #N — <scope>") rides in
      // changeOrder.displayTitle, which the document page, the portal,
      // and the app all render.
      changeOrder = {
        number: math.number,
        displayTitle: changeOrderDisplayTitle(doc, math.number),
        scopeLabel: doc.description.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? "",
        dateIso: doc.createdAt.toISOString().slice(0, 10),
        referenceContract: referenceContractTitle(docs),
        contractSumBefore: math.contractSumBefore,
        amount: math.amount,
        newContractSum: math.newContractSum,
        contractorSignatureUrl: doc.signatureBlobKey ? await ctx.blobs.getUrl(doc.signatureBlobKey) : null,
        contractorSignedAt: doc.signedAt ? doc.signedAt.toISOString() : null,
        clientSignatureUrl: doc.clientSignatureBlobKey ? await ctx.blobs.getUrl(doc.clientSignatureBlobKey) : null,
      };
      if (!doc.originalBlobKey && doc.clientSignedAt && !doc.clientSignedPdfBlobKey) {
        await refreshChangeOrderCanonicalPdf(ctx, doc);
        const after = (await db.select({ key: schema.documents.clientSignedPdfBlobKey }).from(schema.documents).where(eq(schema.documents.id, doc.id)).limit(1))[0];
        payloadPdfVersion = after?.key ?? "";
      }
    }
  }
  return { ...base, signable: true, alreadySigned: !!doc.clientSignedAt, title: doc.title, clientName: job?.clientName ?? "", jobAddress: job?.jobAddress ?? "", jobType: job?.jobType ?? "", bodyText: doc.bodyText, description: doc.description, amount: doc.amount, contractorSignerName: doc.signerName, dateLabel: "Signed", dateValue: doc.signedAt.toISOString().slice(0, 10), depositType: "none" as const, depositValue: "0", hasOriginalPdf: !!doc.originalBlobKey, originalFilename: doc.originalFilename, updatedAtMs: (doc.clientSignedAt ?? doc.createdAt).getTime(), pdfVersion: payloadPdfVersion, changeOrder, signatureFields: (() => { const all = parseSignatureFields(doc.signatureFieldsJson); const pub: SignatureFields = {}; if (all.clientSignature) pub.clientSignature = all.clientSignature; if (all.clientDate) pub.clientDate = all.clientDate; return pub; })(), fillFields: parseFillFields(doc.fillFieldsJson).filter((f) => f.role === "client"), fillValues: parseFillValues(doc.fillValuesJson), clientSignerName: doc.clientSignerName, clientSignedAt: doc.clientSignedAt?.toISOString() ?? null };
}

// Build 0.6: bound the memory cost of server-side PDF rendering. jsPDF is
// heavy in Node; without a cache every client-link view generated the PDF
// twice (HEAD probe + GET) and concurrent views OOM'd the 512MB instance.
// Cache key includes the document updatedAt so edits invalidate automatically.
const docPdfCache = new Map<string, { pdfBase64: string; filename: string; updatedAtMs: number }>();
const DOC_PDF_CACHE_MAX = 30;

// Phase 2 (client-link PDF polish): shared by getDocumentLinkPdf (raw bytes
// for download/open) and getDocumentLinkPdfPages (server-rasterized pages for
// inline display — Android Chrome can't render PDFs in-page, and the old
// browser-side pdf.js load failed there, leaving "The PDF couldn't be shown
// here." as the primary experience). No view counting here —
// resolveDocumentLink owns that side effect, exactly as before.
async function documentLinkPdfBase64(ctx: Ctx, token: string, lang: "en" | "es"): Promise<{ pdfBase64: string; filename: string; kind: string }> {
  const { link, payload } = await getDocumentLinkPayload(ctx, token);
  const kind = payload.kind;
  // Signatures fix (2026-10-14): contract / change-order links serve the
  // real document bytes instead of rejecting every non-financial kind.
  // Canonical PDF (2026-10-17): the stored final under
  // client_signed_pdf_blob_key IS the document's current state — the
  // original pages with the contractor's stamp composited (and the
  // client's too once signed) — so it is preferred in every state; the
  // raw original is only the fallback for legacy rows that predate the
  // stored canonical. Contracts without an upload stay web-only.
  if (kind === "contract" || kind === "change_order") {
    const db = ctx.db<typeof schema>();
    const doc = (await db.select().from(schema.documents).where(eq(schema.documents.id, link.documentId)).limit(1))[0];
    if (!doc) throw new Error("This document is only available as a web page.");
    const blobKey = doc.clientSignedPdfBlobKey ?? doc.originalBlobKey ?? null;
    if (!blobKey) {
      // Generated change order (Danny 2026-10-21): no uploaded pages and
      // no stored canonical yet — the document IS the server-rendered
      // formal change order, built in the requested language from the
      // row's current state (unsigned: client block blank; the signed
      // state always has the stored canonical above). Contracts without
      // an upload stay web-only, exactly as before.
      if (kind !== "change_order") throw new Error("This document is only available as a web page.");
      // Documents carry no updatedAt; the payload's updatedAtMs only
      // moves at signing. Fold the rendered content's fingerprint into
      // the cache key so editing an unsigned CO's scope/amount (which
      // also shifts later COs' sums) never serves a stale render.
      const cacheKey = `change_order:${payload.documentId}:${lang}:${payload.changeOrder?.contractSumBefore ?? ""}:${payload.amount}:${(payload.description ?? "").length}:${(payload.bodyText ?? "").length}`;
      const hit = docPdfCache.get(cacheKey);
      if (hit && hit.updatedAtMs === (payload as { updatedAtMs?: number }).updatedAtMs) {
        return { pdfBase64: hit.pdfBase64, filename: hit.filename, kind };
      }
      const { bytes, filename } = await buildChangeOrderPdfForDocument(ctx, doc.id, lang);
      const pdfBase64 = Buffer.from(bytes).toString("base64");
      if (docPdfCache.size >= DOC_PDF_CACHE_MAX) {
        const oldest = docPdfCache.keys().next().value;
        if (oldest) docPdfCache.delete(oldest);
      }
      docPdfCache.set(cacheKey, { pdfBase64, filename, updatedAtMs: (payload as { updatedAtMs?: number }).updatedAtMs ?? 0 });
      return { pdfBase64, filename, kind };
    }
    const bytes = await ctx.blobs.get(blobKey);
    if (!bytes || bytes.length === 0) throw new Error("This document is only available as a web page.");
    const safeTitle = doc.title.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "document";
    const filename = doc.clientSignedAt ? `${safeTitle}-signed.pdf` : (doc.originalFilename || `${safeTitle}.pdf`);
    return { pdfBase64: Buffer.from(bytes).toString("base64"), filename, kind };
  }
  if (kind !== "invoice" && kind !== "quote") throw new Error("This document is only available as a web page.");
  const cacheKey = `${kind}:${payload.documentId}:${lang}`;
  const hit = docPdfCache.get(cacheKey);
  if (hit && hit.updatedAtMs === (payload as { updatedAtMs?: number }).updatedAtMs) {
    return { pdfBase64: hit.pdfBase64, filename: hit.filename, kind };
  }
  const { bytes, filename } = await buildDocumentLinkPdf(ctx, { ...payload, kind }, lang);
  const pdfBase64 = Buffer.from(bytes).toString("base64");
  if (docPdfCache.size >= DOC_PDF_CACHE_MAX) {
    const oldest = docPdfCache.keys().next().value;
    if (oldest) docPdfCache.delete(oldest);
  }
  docPdfCache.set(cacheKey, { pdfBase64, filename, updatedAtMs: (payload as { updatedAtMs?: number }).updatedAtMs ?? 0 });
  return { pdfBase64, filename, kind };
}

// Signing flow v2 (2026-10-17): the client-signed final PDF behind a
// document link. getDocumentLinkPdf already prefers the signed bytes once
// a document is signed; these helpers give the completion screen an
// explicit signed-only source (download + "email me a copy") that errors
// while the document is still unsigned, instead of silently serving the
// unsigned original.
function signedPdfFilename(title: string): string {
  const safeTitle = title.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "document";
  return `${safeTitle}-signed.pdf`;
}

async function loadClientSignedPdf(ctx: Ctx, token: string): Promise<{ link: Awaited<ReturnType<typeof resolveDocumentLinkToken>>; doc: typeof schema.documents.$inferSelect; bytes: Buffer; filename: string }> {
  const db = ctx.db<typeof schema>();
  const link = await resolveDocumentLinkToken(ctx, token);
  if (link.documentKind !== "contract" && link.documentKind !== "change_order") throw new Error("This document is only available as a web page.");
  const doc = (await db.select().from(schema.documents).where(eq(schema.documents.id, link.documentId)).limit(1))[0];
  if (!doc || doc.kind !== link.documentKind) throw new Error("This document is no longer available.");
  if (!doc.clientSignedAt || !doc.clientSignedPdfBlobKey) throw new Error("This document has not been signed yet.");
  const bytes = await ctx.blobs.get(doc.clientSignedPdfBlobKey);
  if (!bytes || bytes.length === 0) throw new Error("This document is only available as a web page.");
  return { link, doc, bytes: Buffer.from(bytes), filename: signedPdfFilename(doc.title) };
}

// ---------------------------------------------------------------------------
// ONE canonical PDF per document (Danny 2026-10-17). Before this build the
// app kept TWO different files for one signed contract: the client-facing
// signed PDF (original pages with every stamp composited) and an
// owner-facing PDF the app fabricated at view time from the raw original
// plus an appended signature-record page — so the owner's own View /
// Share / Download copy never showed the client's signature ("3 pages,
// client signature doesn't show").
//
// The canonical model: a document's current state has exactly ONE PDF —
// the original pages with the present stamps composited on (the
// contractor's always; the client's too once they have signed) and, once
// the client has signed, the fill-in values drawn in. The contractor's
// creation-time signature is a STAMP on the last page like the client's;
// there is no appended record page anywhere. The canonical bytes live
// under client_signed_pdf_blob_key — the stored-final key the public
// link, the detail Signed copy and the job Docs entry already prefer —
// and are refreshed on every write that can change them (creation,
// placement / fill-field saves, PDF replacement, drawn re-sign, portal
// countersign). getDocumentPdf serves them to the owner and composes
// them on read for legacy documents that predate the stored canonical.
type DocumentRow = typeof schema.documents.$inferSelect;

async function documentDateLocale(ctx: Ctx, companyId: number): Promise<string> {
  try {
    const pdb = platformDb(ctx);
    const row = (await pdb.select({ language: schema.settings.language }).from(schema.settings).where(eq(schema.settings.companyId, companyId)).limit(1))[0];
    return row?.language === "es" ? "es-US" : "en-US";
  } catch {
    return "en-US";
  }
}

/**
 * Compose the canonical PDF bytes for a document row's current state.
 * Returns null when there is no uploaded original to compose from
 * (text-only documents have no canonical PDF — their generated page is
 * the document). Overrides let a write path compose with the signature
 * it just captured, before the row update lands.
 *
 * Fill values join the canonical file only once the client has signed:
 * before that, the stored PDF doubles as the public sign page's base,
 * and submitDocumentSignature draws the values in exactly once (the
 * behavior the fill-fields build shipped with).
 */
async function composeCanonicalDocumentPdf(
  ctx: Ctx,
  doc: DocumentRow,
  opts?: {
    contractorImageBytes?: Uint8Array;
    contractorSignedAt?: Date;
    clientImageBytes?: Uint8Array;
    clientSignedAt?: Date | null;
    fillValues?: FillValues;
    locale?: string;
  },
): Promise<Uint8Array | null> {
  if (!doc.originalBlobKey) return null;
  const original = await ctx.blobs.get(doc.originalBlobKey);
  if (!original) return null;
  const locale = opts?.locale ?? "en-US";
  const fmt = (d: Date) => new Intl.DateTimeFormat(locale, { dateStyle: "long" }).format(d);
  const stamps: SignatureStamp[] = [];
  const contractorBytes = opts?.contractorImageBytes ?? (await ctx.blobs.get(doc.signatureBlobKey).catch(() => null));
  if (contractorBytes && contractorBytes.length > 0) {
    stamps.push({ role: "contractor", imageBytes: new Uint8Array(contractorBytes), imageFormat: "png", dateText: fmt(opts?.contractorSignedAt ?? doc.signedAt) });
  }
  const clientSignedAt = opts?.clientSignedAt !== undefined ? opts.clientSignedAt : doc.clientSignedAt;
  if (clientSignedAt) {
    const clientBytes = opts?.clientImageBytes ?? (doc.clientSignatureBlobKey ? await ctx.blobs.get(doc.clientSignatureBlobKey).catch(() => null) : null);
    if (clientBytes && clientBytes.length > 0) {
      stamps.push({ role: "client", imageBytes: new Uint8Array(clientBytes), imageFormat: "png", dateText: fmt(clientSignedAt) });
    }
  }
  let bytes: Uint8Array = new Uint8Array(original);
  if (stamps.length) bytes = await compositeSignatureStamps(bytes, parseSignatureFields(doc.signatureFieldsJson), stamps);
  if (clientSignedAt) {
    const fillFields = parseFillFields(doc.fillFieldsJson);
    if (fillFields.length) bytes = await compositeFillFields(bytes, fillFields, opts?.fillValues ?? parseFillValues(doc.fillValuesJson));
  }
  return bytes;
}

/**
 * Recompose the canonical PDF for a document and store it under a fresh
 * client_signed_pdf_blob_key (the previous canonical blob is deleted
 * best-effort). Best-effort by design: a composition failure must never
 * fail the write that triggered it — the previous canonical (or the raw
 * original) keeps serving until the next successful refresh.
 */
async function refreshDocumentCanonicalPdf(ctx: Ctx, doc: DocumentRow, opts?: Parameters<typeof composeCanonicalDocumentPdf>[2]): Promise<void> {
  try {
    const bytes = await composeCanonicalDocumentPdf(ctx, doc, opts);
    if (!bytes) return;
    const key = `client-signed-pdfs/${doc.jobId}/${crypto.randomUUID()}.pdf`;
    await ctx.blobs.put(key, Buffer.from(bytes), { contentType: "application/pdf" });
    const db = ctx.db<typeof schema>();
    await db.update(schema.documents).set({ clientSignedPdfBlobKey: key }).where(eq(schema.documents.id, doc.id));
    if (doc.clientSignedPdfBlobKey && doc.clientSignedPdfBlobKey !== key) {
      try { await ctx.blobs.delete(doc.clientSignedPdfBlobKey); } catch { /* superseded canonical cleanup is best-effort */ }
    }
  } catch { /* canonical refresh is best-effort; see above */ }
}

/**
 * Change-order canonical PDF (Danny 2026-10-21): a GENERATED change
 * order (no uploaded original) has no pages to composite stamps onto —
 * its canonical PDF is the server-rendered formal document
 * (buildChangeOrderPdfForDocument) built from the row's current state,
 * signatures included. Stored under client_signed_pdf_blob_key exactly
 * like the composited canonical, so view / download / signed-copy /
 * email all serve the one file. Called when a CO is signed through the
 * portal (the portal signer never builds a PDF), when a signed
 * generated CO's content or contractor signature changes, and as a
 * lazy backfill for COs signed before this existed. Best-effort like
 * refreshDocumentCanonicalPdf: a build failure never fails the write
 * that triggered it. Returns the stored bytes when it stored them.
 */
async function refreshChangeOrderCanonicalPdf(
  ctx: Ctx,
  doc: DocumentRow,
  lang: "en" | "es" = "en",
): Promise<Uint8Array | null> {
  try {
    if (doc.kind !== "change_order" || doc.originalBlobKey || !doc.clientSignedAt) return null;
    const { bytes } = await buildChangeOrderPdfForDocument(ctx, doc.id, lang);
    const key = `client-signed-pdfs/${doc.jobId}/${crypto.randomUUID()}.pdf`;
    await ctx.blobs.put(key, Buffer.from(bytes), { contentType: "application/pdf" });
    const db = ctx.db<typeof schema>();
    await db.update(schema.documents).set({ clientSignedPdfBlobKey: key }).where(eq(schema.documents.id, doc.id));
    if (doc.clientSignedPdfBlobKey && doc.clientSignedPdfBlobKey !== key) {
      try { await ctx.blobs.delete(doc.clientSignedPdfBlobKey); } catch { /* superseded canonical cleanup is best-effort */ }
    }
    return bytes;
  } catch { /* canonical refresh is best-effort; see above */ return null; }
}

type ChangeOrderDocInfo = { number: number; displayTitle: string; contractSumBefore: string; newContractSum: string };

/**
 * Per-document CO info (number, formal display title, contract-sum
 * chain) for document list hydration — getJob and listDocuments share
 * it so the job screen, the documents screen, and the portal can never
 * show different numbers for the same change order.
 */
async function coInfoByDocId(
  db: ReturnType<Ctx["db"]>,
  rows: DocumentRow[],
): Promise<Map<number, ChangeOrderDocInfo>> {
  const out = new Map<number, ChangeOrderDocInfo>();
  const coRows = rows.filter((r) => r.kind === "change_order");
  if (!coRows.length) return out;
  const jobIds = [...new Set(coRows.map((r) => r.jobId))];
  const jobs = await db.select().from(schema.jobs).where(inArray(schema.jobs.id, jobIds));
  const jobById = new Map(jobs.map((j) => [j.id, j]));
  const allDocs = await db
    .select()
    .from(schema.documents)
    .where(inArray(schema.documents.jobId, jobIds))
    .orderBy(asc(schema.documents.createdAt), asc(schema.documents.id));
  const docsByJob = new Map<number, DocumentRow[]>();
  for (const d of allDocs) {
    const list = docsByJob.get(d.jobId) ?? [];
    list.push(d);
    docsByJob.set(d.jobId, list);
  }
  for (const [jobId, docs] of docsByJob) {
    const job = jobById.get(jobId);
    if (!job) continue;
    const chain = changeOrderChain(job, docs);
    for (const doc of docs) {
      const math = chain.get(doc.id);
      if (!math) continue;
      out.set(doc.id, {
        number: math.number,
        displayTitle: changeOrderDisplayTitle(doc, math.number),
        contractSumBefore: math.contractSumBefore,
        newContractSum: math.newContractSum,
      });
    }
  }
  return out;
}

/** The documentSchema CO fields for one row (defaults for contracts). */
function coSchemaFields(info: ChangeOrderDocInfo | undefined, fallbackTitle: string) {
  return {
    coNumber: info?.number ?? null,
    displayTitle: info?.displayTitle ?? fallbackTitle,
    contractSumBefore: info?.contractSumBefore ?? "",
    newContractSum: info?.newContractSum ?? "",
  };
}

// "Email me a copy" is the one public document-link action that can be
// abused as a mail relay, so it gets its own small limiter on the shared
// rate_limit_events table (same pattern as checkPortalRateLimit): a
// handful of sends per link per hour, a few more per source IP.
const DOC_LINK_EMAIL_LIMIT_PER_TOKEN_HOUR = 5;
const DOC_LINK_EMAIL_LIMIT_PER_IP_HOUR = 10;
async function checkDocLinkEmailRateLimit(ctx: Ctx, token: string): Promise<void> {
  const db = ctx.db<typeof schema>();
  const now = Date.now();
  const ip = ((ctx as { clientIp?: string }).clientIp ?? "").trim() || "unknown";
  const tokenHash = await hashLinkToken(token);
  await db.delete(schema.rateLimitEvents).where(lt(schema.rateLimitEvents.occurredAt, new Date(now - 3_600_000)));
  const windowStart = new Date(now - 3_600_000);
  const [tokenHits, ipHits] = await Promise.all([
    db.select({ id: schema.rateLimitEvents.id }).from(schema.rateLimitEvents).where(and(eq(schema.rateLimitEvents.scope, "doclink-email:token"), eq(schema.rateLimitEvents.key, tokenHash), gte(schema.rateLimitEvents.occurredAt, windowStart))),
    db.select({ id: schema.rateLimitEvents.id }).from(schema.rateLimitEvents).where(and(eq(schema.rateLimitEvents.scope, "doclink-email:ip"), eq(schema.rateLimitEvents.key, ip), gte(schema.rateLimitEvents.occurredAt, windowStart))),
  ]);
  if (tokenHits.length >= DOC_LINK_EMAIL_LIMIT_PER_TOKEN_HOUR || ipHits.length >= DOC_LINK_EMAIL_LIMIT_PER_IP_HOUR) {
    throw new Error("Too many email requests. Try again later.");
  }
  await db.batch([
    db.insert(schema.rateLimitEvents).values({ scope: "doclink-email:token", key: tokenHash, occurredAt: new Date() }),
    db.insert(schema.rateLimitEvents).values({ scope: "doclink-email:ip", key: ip, occurredAt: new Date() }),
  ]);
}

// Rasterized pages are heavier than the PDF bytes — keep this cache small.
const docPdfPagesCache = new Map<string, { pagesBase64: string[]; filename: string; updatedAtMs: number; pdfVersion?: string }>();
const DOC_PDF_PAGES_CACHE_MAX = 8;

// Build 0.6: document attachments (images + PDFs) on estimates/quotes and
// invoices. Appended to the generated PDF after the main document pages.
// All mutations bump the parent document's updatedAt so the server PDF cache
// (keyed on updatedAtMs) invalidates automatically.
const documentAttachmentSchema = z.object({ id: z.number(), docType: z.enum(["quote", "invoice"]), docId: z.number(), kind: z.enum(["image", "pdf"]), fileName: z.string(), contentType: z.string(), sortOrder: z.number(), url: z.string().nullable(), createdAt: z.string() });
async function assertDocumentAttachmentAccess(ctx: Ctx, docType: "quote" | "invoice", docId: number) {
  const db = ctx.db<typeof schema>();
  const companyId = workspaceIdentity(ctx).workspaceCompanyId;
  const table = docType === "quote" ? schema.quotes : schema.invoices;
  const row = (await db.select({ id: table.id, companyId: table.companyId }).from(table).where(eq(table.id, docId)).limit(1))[0];
  if (!row || row.companyId !== companyId) throw new Error("Document not found.");
  return companyId;
}
async function touchDocumentForAttachments(ctx: Ctx, docType: "quote" | "invoice", docId: number) {
  const db = ctx.db<typeof schema>();
  const table = docType === "quote" ? schema.quotes : schema.invoices;
  await db.update(table).set({ updatedAt: new Date() }).where(eq(table.id, docId));
}
async function hydrateDocumentAttachment(ctx: Ctx, row: typeof schema.documentAttachments.$inferSelect) {
  let url: string | null = null;
  try { url = await ctx.blobs.getUrl(row.blobKey); } catch { url = null; }
  return { id: row.id, docType: row.docType, docId: row.docId, kind: row.kind, fileName: row.fileName, contentType: row.contentType, sortOrder: row.sortOrder, url, createdAt: row.createdAt.toISOString() };
}

// ---------------------------------------------------------------------------
// Crane Run weekly leaderboard helpers (0077, Danny 2026-10-14). Scores live
// in daily_game_scores (one best per user per ET day); a player's weekly
// score is their best daily row inside the Mon–Sun America/New_York week.
// ---------------------------------------------------------------------------
type CraneScoreRow = { userId: number; displayName: string; score: number; createdAt: Date };
type CraneBest = { userId: number; displayName: string; score: number; achievedAt: Date };

/** Best score per user across the given ET dates, opted-in users only. */
async function craneWeeklyBests(db: ReturnType<Ctx["db"]>, dates: string[]): Promise<CraneBest[]> {
  const rows = (await db
    .select({ userId: schema.dailyGameScores.userId, displayName: schema.dailyGameScores.displayName, score: schema.dailyGameScores.score, createdAt: schema.dailyGameScores.createdAt })
    .from(schema.dailyGameScores)
    .innerJoin(schema.authUsers, eq(schema.dailyGameScores.userId, schema.authUsers.id))
    .where(and(inArray(schema.dailyGameScores.scoreDate, dates), eq(schema.authUsers.leaderboardOptIn, true)))) as CraneScoreRow[];
  const bestByUser = new Map<number, CraneBest>();
  for (const row of rows) {
    const cur = bestByUser.get(row.userId);
    if (!cur || row.score > cur.score || (row.score === cur.score && row.createdAt < cur.achievedAt)) {
      bestByUser.set(row.userId, { userId: row.userId, displayName: row.displayName, score: row.score, achievedAt: row.createdAt });
    }
  }
  // Board order: score desc, earliest achievement first, then user id so
  // the order is fully deterministic.
  return [...bestByUser.values()].sort((a, b) => b.score - a.score || a.achievedAt.getTime() - b.achievedAt.getTime() || a.userId - b.userId);
}

type CraneChampion = { businessName: string; score: number; weekStart: string; companyId: number | null };

/**
 * Last week's champion, snapshotted on first read of the new week: the #1
 * opted-in player of the finished week, recorded once in
 * weekly_game_champions (0077). Returns null when nobody opted in and
 * scored last week. The champion's prize week is the current week.
 */
async function craneLastWeekChampion(db: ReturnType<Ctx["db"]>): Promise<CraneChampion | null> {
  const weekStart = lastWeekStart();
  let champ = (await db.select().from(schema.weeklyGameChampions).where(eq(schema.weeklyGameChampions.weekStart, weekStart)).limit(1))[0];
  if (!champ) {
    const bests = await craneWeeklyBests(db, weekDates(weekStart));
    const winner = bests[0];
    if (!winner) return null;
    const winnerUser = (await db.select({ companyId: schema.authUsers.companyId, name: schema.authUsers.name }).from(schema.authUsers).where(eq(schema.authUsers.id, winner.userId)).limit(1))[0];
    const company = winnerUser ? (await db.select({ companyName: schema.settings.companyName }).from(schema.settings).where(eq(schema.settings.companyId, winnerUser.companyId)).limit(1))[0] : undefined;
    const businessName = ((company?.companyName ?? "").trim() || winner.displayName.trim() || (winnerUser?.name ?? "").trim() || "Player").slice(0, 80);
    await db.insert(schema.weeklyGameChampions).values({ weekStart, userId: winner.userId, businessName, score: winner.score, createdAt: new Date() }).onConflictDoNothing();
    champ = (await db.select().from(schema.weeklyGameChampions).where(eq(schema.weeklyGameChampions.weekStart, weekStart)).limit(1))[0];
    if (!champ) return null;
  }
  // Marketplace profile target: the champion's company. The Featured Pro
  // card opens their Pro Profile (info + all their listings), so the
  // payload carries the company id, not a listing.
  let companyId: number | null = null;
  if (champ.userId != null) {
    const champUser = (await db.select({ companyId: schema.authUsers.companyId }).from(schema.authUsers).where(eq(schema.authUsers.id, champ.userId)).limit(1))[0];
    companyId = champUser?.companyId ?? null;
  }
  return { businessName: champ.businessName, score: champ.score, weekStart: champ.weekStart, companyId };
}

const craneChampionSchema = z.object({ businessName: z.string(), score: z.number(), weekStart: z.string(), companyId: z.number().nullable() }).nullable();

/** Work summaries: resolve + validate a preset/range request (shared
 * by createWorkSummary and previewWorkSummary so the draft the user
 * polishes is built from exactly the range the create would freeze). */
function summaryRangeOrThrow(args: { preset: "today" | "this_week" | "custom"; rangeStart: string; rangeEnd: string }): { rangeStart: string; rangeEnd: string } {
  if (args.preset === "custom" && (!args.rangeStart || !args.rangeEnd)) throw new Error("Pick a start and end date for a custom range.");
  const { rangeStart, rangeEnd } = resolveWorkSummaryRange(args.preset, args.rangeStart, args.rangeEnd);
  if (rangeStart > rangeEnd) throw new Error("The range start must be on or before the range end.");
  return { rangeStart, rangeEnd };
}

// Work summaries (0094): shape one stored summary row plus its active
// document_links row (kind "work_summary") for the list/get payloads.
// Counts come from the frozen snapshot, never from live source rows.
async function workSummaryShape(ctx: Ctx, row: typeof schema.workSummaries.$inferSelect) {
  const content: WorkSummaryContent = parseWorkSummaryContent(row.contentJson);
  const link = await getActiveDocumentLinkRow(ctx, "work_summary", row.id);
  return {
    id: row.id,
    jobId: row.jobId,
    rangeStart: row.rangeStart,
    rangeEnd: row.rangeEnd,
    preset: row.preset,
    createdAt: row.createdAt.toISOString(),
    logCount: content.logs.length,
    photoCount: content.photos.length,
    loadCount: content.loads.count,
    link: link
      ? {
          hint: link.tokenHint,
          shortCode: link.shortCode,
          expiresAt: link.expiresAt.toISOString(),
          expired: link.expiresAt.getTime() < Date.now(),
          viewCount: link.viewCount,
          firstViewedAt: link.firstViewedAt?.toISOString() ?? null,
          lastViewedAt: link.lastViewedAt?.toISOString() ?? null,
          createdAt: link.createdAt.toISOString(),
        }
      : null,
  };
}

// Job loads (0095, SimplySub steals Item 2): COST INTEGRATION POINT.
// A load's cost posts through the EXISTING job-expense path — the
// business_expenses table, category "hauling", job_id = the load's
// job — which is exactly the bucket jobCosts (wave1.ts) sums for
// budget-vs-actual and getJobOperations sums for the job's expenses /
// profitability. syncJobLoadExpense keeps the two rows in lockstep:
// cost > 0 ⇒ one linked expense row (created or updated); cost null /
// 0 (proof-only) ⇒ no expense row. Nothing anywhere totals job_loads
// on its own for money — the load list's totalCost is a display sum of
// the same values the linked expenses carry.
export const JOB_LOAD_KIND_LABELS: Record<z.infer<typeof jobLoadKindSchema>, string> = {
  debris_haul: "Debris haul",
  concrete: "Concrete",
  dirt: "Dirt",
  delivery: "Material delivery",
  other: "Other",
};

function jobLoadExpenseNote(load: { id: number; kind: string; quantity: string; unit: string; notes: string }): string {
  const label = JOB_LOAD_KIND_LABELS[load.kind as keyof typeof JOB_LOAD_KIND_LABELS] ?? "Load";
  return `Load #${load.id}: ${label} · ${load.quantity} ${load.unit}${load.notes ? ` — ${load.notes}` : ""}`.slice(0, 1000);
}

/** Normalize a load cost input: "" or 0 ⇒ null (proof-only, no expense). */
function normalizeJobLoadCost(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized = normalizeMoney(trimmed, "0.00");
  return Number(normalized) > 0 ? normalized : null;
}

type JobLoadRow = typeof schema.jobLoads.$inferSelect;

async function jobLoadShape(ctx: Ctx, row: JobLoadRow) {
  return {
    id: row.id,
    jobId: row.jobId,
    expenseId: row.expenseId,
    date: row.loadDate,
    kind: row.kind,
    quantity: row.quantity,
    unit: row.unit,
    cost: row.cost,
    vendor: row.vendor,
    notes: row.notes,
    photoUrl: row.photoBlobKey ? await ctx.blobs.getUrl(row.photoBlobKey) : null,
    photoFilename: row.photoFilename,
    loggedByUserId: row.loggedByUserId,
    loggedByName: row.loggedByName,
    attested: row.attested,
    attestedAt: row.attestedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Lockstep cost sync: make the linked business_expenses row match the
 * load (see the integration note above). Returns the expense id, or
 * null for a proof-only load. A linked expense that was deleted out
 * from under the load is recreated, so the invariant "costed load ⇔
 * expense row" always holds after any load save.
 */
async function syncJobLoadExpense(db: ReturnType<Ctx["db"]>, load: JobLoadRow): Promise<number | null> {
  if (!load.cost || Number(load.cost) <= 0) {
    if (load.expenseId) {
      await db.delete(schema.businessExpenses).where(eq(schema.businessExpenses.id, load.expenseId));
      await db.update(schema.jobLoads).set({ expenseId: null, updatedAt: new Date() }).where(eq(schema.jobLoads.id, load.id));
    }
    return null;
  }
  const values = {
    expenseDate: load.loadDate,
    vendor: load.vendor,
    amount: load.cost,
    category: "hauling",
    jobId: load.jobId,
    note: jobLoadExpenseNote(load),
  };
  if (load.expenseId) {
    const existing = (await db.select({ id: schema.businessExpenses.id }).from(schema.businessExpenses).where(eq(schema.businessExpenses.id, load.expenseId)).limit(1))[0];
    if (existing) {
      await db.update(schema.businessExpenses).set(values).where(eq(schema.businessExpenses.id, load.expenseId));
      return load.expenseId;
    }
  }
  const rows = await db.insert(schema.businessExpenses).values({ companyId: load.companyId, supplierId: null, createdAt: new Date(), ...values }).returning({ id: schema.businessExpenses.id });
  const made = rows[0];
  if (!made) throw new Error("Could not post the load cost to job expenses.");
  await db.update(schema.jobLoads).set({ expenseId: made.id, updatedAt: new Date() }).where(eq(schema.jobLoads.id, load.id));
  return made.id;
}

async function requireJobLoad(ctx: Ctx, db: ReturnType<Ctx["db"]>, loadId: number) {
  const row = (await db.select().from(schema.jobLoads).where(eq(schema.jobLoads.id, loadId)).limit(1))[0];
  if (!row) throw new Error("Load not found.");
  const { identity, job } = await requireJobCompany(ctx, db, row.jobId);
  if (row.companyId !== job.companyId) throw new Error("Load not found.");
  return { identity, job, load: row };
}

// ---------------------------------------------------------------------------
// Safety (0096, SimplySub steals Item 3 — OFFICE ONLY): toolbox-talk
// sessions + per-member credentials. The talk library is content data in
// server/src/safety.ts; sessions snapshot the library talk's title +
// bullets (EN) at run time. Permissions (permissions.ts): ALL mutations
// are Admin-only; reads are Office+ — Field/crew have no Safety surface
// in v1, including no self-service view of their own credentials.
// ---------------------------------------------------------------------------

const safetyTalkSchema = z.object({
  slug: z.string(),
  titleEn: z.string(),
  titleEs: z.string(),
  bulletsEn: z.array(z.string()),
  bulletsEs: z.array(z.string()),
});

const safetySessionSchema = z.object({
  id: z.number(),
  jobId: z.number().nullable(),
  jobLabel: z.string().nullable(),
  date: z.string(),
  talkSlug: z.string().nullable(),
  title: z.string(),
  titleEs: z.string(),
  bullets: z.array(z.string()),
  bulletsEs: z.array(z.string()),
  customBody: z.string(),
  presenterUserId: z.number().nullable(),
  presenterName: z.string(),
  signatureUrl: z.string().nullable(),
  attendees: z.array(z.object({ userId: z.number().nullable(), name: z.string() })),
  createdAt: z.string(),
});

const memberCredentialTypeSchema = z.enum(MEMBER_CREDENTIAL_TYPES);

const memberCredentialSchema = z.object({
  id: z.number(),
  userId: z.number(),
  memberName: z.string(),
  type: memberCredentialTypeSchema,
  typeLabel: z.string(),
  customLabel: z.string(),
  number: z.string(),
  expiresOn: z.string(),
  daysRemaining: z.number().nullable(),
  bucket: z.enum(["expired", "due30", "due90", "ok", "no_expiry"]),
  attachmentUrl: z.string().nullable(),
  attachmentFilename: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** Today as a YYYY-MM-DD key in UTC — the bucket math is date-string based. */
function safetyTodayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function parseTalkPoints(json: string): string[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((b): b is string => typeof b === "string") : [];
  } catch { return []; }
}

type SafetySessionRow = typeof schema.safetySessions.$inferSelect;

async function safetySessionShape(ctx: Ctx, db: ReturnType<Ctx["db"]>, row: SafetySessionRow) {
  const attendeeRows = await db.select().from(schema.safetySessionAttendees)
    .where(eq(schema.safetySessionAttendees.sessionId, row.id))
    .orderBy(schema.safetySessionAttendees.id);
  let jobLabel: string | null = null;
  if (row.jobId) {
    const job = (await db.select({ clientName: schema.jobs.clientName, jobType: schema.jobs.jobType }).from(schema.jobs).where(eq(schema.jobs.id, row.jobId)).limit(1))[0];
    if (job) jobLabel = `${job.clientName} · ${job.jobType}`;
  }
  const library = row.talkSlug ? getSafetyTalk(row.talkSlug) : null;
  return {
    id: row.id,
    jobId: row.jobId,
    jobLabel,
    date: row.sessionDate,
    talkSlug: row.talkSlug,
    title: row.talkTitle,
    titleEs: library?.titleEs ?? "",
    bullets: parseTalkPoints(row.talkPointsJson),
    bulletsEs: library?.bulletsEs ?? [],
    customBody: row.customBody,
    presenterUserId: row.presenterUserId,
    presenterName: row.presenterName,
    signatureUrl: row.signatureBlobKey ? await ctx.blobs.getUrl(row.signatureBlobKey) : null,
    attendees: attendeeRows.map((a) => ({ userId: a.userId, name: a.attendeeName })),
    createdAt: row.createdAt.toISOString(),
  };
}

async function requireSafetySession(ctx: Ctx, db: ReturnType<Ctx["db"]>, sessionId: number) {
  const identity = workspaceIdentity(ctx);
  const row = (await db.select().from(schema.safetySessions).where(eq(schema.safetySessions.id, sessionId)).limit(1))[0];
  if (!row || row.companyId !== identity.workspaceCompanyId) throw new Error("Safety session not found.");
  return { identity, session: row };
}

/** Resolve a team member of THIS company, or throw — presenters,
 *  attendees and credential owners must all belong to the company. */
async function requireCompanyMember(db: ReturnType<Ctx["db"]>, companyId: number, userId: number) {
  const member = (await db.select({ id: schema.authUsers.id, name: schema.authUsers.name }).from(schema.authUsers)
    .where(and(eq(schema.authUsers.id, userId), eq(schema.authUsers.companyId, companyId))).limit(1))[0];
  if (!member) throw new Error("Team member not found.");
  return member;
}

type MemberCredentialRow = typeof schema.memberCredentials.$inferSelect;

async function memberCredentialShape(ctx: Ctx, row: MemberCredentialRow, today: string = safetyTodayKey()) {
  return {
    id: row.id,
    userId: row.userId,
    memberName: row.memberName,
    type: row.type,
    typeLabel: row.type === "custom" && row.customLabel ? row.customLabel : MEMBER_CREDENTIAL_TYPE_LABELS[row.type],
    customLabel: row.customLabel,
    number: row.number,
    expiresOn: row.expiresOn,
    daysRemaining: daysUntilExpiry(row.expiresOn, today),
    bucket: credentialBucket(row.expiresOn, today) as CredentialBucket,
    attachmentUrl: row.attachmentBlobKey ? await ctx.blobs.getUrl(row.attachmentBlobKey) : null,
    attachmentFilename: row.attachmentFilename,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function requireMemberCredential(ctx: Ctx, db: ReturnType<Ctx["db"]>, credentialId: number) {
  const identity = workspaceIdentity(ctx);
  const row = (await db.select().from(schema.memberCredentials).where(eq(schema.memberCredentials.id, credentialId)).limit(1))[0];
  if (!row || row.companyId !== identity.workspaceCompanyId) throw new Error("Credential not found.");
  return { identity, credential: row };
}

export const BaseActions = {
  // Phase 4: Google Play Billing (TWA). Spread first so the core actions below
  // keep their existing order and names unchanged.
  ...playBillingActions,
  // Platform admin suite (2026-10-07): broadcasts, verification, revenue,
  // flags, support view, abuse controls.
  ...platformAdminActions,
  ...platformAdminPhase1Actions,
  ...platformAdminPhase2Actions,
  // Invoice Fly import (2026-10-27): preview + confirmed run of the
  // user's own Clients/Invoices CSV exports. Office-tier + seeMoney.
  ...invoiceFlyImportActions,
  /** SMS cap pre-check (abuse controls): read-only check of the caller's own
   *  daily SMS cap. The client runs this BEFORE opening the phone's SMS app,
   *  so a capped user sees the error immediately. */
  checkSmsCap: defineAction({
    request: authEnvelopeSchema.extend({}),
    response: z.object({ allowed: z.boolean(), reason: z.string().optional() }),
    async handler(ctx, args) {
      const user = await requireSession(ctx, args._sessionToken);
      const db = ctx.db<typeof schema>();
      return checkSendCap(db, user.id, "sms");
    },
  }),
  /** Self-service account deletion, step 1 (Play Store data-deletion
   *  requirement): emails the user a 6-digit confirmation code. The client
   *  collects the code and calls deleteMyAccount. Rate-limited to 1/min. */
  requestAccountDeletion: defineAction({
    request: authEnvelopeSchema.extend({}),
    response: z.object({ ok: z.literal(true), emailDelivery: z.enum(["sent", "failed"]) }),
    async handler(ctx, args): Promise<{ ok: true; emailDelivery: "sent" | "failed" }> {
      const db = ctx.db<typeof schema>();
      const user = await requireSession(ctx, args._sessionToken);
      if (user.isPlatformAdmin) throw new Error("Platform admin accounts can't be deleted from the app.");
      const now = new Date();
      const recent = (await db.select({ createdAt: schema.accountDeletionCodes.createdAt }).from(schema.accountDeletionCodes)
        .where(eq(schema.accountDeletionCodes.userId, user.id))).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
      if (recent && now.getTime() - recent.createdAt.getTime() < 60_000) throw new Error("Please wait one minute before requesting another code.");
      const code = randomCode();
      await db.update(schema.accountDeletionCodes).set({ consumedAt: now })
        .where(and(eq(schema.accountDeletionCodes.userId, user.id), isNull(schema.accountDeletionCodes.consumedAt)));
      await db.insert(schema.accountDeletionCodes).values({
        userId: user.id, codeHash: await sha256(code),
        expiresAt: new Date(now.getTime() + 30 * 60_000), createdAt: now,
      });
      let emailDelivery: "sent" | "failed" = "failed";
      try {
        const result = await ctx.executePrivileged(privileged.sendSecurityAlert, {
          to: user.email,
          subject: "Confirm deleting your Crewkat account",
          text: `You asked to delete your Crewkat account (${user.email}).\n\nYour confirmation code is: ${code}\n\nEnter it in the app within 30 minutes to permanently delete your account and all of its data. Your subscription will be cancelled immediately.\n\nIf you didn't ask for this, just ignore this email — nothing will be deleted.`,
        });
        emailDelivery = result.delivery;
      } catch { /* fall through as failed */ }
      return { ok: true as const, emailDelivery };
    },
  }),
  /** Self-service account deletion, step 2 (Play Store data-deletion
   *  requirement). Verifies the emailed 6-digit code (single-use, 30 min),
   *  cancels an active Stripe subscription immediately, then deletes the
   *  account: if the user is the only login on their company, all
   *  company-scoped data goes too; otherwise only their personal rows are
   *  removed. Platform admins can't self-delete through this path. */
  deleteMyAccount: defineAction({
    request: authEnvelopeSchema.extend({ code: z.string().trim().regex(/^\d{6}$/) }),
    response: z.object({ ok: z.literal(true), tablesCleared: z.number() }),
    async handler(ctx, args): Promise<{ ok: true; tablesCleared: number }> {
      const db = ctx.db<typeof schema>();
      const user = await requireSession(ctx, args._sessionToken);
      if (user.isPlatformAdmin) throw new Error("Platform admin accounts can't be deleted from the app.");
      const now = new Date();
      const hash = await sha256(args.code.trim());
      const valid = (await db.select().from(schema.accountDeletionCodes).where(and(
        eq(schema.accountDeletionCodes.userId, user.id),
        eq(schema.accountDeletionCodes.codeHash, hash),
        isNull(schema.accountDeletionCodes.consumedAt),
      )).orderBy(desc(schema.accountDeletionCodes.createdAt)).limit(1))[0];
      if (!valid || valid.expiresAt.getTime() < now.getTime()) {
        throw new Error("That code is invalid or expired. Request a new one.");
      }
      await db.update(schema.accountDeletionCodes).set({ consumedAt: now }).where(eq(schema.accountDeletionCodes.id, valid.id));
      const { tablesCleared, soleUser } = await deleteUserAccount(db, user);
      await logAdminAction(db, 0, "account.deleted", "user", user.email,
        soleUser ? `self-service deletion; company ${user.companyId} data cleared (${tablesCleared} tables)` : "self-service deletion; personal rows removed, company kept for remaining users");
      ctx.invalidateQueries();
      return { ok: true as const, tablesCleared };
    },
  }),
  getAuthBootstrap: defineAction({
    request: z.object({}),
    response: z.object({ hasAccount: z.boolean(), ownerClaimAvailable: z.boolean(), recordCounts: z.object({ jobs: z.number(), clients: z.number(), invoices: z.number() }) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const users = await db.select({ id: schema.authUsers.id }).from(schema.authUsers).limit(1);
      if (users.length) return { hasAccount: true, ownerClaimAvailable: false, recordCounts: { jobs: 0, clients: 0, invoices: 0 } };
      const [jobRows, clientRows, invoiceRows] = await Promise.all([
        db.select({ id: schema.jobs.id }).from(schema.jobs),
        db.select({ id: schema.clients.id }).from(schema.clients),
        db.select({ id: schema.invoices.id }).from(schema.invoices),
      ]);
      return { hasAccount: false, ownerClaimAvailable: true, recordCounts: { jobs: jobRows.length, clients: clientRows.length, invoices: invoiceRows.length } };
    },
  }),
  signUp: defineAction({
    request: z.object({ name: z.string().trim().min(2).max(120), email: z.string().trim().email().max(200), password: z.string().min(10).max(200), marketplaceTermsAccepted: z.literal(true, { error: "You must agree to the Marketplace Terms of Use to create an account." }), referralCode: z.string().trim().max(16).optional(), language: languageSchema.optional(), signupSource: loopSurfaceSchema.optional() }),
    response: z.object({ ok: z.literal(true), email: z.string(), verificationCode: z.string().length(6).nullable(), emailDelivery: authCodeDeliverySchema, existingDataClaimed: z.boolean() }),
    privileged: [privileged.sendAuthEmail],
    async handler(ctx, args): Promise<{ ok: true; email: string; verificationCode: string | null; emailDelivery: "sent" | "fallback" | "failed"; existingDataClaimed: boolean }> {
      const db = ctx.db<typeof schema>();
      // Admin panel Phase 2: maintenance mode refuses new signups.
      if ((await getPlatformSetting(db, "maintenance_mode", "0")) === "1") throw new Error("Crewkat is temporarily down for maintenance. Please try again later.");
      if (!(await isFeatureEnabled(db, "signups_enabled"))) throw new Error("REGISTRATIONS_CLOSED");
      const users = await db.select({ id: schema.authUsers.id, companyId: schema.authUsers.companyId }).from(schema.authUsers);
      const email = normalizedEmail(args.email);
      const duplicate = (await db.select({ id: schema.authUsers.id }).from(schema.authUsers).where(eq(schema.authUsers.email, email)).limit(1))[0];
      if (duplicate) throw new Error("An account with this email already exists. Sign in instead.");
      const salt = randomHex(16);
      const now = new Date();
      const firstAccount = users.length === 0;
      const companyId = firstAccount ? 1 : Math.max(1, ...users.map((user) => user.companyId)) + 1;
      const counts = firstAccount ? await Promise.all([db.select({ id: schema.jobs.id }).from(schema.jobs), db.select({ id: schema.clients.id }).from(schema.clients), db.select({ id: schema.invoices.id }).from(schema.invoices)]) : [[], [], []];
      const referralCode = await uniqueReferralCode(db);
      const made = (await db.insert(schema.authUsers).values({ name: args.name.trim(), email, passwordHash: await derivePassword(args.password, salt, AUTH_PASSWORD_ITERATIONS), passwordSalt: salt, passwordIterations: AUTH_PASSWORD_ITERATIONS, companyId, role: "owner", tier: firstAccount ? "premium" : "free", subscriptionStatus: firstAccount ? "founder" : "inactive", marketplaceTermsAcceptedAt: now, marketplaceTermsVersion: MARKETPLACE_TERMS_VERSION, termsAcceptedAt: now, termsVersion: TERMS_OF_SERVICE_VERSION, referralCode, signupSource: args.signupSource ?? null, createdAt: now, updatedAt: now }).returning({ id: schema.authUsers.id }))[0];
      if (!made) throw new Error("The account could not be created.");
      // Tier 2: mint the company's row (crew code + tier flag) up front;
      // best-effort — ensureCompanyRow also creates it lazily on the
      // first Team-surface call, so a failure here never fails signup.
      try { await ensureCompanyRow(db, companyId); } catch { /* lazy creation covers it */ }
      // Auth-screen language choice (EN/ES toggle): persist it on the new
      // company's settings so the first signed-in session opens in the
      // language the owner picked while signing up.
      if (args.language) {
        const existingSettings = (await db.select({ id: schema.settings.id }).from(schema.settings).where(eq(schema.settings.companyId, companyId)).limit(1))[0];
        if (existingSettings) await db.update(schema.settings).set({ language: args.language, updatedAt: now }).where(eq(schema.settings.id, existingSettings.id));
        else await db.insert(schema.settings).values({ companyId, companyName: "", language: args.language, updatedAt: now });
      }
      // Referral loop: record the event now (rewarded=false); the +5 listing
      // bonus lands when the referred user completes email verification.
      const referrerCode = normalizeReferralCode(args.referralCode);
      if (referrerCode) {
        try {
          const referrer = (await db.select({ id: schema.authUsers.id }).from(schema.authUsers).where(eq(schema.authUsers.referralCode, referrerCode)).limit(1))[0];
          if (referrer && referrer.id !== made.id) {
            await db.insert(schema.referralEvents).values({ referrerUserId: referrer.id, referredUserId: made.id, rewarded: false, createdAt: now });
          }
        } catch { /* referral tracking is best-effort; never fail signup */ }
      }
      const code = await issueAuthCode(ctx, made.id, "verify_email");
      const delivery = await deliverAuthCode(ctx, email, code, "verify_email");
      return { ok: true, email, verificationCode: delivery.displayCode, emailDelivery: delivery.emailDelivery, existingDataClaimed: counts.some((rows) => rows.length > 0) };
    },
  }),
  verifyEmail: defineAction({
    request: z.object({ email: z.string().trim().email().max(200), code: z.string().regex(/^\d{6}$/) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>(); const user = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.email, normalizedEmail(args.email))).limit(1))[0];
      if (!user) throw new Error("That verification code is not valid.");
      const tokens = await db.select().from(schema.authTokens).where(and(eq(schema.authTokens.userId, user.id), eq(schema.authTokens.purpose, "verify_email"), isNull(schema.authTokens.consumedAt))).orderBy(desc(schema.authTokens.createdAt));
      const token = tokens[0];
      if (!token || token.expiresAt.getTime() <= Date.now() || token.tokenHash !== await sha256(args.code)) throw new Error("That verification code is invalid or expired.");
      const now = new Date();
      await db.batch([db.update(schema.authTokens).set({ consumedAt: now }).where(eq(schema.authTokens.id, token.id)), db.update(schema.authUsers).set({ emailVerifiedAt: now, dataClaimedAt: now, updatedAt: now }).where(eq(schema.authUsers.id, user.id))]);
      // Referral reward: the account is now active, so credit the referrer's
      // company with +5 bonus marketplace listings (once per referred user).
      try {
        const event = (await db.select().from(schema.referralEvents).where(and(eq(schema.referralEvents.referredUserId, user.id), eq(schema.referralEvents.rewarded, false))).limit(1))[0];
        if (event) {
          const referrer = (await db.select({ companyId: schema.authUsers.companyId }).from(schema.authUsers).where(eq(schema.authUsers.id, event.referrerUserId)).limit(1))[0];
          if (referrer) {
            const row = (await db.select({ id: schema.settings.id }).from(schema.settings).where(eq(schema.settings.companyId, referrer.companyId)).limit(1))[0];
            if (row) {
              await db.update(schema.settings).set({ listingBonus: sql`${schema.settings.listingBonus} + 5`, updatedAt: now }).where(eq(schema.settings.id, row.id));
            } else {
              await db.insert(schema.settings).values({ companyId: referrer.companyId, companyName: "", listingBonus: 5, updatedAt: now });
            }
          }
          await db.update(schema.referralEvents).set({ rewarded: true }).where(eq(schema.referralEvents.id, event.id));
        }
      } catch { /* referral reward is best-effort; never fail verification */ }
      return { ok: true };
    },
  }),
  resendVerification: defineAction({
    request: z.object({ email: z.string().trim().email().max(200) }),
    response: z.object({ ok: z.literal(true), verificationCode: z.string().length(6).nullable(), emailDelivery: authCodeDeliverySchema }),
    privileged: [privileged.sendAuthEmail],
    async handler(ctx, args): Promise<{ ok: true; verificationCode: string | null; emailDelivery: "sent" | "fallback" | "failed" }> {
      const email = normalizedEmail(args.email);
      const user = (await ctx.db<typeof schema>().select().from(schema.authUsers).where(eq(schema.authUsers.email, email)).limit(1))[0];
      if (!user || user.emailVerifiedAt) return { ok: true, verificationCode: null, emailDelivery: "sent" };
      const code = await issueAuthCode(ctx, user.id, "verify_email");
      const delivery = await deliverAuthCode(ctx, email, code, "verify_email");
      return { ok: true, verificationCode: delivery.displayCode, emailDelivery: delivery.emailDelivery };
    },
  }),
  login: defineAction({
    request: z.object({ email: z.string().trim().email().max(200), password: z.string().min(1).max(200) }),
    response: z.object({ sessionToken: z.string(), expiresAt: z.string(), user: authUserSchema, setCookies: z.array(z.string()), totpRequired: z.boolean().default(false) }),
    async handler(ctx, args) {
      await checkLoginIpRateLimit(ctx);
      const db = ctx.db<typeof schema>(); const email = normalizedEmail(args.email); const cutoff = Date.now() - 15 * 60_000;
      const attempts = await db.select().from(schema.authLoginAttempts).where(eq(schema.authLoginAttempts.email, email)).orderBy(desc(schema.authLoginAttempts.attemptedAt));
      if (attempts.filter((row) => row.attemptedAt.getTime() >= cutoff).length >= 5) throw new Error("Too many sign-in attempts. Try again in 15 minutes.");
      const user = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.email, email)).limit(1))[0];
      const valid = user ? (await derivePassword(args.password, user.passwordSalt, user.passwordIterations)) === user.passwordHash : false;
      if (!user || !valid) { await db.insert(schema.authLoginAttempts).values({ email, attemptedAt: new Date() }); throw new Error("Email or password is incorrect."); }
      if (!user.emailVerifiedAt) throw new Error("Verify your email before signing in.");
      if (user.suspendedAt) throw new Error("This account has been suspended. Contact support for help.");
      if (user.deactivatedAt) throw new Error("This login has been deactivated by your company's admin. Contact them if this is a mistake.");
      await db.delete(schema.authLoginAttempts).where(eq(schema.authLoginAttempts.email, email));
      // Admin panel Phase 2: platform-team TOTP 2FA. When required and the
      // caller is platform team with a verified secret, issue a 5-minute
      // pending proof (no refresh token/cookie) and let verifyTotpLogin
      // finish the login.
      if ((await getPlatformSetting(db, "admin_2fa_required", "0")) === "1" && await isPlatformTeamMember(db, user)) {
        const totp = (await db.select().from(schema.adminTotpSecrets).where(eq(schema.adminTotpSecrets.userId, user.id)).limit(1))[0];
        if (totp?.verified) {
          const meta = authMeta(ctx);
          const pendingNow = new Date();
          const pendingProof = randomHex(48);
          const pendingExpiresAt = new Date(pendingNow.getTime() + TOTP_PENDING_MINUTES * 60_000);
          await db.insert(schema.authSessions).values({
            userId: user.id, tokenHash: await sha256(pendingProof), tokenType: "proof",
            expiresAt: pendingExpiresAt, lastSeenAt: pendingNow, createdAt: pendingNow,
            totpPending: true, userAgent: (meta.userAgent ?? "").slice(0, 300), ipHash: meta.ipHash ?? "",
          });
          return { sessionToken: pendingProof, expiresAt: pendingExpiresAt.toISOString(), user: authUserShape(user, await getPlatformSetting(db, "announcement_banner", "")), setCookies: [], totpRequired: true };
        }
      }
      const session = await issueSession(ctx, user.id);
      return { sessionToken: session.proof, expiresAt: session.proofExpiresAt.toISOString(), user: authUserShape(user, await getPlatformSetting(db, "announcement_banner", "")), setCookies: session.setCookies, totpRequired: false };
    },
  }),
  // Tier 2: crew sign-in. A crew member has NO email and NO password —
  // the admin created their login in the Office Team section and handed
  // them the company's crew code + a personal PIN. The pair identifies
  // the member (PINs are unique within a company), and success issues
  // exactly the same session as an email login, so everything
  // downstream (role map, access switches, deactivation) applies
  // unchanged. Failure handling mirrors email login's caution: a
  // generic error for bad credentials, a per-company failure counter
  // with a 15-minute lockout after 10 misses, and the shared per-IP
  // limiter in front.
  crewLogin: defineAction({
    request: z.object({ companyCode: z.string().trim().min(4).max(16), pin: z.string().regex(/^\d{4,6}$/) }),
    response: z.object({ sessionToken: z.string(), expiresAt: z.string(), user: authUserSchema, setCookies: z.array(z.string()), totpRequired: z.boolean().default(false) }),
    async handler(ctx, args) {
      await checkLoginIpRateLimit(ctx);
      const db = ctx.db<typeof schema>();
      const codeKey = normalizeCrewCode(args.companyCode);
      const candidates = await db.select({ id: schema.companies.id, crewCode: schema.companies.crewCode })
        .from(schema.companies);
      const company = candidates.find((row) => row.crewCode && normalizeCrewCode(row.crewCode) === codeKey);
      if (!company) throw new Error("Company code or PIN is incorrect.");
      if (await crewLoginLocked(db, company.id)) {
        throw new Error("Too many crew sign-in attempts for this company. Try again in 15 minutes.");
      }
      const members = await db.select().from(schema.authUsers)
        .where(and(eq(schema.authUsers.companyId, company.id), eq(schema.authUsers.credentialType, "crew_pin")));
      let matched: typeof schema.authUsers.$inferSelect | undefined;
      for (const member of members) {
        if (await pinMatches(args.pin, member)) { matched = member; break; }
      }
      if (!matched) {
        await recordCrewLoginFailure(db, company.id);
        throw new Error("Company code or PIN is incorrect.");
      }
      // The PIN identified the member; account-state refusals mirror
      // email login (and deactivation — set by the company admin — is
      // also re-checked on every later call by requireSession).
      if (matched.deactivatedAt) {
        await recordCrewLoginFailure(db, company.id);
        throw new Error("This login has been deactivated by your company's admin. Contact them if this is a mistake.");
      }
      if (matched.suspendedAt) throw new Error("This account has been suspended. Contact support for help.");
      await clearCrewLoginFailures(db, company.id);
      const session = await issueSession(ctx, matched.id);
      return { sessionToken: session.proof, expiresAt: session.proofExpiresAt.toISOString(), user: authUserShape(matched, await getPlatformSetting(db, "announcement_banner", "")), setCookies: session.setCookies, totpRequired: false };
    },
  }),
  // Public client-ID lookup (same pattern as getVapidPublicKey): the OAuth
  // client ID is public by design. The client hides the Google button when
  // this returns null so unconfigured deploys never show a dead button.
  getGoogleClientId: defineAction({
    request: z.object({}),
    response: z.object({ clientId: z.string().nullable() }),
    async handler() {
      const id = googleClientId();
      return { clientId: id || null };
    },
  }),
  // Sign in (or sign up) with a Google Identity Services ID token. Public.
  googleSignIn: defineAction({
    request: z.object({ idToken: z.string().min(1).max(8000), signupSource: loopSurfaceSchema.optional() }),
    response: z.object({ sessionToken: z.string(), expiresAt: z.string(), user: authUserSchema, setCookies: z.array(z.string()) }),
    async handler(ctx, args) {
      if (!googleClientId()) throw new Error("Google sign-in is not configured.");
      await checkGoogleSignInRateLimit(ctx);
      const payload = await googleAuth.verifyIdToken(args.idToken);
      if (!payload.emailVerified) throw new Error("Your Google account's email is not verified.");
      const db = ctx.db<typeof schema>();
      const now = new Date();
      // 1. Known Google subject → straight in.
      let user = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.googleSub, payload.sub)).limit(1))[0];
      // 2. Verified email matches a password account → link it. A
      // Google-verified email proves ownership, so linking is safe.
      if (!user) {
        const existing = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.email, payload.email)).limit(1))[0];
        if (existing) {
          await db.update(schema.authUsers).set({ googleSub: payload.sub, emailVerifiedAt: existing.emailVerifiedAt ?? now, updatedAt: now }).where(eq(schema.authUsers.id, existing.id));
          user = { ...existing, googleSub: payload.sub, emailVerifiedAt: existing.emailVerifiedAt ?? now, updatedAt: now };
        }
      }
      // 3. Brand-new user → create the account (mirrors signUp's company
      // logic). Email is Google-verified, so no verification code step. The
      // Marketplace terms gate on the client collects terms acceptance.
      if (!user) {
        if (!(await isFeatureEnabled(db, "signups_enabled"))) throw new Error("REGISTRATIONS_CLOSED");
        const users = await db.select({ id: schema.authUsers.id, companyId: schema.authUsers.companyId }).from(schema.authUsers);
        const firstAccount = users.length === 0;
        const companyId = firstAccount ? 1 : Math.max(1, ...users.map((u) => u.companyId)) + 1;
        const salt = randomHex(16);
        const referralCode = await uniqueReferralCode(db);
        const made = (await db.insert(schema.authUsers).values({
          name: payload.name, email: payload.email,
          // Unusable password: 32 random bytes through the normal KDF, so a
          // Google-created account can never be password-logged-into.
          passwordHash: await derivePassword(randomHex(32), salt, AUTH_PASSWORD_ITERATIONS),
          passwordSalt: salt, passwordIterations: AUTH_PASSWORD_ITERATIONS,
          emailVerifiedAt: now, dataClaimedAt: now, googleSub: payload.sub,
          companyId, role: "owner", tier: firstAccount ? "premium" : "free",
          subscriptionStatus: firstAccount ? "founder" : "inactive",
          termsAcceptedAt: now, termsVersion: TERMS_OF_SERVICE_VERSION,
          referralCode, signupSource: args.signupSource ?? null, createdAt: now, updatedAt: now,
        }).returning())[0];
        if (!made) throw new Error("The account could not be created.");
        user = made;
      }
      if (user.suspendedAt) throw new Error("This account has been suspended. Contact support for help.");
      if (user.deactivatedAt) throw new Error("This login has been deactivated by your company's admin. Contact them if this is a mistake.");
      const session = await issueSession(ctx, user.id);
      return { sessionToken: session.proof, expiresAt: session.proofExpiresAt.toISOString(), user: authUserShape(user, await getPlatformSetting(db, "announcement_banner", "")), setCookies: session.setCookies };
    },
  }),
  // Exchanges the HttpOnly refresh cookie for a fresh 15-minute proof. Public:
  // authenticated by the cookie, not the request body.
  refreshSession: defineAction({
    request: z.object({}),
    response: z.object({ sessionToken: z.string(), expiresAt: z.string(), user: authUserSchema, setCookies: z.array(z.string()) }),
    async handler(ctx) {
      const meta = authMeta(ctx);
      const db = ctx.db<typeof schema>();
      if (refreshRateLimited(meta.ipHash ?? "unknown")) throw new Error("Too many requests. Try again in a minute.");
      const presented = meta.refreshToken;
      if (!presented) throw new Error("Sign in to continue.");
      const presentedHash = await sha256(presented);
      const row = (await db.select().from(schema.authSessions).where(eq(schema.authSessions.tokenHash, presentedHash)).limit(1))[0];
      if (!row || row.tokenType !== "refresh") throw new Error("Sign in to continue.");
      const now = Date.now();
      if (row.revokedAt) {
        if (row.replacedBy && now - row.revokedAt.getTime() <= AUTH_REFRESH_REUSE_GRACE_MS) {
          // Concurrent refresh race: the successor already exists; rotate from it.
          const successor = (await db.select().from(schema.authSessions).where(eq(schema.authSessions.tokenHash, row.replacedBy)).limit(1))[0];
          if (successor && !successor.revokedAt && successor.expiresAt.getTime() > now) {
            const user = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.id, successor.userId)).limit(1))[0];
            if (!user?.emailVerifiedAt) throw new Error("Sign in to continue.");
            if (user.suspendedAt) throw new Error("This account has been suspended. Contact support for help.");
            if (user.deactivatedAt) throw new Error("This login has been deactivated by your company's admin. Contact them if this is a mistake.");
            // Round 2 follow-up item 20 (Dec 2 false-alarm fix): heal by
            // ROTATING from the successor and setting the fresh cookie,
            // not by issuing a proof alone. The old heal left the racing
            // context holding its revoked cookie, so its NEXT refresh
            // fell into the theft path and revoked the whole family.
            // Rotating converges both contexts onto the newest token;
            // the displaced successor becomes the immediately-previous
            // token, itself covered by this same grace window. Theft
            // detection is unchanged outside the window.
            const issued = await issueProofForRefresh(ctx, db, successor, true);
            return { sessionToken: issued.proof, expiresAt: issued.proofExpiresAt.toISOString(), user: authUserShape(user, await getPlatformSetting(db, "announcement_banner", "")), setCookies: issued.setCookies };
          }
        }
        if (row.replacedBy) {
          // Reuse of a rotated token outside the grace window. First rule out
          // a stale-context race on the SAME device: when this request's
          // ipHash + userAgent both match the successor token's stored
          // signals, the old cookie was almost certainly replayed by the
          // owner's own second tab/app context — reject it quietly, with no
          // family revocation and no alert email. A copied token replayed
          // from a different network/browser (the real theft case) has
          // different signals and still falls through to the theft path.
          const reqIpHash = meta.ipHash ?? "";
          const reqUserAgent = (meta.userAgent ?? "").slice(0, 300);
          let successorRow = (await db.select().from(schema.authSessions).where(eq(schema.authSessions.tokenHash, row.replacedBy)).limit(1))[0];
          if (!successorRow && row.familyId) {
            // Successor row is gone: fall back to the family's newest
            // still-active refresh row for the signal comparison.
            successorRow = (await db.select().from(schema.authSessions).where(and(eq(schema.authSessions.familyId, row.familyId), eq(schema.authSessions.tokenType, "refresh"), isNull(schema.authSessions.revokedAt))).orderBy(desc(schema.authSessions.createdAt)).limit(1))[0];
          }
          if (successorRow && reqIpHash && reqUserAgent && successorRow.ipHash && successorRow.userAgent && successorRow.ipHash === reqIpHash && successorRow.userAgent === reqUserAgent) {
            throw new Error("Sign in to continue.");
          }
          // Token theft: revoke the whole family. The alert email is
          // deduped: it is sent only when this call actually transitions the
          // family from active to revoked (at least one family row was still
          // unrevoked just before). A replay against an already-dead family
          // still throws the security error, but never re-emails — one
          // theft event produces exactly one alert.
          const familyStillActive = row.familyId
            ? (await db.select({ id: schema.authSessions.id }).from(schema.authSessions).where(and(eq(schema.authSessions.familyId, row.familyId), isNull(schema.authSessions.revokedAt))).limit(1)).length > 0
            : (await db.select({ id: schema.authSessions.id }).from(schema.authSessions).where(and(eq(schema.authSessions.userId, row.userId), eq(schema.authSessions.tokenType, "legacy"), isNull(schema.authSessions.revokedAt))).limit(1)).length > 0;
          await revokeSessionFamily(db, row.familyId, row.userId);
          const user = (await db.select({ id: schema.authUsers.id, email: schema.authUsers.email, name: schema.authUsers.name }).from(schema.authUsers).where(eq(schema.authUsers.id, row.userId)).limit(1))[0];
          if (familyStillActive && user?.email) {
            const when = new Date(now).toISOString();
            try {
              await ctx.executePrivileged(privileged.sendSecurityAlert, {
                to: user.email,
                subject: "Crewkat security alert: signed out everywhere",
                text: `Hi ${user.name || "there"},\n\nWe spotted activity that looked like a stolen sign-in token for your Crewkat account (${when}). As a precaution we've signed you out on all devices.\n\nIf that was you, just sign in again. If not, we recommend changing your password right away.\n\n— The Crewkat team`,
              });
            } catch { /* alert best-effort; family is already revoked */ }
          }
          throw new Error("We spotted unusual sign-in activity and signed you out on all devices. Sign in again.");
        }
        // Revoked without replacement (logout / password reset): session is over.
        throw new Error("Sign in to continue.");
      }
      if (row.expiresAt.getTime() <= now || (row.absoluteExpiresAt && row.absoluteExpiresAt.getTime() <= now)) throw new Error("Your session has expired. Sign in again.");
      const user = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.id, row.userId)).limit(1))[0];
      if (!user?.emailVerifiedAt) throw new Error("Sign in to continue.");
      if (user.suspendedAt) throw new Error("This account has been suspended. Contact support for help.");
      if (user.deactivatedAt) throw new Error("This login has been deactivated by your company's admin. Contact them if this is a mistake.");
      const rotate = now - row.createdAt.getTime() >= AUTH_REFRESH_ROTATE_MINUTES * 60_000;
      const issued = await issueProofForRefresh(ctx, db, row, rotate);
      return { sessionToken: issued.proof, expiresAt: issued.proofExpiresAt.toISOString(), user: authUserShape(user, await getPlatformSetting(db, "announcement_banner", "")), setCookies: issued.setCookies };
    },
  }),
  logout: defineAction({
    request: z.object({ _sessionToken: z.string().min(32).max(300).optional() }),
    response: z.object({ ok: z.literal(true), setCookies: z.array(z.string()) }),
    async handler(ctx, args): Promise<{ ok: true; setCookies: string[] }> {
      const db = ctx.db<typeof schema>(); const meta = authMeta(ctx);
      // Revoke via the cookie refresh token when present (primary), else via
      // the body proof/legacy token (transition compat).
      let revoked = false;
      if (meta.refreshToken) {
        const row = (await db.select().from(schema.authSessions).where(eq(schema.authSessions.tokenHash, await sha256(meta.refreshToken))).limit(1))[0];
        if (row?.tokenType === "refresh") { await revokeSessionFamily(db, row.familyId, row.userId); revoked = true; }
      }
      if (!revoked && args._sessionToken) {
        const row = (await db.select().from(schema.authSessions).where(eq(schema.authSessions.tokenHash, await sha256(args._sessionToken))).limit(1))[0];
        if (row) { await revokeSessionFamily(db, row.familyId, row.userId); revoked = true; }
      }
      return { ok: true as const, setCookies: [clearRefreshCookieHeader(cookieSecure(ctx))] };
    },
  }),
  getAuthSession: defineAction({
    request: authEnvelopeSchema,
    response: z.object({ user: authUserSchema.nullable() }),
    async handler(ctx, args) {
      try {
        const user = await requireSession(ctx, args._sessionToken);
        return { user: authUserShape(user, await getPlatformSetting(ctx.db(), "announcement_banner", "")) };
      } catch {
        return { user: null };
      }
    },
  }),
  // Records acceptance of the Marketplace Terms of Use. Existing users who
  // signed up before the terms existed accept here; the client shows a
  // subtle, non-blocking notice until acceptedAt is set and the version
  // is current (Danny, Dec 16 2026 — re-acceptance must not block the app;
  // this action only records the acceptance, nothing enforces it).
  acceptMarketplaceTerms: defineAction({
    request: z.object({ version: z.string().trim().min(1).max(20) }),
    response: z.object({ ok: z.literal(true), acceptedAt: z.string(), version: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; acceptedAt: string; version: string }> {
      if (args.version !== MARKETPLACE_TERMS_VERSION) throw new Error("These Marketplace Terms are out of date. Please review the latest version.");
      const db = ctx.db<typeof schema>(); const now = new Date();
      const identity = workspaceIdentity(ctx);
      await db.update(schema.authUsers).set({ marketplaceTermsAcceptedAt: now, marketplaceTermsVersion: MARKETPLACE_TERMS_VERSION, updatedAt: now }).where(eq(schema.authUsers.id, identity.workspaceUserId));
      ctx.invalidateQueries();
      return { ok: true, acceptedAt: now.toISOString(), version: MARKETPLACE_TERMS_VERSION };
    },
  }),
  // Records acceptance of the current Terms of Service. Accounts created
  // before ToS versioning shipped have termsVersion NULL; the client
  // shows them a subtle, non-blocking notice until they accept here.
  // New signups never call this — creation stamps the current version.
  acceptTermsOfService: defineAction({
    request: z.object({ version: z.string().trim().min(1).max(20) }),
    response: z.object({ ok: z.literal(true), acceptedAt: z.string(), version: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; acceptedAt: string; version: string }> {
      if (args.version !== TERMS_OF_SERVICE_VERSION) throw new Error("These Terms of Service are out of date. Please review the latest version.");
      const db = ctx.db<typeof schema>(); const now = new Date();
      const identity = workspaceIdentity(ctx);
      await db.update(schema.authUsers).set({ termsAcceptedAt: now, termsVersion: TERMS_OF_SERVICE_VERSION, updatedAt: now }).where(eq(schema.authUsers.id, identity.workspaceUserId));
      ctx.invalidateQueries();
      return { ok: true, acceptedAt: now.toISOString(), version: TERMS_OF_SERVICE_VERSION };
    },
  }),
  // Let the owner rename their account (set once at signup; editable from
  // Settings -> Account). Displayed in Settings and on Marketplace listings.
  updateProfileName: defineAction({
    request: z.object({ name: z.string().trim().min(2).max(80) }),
    response: z.object({ ok: z.literal(true), name: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; name: string }> {
      const db = ctx.db<typeof schema>(); const now = new Date();
      const identity = workspaceIdentity(ctx);
      const name = args.name.trim();
      await db.update(schema.authUsers).set({ name, updatedAt: now }).where(eq(schema.authUsers.id, identity.workspaceUserId));
      ctx.invalidateQueries();
      return { ok: true, name };
    },
  }),
  // Mission Control exit survey: a churned user tells us why they left.
  // Shown once as a gentle prompt after their subscription ends.
  submitCancellationFeedback: defineAction({
    request: z.object({
      reason: z.enum(["too_expensive", "not_using_enough", "missing_features", "switched_tool", "business_closed", "temporary_break", "other"]),
      details: z.string().trim().max(1000).default(""),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const user = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.id, identity.workspaceUserId)).limit(1))[0];
      if (!user) throw new Error("Sign in to continue.");
      // Only accept feedback if they actually churned (have a cancelled event
      // and haven't already given feedback).
      const cancelled = await db.select({ id: schema.subscriptionEvents.id }).from(schema.subscriptionEvents).where(and(eq(schema.subscriptionEvents.userId, user.id), eq(schema.subscriptionEvents.eventType, "cancelled"))).limit(1);
      if (!cancelled[0]) throw new Error("No cancelled subscription found.");
      const existing = await db.select({ id: schema.cancellationFeedback.id }).from(schema.cancellationFeedback).where(eq(schema.cancellationFeedback.userId, user.id)).limit(1);
      if (existing[0]) return { ok: true as const };
      const lastSub = await db.select({ plan: schema.subscriptionEvents.plan }).from(schema.subscriptionEvents).where(and(eq(schema.subscriptionEvents.userId, user.id), inArray(schema.subscriptionEvents.eventType, ["subscribed", "play_subscribed"]))).orderBy(desc(schema.subscriptionEvents.createdAt)).limit(1);
      await db.insert(schema.cancellationFeedback).values({ userId: user.id, reason: args.reason, details: args.details, plan: lastSub[0]?.plan ?? "monthly", createdAt: new Date() });
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),
  pendingCancellationFeedback: defineAction({
    request: z.object({}),
    response: z.object({ pending: z.boolean() }),
    async handler(ctx) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const user = (await db.select({ id: schema.authUsers.id }).from(schema.authUsers).where(eq(schema.authUsers.id, identity.workspaceUserId)).limit(1))[0];
      if (!user) return { pending: false };
      const cancelled = await db.select({ id: schema.subscriptionEvents.id }).from(schema.subscriptionEvents).where(and(eq(schema.subscriptionEvents.userId, user.id), eq(schema.subscriptionEvents.eventType, "cancelled"))).limit(1);
      if (!cancelled[0]) return { pending: false };
      const existing = await db.select({ id: schema.cancellationFeedback.id }).from(schema.cancellationFeedback).where(eq(schema.cancellationFeedback.userId, user.id)).limit(1);
      return { pending: !existing[0] };
    },
  }),
  getSubscription: defineAction({
    request: z.object({}),
    // Phase 4: provider tells the Upgrade screen which billing path granted
    // premium ("play" = Google Play Billing in the TWA, "stripe" = web).
    response: z.object({ tier: z.enum(["free", "premium"]), status: z.string(), cancelAtPeriodEnd: z.boolean(), currentPeriodEnd: z.string().nullable(), provider: z.enum(["stripe", "play", "manual", "founder", "none"]) }),
    async handler(ctx) {
      const identity = workspaceIdentity(ctx);
      const user = (await ctx.db<typeof schema>().select().from(schema.authUsers).where(eq(schema.authUsers.id, identity.workspaceUserId)).limit(1))[0];
      if (!user) throw new Error("Sign in to continue.");
      const provider: "stripe" | "play" | "manual" | "founder" | "none" = user.playPurchaseToken || user.playLifetimePurchaseToken ? "play" : user.stripeSubscriptionId ? "stripe" : user.subscriptionStatus === "founder" ? "founder" : user.subscriptionStatus === "manual" ? "manual" : "none";
      return { tier: user.tier, status: user.subscriptionStatus, cancelAtPeriodEnd: user.cancelAtPeriodEnd, currentPeriodEnd: user.subscriptionCurrentPeriodEnd?.toISOString() ?? null, provider };
    },
  }),
  // Billing section (Danny 2026-10-17): the signed-in user's own billing —
  // plan state, a merged payment history (Stripe subscription invoices +
  // marketplace promotion purchases from our own records), and a manage
  // hint. Own data only: the Stripe customer + company come from the
  // caller's own rows, never from args. The Stripe portion degrades to
  // empty on ANY Stripe failure — the overview itself never fails for it.
  getBillingOverview: defineAction({
    request: z.object({}),
    response: z.object({
      plan: z.object({ tier: z.enum(["free", "premium"]), status: z.string(), provider: z.enum(["stripe", "play", "none"]), currentPeriodEnd: z.string().nullable(), cancelAtPeriodEnd: z.boolean() }),
      payments: z.array(z.object({ id: z.string(), source: z.enum(["subscription", "promotion"]), date: z.string(), description: z.string(), amountCents: z.number().int().nullable(), currency: z.string(), status: z.string(), receiptUrl: z.string().nullable() })),
      manage: z.object({ kind: z.enum(["stripe", "play", "none"]) }),
    }),
    privileged: [privileged.listStripeInvoices],
    async handler(ctx) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const user = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.id, identity.workspaceUserId)).limit(1))[0];
      if (!user) throw new Error("Sign in to continue.");
      const provider: "stripe" | "play" | "none" = user.playPurchaseToken || user.playLifetimePurchaseToken ? "play" : user.stripeSubscriptionId ? "stripe" : "none";
      type BillingPayment = { id: string; source: "subscription" | "promotion"; date: string; description: string; amountCents: number | null; currency: string; status: string; receiptUrl: string | null };
      const payments: BillingPayment[] = [];
      if (user.stripeCustomerId) {
        try {
          const result = await ctx.executePrivileged(privileged.listStripeInvoices, { customerId: user.stripeCustomerId, limit: 25 });
          for (const invoice of result.invoices) {
            payments.push({ id: `stripe:${invoice.id}`, source: "subscription", date: new Date(invoice.created * 1000).toISOString(), description: invoice.description ?? "Crewkat Premium", amountCents: invoice.amountCents, currency: invoice.currency, status: invoice.status, receiptUrl: invoice.receiptUrl });
          }
        } catch {
          // Stripe down/unconfigured: history falls back to local records.
        }
      }
      // Marketplace promotional spend from our own records, scoped to the
      // caller's workspace company. Bump rows record no amount (the price
      // lives only on the Stripe price object), so amountCents stays null
      // and the client omits the amount for those rows; credit packs record
      // their exact amount + status.
      const bumpRows = await db.select({ id: schema.listingBumpPurchases.id, purchasedAt: schema.listingBumpPurchases.purchasedAt, listingTitle: schema.marketplaceListings.title })
        .from(schema.listingBumpPurchases)
        .leftJoin(schema.marketplaceListings, eq(schema.listingBumpPurchases.listingId, schema.marketplaceListings.id))
        .where(eq(schema.listingBumpPurchases.companyId, identity.workspaceCompanyId))
        .orderBy(desc(schema.listingBumpPurchases.purchasedAt))
        .limit(25);
      for (const bump of bumpRows) {
        payments.push({ id: `bump:${bump.id}`, source: "promotion", date: bump.purchasedAt.toISOString(), description: bump.listingTitle ?? "Listing promotion", amountCents: null, currency: "usd", status: "completed", receiptUrl: null });
      }
      const packRows = await db.select().from(schema.marketplaceCreditPurchases)
        .where(eq(schema.marketplaceCreditPurchases.companyId, identity.workspaceCompanyId))
        .orderBy(desc(schema.marketplaceCreditPurchases.createdAt))
        .limit(25);
      for (const pack of packRows) {
        payments.push({ id: `credits:${pack.id}`, source: "promotion", date: pack.createdAt.toISOString(), description: `Marketplace credits — ${pack.packSize} pack`, amountCents: pack.amountCents, currency: "usd", status: pack.status, receiptUrl: null });
      }
      payments.sort((a, b) => b.date.localeCompare(a.date));
      const manageKind: "stripe" | "play" | "none" = user.stripeCustomerId ? "stripe" : user.playPurchaseToken || user.playLifetimePurchaseToken ? "play" : "none";
      return {
        plan: { tier: user.tier, status: user.subscriptionStatus, provider, currentPeriodEnd: user.subscriptionCurrentPeriodEnd?.toISOString() ?? null, cancelAtPeriodEnd: user.cancelAtPeriodEnd },
        payments: payments.slice(0, 25),
        manage: { kind: manageKind },
      };
    },
  }),
  // Billing section: open a Stripe Billing Portal session for the caller's
  // OWN Stripe customer. Expected non-success states come back as a typed
  // error (never a throw) so the client can render the right message.
  createBillingPortalSession: defineAction({
    request: z.object({}),
    response: z.object({ url: z.string().nullable(), error: z.enum(["no_stripe_customer", "portal_not_configured", "billing_unavailable"]).nullable() }),
    privileged: [privileged.createBillingPortalSession],
    async handler(ctx) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const user = (await db.select({ stripeCustomerId: schema.authUsers.stripeCustomerId }).from(schema.authUsers).where(eq(schema.authUsers.id, identity.workspaceUserId)).limit(1))[0];
      if (!user) throw new Error("Sign in to continue.");
      if (!user.stripeCustomerId) return { url: null, error: "no_stripe_customer" as const };
      const publicUrl = process.env.CREWKAT_PUBLIC_URL?.trim().replace(/\/$/, "");
      if (!publicUrl) return { url: null, error: "billing_unavailable" as const };
      try {
        const result = await ctx.executePrivileged(privileged.createBillingPortalSession, { customerId: user.stripeCustomerId, returnUrl: `${publicUrl}/app/?billing=return` });
        if (result.url) return { url: result.url, error: null };
        return { url: null, error: result.errorCode === "portal_not_configured" ? "portal_not_configured" as const : "billing_unavailable" as const };
      } catch {
        return { url: null, error: "billing_unavailable" as const };
      }
    },
  }),
  getUsageLimits: defineAction({
    request: z.object({}),
    response: z.object({ tier: z.enum(["free", "premium"]), activeJobs: z.number(), maxActiveJobs: z.number(), invoicesThisMonth: z.number(), maxInvoicesPerMonth: z.number() }),
    async handler(ctx) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const user = (await db.select({ tier: schema.authUsers.tier }).from(schema.authUsers).where(eq(schema.authUsers.id, identity.workspaceUserId)).limit(1))[0];
      const tier = user?.tier ?? "free";
      if (tier === "premium") {
        const usage = await getFreeTierUsage(db, identity.workspaceCompanyId);
        return { tier: "premium" as const, activeJobs: usage.activeJobs, maxActiveJobs: -1, invoicesThisMonth: usage.invoicesThisMonth, maxInvoicesPerMonth: -1 };
      }
      const usage = await getFreeTierUsage(db, identity.workspaceCompanyId);
      return { tier: "free" as const, ...usage };
    },
  }),
  getFoundingMemberAvailability: defineAction({
    request: z.object({}),
    response: z.object({ totalSpots: z.number(), claimed: z.number(), remaining: z.number(), available: z.boolean(), configured: z.boolean(), annualConfigured: z.boolean() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const claimed = (await db.select({ id: schema.authUsers.id }).from(schema.authUsers).where(eq(schema.authUsers.subscriptionStatus, "founding_member"))).length;
      const configured = Boolean(process.env.STRIPE_FOUNDING_PRICE_ID?.trim());
      const annualConfigured = Boolean(process.env.STRIPE_PREMIUM_ANNUAL_PRICE_ID?.trim());
      return { totalSpots: 100, claimed, remaining: Math.max(0, 100 - claimed), available: claimed < 100, configured, annualConfigured };
    },
  }),
  startPremiumCheckout: defineAction({
    request: z.object({ plan: z.enum(["monthly", "annual", "lifetime"]).default("monthly") }),
    response: z.object({ configured: z.boolean(), checkoutUrl: z.string().nullable(), missing: z.array(z.string()) }),
    privileged: [privileged.createStripeCheckout],
    async handler(ctx, args) {
      const identity = workspaceIdentity(ctx);
      const user = (await ctx.db<typeof schema>().select().from(schema.authUsers).where(eq(schema.authUsers.id, identity.workspaceUserId)).limit(1))[0];
      if (!user) throw new Error("Sign in to continue.");
      if (user.tier === "premium") return { configured: true, checkoutUrl: null, missing: [] };
      if (args.plan === "lifetime") {
        const db = ctx.db<typeof schema>();
        const foundingCount = await db.select({ id: schema.authUsers.id }).from(schema.authUsers).where(eq(schema.authUsers.subscriptionStatus, "founding_member"));
        if (foundingCount.length >= 100) throw new Error("The founding member offer has ended — all 100 spots are taken.");
      }
      return await ctx.executePrivileged(privileged.createStripeCheckout, { userId: user.id, companyId: user.companyId, email: user.email, plan: args.plan });
    },
  }),
  // ------------------------------------------------------------------
  // Office billing (0097, SimplySub steals Item 5): the COMPANY-level
  // Crewkat Office subscription — $49/mo flat (unlimited users),
  // $490/yr, $39/mo founding for the first 100 Office companies
  // (existing Office users grandfathered). Subscriptions-account Stripe
  // only; state lives on the companies row (officeBilling.ts). All
  // three actions are Admin-gated (permissions.ts ADMIN_ACTIONS).
  // ------------------------------------------------------------------
  getOfficeBilling: defineAction({
    request: z.object({}),
    response: z.object({
      configured: z.boolean(),
      billingEnabled: z.boolean(),
      state: z.enum(["none", "founding", "active", "past_due", "canceled"]),
      foundingGranted: z.boolean(),
      grandfathered: z.boolean(),
      qualifiesForFounding: z.boolean(),
      foundingGrantsUsed: z.number().int(),
      foundingGrantsTotal: z.number().int(),
      currentPeriodEnd: z.string().nullable(),
      hasSubscription: z.boolean(),
    }),
    async handler(ctx) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const company = await ensureCompanyRow(db, identity.workspaceCompanyId);
      const qualification = await officeFoundingQualification(db, company);
      return {
        configured: officeBillingConfigured(),
        billingEnabled: officeBillingEnabled(),
        state: company.officePlanState,
        foundingGranted: !!company.officeFoundingGrantedAt,
        grandfathered: qualification.grandfathered,
        qualifiesForFounding: qualification.qualifies,
        foundingGrantsUsed: qualification.grantsUsed,
        foundingGrantsTotal: OFFICE_FOUNDING_TOTAL,
        currentPeriodEnd: company.officeCurrentPeriodEnd?.toISOString() ?? null,
        hasSubscription: !!company.officeStripeSubscriptionId,
      };
    },
  }),
  startOfficeCheckout: defineAction({
    request: z.object({ cadence: z.enum(["monthly", "annual"]).default("monthly") }),
    response: z.object({ configured: z.boolean(), checkoutUrl: z.string().nullable(), missing: z.array(z.string()), plan: z.enum(["monthly", "annual", "founding"]) }),
    privileged: [privileged.createOfficeStripeCheckout],
    async handler(ctx, args) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const user = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.id, identity.workspaceUserId)).limit(1))[0];
      if (!user) throw new Error("Sign in to continue.");
      const company = await ensureCompanyRow(db, identity.workspaceCompanyId);
      // Founding rule (officeBilling.ts): grandfathered Office users and
      // — while fewer than 100 companies have ever been granted it —
      // everyone else checks out on the founding price, whatever
      // cadence they picked (founding is monthly-only, for life).
      const qualification = await officeFoundingQualification(db, company);
      const plan = qualification.qualifies ? "founding" as const : args.cadence;
      const result = await ctx.executePrivileged(privileged.createOfficeStripeCheckout, { companyId: company.id, email: user.email, plan });
      return { ...result, plan };
    },
  }),
  // Billing Portal for the company's OFFICE subscription: the same
  // subscriptions-account portal op the Premium flow uses, keyed by the
  // company's own Office Stripe customer (never the user's Premium
  // customer — the two subscriptions are managed separately).
  createOfficeBillingPortalSession: defineAction({
    request: z.object({}),
    response: z.object({ url: z.string().nullable(), error: z.enum(["no_stripe_customer", "portal_not_configured", "billing_unavailable"]).nullable() }),
    privileged: [privileged.createBillingPortalSession],
    async handler(ctx) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const company = await ensureCompanyRow(db, identity.workspaceCompanyId);
      if (!company.officeStripeCustomerId) return { url: null, error: "no_stripe_customer" as const };
      const publicUrl = process.env.CREWKAT_PUBLIC_URL?.trim().replace(/\/$/, "");
      if (!publicUrl) return { url: null, error: "billing_unavailable" as const };
      try {
        const result = await ctx.executePrivileged(privileged.createBillingPortalSession, { customerId: company.officeStripeCustomerId, returnUrl: `${publicUrl}/office?billing=return` });
        if (result.url) return { url: result.url, error: null };
        return { url: null, error: result.errorCode === "portal_not_configured" ? "portal_not_configured" as const : "billing_unavailable" as const };
      } catch {
        return { url: null, error: "billing_unavailable" as const };
      }
    },
  }),
  handleStripeWebhook: defineAction({
    request: z.object({ payload: z.string().min(1).max(1_000_000), signature: z.string().min(1).max(2000) }),
    response: z.object({ ok: z.literal(true), duplicate: z.boolean(), processed: z.boolean() }),
    privileged: [privileged.verifyStripeWebhook],
    async handler(ctx, args): Promise<{ ok: true; duplicate: boolean; processed: boolean }> {
      const event = await ctx.executePrivileged(privileged.verifyStripeWebhook, args);
      const db = ctx.db<typeof schema>();
      if ((await db.select({ id: schema.stripeWebhookEvents.id }).from(schema.stripeWebhookEvents).where(eq(schema.stripeWebhookEvents.id, event.eventId)).limit(1))[0]) return { ok: true, duplicate: true, processed: false };
      if (event.eventType === "ignored") {
        await db.insert(schema.stripeWebhookEvents).values({ id: event.eventId, type: event.eventType, processedAt: new Date() });
        return { ok: true, duplicate: false, processed: false };
      }
      // Build 4: marketplace paid bump — one-time purchase, 7-day featured placement.
      if (event.eventType === "checkout.session.completed" && event.checkoutType === "listing_bump" && event.listingId) {
        const listing = (await db.select().from(schema.marketplaceListings).where(eq(schema.marketplaceListings.id, event.listingId)).limit(1))[0];
        if (!listing) throw new Error("Bump purchase did not match a Marketplace listing.");
        // Security: the listing must belong to the company that paid (defense in
        // depth — metadata is Stripe-signed, but never feature a foreign listing).
        if (!event.companyId || listing.companyId !== event.companyId) throw new Error("Bump purchase did not match the listing's company.");
        const now = new Date();
        const expiresAt = new Date(now.getTime() + 7 * 86400000);
        await db.batch([
          db.update(schema.marketplaceListings).set({ featuredUntil: expiresAt, updatedAt: now }).where(eq(schema.marketplaceListings.id, listing.id)),
          db.insert(schema.listingBumpPurchases).values({ companyId: listing.companyId, listingId: listing.id, stripeSessionId: event.stripeSessionId ?? "", purchasedAt: now, expiresAt }),
          db.insert(schema.stripeWebhookEvents).values({ id: event.eventId, type: event.eventType, processedAt: now }),
        ]);
        ctx.invalidateQueries();
        return { ok: true, duplicate: false, processed: true };
      }
      // Build 0.6 item 22: marketplace credit pack purchase — one-time Stripe
      // payment for contact-unlock credits (5/$9, 15/$19). Credits never expire.
      // Idempotent via the unique stripe_session_id constraint.
      if (event.eventType === "checkout.session.completed" && event.checkoutType === "credit_pack" && event.packSize && event.companyId && event.stripeSessionId) {
        const now = new Date();
        const amountCents = event.packSize === 5 ? 900 : 1900;
        const existingPurchase = (await db.select({ id: schema.marketplaceCreditPurchases.id }).from(schema.marketplaceCreditPurchases).where(eq(schema.marketplaceCreditPurchases.stripeSessionId, event.stripeSessionId)).limit(1))[0];
        if (!existingPurchase) {
          await db.batch([
            db.insert(schema.marketplaceCreditPurchases).values({ companyId: event.companyId, stripeSessionId: event.stripeSessionId, packSize: event.packSize, amountCents, status: "completed", createdAt: now }),
            db.insert(schema.marketplaceCredits).values({ companyId: event.companyId, balance: event.packSize, updatedAt: now })
              .onConflictDoUpdate({ target: schema.marketplaceCredits.companyId, set: { balance: sql`balance + ${event.packSize}`, updatedAt: now } }),
            db.insert(schema.stripeWebhookEvents).values({ id: event.eventId, type: event.eventType, processedAt: now }),
          ]);
        } else {
          await db.insert(schema.stripeWebhookEvents).values({ id: event.eventId, type: event.eventType, processedAt: now });
        }
        ctx.invalidateQueries();
        return { ok: true, duplicate: false, processed: true };
      }
      // Office billing (0097, Item 5): company-level Crewkat Office
      // subscriptions live on THIS subscriptions account too. Attribute
      // the event to a company — by the plan tag ("office" /
      // "office_founding") + company_id metadata our Office checkout
      // sets, else by the company's stored Office subscription /
      // customer ids, else by a line-item price matching one of the
      // env-configured Office price ids — and maintain the company's
      // Office plan state. An Office event NEVER falls through to the
      // per-user Premium flow below (Office checkouts carry no user_id,
      // so they could not match a user anyway; this branch is explicit
      // so that stays true by construction).
      let officeCompany: typeof schema.companies.$inferSelect | undefined;
      if ((event.plan === "office" || event.plan === "office_founding") && event.companyId) {
        officeCompany = (await db.select().from(schema.companies).where(eq(schema.companies.id, event.companyId)).limit(1))[0];
      }
      if (!officeCompany && event.subscriptionId) {
        officeCompany = (await db.select().from(schema.companies).where(eq(schema.companies.officeStripeSubscriptionId, event.subscriptionId)).limit(1))[0];
      }
      if (!officeCompany && event.customerId) {
        officeCompany = (await db.select().from(schema.companies).where(eq(schema.companies.officeStripeCustomerId, event.customerId)).limit(1))[0];
      }
      if (!officeCompany && event.priceId && event.companyId) {
        const ids = officePriceIds();
        if (event.priceId === ids.monthly || event.priceId === ids.annual || event.priceId === ids.founding) {
          officeCompany = (await db.select().from(schema.companies).where(eq(schema.companies.id, event.companyId)).limit(1))[0];
        }
      }
      if (officeCompany) {
        const now = new Date();
        const end = event.currentPeriodEnd ? new Date(event.currentPeriodEnd * 1000) : null;
        const patch: Partial<typeof schema.companies.$inferInsert> = { updatedAt: now };
        if (event.customerId) patch.officeStripeCustomerId = event.customerId;
        if (event.subscriptionId) patch.officeStripeSubscriptionId = event.subscriptionId;
        if (end) patch.officeCurrentPeriodEnd = end;
        if (event.eventType === "checkout.session.completed") {
          const founding = event.plan === "office_founding";
          patch.officePlanState = founding ? "founding" : "active";
          // The founding grant lands when the founding checkout
          // completes (the price was already chosen at checkout
          // creation under the <100 counter rule in officeBilling.ts).
          if (founding && !officeCompany.officeFoundingGrantedAt) patch.officeFoundingGrantedAt = now;
        } else if (event.eventType === "customer.subscription.deleted") {
          patch.officePlanState = "canceled";
        } else if (event.eventType === "customer.subscription.updated") {
          const status = event.subscriptionStatus ?? "";
          if (status === "active" || status === "trialing") {
            // Safety net: a founding-tagged subscription grants the
            // founding flag on activation even if its
            // checkout-completed event was somehow missed.
            if (event.plan === "office_founding" && !officeCompany.officeFoundingGrantedAt) patch.officeFoundingGrantedAt = now;
            patch.officePlanState = officeCompany.officeFoundingGrantedAt || patch.officeFoundingGrantedAt ? "founding" : "active";
          } else if (status === "past_due") {
            patch.officePlanState = "past_due";
          } else if (status === "canceled" || status === "unpaid" || status === "incomplete_expired") {
            patch.officePlanState = "canceled";
          }
        }
        await db.update(schema.companies).set(patch).where(eq(schema.companies.id, officeCompany.id));
        await db.insert(schema.stripeWebhookEvents).values({ id: event.eventId, type: event.eventType, processedAt: now });
        ctx.invalidateQueries();
        return { ok: true, duplicate: false, processed: true };
      }
      // NOTE (two-account correction, 2026-11-01): invoice payments on
      // connected accounts do NOT arrive here — Connect events land on
      // /stripe-connect-webhook → handleConnectWebhook, verified with
      // the Connect account's own secret. This handler is the
      // subscription account only.
      let user = event.userId ? (await db.select().from(schema.authUsers).where(eq(schema.authUsers.id, event.userId)).limit(1))[0] : undefined;
      if (!user && event.subscriptionId) user = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.stripeSubscriptionId, event.subscriptionId)).limit(1))[0];
      if (!user && event.customerId) user = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.stripeCustomerId, event.customerId)).limit(1))[0];
      if (!user) throw new Error("Stripe event did not match a Crewkat account.");
      // Founding member: one-time $149 payment grants permanent Premium.
      // Idempotent: already-founding users succeed without re-counting.
      // Cap-safe: the UPDATE only applies when fewer than 100 founding members
      // exist, in a single atomic statement — simultaneous completions cannot
      // overshoot the cap.
      if (event.eventType === "checkout.session.completed" && event.plan === "founding_member") {
        const now = new Date();
        if (user.subscriptionStatus === "founding_member" && user.tier === "premium") {
          await db.insert(schema.stripeWebhookEvents).values({ id: event.eventId, type: event.eventType, processedAt: now });
          ctx.invalidateQueries();
          return { ok: true, duplicate: false, processed: true };
        }
        const granted = await db.update(schema.authUsers).set({ tier: "premium", subscriptionStatus: "founding_member", stripeCustomerId: event.customerId ?? user.stripeCustomerId, updatedAt: now }).where(and(eq(schema.authUsers.id, user.id), sql`(SELECT COUNT(*) FROM ${schema.authUsers} WHERE ${schema.authUsers.subscriptionStatus} = 'founding_member') < 100`));
        const affected = Number((granted as unknown as { rowsAffected?: number }).rowsAffected ?? 0);
        if (affected === 0) {
          const count = (await db.select({ id: schema.authUsers.id }).from(schema.authUsers).where(eq(schema.authUsers.subscriptionStatus, "founding_member"))).length;
          throw new Error(count >= 100 ? "Founding member cap reached — payment received after all 100 spots were taken." : "Founding member grant failed; user not found.");
        }
        await db.insert(schema.stripeWebhookEvents).values({ id: event.eventId, type: event.eventType, processedAt: now });
        // Mission Control: log the founding claim for analytics.
        await db.insert(schema.subscriptionEvents).values({ userId: user.id, eventType: "founding_claimed", plan: "lifetime", createdAt: now });
        ctx.invalidateQueries();
        return { ok: true, duplicate: false, processed: true };
      }
      const end = event.currentPeriodEnd ? new Date(event.currentPeriodEnd * 1000) : null;
      const now = new Date();
      if (event.eventType === "customer.subscription.deleted") {
        await db.update(schema.authUsers).set({ tier: "free", subscriptionStatus: event.subscriptionStatus ?? "canceled", cancelAtPeriodEnd: false, subscriptionCurrentPeriodEnd: end, stripeCustomerId: event.customerId ?? user.stripeCustomerId, stripeSubscriptionId: event.subscriptionId ?? user.stripeSubscriptionId, updatedAt: new Date() }).where(eq(schema.authUsers.id, user.id));
        // Mission Control: log the cancellation. The exit survey prompt is
        // shown to the user on next app open (see pendingCancellationFeedback).
        const plan = user.subscriptionStatus === "founding_member" ? "lifetime" : "monthly";
        await db.insert(schema.subscriptionEvents).values({ userId: user.id, eventType: "cancelled", plan, createdAt: now });
      } else {
        const active = event.eventType === "checkout.session.completed" || ["active", "trialing", "past_due"].includes(event.subscriptionStatus ?? "");
        await db.update(schema.authUsers).set({ tier: active ? "premium" : "free", subscriptionStatus: event.subscriptionStatus ?? (active ? "active" : user.subscriptionStatus), cancelAtPeriodEnd: event.cancelAtPeriodEnd, subscriptionCurrentPeriodEnd: end ?? user.subscriptionCurrentPeriodEnd, stripeCustomerId: event.customerId ?? user.stripeCustomerId, stripeSubscriptionId: event.subscriptionId ?? user.stripeSubscriptionId, updatedAt: new Date() }).where(eq(schema.authUsers.id, user.id));
        // Mission Control: log new subscriptions from checkout completion.
        if (event.eventType === "checkout.session.completed" && active) {
          const plan = event.plan === "annual" ? "annual" : "monthly";
          await db.insert(schema.subscriptionEvents).values({ userId: user.id, eventType: "subscribed", plan, createdAt: now });
        }
      }
      await db.insert(schema.stripeWebhookEvents).values({ id: event.eventId, type: event.eventType, processedAt: new Date() });
      ctx.invalidateQueries();
      return { ok: true, duplicate: false, processed: true };
    },
  }),
  // Wave 2 (Item 6) + two-account correction (2026-11-01): Connect
  // events (invoice payments on contractors' connected accounts) land
  // on POST /stripe-connect-webhook and verify ONLY against
  // STRIPE_CONNECT_WEBHOOK_SECRET — a different Stripe account from
  // the subscription account above, with its own key + secret. Events
  // are keyed by checkout metadata + the attempt row, NOT by a Crewkat
  // user — the payer is the contractor's client. Card payments
  // complete synchronously; ACH sessions complete with payment_status
  // "unpaid" and settle (or fail) via the async events.
  handleConnectWebhook: defineAction({
    request: z.object({ payload: z.string().min(1).max(1_000_000), signature: z.string().min(1).max(2000) }),
    response: z.object({ ok: z.literal(true), duplicate: z.boolean(), processed: z.boolean() }),
    privileged: [privileged.verifyConnectWebhook],
    async handler(ctx, args): Promise<{ ok: true; duplicate: boolean; processed: boolean }> {
      const event = await ctx.executePrivileged(privileged.verifyConnectWebhook, args);
      const db = ctx.db<typeof schema>();
      if ((await db.select({ id: schema.stripeWebhookEvents.id }).from(schema.stripeWebhookEvents).where(eq(schema.stripeWebhookEvents.id, event.eventId)).limit(1))[0]) return { ok: true, duplicate: true, processed: false };
      const now = new Date();
      if (event.eventType === "ignored" || event.checkoutType !== "invoice_payment" || !event.companyId) {
        await db.insert(schema.stripeWebhookEvents).values({ id: event.eventId, type: event.eventType, processedAt: now });
        return { ok: true, duplicate: false, processed: false };
      }
      let attempt = event.stripeSessionId ? (await db.select().from(schema.invoicePaymentAttempts).where(eq(schema.invoicePaymentAttempts.stripeSessionId, event.stripeSessionId)).limit(1))[0] : undefined;
      if (!attempt && event.paymentIntentId) attempt = (await db.select().from(schema.invoicePaymentAttempts).where(eq(schema.invoicePaymentAttempts.stripePaymentIntentId, event.paymentIntentId)).limit(1))[0];
      if (!attempt && event.invoiceId) attempt = (await db.select().from(schema.invoicePaymentAttempts).where(and(eq(schema.invoicePaymentAttempts.invoiceId, event.invoiceId), eq(schema.invoicePaymentAttempts.status, "pending"))).orderBy(desc(schema.invoicePaymentAttempts.createdAt)).limit(1))[0];
      if (attempt) {
        const paidEvent = (event.eventType === "checkout.session.completed" && event.paymentStatus !== "unpaid") || event.eventType === "checkout.session.async_payment_succeeded";
        if (paidEvent) {
          await recordOnlineInvoicePayment(db, attempt, event);
        } else if (event.eventType === "checkout.session.expired") {
          await db.update(schema.invoicePaymentAttempts).set({ status: "expired", updatedAt: now }).where(eq(schema.invoicePaymentAttempts.id, attempt.id));
        } else if (event.eventType === "payment_intent.payment_failed" || event.eventType === "checkout.session.async_payment_failed") {
          await db.update(schema.invoicePaymentAttempts).set({ status: "failed", stripePaymentIntentId: event.paymentIntentId ?? attempt.stripePaymentIntentId, updatedAt: now }).where(eq(schema.invoicePaymentAttempts.id, attempt.id));
        } else if (event.eventType === "checkout.session.completed" && event.paymentStatus === "unpaid") {
          await db.update(schema.invoicePaymentAttempts).set({ method: "us_bank_account", stripePaymentIntentId: event.paymentIntentId, updatedAt: now }).where(eq(schema.invoicePaymentAttempts.id, attempt.id));
        }
      }
      await db.insert(schema.stripeWebhookEvents).values({ id: event.eventId, type: event.eventType, processedAt: now });
      ctx.invalidateQueries();
      return { ok: true, duplicate: false, processed: !!attempt };
    },
  }),
  requestPasswordReset: defineAction({
    request: z.object({ email: z.string().trim().email().max(200) }),
    response: z.object({ ok: z.literal(true), resetCode: z.string().length(6).nullable(), emailDelivery: authCodeDeliverySchema }),
    privileged: [privileged.sendAuthEmail],
    async handler(ctx, args): Promise<{ ok: true; resetCode: string | null; emailDelivery: "sent" | "fallback" | "failed" }> {
      const email = normalizedEmail(args.email);
      const user = (await ctx.db<typeof schema>().select().from(schema.authUsers).where(eq(schema.authUsers.email, email)).limit(1))[0];
      if (!user) return { ok: true, resetCode: null, emailDelivery: "sent" };
      const code = await issueAuthCode(ctx, user.id, "reset_password");
      const delivery = await deliverAuthCode(ctx, email, code, "reset_password");
      return { ok: true, resetCode: delivery.displayCode, emailDelivery: delivery.emailDelivery };
    },
  }),
  resetPassword: defineAction({
    request: z.object({ email: z.string().trim().email().max(200), code: z.string().regex(/^\d{6}$/), password: z.string().min(10).max(200) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>(); const user = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.email, normalizedEmail(args.email))).limit(1))[0];
      if (!user) throw new Error("That reset code is invalid or expired.");
      const tokens = await db.select().from(schema.authTokens).where(and(eq(schema.authTokens.userId, user.id), eq(schema.authTokens.purpose, "reset_password"), isNull(schema.authTokens.consumedAt))).orderBy(desc(schema.authTokens.createdAt));
      const token = tokens[0];
      if (!token || token.expiresAt.getTime() <= Date.now() || token.tokenHash !== await sha256(args.code)) throw new Error("That reset code is invalid or expired.");
      const now = new Date(); const salt = randomHex(16);
      await db.batch([db.update(schema.authTokens).set({ consumedAt: now }).where(eq(schema.authTokens.id, token.id)), db.update(schema.authUsers).set({ passwordHash: await derivePassword(args.password, salt, AUTH_PASSWORD_ITERATIONS), passwordSalt: salt, passwordIterations: AUTH_PASSWORD_ITERATIONS, updatedAt: now }).where(eq(schema.authUsers.id, user.id)), db.update(schema.authSessions).set({ revokedAt: now }).where(and(eq(schema.authSessions.userId, user.id), isNull(schema.authSessions.revokedAt)))]);
      return { ok: true };
    },
  }),
  listClients: defineAction({ request: z.object({ search: z.string().max(120).default("") }), response: z.object({ clients: z.array(clientSchema) }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const rows = await db.select().from(schema.clients).orderBy(sql`"clients"."name" COLLATE NOCASE ASC`); const jobs = await db.select({ clientId: schema.jobs.clientId }).from(schema.jobs); const quotes = await db.select({ clientId: schema.quotes.clientId }).from(schema.quotes); const invoices = await db.select().from(schema.invoices); const payments = await db.select().from(schema.payments); const fee = await lateFeeConfig(db); return { clients: rows.filter((c) => searchMatches([c.name, c.phone, c.email, c.address, ...clientAddressesOf(c).flatMap((entry) => [entry.label, entry.address]), parseClientTags(c.tags).join(" ")], args.search)).map((c) => { const clientInvoices = invoices.filter((invoice) => invoice.clientId === c.id); const invoiceIds = new Set(clientInvoices.map((invoice) => invoice.id)); const totals = clientMoneyTotals(clientInvoices, payments.filter((p) => invoiceIds.has(p.invoiceId)), fee); return { id: c.id, name: c.name, phone: c.phone, email: c.email, address: c.address, addresses: clientAddressesOf(c), notes: c.notes, tags: parseClientTags(c.tags), referredByClientId: c.referredByClientId, referredByName: rows.find((r) => r.id === c.referredByClientId)?.name ?? null, referralCount: rows.filter((r) => r.referredByClientId === c.id).length, jobCount: jobs.filter((j) => j.clientId === c.id).length, quoteCount: quotes.filter((q) => q.clientId === c.id).length, totalInvoiced: totals.totalInvoiced, totalPaid: totals.totalPaid, balanceDue: totals.balanceDue, invoiceCount: clientInvoices.length, paymentPercent: totals.totalInvoiced > 0 ? Math.min(100, Math.round(totals.totalPaid / totals.totalInvoiced * 100)) : 0, lastInvoiceAt: totals.lastInvoiceAt, lastPaymentAt: totals.lastPaymentAt, createdAt: c.createdAt.toISOString(), updatedAt: c.updatedAt.toISOString() }; }) }; }}),
  getClient: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ client: clientSchema.nullable(), jobs: z.array(jobSchema), quotes: z.array(quoteSchema) }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const rows = await db.select().from(schema.clients); const c = rows.find((row) => row.id === args.id); if (!c) return { client: null, jobs: [], quotes: [] }; const jobs = await db.select().from(schema.jobs).where(eq(schema.jobs.clientId, c.id)).orderBy(desc(schema.jobs.jobDate)); const photos = await db.select().from(schema.photos); const quotes = await db.select().from(schema.quotes).where(eq(schema.quotes.clientId, c.id)).orderBy(desc(schema.quotes.createdAt)); const invoices = await db.select().from(schema.invoices).where(eq(schema.invoices.clientId, c.id)); const invoiceIds = new Set(invoices.map((invoice) => invoice.id)); const payments = await db.select().from(schema.payments); const totals = clientMoneyTotals(invoices, payments.filter((p) => invoiceIds.has(p.invoiceId)), await lateFeeConfig(db)); return { client: { id: c.id, name: c.name, phone: c.phone, email: c.email, address: c.address, addresses: clientAddressesOf(c), notes: c.notes, tags: parseClientTags(c.tags), referredByClientId: c.referredByClientId, referredByName: rows.find((r) => r.id === c.referredByClientId)?.name ?? null, referralCount: rows.filter((r) => r.referredByClientId === c.id).length, jobCount: jobs.length, quoteCount: quotes.length, totalInvoiced: totals.totalInvoiced, totalPaid: totals.totalPaid, balanceDue: totals.balanceDue, invoiceCount: invoices.length, paymentPercent: totals.totalInvoiced > 0 ? Math.min(100, Math.round(totals.totalPaid / totals.totalInvoiced * 100)) : 0, lastInvoiceAt: totals.lastInvoiceAt, lastPaymentAt: totals.lastPaymentAt, createdAt: c.createdAt.toISOString(), updatedAt: c.updatedAt.toISOString() }, jobs: jobs.map((j) => { const jobPhotos = photos.filter((p) => p.jobId === j.id); return jobShape(j, jobPhotos.length, jobPhotos.map((p) => p.stage)); }), quotes: quotes.map(quoteShape) }; }}),
  saveClient: defineAction({ request: clientInputSchema.extend({ id: z.number().int().positive().nullable() }), response: z.object({ id: z.number() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const now = new Date(); const name = normalizeClientName(args.name); const tags = JSON.stringify(normalizeClientTags(args.tags)); /* 0081: the saved-address list is the profile's source of truth; the legacy `address` column mirrors the primary entry so existing readers keep working. A save with no list entries but a typed single address seeds the list with it as primary. */ let addresses = normalizeClientAddresses(args.addresses); if (addresses.length === 0 && args.address.trim()) addresses = [{ label: "", address: args.address.trim(), primary: true }]; const primaryAddress = addresses.find((entry) => entry.primary)?.address ?? args.address; const addressesJson = JSON.stringify(addresses); if (args.id) { await db.update(schema.clients).set({ name, phone: args.phone, email: args.email, address: primaryAddress, addressesJson, notes: args.notes, tags, referredByClientId: args.referredByClientId, updatedAt: now }).where(eq(schema.clients.id, args.id)); ctx.invalidateQueries(); return { id: args.id }; } const rows = await db.insert(schema.clients).values({ name, phone: args.phone, email: args.email, address: primaryAddress, addressesJson, notes: args.notes, tags, referredByClientId: args.referredByClientId, createdAt: now, updatedAt: now }).returning({ id: schema.clients.id }); const made = rows[0]; if (!made) throw new Error("Could not save client."); ctx.invalidateQueries(); return { id: made.id }; }}),
  // 0081: append ONE saved address to a client's profile. This is the
  // explicit, user-initiated write behind the document sheet's "Save to
  // {client}'s addresses" opt-in (and any future profile shortcut):
  // append-only — it never edits, replaces, or reorders existing entries,
  // never changes the primary (unless the profile had no addresses at
  // all, in which case the new entry becomes primary and mirrors into
  // `address`), and exact duplicate addresses are a no-op. Document saves
  // themselves stay doc-only; this action is called separately, on the
  // user's say-so — never from saveQuote / saveInvoice.
  appendClientAddress: defineAction({ request: z.object({ clientId: z.number().int().positive(), address: z.string().trim().min(1).max(240), label: z.string().trim().max(60).default("") }), response: z.object({ ok: z.literal(true), addresses: z.array(clientAddressSchema) }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const rows = await db.select().from(schema.clients).where(eq(schema.clients.id, args.clientId)).limit(1); const client = rows[0]; if (!client) throw new Error("Client not found."); const current = clientAddressesOf(client); const key = clientAddressKey(args.address); const next = current.some((entry) => clientAddressKey(entry.address) === key) ? current : normalizeClientAddresses([...current, { label: args.label, address: args.address, primary: current.length === 0 }]); const primaryAddress = next.find((entry) => entry.primary)?.address ?? client.address; await db.update(schema.clients).set({ addressesJson: JSON.stringify(next), address: primaryAddress, updatedAt: new Date() }).where(eq(schema.clients.id, client.id)); ctx.invalidateQueries(); return { ok: true as const, addresses: next }; }}),
  // Rename with cascade (Danny 2026-11-01): renaming a client in the
  // Office Clients panel updates the client record AND the denormalized
  // clientName snapshot on every record LINKED to that client by
  // clientId — jobs, quotes, invoices, appointments, maintenance plans.
  // The clientId link is the ONLY key: rows whose clientId is null or
  // belongs to another client are never touched, even when the visible
  // name matches (unprovable linkage stays frozen). This is a deliberate
  // action, not a saveClient side effect — saveClient keeps its plain
  // profile-write semantics. Deliberately NOT cascaded: signature
  // attestations (documents.clientSignerName, punch signoffs'
  // customerName) are legal records of who actually signed, and
  // contracts/change orders carry no name column of their own — their
  // PDFs read the parent job's clientName, which this cascade covers.
  // All writes run in one db.batch so the rename lands everywhere or
  // nowhere. Counts report the rows whose stored name actually changed.
  renameClient: defineAction({ request: z.object({ clientId: z.number().int().positive(), name: z.string().trim().min(1).max(160) }), response: z.object({ ok: z.literal(true), name: z.string(), jobs: z.number(), quotes: z.number(), invoices: z.number(), appointments: z.number(), maintenancePlans: z.number() }), async handler(ctx, args): Promise<{ ok: true; name: string; jobs: number; quotes: number; invoices: number; appointments: number; maintenancePlans: number }> { const db = ctx.db<typeof schema>(); const client = (await db.select().from(schema.clients).where(eq(schema.clients.id, args.clientId)).limit(1))[0]; if (!client) throw new Error("Client not found."); const name = args.name; const now = new Date(); const linked = (table: typeof schema.jobs | typeof schema.quotes | typeof schema.invoices | typeof schema.appointments | typeof schema.maintenancePlans) => and(eq(table.clientId, client.id), ne(table.clientName, name)); const countLinked = async (table: typeof schema.jobs | typeof schema.quotes | typeof schema.invoices | typeof schema.appointments | typeof schema.maintenancePlans) => (await db.select({ id: table.id }).from(table).where(linked(table))).length; const [jobs, quotes, invoices, appointments, maintenancePlans] = await Promise.all([countLinked(schema.jobs), countLinked(schema.quotes), countLinked(schema.invoices), countLinked(schema.appointments), countLinked(schema.maintenancePlans)]); await db.batch([ db.update(schema.clients).set({ name, updatedAt: now }).where(eq(schema.clients.id, client.id)), db.update(schema.jobs).set({ clientName: name, updatedAt: now }).where(linked(schema.jobs)), db.update(schema.quotes).set({ clientName: name, updatedAt: now }).where(linked(schema.quotes)), db.update(schema.invoices).set({ clientName: name, updatedAt: now }).where(linked(schema.invoices)), db.update(schema.appointments).set({ clientName: name, updatedAt: now }).where(linked(schema.appointments)), db.update(schema.maintenancePlans).set({ clientName: name, updatedAt: now }).where(linked(schema.maintenancePlans)) ]); ctx.invalidateQueries(); return { ok: true as const, name, jobs, quotes, invoices, appointments, maintenancePlans }; } }),
  deleteClient: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { await ctx.db<typeof schema>().delete(schema.clients).where(eq(schema.clients.id, args.id)); ctx.invalidateQueries(); return { ok: true }; }}),
  /* Duplicate-client merge (audit Batch 2): re-point every record that
   * references the duplicate at the survivor, fold the duplicate's
   * profile (addresses, blank contact fields, notes, tags) into the
   * survivor, then delete the duplicate row. Document snapshot fields
   * (clientName on jobs/invoices) are historical and stay as issued. */
  mergeClients: defineAction({ request: z.object({ survivorId: z.number().int().positive(), duplicateId: z.number().int().positive() }), response: z.object({ id: z.number(), moved: z.number() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); if (args.survivorId === args.duplicateId) throw new Error("Pick two different clients to merge."); const survivor = (await db.select().from(schema.clients).where(eq(schema.clients.id, args.survivorId)).limit(1))[0]; const duplicate = (await db.select().from(schema.clients).where(eq(schema.clients.id, args.duplicateId)).limit(1))[0]; if (!survivor || !duplicate) throw new Error("Client not found."); let moved = 0; const moveRows = async (table: never, idColumn: never, clientColumn: never) => { const rows = await db.select({ id: idColumn }).from(table as never).where(eq(clientColumn as never, args.duplicateId)); if (rows.length) { await db.update(table as never).set({ clientId: args.survivorId }).where(eq(clientColumn as never, args.duplicateId)); moved += rows.length; } }; await moveRows(schema.jobs as never, schema.jobs.id as never, schema.jobs.clientId as never); await moveRows(schema.quotes as never, schema.quotes.id as never, schema.quotes.clientId as never); await moveRows(schema.invoices as never, schema.invoices.id as never, schema.invoices.clientId as never); await moveRows(schema.clientReviews as never, schema.clientReviews.id as never, schema.clientReviews.clientId as never); await moveRows(schema.appointments as never, schema.appointments.id as never, schema.appointments.clientId as never); await moveRows(schema.leads as never, schema.leads.id as never, schema.leads.clientId as never); await moveRows(schema.internalNotes as never, schema.internalNotes.id as never, schema.internalNotes.clientId as never); await moveRows(schema.followUps as never, schema.followUps.id as never, schema.followUps.clientId as never); await moveRows(schema.warranties as never, schema.warranties.id as never, schema.warranties.clientId as never); await moveRows(schema.maintenancePlans as never, schema.maintenancePlans.id as never, schema.maintenancePlans.clientId as never); await moveRows(schema.campaignRecipients as never, schema.campaignRecipients.id as never, schema.campaignRecipients.clientId as never); await moveRows(schema.emailSuppressions as never, schema.emailSuppressions.id as never, schema.emailSuppressions.clientId as never); const seenAddr = new Set<string>(); const mergedAddresses: ClientAddress[] = []; for (const entry of [...clientAddressesOf(survivor), ...clientAddressesOf(duplicate)]) { const key = entry.address.trim().toLowerCase(); if (!key || seenAddr.has(key)) continue; seenAddr.add(key); mergedAddresses.push(mergedAddresses.length === 0 ? { ...entry, primary: true } : { ...entry, primary: false }); } const notes = [survivor.notes, duplicate.notes].filter((n, i, arr) => !!n && n.trim() !== "" && arr.indexOf(n) === i).join("\n\n"); await db.update(schema.clients).set({ phone: survivor.phone || duplicate.phone, email: survivor.email || duplicate.email, address: survivor.address || duplicate.address, addressesJson: JSON.stringify(normalizeClientAddresses(mergedAddresses)), notes, tags: JSON.stringify(normalizeClientTags([...parseClientTags(survivor.tags), ...parseClientTags(duplicate.tags)])), referredByClientId: survivor.referredByClientId === args.duplicateId ? (duplicate.referredByClientId === args.survivorId ? null : duplicate.referredByClientId) : survivor.referredByClientId, updatedAt: new Date() }).where(eq(schema.clients.id, args.survivorId)); await db.update(schema.clients).set({ referredByClientId: args.survivorId }).where(eq(schema.clients.referredByClientId, args.duplicateId)); await db.delete(schema.clients).where(eq(schema.clients.id, args.duplicateId)); ctx.invalidateQueries(); return { id: args.survivorId, moved }; }}),

  // Swipe-to-delete (Danny 2026-10-24): the confirm dialog fetches this
  // first so it can name exactly what is attached before anything is
  // destroyed — documents/photos/files are deleted with the job;
  // estimates/invoices (and their payments) are independent records
  // that survive, unlinked (see jobAttachmentSummary).
  getJobDeletePreview: defineAction({ request: z.object({ jobId: z.number().int().positive() }), response: z.object({ documents: z.number(), signedDocuments: z.number(), photos: z.number(), files: z.number(), invoices: z.number(), payments: z.number(), estimates: z.number(), portalLink: z.boolean() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const { job } = await requireJobCompany(ctx, db, args.jobId); return jobAttachmentSummary(db, job.id); }}),

  deleteJob: defineAction({ request: z.object({ jobId: z.number().int().positive() }), response: z.object({ ok: z.literal(true), deletedDocuments: z.number(), deletedPhotos: z.number(), deletedFiles: z.number(), unlinkedInvoices: z.number(), unlinkedEstimates: z.number() }), async handler(ctx, args): Promise<{ ok: true; deletedDocuments: number; deletedPhotos: number; deletedFiles: number; unlinkedInvoices: number; unlinkedEstimates: number }> { const db = ctx.db<typeof schema>(); const { job } = await requireJobCompany(ctx, db, args.jobId); const jobId = job.id;
    // Gather counts + every blob key up front: after the transaction the
    // rows are gone, and blob cleanup is best-effort (sibling deletes'
    // pattern) so a storage hiccup never resurrects the job.
    const summary = await jobAttachmentSummary(db, jobId);
    const [docRows, photoRows, fileRows, receiptRows, voiceRows, selectionRows, shareRows, slideshowRows, scannedRows, incidentRows, messageRows, signoffRows] = await Promise.all([
      db.select().from(schema.documents).where(eq(schema.documents.jobId, jobId)),
      db.select({ blobKey: schema.photos.blobKey }).from(schema.photos).where(eq(schema.photos.jobId, jobId)),
      db.select({ blobKey: schema.jobFiles.blobKey }).from(schema.jobFiles).where(eq(schema.jobFiles.jobId, jobId)),
      db.select({ blobKey: schema.receipts.blobKey }).from(schema.receipts).where(eq(schema.receipts.jobId, jobId)),
      db.select({ blobKey: schema.voiceNotes.blobKey }).from(schema.voiceNotes).where(eq(schema.voiceNotes.jobId, jobId)),
      db.select({ photoBlobKey: schema.selections.photoBlobKey }).from(schema.selections).where(eq(schema.selections.jobId, jobId)),
      db.select({ blobKey: schema.shareImages.blobKey }).from(schema.shareImages).where(eq(schema.shareImages.jobId, jobId)),
      db.select({ blobKey: schema.slideshowVideos.blobKey }).from(schema.slideshowVideos).where(eq(schema.slideshowVideos.jobId, jobId)),
      db.select({ blobKey: schema.scannedDocuments.blobKey }).from(schema.scannedDocuments).where(eq(schema.scannedDocuments.jobId, jobId)),
      db.select({ photoBlobKey: schema.incidents.photoBlobKey }).from(schema.incidents).where(eq(schema.incidents.jobId, jobId)),
      db.select({ imageBlobKey: schema.jobMessages.imageBlobKey, voiceBlobKey: schema.jobMessages.voiceBlobKey }).from(schema.jobMessages).where(eq(schema.jobMessages.jobId, jobId)),
      db.select({ customerSignatureBlobKey: schema.punchSignoffs.customerSignatureBlobKey, contractorSignatureBlobKey: schema.punchSignoffs.contractorSignatureBlobKey }).from(schema.punchSignoffs).where(eq(schema.punchSignoffs.jobId, jobId)),
    ]);
    const blobKeys = new Set<string>();
    for (const doc of docRows) for (const key of [doc.originalBlobKey, doc.signatureBlobKey, doc.clientSignatureBlobKey, doc.clientSignedPdfBlobKey]) if (key) blobKeys.add(key);
    for (const row of photoRows) blobKeys.add(row.blobKey);
    for (const row of fileRows) blobKeys.add(row.blobKey);
    for (const row of receiptRows) blobKeys.add(row.blobKey);
    for (const row of voiceRows) blobKeys.add(row.blobKey);
    for (const row of selectionRows) if (row.photoBlobKey) blobKeys.add(row.photoBlobKey);
    for (const row of shareRows) blobKeys.add(row.blobKey);
    for (const row of slideshowRows) blobKeys.add(row.blobKey);
    for (const row of scannedRows) blobKeys.add(row.blobKey);
    for (const row of incidentRows) if (row.photoBlobKey) blobKeys.add(row.photoBlobKey);
    for (const row of messageRows) { if (row.imageBlobKey) blobKeys.add(row.imageBlobKey); if (row.voiceBlobKey) blobKeys.add(row.voiceBlobKey); }
    for (const row of signoffRows) { blobKeys.add(row.customerSignatureBlobKey); blobKeys.add(row.contractorSignatureBlobKey); }
    const docIds = docRows.map((doc) => doc.id);
    // Everything id-dependent is read BEFORE the atomic batch (SpaceDb
    // has no interactive transaction; db.batch runs the whole list in
    // one transaction, so the cascade lands all-or-nothing).
    // document_links.document_id is only unique per kind — scope to this
    // job's document kinds so an invoice/quote link sharing a numeric id
    // is never touched. Same for portal link events (they hang off the
    // job's portal tokens).
    const linkFilter = docIds.length ? and(inArray(schema.documentLinks.documentId, docIds), inArray(schema.documentLinks.documentKind, ["contract", "change_order"])) : undefined;
    const linkRows = linkFilter ? await db.select({ id: schema.documentLinks.id }).from(schema.documentLinks).where(linkFilter) : [];
    const tokenIdRows = await db.select({ id: schema.portalTokens.id }).from(schema.portalTokens).where(eq(schema.portalTokens.jobId, jobId));
    // Work summaries (0094) are job-owned too: their document_links rows
    // (kind "work_summary") + link events die with the job, like the
    // contract/change-order links above.
    // Job loads (0095) are job-owned too: their photo blobs die with the
    // job, and their linked "hauling" expense rows — created solely for
    // the load, in lockstep — are deleted rather than unlinked like a
    // general business expense (an unlinked load expense would be a
    // ghost cost with no load behind it).
    const loadRows = await db.select({ id: schema.jobLoads.id, expenseId: schema.jobLoads.expenseId, photoBlobKey: schema.jobLoads.photoBlobKey }).from(schema.jobLoads).where(eq(schema.jobLoads.jobId, jobId));
    for (const row of loadRows) if (row.photoBlobKey) blobKeys.add(row.photoBlobKey);
    const loadExpenseIds = loadRows.map((row) => row.expenseId).filter((id): id is number => id != null);
    // Safety sessions (0096) linked to this job are job-owned too: their
    // attendee rows + presenter signature blobs die with the job.
    const safetySessionRows = await db.select({ id: schema.safetySessions.id, signatureBlobKey: schema.safetySessions.signatureBlobKey }).from(schema.safetySessions).where(eq(schema.safetySessions.jobId, jobId));
    for (const row of safetySessionRows) if (row.signatureBlobKey) blobKeys.add(row.signatureBlobKey);
    const summaryIdRows = await db.select({ id: schema.workSummaries.id }).from(schema.workSummaries).where(eq(schema.workSummaries.jobId, jobId));
    const summaryLinkRows = summaryIdRows.length ? await db.select({ id: schema.documentLinks.id }).from(schema.documentLinks).where(and(eq(schema.documentLinks.documentKind, "work_summary"), inArray(schema.documentLinks.documentId, summaryIdRows.map((row) => row.id)))) : [];
    const notificationLinks = [`job:${jobId}:messages`, ...docIds.flatMap((id) => [`doc-signed:${id}`, `doc-opened:${id}`])];
    const cascade: unknown[] = [
      ...(linkRows.length ? [db.delete(schema.documentLinkEvents).where(inArray(schema.documentLinkEvents.linkId, linkRows.map((link) => link.id)))] : []),
      ...(linkFilter ? [db.delete(schema.documentLinks).where(linkFilter)] : []),
      ...(tokenIdRows.length ? [db.delete(schema.portalLinkEvents).where(inArray(schema.portalLinkEvents.linkId, tokenIdRows.map((row) => row.id)))] : []),
      ...(summaryLinkRows.length ? [db.delete(schema.documentLinkEvents).where(inArray(schema.documentLinkEvents.linkId, summaryLinkRows.map((link) => link.id))), db.delete(schema.documentLinks).where(inArray(schema.documentLinks.id, summaryLinkRows.map((link) => link.id)))] : []),
      ...(loadExpenseIds.length ? [db.delete(schema.businessExpenses).where(inArray(schema.businessExpenses.id, loadExpenseIds))] : []),
      // Notifications that deep-link into this job or its documents.
      db.delete(schema.userNotifications).where(inArray(schema.userNotifications.link, notificationLinks)),
      // Independent records keep their rows; only the job link goes.
      db.update(schema.quotes).set({ jobId: null, updatedAt: new Date() }).where(eq(schema.quotes.jobId, jobId)),
      db.update(schema.invoices).set({ jobId: null, updatedAt: new Date() }).where(eq(schema.invoices.jobId, jobId)),
      db.update(schema.appointments).set({ jobId: null, updatedAt: new Date() }).where(eq(schema.appointments.jobId, jobId)),
      db.update(schema.mileageTrips).set({ jobId: null }).where(eq(schema.mileageTrips.jobId, jobId)),
      db.update(schema.businessExpenses).set({ jobId: null }).where(eq(schema.businessExpenses.jobId, jobId)),
      db.update(schema.supplierQuotes).set({ jobId: null }).where(eq(schema.supplierQuotes.jobId, jobId)),
      db.update(schema.purchaseOrders).set({ jobId: null }).where(eq(schema.purchaseOrders.jobId, jobId)),
      db.update(schema.maintenancePlans).set({ lastJobId: null, updatedAt: new Date() }).where(eq(schema.maintenancePlans.lastJobId, jobId)),
      // Job-owned rows (schema onDelete cascade set), children first.
      db.delete(schema.photoPairs).where(eq(schema.photoPairs.jobId, jobId)),
      db.delete(schema.photos).where(eq(schema.photos.jobId, jobId)),
      db.delete(schema.documents).where(eq(schema.documents.jobId, jobId)),
      db.delete(schema.jobFiles).where(eq(schema.jobFiles.jobId, jobId)),
      db.delete(schema.portalTokens).where(eq(schema.portalTokens.jobId, jobId)),
      db.delete(schema.jobMessages).where(eq(schema.jobMessages.jobId, jobId)),
      db.delete(schema.punchItems).where(eq(schema.punchItems.jobId, jobId)),
      db.delete(schema.punchSignoffs).where(eq(schema.punchSignoffs.jobId, jobId)),
      db.delete(schema.progressUpdates).where(eq(schema.progressUpdates.jobId, jobId)),
      db.delete(schema.timeEntries).where(eq(schema.timeEntries.jobId, jobId)),
      db.delete(schema.receipts).where(eq(schema.receipts.jobId, jobId)),
      db.delete(schema.crewTasks).where(eq(schema.crewTasks.jobId, jobId)),
      db.delete(schema.voiceNotes).where(eq(schema.voiceNotes.jobId, jobId)),
      db.delete(schema.completionCertificates).where(eq(schema.completionCertificates.jobId, jobId)),
      db.delete(schema.selections).where(eq(schema.selections.jobId, jobId)),
      db.delete(schema.dailyLogs).where(eq(schema.dailyLogs.jobId, jobId)),
      db.delete(schema.internalNotes).where(eq(schema.internalNotes.jobId, jobId)),
      db.delete(schema.paymentMilestones).where(eq(schema.paymentMilestones.jobId, jobId)),
      db.delete(schema.subcontractors).where(eq(schema.subcontractors.jobId, jobId)),
      db.delete(schema.shareImages).where(eq(schema.shareImages.jobId, jobId)),
      db.delete(schema.warranties).where(eq(schema.warranties.jobId, jobId)),
      db.delete(schema.slideshowVideos).where(eq(schema.slideshowVideos.jobId, jobId)),
      db.delete(schema.scannedDocuments).where(eq(schema.scannedDocuments.jobId, jobId)),
      db.delete(schema.safetyTalks).where(eq(schema.safetyTalks.jobId, jobId)),
      db.delete(schema.incidents).where(eq(schema.incidents.jobId, jobId)),
      db.delete(schema.completionOverrides).where(eq(schema.completionOverrides.jobId, jobId)),
      db.delete(schema.workSummaries).where(eq(schema.workSummaries.jobId, jobId)),
      db.delete(schema.jobLoads).where(eq(schema.jobLoads.jobId, jobId)),
      ...(safetySessionRows.length ? [db.delete(schema.safetySessionAttendees).where(inArray(schema.safetySessionAttendees.sessionId, safetySessionRows.map((row) => row.id)))] : []),
      db.delete(schema.safetySessions).where(eq(schema.safetySessions.jobId, jobId)),
      db.delete(schema.jobs).where(eq(schema.jobs.id, jobId)),
    ];
    await db.batch(cascade as [never, ...never[]]);
    for (const key of blobKeys) { try { await ctx.blobs.delete(key); } catch { /* best-effort blob cleanup, like deleteDocument */ } }
    ctx.invalidateQueries();
    return { ok: true as const, deletedDocuments: summary.documents, deletedPhotos: summary.photos, deletedFiles: summary.files, unlinkedInvoices: summary.invoices, unlinkedEstimates: summary.estimates };
  }}),

  listJobs: defineAction({ request: z.object({ search: z.string().max(120).default("") }), response: z.object({ jobs: z.array(jobSchema) }), async handler(ctx, args) {
    const db = ctx.db<typeof schema>(); const term = args.search.trim();
    const allRows = await db.select().from(schema.jobs).orderBy(desc(schema.jobs.jobDate), desc(schema.jobs.id)); const rows = allRows.filter((row) => searchMatches([row.clientName, row.clientPhone, row.clientEmail, row.jobAddress, row.jobType], term));
    const counts = await db.select({ jobId: schema.photos.jobId, id: schema.photos.id, stage: schema.photos.stage }).from(schema.photos); const map = new Map<number, number>(); const stages = new Map<number,string[]>(); for (const item of counts) { map.set(item.jobId, (map.get(item.jobId) ?? 0) + 1); stages.set(item.jobId,[...(stages.get(item.jobId)??[]),item.stage]); }
    return { jobs: rows.map((row) => jobShape(row, map.get(row.id) ?? 0, stages.get(row.id) ?? [])) };
  }}),

  getJob: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ job: jobSchema.nullable(), photos: z.array(photoSchema), documents: z.array(documentSchema), punchItems: z.array(punchItemSchema), punchSignoff: punchSignoffSchema.nullable(), progressUpdates: z.array(progressSchema), timeEntries: z.array(timeEntrySchema), receipts: z.array(receiptSchema), crewTasks: z.array(crewTaskSchema), voiceNotes: z.array(voiceNoteSchema), certificate: certificateSchema.nullable(), jobFiles: z.array(jobFileSchema), contractSummary: z.object({ baseAmount: z.string(), contractSum: z.string(), signedChangeOrdersTotal: z.string(), revisedTotal: z.string(), pendingChangeOrdersTotal: z.string() }).nullable().default(null), reviewRequestedAt: z.string().nullable() }), async handler(ctx, args) {
    const db = ctx.db<typeof schema>(); const rows = await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.id)).limit(1); const row = rows[0];
    if (!row) return { job: null, photos: [], documents: [], punchItems: [], punchSignoff: null, progressUpdates: [], timeEntries: [], receipts: [], crewTasks: [], voiceNotes: [], certificate: null, jobFiles: [], contractSummary: null, reviewRequestedAt: null };
    const [photoRows, documentRows, punchRows, signoffRows, progressRows, timeRows, receiptRows, crewRows, voiceRows, certificateRows, jobFileRows] = await Promise.all([
      db.select().from(schema.photos).where(eq(schema.photos.jobId, args.id)).orderBy(schema.photos.createdAt, schema.photos.id),
      db.select().from(schema.documents).where(eq(schema.documents.jobId, args.id)).orderBy(desc(schema.documents.signedAt)),
      db.select().from(schema.punchItems).where(eq(schema.punchItems.jobId, args.id)).orderBy(schema.punchItems.id),
      db.select().from(schema.punchSignoffs).where(eq(schema.punchSignoffs.jobId, args.id)).orderBy(desc(schema.punchSignoffs.signedAt)).limit(1),
      db.select().from(schema.progressUpdates).where(eq(schema.progressUpdates.jobId, args.id)).orderBy(desc(schema.progressUpdates.createdAt)),
      db.select().from(schema.timeEntries).where(eq(schema.timeEntries.jobId, args.id)).orderBy(desc(schema.timeEntries.startedAt)),
      db.select().from(schema.receipts).where(eq(schema.receipts.jobId, args.id)).orderBy(desc(schema.receipts.createdAt)),
      db.select().from(schema.crewTasks).where(eq(schema.crewTasks.jobId, args.id)).orderBy(schema.crewTasks.id),
      db.select().from(schema.voiceNotes).where(eq(schema.voiceNotes.jobId, args.id)).orderBy(desc(schema.voiceNotes.createdAt)),
      db.select().from(schema.completionCertificates).where(eq(schema.completionCertificates.jobId, args.id)).orderBy(desc(schema.completionCertificates.createdAt)).limit(1),
      db.select().from(schema.jobFiles).where(eq(schema.jobFiles.jobId, args.id)).orderBy(desc(schema.jobFiles.createdAt), desc(schema.jobFiles.id)),
    ]);
    const hydratedPhotos = await Promise.all(photoRows.map(async (p) => ({ id: p.id, jobId: p.jobId, stage: p.stage, caption: p.caption, filename: p.filename, contentType: p.contentType, url: await ctx.blobs.getUrl(p.blobKey), galleryPick: p.galleryPick, excludeFromSocial: p.excludeFromSocial, annotatedFromId: p.annotatedFromId, capturedAt: (p.capturedAt ?? p.createdAt).toISOString(), createdAt: p.createdAt.toISOString() })));
    const docLinkViews = await getDocumentLinkViews(ctx, documentRows);
    const coInfo = await coInfoByDocId(ctx.db<typeof schema>(), documentRows);
    const hydratedDocs = await Promise.all(documentRows.map(async (d) => ({ id: d.id, jobId: d.jobId, kind: d.kind, status: d.status ?? "signed", title: d.title, bodyText: d.bodyText, originalFilename: d.originalFilename, originalUrl: d.originalBlobKey ? await ctx.blobs.getUrl(d.originalBlobKey) : null, description: d.description, amount: d.amount, signerName: d.signerName, signatureUrl: d.signatureBlobKey ? await ctx.blobs.getUrl(d.signatureBlobKey) : "", signedAt: d.signedAt.toISOString(), clientSignerName: d.clientSignerName, clientSignedAt: d.clientSignedAt?.toISOString() ?? null, clientSignatureHash: d.clientSignatureHash, signedPdfUrl: d.clientSignedPdfBlobKey ? await ctx.blobs.getUrl(d.clientSignedPdfBlobKey) : null, ...coSchemaFields(coInfo.get(d.id), d.title), signatureFields: parseSignatureFields(d.signatureFieldsJson), fillFields: parseFillFields(d.fillFieldsJson), fillValues: parseFillValues(d.fillValuesJson), linkView: docLinkViews.get(`${d.kind}:${d.id}`) ?? null })));
    const signoff = signoffRows[0];
    const receiptData = await Promise.all(receiptRows.map(async (p) => ({ id: p.id, jobId: p.jobId, vendor: p.vendor, amount: p.amount, purchaseDate: p.purchaseDate, note: p.note, filename: p.filename, url: await ctx.blobs.getUrl(p.blobKey), createdAt: p.createdAt.toISOString() })));
    const voiceData = await Promise.all(voiceRows.map(async (p) => ({ id: p.id, jobId: p.jobId, title: p.title, url: await ctx.blobs.getUrl(p.blobKey), durationSeconds: p.durationSeconds, createdAt: p.createdAt.toISOString() })));
    const jobFileData = await Promise.all(jobFileRows.map(async (f) => ({ id: f.id, jobId: f.jobId, title: f.title, filename: f.filename, contentType: f.contentType, sizeBytes: f.sizeBytes, sharedWithClient: f.sharedWithClient, url: await ctx.blobs.getUrl(f.blobKey), createdAt: f.createdAt.toISOString() })));
    const cert = certificateRows[0];
    return { job: jobShape(row, hydratedPhotos.length, photoRows.map((photo) => photo.stage)), photos: hydratedPhotos, documents: hydratedDocs, punchItems: punchRows.map((p) => ({ id: p.id, jobId: p.jobId, text: p.text, completed: p.completed })), punchSignoff: signoff ? { id: signoff.id, jobId: signoff.jobId, customerName: signoff.customerName, customerSignatureUrl: await ctx.blobs.getUrl(signoff.customerSignatureBlobKey), contractorName: signoff.contractorName, contractorSignatureUrl: await ctx.blobs.getUrl(signoff.contractorSignatureBlobKey), signedAt: signoff.signedAt.toISOString() } : null, progressUpdates: progressRows.map((p) => ({ id: p.id, jobId: p.jobId, dayNumber: p.dayNumber, note: p.note, photoIds: JSON.parse(p.photoIdsJson) as number[], status: p.status, createdAt: p.createdAt.toISOString(), updatedAt: p.updatedAt.getTime() > 0 ? p.updatedAt.toISOString() : p.createdAt.toISOString() })), timeEntries: timeRows.map((p) => ({ id: p.id, jobId: p.jobId, crewMember: p.crewMember, startedAt: p.startedAt.toISOString(), endedAt: p.endedAt?.toISOString() ?? null, note: p.note, durationSeconds: Math.max(0, Math.floor(((p.endedAt ?? new Date()).getTime() - p.startedAt.getTime()) / 1000)) })), receipts: receiptData, crewTasks: crewRows.map((p) => ({ id: p.id, jobId: p.jobId, text: p.text, completed: p.completed, createdAt: p.createdAt.toISOString(), updatedAt: p.updatedAt.toISOString() })), voiceNotes: voiceData, certificate: cert ? { id: cert.id, jobId: cert.jobId, completionDate: cert.completionDate, warrantyTerms: cert.warrantyTerms, createdAt: cert.createdAt.toISOString(), updatedAt: cert.updatedAt.toISOString() } : null, jobFiles: jobFileData, contractSummary: contractSummaryForJob(row, await jobDocumentsOrdered(ctx.db<typeof schema>(), row.id)), reviewRequestedAt: (await reviewRequestedAtForJob(db, row.id))?.toISOString() ?? null };
  }}),

  createJob: defineAction({ request: z.object({ clientId: z.number().int().positive().nullable().default(null), clientName: z.string().trim().min(1).max(160), clientPhone: z.string().trim().max(80).default(""), clientEmail: z.string().trim().email().max(200).or(z.literal("")).default(""), jobAddress: z.string().trim().min(1).max(240), jobType: z.string().trim().min(1).max(120), notes: z.string().trim().max(3000).default(""), jobDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), appointmentAt: z.string().max(40).default(""), amountDue: z.string().trim().max(80).default(""), dueDate: z.string().max(10).default(""), depositAmount: z.string().trim().max(80).default(""), paymentNotes: z.string().trim().max(1000).default(""), productionStage: z.enum(["scheduled", "in_progress", "punch_list", "complete", "paid_in_full"]).optional() }), response: z.object({ id: z.number() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const now = new Date(); await assertJobLimit(ctx, db); const clientId = await upsertClient(ctx, { clientId: args.clientId, name: args.clientName, phone: args.clientPhone, email: args.clientEmail, address: args.jobAddress }); const rows = await db.insert(schema.jobs).values({ ...args, productionStage: args.productionStage ?? "scheduled", completedAt: args.productionStage === "complete" || args.productionStage === "paid_in_full" ? now : null, companyId: workspaceIdentity(ctx).workspaceCompanyId, clientId, amountDue: normalizeMoney(args.amountDue), depositAmount: normalizeMoney(args.depositAmount), createdAt: now, updatedAt: now }).returning({ id: schema.jobs.id }); const made = rows[0]; if (!made) throw new Error("The job could not be saved."); await logJobSystemMessage(db, made.id, "Job created", "Trabajo creado"); ctx.invalidateQueries(); return { id: made.id }; }}),

  updateJob: defineAction({ request: z.object({ id: z.number().int().positive(), clientId: z.number().int().positive().nullable(), clientName: z.string().trim().min(1).max(160), clientPhone: z.string().trim().max(80), clientEmail: z.string().trim().email().max(200).or(z.literal("")), jobAddress: z.string().trim().min(1).max(240), jobType: z.string().trim().min(1).max(120), notes: z.string().trim().max(3000), jobDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), appointmentAt: z.string().max(40), amountDue: z.string().trim().max(80), dueDate: z.string().max(10), depositAmount: z.string().trim().max(80), paymentNotes: z.string().trim().max(1000), galleryPick: z.boolean(), productionStage: z.enum(["scheduled", "in_progress", "punch_list", "complete", "paid_in_full"]).optional() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const { id, ...values } = args; const clientId = await upsertClient(ctx, { clientId: args.clientId, name: args.clientName, phone: args.clientPhone, email: args.clientEmail, address: args.jobAddress }); const stagePatch: { productionStage?: typeof args.productionStage; completedAt?: Date | null } = {}; if (args.productionStage !== undefined) { stagePatch.productionStage = args.productionStage; const current = (await ctx.db<typeof schema>().select({ completedAt: schema.jobs.completedAt }).from(schema.jobs).where(eq(schema.jobs.id, id)).limit(1))[0]; if ((args.productionStage === "complete" || args.productionStage === "paid_in_full") && !current?.completedAt) stagePatch.completedAt = new Date(); if (args.productionStage !== "complete" && args.productionStage !== "paid_in_full") stagePatch.completedAt = null; } await ctx.db<typeof schema>().update(schema.jobs).set({ ...values, ...stagePatch, clientId, amountDue: normalizeMoney(args.amountDue), depositAmount: normalizeMoney(args.depositAmount), updatedAt: new Date() }).where(eq(schema.jobs.id, id)); ctx.invalidateQueries(); return { ok: true }; }}),
  // Contract sum (Danny 2026-10-21, migration 0086): the contractor
  // sets/corrects the job's original contract amount — the base the
  // change-order price chain builds on. Deliberately separate from
  // updateJob/amountDue (amountDue is the balance figure payment
  // reminders quote). Every CO chain re-derives at render, and signed
  // generated COs re-render their stored canonical PDF here so the
  // corrected sums reach downloads and emailed copies too (the
  // renderer re-reads the signature images + dates from the rows —
  // nothing about the signatures changes).
  setJobContractSum: defineAction({ request: z.object({ jobId: z.number().int().positive(), contractSum: z.string().trim().max(80) }), response: z.object({ ok: z.literal(true), contractSum: z.string() }), async handler(ctx, args): Promise<{ ok: true; contractSum: string }> { const db = ctx.db<typeof schema>(); const { job } = await requireJobCompany(ctx, db, args.jobId); const normalized = normalizeMoney(args.contractSum); await db.update(schema.jobs).set({ contractSum: normalized, updatedAt: new Date() }).where(eq(schema.jobs.id, job.id)); const docs = await jobDocumentsOrdered(db, job.id); for (const doc of docs) { if (doc.kind === "change_order" && !doc.originalBlobKey && doc.clientSignedAt) await refreshChangeOrderCanonicalPdf(ctx, doc); } ctx.invalidateQueries(); return { ok: true, contractSum: normalized }; } }),
setJobClient: defineAction({ request: z.object({ jobId: z.number().int().positive(), clientId: z.number().int().positive().nullable() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = ctx.db<typeof schema>(); if (args.clientId === null) { await db.update(schema.jobs).set({ clientId: null, updatedAt: new Date() }).where(eq(schema.jobs.id, args.jobId)); } else { const selected = (await db.select().from(schema.clients).where(eq(schema.clients.id, args.clientId)).limit(1))[0]; if (!selected) throw new Error("Client not found."); await db.update(schema.jobs).set({ clientId: selected.id, clientName: selected.name, clientPhone: selected.phone, clientEmail: selected.email, updatedAt: new Date() }).where(eq(schema.jobs.id, args.jobId)); } ctx.invalidateQueries(); return { ok: true }; }}),
  updateJobInfo: defineAction({ request: z.object({ jobId: z.number().int().positive(), notes: z.string().trim().max(3000), jobDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), appointmentAt: z.string().max(40), depositAmount: z.string().trim().max(80), paymentNotes: z.string().trim().max(1000) }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const { jobId, ...values } = args; await ctx.db<typeof schema>().update(schema.jobs).set({ ...values, depositAmount: normalizeMoney(args.depositAmount), updatedAt: new Date() }).where(eq(schema.jobs.id, jobId)); ctx.invalidateQueries(); return { ok: true }; } }),
  // Office Jobs panel contact editing (Danny 2026-11-01): phone, email,
  // and the job site address are editable in place in the Jobs detail
  // panel. The job always keeps its own snapshot values. When the job
  // links a client record, the client is kept current the way Danny
  // directed for THIS surface: the single-value lines (phone, email)
  // update on the client, and the address is APPENDED to the client's
  // saved addresses under the exact 0081 append rule (dedupe by
  // normalized key, never replaces/removes/reorders an entry, primary
  // untouched unless the profile had no addresses at all). This is
  // deliberately NOT updateJob: its upsertClient promotes the job
  // address to primary and rewrites the primary entry in place, which
  // would lose the address Danny wants kept on the client. Document
  // saves stay doc-only — this sync belongs to the Jobs surface alone.
  // An unlinked job (clientId null) saves its snapshot and reports
  // clientSynced: false so the panel can say so.
  updateJobClientInfo: defineAction({ request: z.object({ jobId: z.number().int().positive(), clientPhone: z.string().trim().max(80), clientEmail: z.string().trim().email().max(200).or(z.literal("")), jobAddress: z.string().trim().max(240) }), response: z.object({ ok: z.literal(true), clientSynced: z.boolean() }), async handler(ctx, args): Promise<{ ok: true; clientSynced: boolean }> { const db = ctx.db<typeof schema>(); const { job } = await requireJobCompany(ctx, db, args.jobId); const now = new Date(); await db.update(schema.jobs).set({ clientPhone: args.clientPhone, clientEmail: args.clientEmail, jobAddress: args.jobAddress, updatedAt: now }).where(eq(schema.jobs.id, job.id)); let clientSynced = false; if (job.clientId) { const client = (await db.select().from(schema.clients).where(eq(schema.clients.id, job.clientId)).limit(1))[0]; if (client) { const patch: { phone: string; email: string; addressesJson?: string; address?: string; updatedAt: Date } = { phone: args.clientPhone, email: args.clientEmail, updatedAt: now }; if (args.jobAddress) { const current = clientAddressesOf(client); const key = clientAddressKey(args.jobAddress); if (!current.some((entry) => clientAddressKey(entry.address) === key)) { const next = normalizeClientAddresses([...current, { label: "", address: args.jobAddress, primary: current.length === 0 }]); patch.addressesJson = JSON.stringify(next); patch.address = next.find((entry) => entry.primary)?.address ?? client.address; } } await db.update(schema.clients).set(patch).where(eq(schema.clients.id, client.id)); clientSynced = true; } } ctx.invalidateQueries(); return { ok: true, clientSynced }; } }),
  linkInvoiceToJob: defineAction({ request: z.object({ invoiceId: z.number().int().positive(), jobId: z.number().int().positive().nullable() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = ctx.db<typeof schema>(); const invoice = (await db.select().from(schema.invoices).where(eq(schema.invoices.id, args.invoiceId)).limit(1))[0]; if (!invoice) throw new Error("Invoice not found."); if (args.jobId === null) { await db.update(schema.invoices).set({ jobId: null, updatedAt: new Date() }).where(eq(schema.invoices.id, args.invoiceId)); } else { const job = (await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.jobId)).limit(1))[0]; if (!job) throw new Error("Job not found."); await db.update(schema.invoices).set({ jobId: job.id, clientId: job.clientId, clientName: job.clientName, clientPhone: job.clientPhone, clientEmail: job.clientEmail, jobAddress: job.jobAddress, jobType: job.jobType, updatedAt: new Date() }).where(eq(schema.invoices.id, args.invoiceId)); } ctx.invalidateQueries(); return { ok: true }; }}),
  // One-tap estimate linking (Danny 2026-11-03, Wave A follow-up):
  // modeled on linkInvoiceToJob — the quote takes the job's client
  // snapshot, so a linked estimate lands in exactly the state a
  // job-created one has. jobId accepts null to UNLINK (audit A4,
  // 2026-11-21), at parity with linkInvoiceToJob.
  linkQuoteToJob: defineAction({ request: z.object({ quoteId: z.number().int().positive(), jobId: z.number().int().positive().nullable() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = ctx.db<typeof schema>(); const quote = (await db.select().from(schema.quotes).where(eq(schema.quotes.id, args.quoteId)).limit(1))[0]; if (args.jobId === null) { /* Unlink (mirrors linkInvoiceToJob): clear the job link only — the quote keeps its own client snapshot, exactly like an unlinked invoice. */ if (!quote || quote.companyId !== workspaceIdentity(ctx).workspaceCompanyId) throw new Error("Estimate not found."); await db.update(schema.quotes).set({ jobId: null, updatedAt: new Date() }).where(eq(schema.quotes.id, args.quoteId)); ctx.invalidateQueries(); return { ok: true }; } const { job } = await requireJobCompany(ctx, db, args.jobId); if (!quote || quote.companyId !== job.companyId) throw new Error("Estimate not found."); await db.update(schema.quotes).set({ jobId: job.id, clientId: job.clientId, clientName: job.clientName, clientPhone: job.clientPhone, clientEmail: job.clientEmail, jobAddress: job.jobAddress, jobType: job.jobType, updatedAt: new Date() }).where(eq(schema.quotes.id, args.quoteId)); ctx.invalidateQueries(); return { ok: true }; }}),
  listDocuments: defineAction({ request: z.object({}), response: z.object({ documents: z.array(documentSchema) }), async handler(ctx) { const rows = await ctx.db<typeof schema>().select().from(schema.documents).orderBy(desc(schema.documents.signedAt)); const linkViews = await getDocumentLinkViews(ctx, rows); const coInfo = await coInfoByDocId(ctx.db<typeof schema>(), rows); const documents = await Promise.all(rows.map(async (d) => ({ id: d.id, jobId: d.jobId, kind: d.kind, status: d.status ?? "signed", title: d.title, bodyText: d.bodyText, originalFilename: d.originalFilename, originalUrl: d.originalBlobKey ? await ctx.blobs.getUrl(d.originalBlobKey) : null, description: d.description, amount: d.amount, signerName: d.signerName, signatureUrl: d.signatureBlobKey ? await ctx.blobs.getUrl(d.signatureBlobKey) : "", signedAt: d.signedAt.toISOString(), clientSignerName: d.clientSignerName, clientSignedAt: d.clientSignedAt?.toISOString() ?? null, clientSignatureHash: d.clientSignatureHash, signedPdfUrl: d.clientSignedPdfBlobKey ? await ctx.blobs.getUrl(d.clientSignedPdfBlobKey) : null, ...coSchemaFields(coInfo.get(d.id), d.title), signatureFields: parseSignatureFields(d.signatureFieldsJson), fillFields: parseFillFields(d.fillFieldsJson), fillValues: parseFillValues(d.fillValuesJson), linkView: linkViews.get(`${d.kind}:${d.id}`) ?? null }))); return { documents }; }}),
  // ONE canonical PDF (Danny 2026-10-17): the owner's document-PDF read
  // (detail View / Share / Download, job Docs). Serves the stored
  // canonical — the same bytes the client link serves — never a
  // view-time fabrication. Legacy documents created before the stored
  // canonical existed are composed on read from their stored blobs and
  // backfilled, so their next read is the same stored file; if no
  // canonical can be composed, the raw original is served rather than
  // failing the view.
  // Office preview/download (Danny 2026-11-09): the owner-side sibling of
  // getDocumentPdf for ESTIMATES and INVOICES — renders the exact client
  // PDF (buildDocumentLinkPdf over the link payload) for a document id,
  // without minting a public link. Shares docPdfCache with the link path
  // (same key shape), so an edit invalidates both.
  getFinancialDocumentPdf: defineAction({
    request: z.object({ kind: z.enum(["quote", "invoice"]), documentId: z.number().int().positive(), lang: z.enum(["en", "es"]).optional() }),
    response: z.object({ pdfBase64: z.string(), filename: z.string() }),
    async handler(ctx, args): Promise<{ pdfBase64: string; filename: string }> {
      const lang = args.lang ?? "en";
      const companyId = workspaceIdentity(ctx).workspaceCompanyId;
      const payload = await buildDocumentPayload(ctx, { documentKind: args.kind, documentId: args.documentId, companyId, expiresAt: new Date(), shortCode: null });
      const cacheKey = `${args.kind}:${args.documentId}:${lang}`;
      const hit = docPdfCache.get(cacheKey);
      if (hit && hit.updatedAtMs === (payload as { updatedAtMs?: number }).updatedAtMs) {
        return { pdfBase64: hit.pdfBase64, filename: hit.filename };
      }
      const { bytes, filename } = await buildDocumentLinkPdf(ctx, { ...payload, kind: args.kind }, lang);
      const pdfBase64 = Buffer.from(bytes).toString("base64");
      if (docPdfCache.size >= DOC_PDF_CACHE_MAX) {
        const oldest = docPdfCache.keys().next().value;
        if (oldest) docPdfCache.delete(oldest);
      }
      docPdfCache.set(cacheKey, { pdfBase64, filename, updatedAtMs: (payload as { updatedAtMs?: number }).updatedAtMs ?? 0 });
      return { pdfBase64, filename };
    },
  }),

  getDocumentPdf: defineAction({ request: z.object({ documentId: z.number().int().positive() }), response: z.object({ pdfBase64: z.string(), filename: z.string() }), async handler(ctx, args): Promise<{ pdfBase64: string; filename: string }> { const db = ctx.db<typeof schema>(); const doc = (await db.select().from(schema.documents).where(eq(schema.documents.id, args.documentId)).limit(1))[0]; if (!doc) throw new Error("Document not found."); if (!doc.originalBlobKey) { // Generated change order (Danny 2026-10-21): no uploaded PDF — the owner's copy is the same canonical file the client gets: the stored signed formal document once signed, otherwise the formal document rendered from the row's current state. Other text-only documents keep the old refusal.
      if (doc.kind !== "change_order") throw new Error("This document has no uploaded PDF.");
      if (doc.clientSignedAt && doc.clientSignedPdfBlobKey) { const stored = await ctx.blobs.get(doc.clientSignedPdfBlobKey); if (stored && stored.length > 0) return { pdfBase64: Buffer.from(stored).toString("base64"), filename: signedPdfFilename(doc.title) }; }
      if (doc.clientSignedAt && !doc.clientSignedPdfBlobKey) { await refreshChangeOrderCanonicalPdf(ctx, doc); const refreshed = (await db.select().from(schema.documents).where(eq(schema.documents.id, doc.id)).limit(1))[0]; if (refreshed?.clientSignedPdfBlobKey) { const bytes = await ctx.blobs.get(refreshed.clientSignedPdfBlobKey); if (bytes && bytes.length > 0) return { pdfBase64: Buffer.from(bytes).toString("base64"), filename: signedPdfFilename(doc.title) }; } }
      const built = await buildChangeOrderPdfForDocument(ctx, doc.id, "en"); return { pdfBase64: Buffer.from(built.bytes).toString("base64"), filename: built.filename }; } const safeTitle = doc.title.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "document"; const filename = doc.clientSignedAt ? `${safeTitle}-signed.pdf` : (doc.originalFilename || `${safeTitle}.pdf`); if (doc.clientSignedPdfBlobKey) { const stored = await ctx.blobs.get(doc.clientSignedPdfBlobKey); if (stored && stored.length > 0) return { pdfBase64: Buffer.from(stored).toString("base64"), filename }; } await refreshDocumentCanonicalPdf(ctx, doc, { locale: await documentDateLocale(ctx, doc.companyId) }); const refreshed = (await db.select().from(schema.documents).where(eq(schema.documents.id, doc.id)).limit(1))[0]; if (refreshed?.clientSignedPdfBlobKey) { const bytes = await ctx.blobs.get(refreshed.clientSignedPdfBlobKey); if (bytes && bytes.length > 0) return { pdfBase64: Buffer.from(bytes).toString("base64"), filename }; } const original = await ctx.blobs.get(doc.originalBlobKey); if (!original || original.length === 0) throw new Error("The document file could not be loaded."); return { pdfBase64: Buffer.from(original).toString("base64"), filename }; }}),
  // NOTE (audit A4, 2026-11-21): no null-jobId unlink here, unlike quotes/
  // invoices — documents.jobId is NOT NULL by design (a contract or change
  // order is a job's own record and cascade-deletes with it; documentSchema
  // is non-nullable on every surface). Unlinking documents would need a
  // data-model change, not a parity fix.
  linkDocumentToJob: defineAction({ request: z.object({ documentId: z.number().int().positive(), jobId: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = ctx.db<typeof schema>(); const job = (await db.select({ id: schema.jobs.id, companyId: schema.jobs.companyId }).from(schema.jobs).where(eq(schema.jobs.id, args.jobId)).limit(1))[0]; if (!job) throw new Error("Job not found."); const doc = (await db.select({ id: schema.documents.id, companyId: schema.documents.companyId }).from(schema.documents).where(eq(schema.documents.id, args.documentId)).limit(1))[0]; if (!doc) throw new Error("Document not found."); if (doc.companyId !== job.companyId) throw new Error("Document and job belong to different companies."); await db.update(schema.documents).set({ jobId: args.jobId }).where(eq(schema.documents.id, args.documentId)); ctx.invalidateQueries(); return { ok: true }; }}),

  addPhoto: defineAction({ request: z.object({ jobId: z.number().int().positive(), stage: stageSchema, caption: z.string().trim().max(500).default(""), filename: z.string().min(1).max(240), contentType: z.enum(["image/jpeg", "image/png", "image/webp", "image/gif"]), capturedAt: z.string().datetime(), dataBase64: z.string().min(1).max(30_000_000), annotatedFromId: z.number().int().positive().nullable().default(null) }), response: z.object({ id: z.number() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const key = `jobs/${args.jobId}/${crypto.randomUUID()}`; await ctx.blobs.put(key, Buffer.from(args.dataBase64, "base64"), { contentType: args.contentType }); const rows = await db.insert(schema.photos).values({ jobId: args.jobId, stage: args.stage, caption: args.caption, blobKey: key, filename: args.filename, contentType: args.contentType, capturedAt: new Date(args.capturedAt), annotatedFromId: args.annotatedFromId }).returning({ id: schema.photos.id }); const made = rows[0]; if (!made) { await ctx.blobs.delete(key); throw new Error("The photo could not be saved."); } await db.update(schema.jobs).set({ updatedAt: new Date() }).where(eq(schema.jobs.id, args.jobId)); ctx.invalidateQueries(); return { id: made.id }; }}),

  updatePhoto: defineAction({ request: z.object({ id: z.number().int().positive(), caption: z.string().trim().max(500), stage: stageSchema, galleryPick: z.boolean() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { await ctx.db<typeof schema>().update(schema.photos).set({ caption: args.caption, stage: args.stage, galleryPick: args.galleryPick }).where(eq(schema.photos.id, args.id)); ctx.invalidateQueries(); return { ok: true }; }}),
  togglePhotoSocial: defineAction({ request: z.object({ id: z.number().int().positive(), excludeFromSocial: z.boolean() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { await ctx.db<typeof schema>().update(schema.photos).set({ excludeFromSocial: args.excludeFromSocial }).where(eq(schema.photos.id, args.id)); ctx.invalidateQueries(); return { ok: true }; }}),
  deletePhoto: defineAction({ request: z.object({ id: z.number().int().positive(), jobId: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = ctx.db<typeof schema>(); const rows = await db.select({ blobKey: schema.photos.blobKey }).from(schema.photos).where(and(eq(schema.photos.id, args.id), eq(schema.photos.jobId, args.jobId))).limit(1); const row = rows[0]; if (row) { await db.delete(schema.photos).where(eq(schema.photos.id, args.id)); await db.delete(schema.photoPairs).where(or(eq(schema.photoPairs.beforePhotoId, args.id), eq(schema.photoPairs.afterPhotoId, args.id))); await ctx.blobs.delete(row.blobKey); } ctx.invalidateQueries(); return { ok: true }; }}),

  saveDocument: defineAction({ request: z.object({ jobId: z.number().int().positive(), kind: z.enum(["contract", "change_order"]), title: z.string().trim().min(1).max(200), bodyText: z.string().max(100_000).default(""), originalFilename: z.string().max(240).default(""), originalDataBase64: z.string().max(30_000_000).default(""), description: z.string().max(3000).default(""), amount: z.string().max(80).default(""), signerName: z.string().trim().max(160).default(""), signatureDataBase64: z.string().max(5_000_000).default(""), signedAt: z.string().datetime().optional(), draft: z.boolean().optional() }), response: z.object({ id: z.number() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const isDraft = args.draft === true; if (!isDraft && (!args.signerName || !args.signatureDataBase64)) throw new Error("A signature is required to sign and save."); let originalBlobKey: string | null = null; if (args.originalDataBase64) { originalBlobKey = `documents/${args.jobId}/${crypto.randomUUID()}.pdf`; await ctx.blobs.put(originalBlobKey, Buffer.from(args.originalDataBase64, "base64"), { contentType: "application/pdf" }); } let signatureBlobKey = ""; if (!isDraft) { signatureBlobKey = `signatures/${args.jobId}/${crypto.randomUUID()}.png`; await ctx.blobs.put(signatureBlobKey, Buffer.from(args.signatureDataBase64, "base64"), { contentType: "image/png" }); } const rows = await db.insert(schema.documents).values({ jobId: args.jobId, kind: args.kind, status: isDraft ? "draft" : "signed", title: args.title, bodyText: args.bodyText, originalBlobKey, originalFilename: args.originalFilename, description: args.description, amount: normalizeMoney(args.amount), signerName: isDraft ? "" : args.signerName, signatureBlobKey, signedAt: args.signedAt ? new Date(args.signedAt) : new Date(), createdAt: new Date() }).returning({ id: schema.documents.id }); const made = rows[0]; if (!made) throw new Error("Could not save document."); if (originalBlobKey && !isDraft) { const created = (await db.select().from(schema.documents).where(eq(schema.documents.id, made.id)).limit(1))[0]; if (created) await refreshDocumentCanonicalPdf(ctx, created, { locale: await documentDateLocale(ctx, created.companyId) }); } ctx.invalidateQueries(); return { id: made.id }; }}),
  // Signature placement (0078): the contractor places the signature/date
  // fields on an uploaded-PDF document (DocuSign-style). Stored as JSON on
  // the document; the client sign flow composites the captured signature
  // at the client fields, draw-to-sign at the contractor fields. Saving an
  // empty object clears all fields (stamps fall back to the last page).
  // Edit an existing signed document (contracts / change orders). Only the
  // editable content fields move — signerName, signatures, client signature
  // state and placement-independent attestation data are never touched here.
  // Replacing the uploaded PDF stores a new blob, clears the saved signature
  // placement (boxes were placed on the OLD file's pages) and deletes the
  // replaced blob best-effort, mirroring signDocumentWithDrawnSignature.
  updateDocument: defineAction({
    request: z.object({
      id: z.number().int().positive(),
      title: z.string().trim().min(1).max(200).optional(),
      bodyText: z.string().max(120000).optional(),
      description: z.string().max(4000).optional(),
      amount: z.string().max(80).optional(),
      originalFilename: z.string().max(240).optional(),
      originalDataBase64: z.string().max(32_000_000).optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const existing = (await db.select().from(schema.documents).where(eq(schema.documents.id, args.id)).limit(1))[0];
      if (!existing) throw new Error("Document not found. Save it again.");
      const patch: Partial<typeof schema.documents.$inferInsert> = {};
      if (args.title !== undefined) patch.title = args.title;
      if (args.bodyText !== undefined) patch.bodyText = args.bodyText;
      if (args.description !== undefined) patch.description = args.description;
      if (args.amount !== undefined) patch.amount = normalizeMoney(args.amount);
      let replacedBlobKey: string | null = null;
      if (args.originalDataBase64) {
        const key = `documents/${existing.jobId}/${crypto.randomUUID()}.pdf`;
        await ctx.blobs.put(key, Buffer.from(args.originalDataBase64, "base64"), { contentType: "application/pdf" });
        replacedBlobKey = existing.originalBlobKey;
        patch.originalBlobKey = key;
        patch.originalFilename = args.originalFilename || existing.originalFilename;
        patch.signatureFieldsJson = "{}";
        // Fill-in fields (0082): the boxes were placed on the OLD file's
        // pages and any entered values belong to it — reset both.
        patch.fillFieldsJson = "[]";
        patch.fillValuesJson = "{}";
      } else if (args.originalFilename !== undefined) {
        patch.originalFilename = args.originalFilename;
      }
      if (Object.keys(patch).length) {
        await db.update(schema.documents).set(patch).where(eq(schema.documents.id, args.id));
        if (replacedBlobKey) {
          try { await ctx.blobs.delete(replacedBlobKey); } catch { /* best-effort: the row no longer references it */ }
        }
      }
      if (replacedBlobKey) {
        const nextDoc = { ...existing, ...patch } as typeof existing;
        await refreshDocumentCanonicalPdf(ctx, nextDoc, { locale: await documentDateLocale(ctx, nextDoc.companyId) });
      } else if (existing.kind === "change_order" && !existing.originalBlobKey && existing.clientSignatureBlobKey) {
        // A signed generated CO's canonical PDF is rendered from its
        // content (Danny 2026-10-21) — an edit re-renders it so the
        // stored file never goes stale against the row. (The helper
        // re-verifies the signed state itself; signature state is
        // never written here.)
        await refreshChangeOrderCanonicalPdf(ctx, { ...existing, ...patch } as typeof existing);
      }
      ctx.invalidateQueries?.();
      return { ok: true as const };
    },
  }),
  saveDocumentSignatureFields: defineAction({ request: z.object({ documentId: z.number().int().positive(), fields: signatureFieldsSchema }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = ctx.db<typeof schema>(); const doc = (await db.select().from(schema.documents).where(eq(schema.documents.id, args.documentId)).limit(1))[0]; if (!doc) throw new Error("Document not found."); if (!doc.originalBlobKey) throw new Error("Signature fields need an uploaded PDF document."); const fieldsJson = serializeSignatureFields(args.fields as SignatureFields); await db.update(schema.documents).set({ signatureFieldsJson: fieldsJson }).where(eq(schema.documents.id, doc.id)); await refreshDocumentCanonicalPdf(ctx, { ...doc, signatureFieldsJson: fieldsJson }, { locale: await documentDateLocale(ctx, doc.companyId) }); ctx.invalidateQueries(); return { ok: true }; }}),
  // Fill-in fields (0082): persist the sender-placed text / initials /
  // checkbox definitions on an uploaded-PDF document. Mirrors
  // saveDocumentSignatureFields; stored values are NOT touched here.
  saveDocumentFillFields: defineAction({ request: z.object({ documentId: z.number().int().positive(), fields: fillFieldsSchema }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = ctx.db<typeof schema>(); const doc = (await db.select().from(schema.documents).where(eq(schema.documents.id, args.documentId)).limit(1))[0]; if (!doc) throw new Error("Document not found."); if (!doc.originalBlobKey) throw new Error("Fill-in fields need an uploaded PDF document."); const fieldsJson = serializeFillFields(args.fields as FillField[]); await db.update(schema.documents).set({ fillFieldsJson: fieldsJson }).where(eq(schema.documents.id, doc.id)); await refreshDocumentCanonicalPdf(ctx, { ...doc, fillFieldsJson: fieldsJson }, { locale: await documentDateLocale(ctx, doc.companyId) }); ctx.invalidateQueries(); return { ok: true }; }}),
  // Draw-to-sign (Danny 2026-10-17, replaces 0079 tap-to-sign): the
  // contractor draws a FRESH signature for every signing — no signature
  // is stored on the account, so a hijacked account cannot sign in the
  // owner's name with one tap. The drawn PNG becomes the document's
  // contractor signature with a fresh timestamp, recorded exactly like
  // a creation-time signature. For uploaded PDFs the final signed PDF
  // is rebuilt server-side from the ORIGINAL pages with every present
  // stamp composited (contractor now; the client's too when they
  // signed first), so the stored final stays truthful in either
  // signing order.
  signDocumentWithDrawnSignature: defineAction({ request: z.object({ documentId: z.number().int().positive(), signatureDataBase64: z.string().min(1).max(5_000_000), signerName: z.string().trim().min(1).max(160).optional() }), response: z.object({ ok: z.literal(true), signedAt: z.string() }), async handler(ctx, args): Promise<{ ok: true; signedAt: string }> { const db = ctx.db<typeof schema>(); const drawnBytes = Buffer.from(args.signatureDataBase64, "base64"); if (drawnBytes.length === 0) throw new Error("Draw your signature to sign."); const doc = (await db.select().from(schema.documents).where(eq(schema.documents.id, args.documentId)).limit(1))[0]; if (!doc) throw new Error("Document not found."); const pdb = platformDb(ctx); const settingsRow = (await pdb.select().from(schema.settings).where(eq(schema.settings.companyId, workspaceIdentity(ctx).workspaceCompanyId)).limit(1))[0]; const signedAt = new Date(); const key = `signatures/${doc.jobId}/${crypto.randomUUID()}.png`; await ctx.blobs.put(key, drawnBytes, { contentType: "image/png" }); const patch: { signatureBlobKey: string; signedAt: Date; status: "signed"; signerName?: string; clientSignedPdfBlobKey?: string } = { signatureBlobKey: key, signedAt, status: "signed" }; if (args.signerName) patch.signerName = args.signerName; if (doc.originalBlobKey) { const locale = settingsRow?.language === "es" ? "es-US" : "en-US"; const canonical = await composeCanonicalDocumentPdf(ctx, doc, { contractorImageBytes: new Uint8Array(drawnBytes), contractorSignedAt: signedAt, locale }); if (canonical) { const finalKey = `client-signed-pdfs/${doc.jobId}/${crypto.randomUUID()}.pdf`; await ctx.blobs.put(finalKey, Buffer.from(canonical), { contentType: "application/pdf" }); patch.clientSignedPdfBlobKey = finalKey; if (doc.clientSignedPdfBlobKey && doc.clientSignedPdfBlobKey !== finalKey) { try { await ctx.blobs.delete(doc.clientSignedPdfBlobKey); } catch { /* old final cleanup is best-effort */ } } } } await db.update(schema.documents).set(patch).where(eq(schema.documents.id, doc.id)); if (doc.kind === "change_order" && !doc.originalBlobKey && doc.clientSignedAt) { // Generated CO (Danny 2026-10-21): the canonical PDF renders the contractor signature — a redrawn signature re-renders it.
      await refreshChangeOrderCanonicalPdf(ctx, { ...doc, signatureBlobKey: key, signedAt, signerName: patch.signerName ?? doc.signerName }); } if (doc.signatureBlobKey && doc.signatureBlobKey !== key) { try { await ctx.blobs.delete(doc.signatureBlobKey); } catch { /* old signature cleanup is best-effort */ } } ctx.invalidateQueries(); return { ok: true, signedAt: signedAt.toISOString() }; }}),

  addPunchItem: defineAction({ request: z.object({ jobId: z.number().int().positive(), text: z.string().trim().min(1).max(500) }), response: z.object({ id: z.number() }), async handler(ctx, args) { const rows = await ctx.db<typeof schema>().insert(schema.punchItems).values(args).returning({ id: schema.punchItems.id }); const made = rows[0]; if (!made) throw new Error("Could not save item."); ctx.invalidateQueries(); return { id: made.id }; }}),
  togglePunchItem: defineAction({ request: z.object({ id: z.number().int().positive(), completed: z.boolean() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { await ctx.db<typeof schema>().update(schema.punchItems).set({ completed: args.completed }).where(eq(schema.punchItems.id, args.id)); ctx.invalidateQueries(); return { ok: true }; }}),
  deletePunchItem: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { await ctx.db<typeof schema>().delete(schema.punchItems).where(eq(schema.punchItems.id, args.id)); ctx.invalidateQueries(); return { ok: true }; }}),
  listPunchItems: defineAction({ request: z.object({ jobId: z.number().int().positive() }), response: z.object({ items: z.array(punchItemSchema) }), async handler(ctx, args) { workspaceIdentity(ctx); const db = ctx.db<typeof schema>(); const rows = await db.select().from(schema.punchItems).where(eq(schema.punchItems.jobId, args.jobId)).orderBy(schema.punchItems.id); return { items: rows.map((p) => ({ id: p.id, jobId: p.jobId, text: p.text, completed: p.completed })) }; }}),
  savePunchSignoff: defineAction({ request: z.object({ jobId: z.number().int().positive(), customerName: z.string().trim().min(1).max(160), customerSignatureDataBase64: z.string().min(1).max(5_000_000), contractorName: z.string().trim().min(1).max(160), contractorSignatureDataBase64: z.string().min(1).max(5_000_000), signedAt: z.string().datetime() }), response: z.object({ id: z.number() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const customerKey = `punch/${args.jobId}/${crypto.randomUUID()}-customer.png`; const contractorKey = `punch/${args.jobId}/${crypto.randomUUID()}-contractor.png`; await Promise.all([ctx.blobs.put(customerKey, Buffer.from(args.customerSignatureDataBase64, "base64"), { contentType: "image/png" }), ctx.blobs.put(contractorKey, Buffer.from(args.contractorSignatureDataBase64, "base64"), { contentType: "image/png" })]); const rows = await db.insert(schema.punchSignoffs).values({ jobId: args.jobId, customerName: args.customerName, customerSignatureBlobKey: customerKey, contractorName: args.contractorName, contractorSignatureBlobKey: contractorKey, signedAt: new Date(args.signedAt) }).returning({ id: schema.punchSignoffs.id }); const made = rows[0]; if (!made) throw new Error("Could not save sign-off."); ctx.invalidateQueries(); return { id: made.id }; }}),
  saveProgressUpdate: defineAction({ request: z.object({ id: z.number().int().positive().nullable().default(null), jobId: z.number().int().positive(), dayNumber: z.number().int().min(1).max(999), note: z.string().trim().max(3000), photoIds: z.array(z.number().int().positive()).max(12), status: z.enum(["draft", "sent"]) }), response: z.object({ id: z.number() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); if(args.status==="sent"&&args.photoIds.length){const rows=await db.select().from(schema.photos);const selected=rows.filter(p=>args.photoIds.includes(p.id)&&p.jobId===args.jobId);if(selected.length!==args.photoIds.length||selected.some(p=>p.excludeFromSocial))throw new Error("A photo marked Not for social cannot be shared.");} const now = new Date(); if (args.id) { await db.update(schema.progressUpdates).set({ dayNumber: args.dayNumber, note: args.note, photoIdsJson: JSON.stringify(args.photoIds), status: args.status, updatedAt: now }).where(and(eq(schema.progressUpdates.id, args.id), eq(schema.progressUpdates.jobId, args.jobId))); ctx.invalidateQueries(); return { id: args.id }; } const rows = await db.insert(schema.progressUpdates).values({ jobId: args.jobId, dayNumber: args.dayNumber, note: args.note, photoIdsJson: JSON.stringify(args.photoIds), status: args.status, createdAt: now, updatedAt: now }).returning({ id: schema.progressUpdates.id }); const made = rows[0]; if (!made) throw new Error("Could not save update."); ctx.invalidateQueries(); return { id: made.id }; }}),
  deleteProgressUpdate: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { await ctx.db<typeof schema>().delete(schema.progressUpdates).where(eq(schema.progressUpdates.id, args.id)); ctx.invalidateQueries(); return { ok: true }; }}),

  listQuotes: defineAction({ request: z.object({}), response: z.object({ quotes: z.array(quoteSchema) }), async handler(ctx) { const rows = await ctx.db<typeof schema>().select().from(schema.quotes).orderBy(desc(schema.quotes.createdAt)); return { quotes: rows.map(quoteShape) }; }}),
  saveQuote: defineAction({ request: z.object({ clientId: z.number().int().positive().nullable().default(null), jobId: z.number().int().positive().nullable().default(null), clientName: z.string().trim().min(1).max(160), clientPhone: z.string().trim().max(80), clientEmail: z.string().trim().email().max(200).or(z.literal("")), jobAddress: z.string().trim().max(240), shippingAddress: z.string().trim().max(240).default(""), jobType: z.string().trim().max(120), lineItems: z.array(quoteItemRequestSchema).min(1).max(50), subtotal: z.string().max(80), discountType: adjustmentTypeSchema, discountValue: z.string().max(80), taxType: adjustmentTypeSchema, taxValue: z.string().max(80), total: z.string().max(80), footnote: z.string().max(3000), expiryDate: z.string().max(10), sentAt: z.string().max(10), theme: quoteThemeSchema, font: documentFontSchema, accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/), customizeJson: customizeJsonSchema, depositType: depositTypeSchema.default("none"), depositValue: z.string().max(80).default("0"), materials: z.array(materialItemSchema).max(200).default([]) }).extend(documentVisibilitySchema.shape), response: z.object({ id: z.number() }), async handler(ctx, args) { const now = new Date(); /* Doc-only (Danny 2026-10-15): no upsertClient — the quote keeps args.clientId as a link only and its own snapshot fields; the client record is never written by a document. */ const clientId = args.clientId; const depositValue = normalizeMoney(args.depositValue, "0.00"); if (args.depositType === "percent" && (Number(depositValue) < 0 || Number(depositValue) > 100)) throw new Error("Deposit percent must be 0-100."); if (args.depositType === "fixed" && Number(depositValue) < 0) throw new Error("Deposit amount cannot be negative."); const { materials, ...quoteArgs } = args; const rows = await ctx.db<typeof schema>().insert(schema.quotes).values({ ...quoteArgs, clientId, materialsJson: JSON.stringify(materials), lineItemsJson: JSON.stringify(normalizeLineItems(args.lineItems)), subtotal: normalizeMoney(args.subtotal, "0.00"), discountValue: normalizeMoney(args.discountValue, "0.00"), taxValue: normalizeMoney(args.taxValue, "0.00"), total: normalizeMoney(args.total, "0.00"), depositValue, createdAt: now, updatedAt: now }).returning({ id: schema.quotes.id }); const made = rows[0]; if (!made) throw new Error("Could not save quote."); /* Wave 1 recipe (proposal_follow_up): a quote saved already marked as sent gets the same 2-day follow-up as a send. Best-effort. */ if (args.sentAt) { try { const savedQuote = (await ctx.db<typeof schema>().select().from(schema.quotes).where(eq(schema.quotes.id, made.id)).limit(1))[0]; if (savedQuote && await automationEnabled(ctx.db<typeof schema>(), savedQuote.companyId, "proposal_follow_up")) { await createFollowUp(ctx.db<typeof schema>(), { companyId: savedQuote.companyId, title: `Follow up on the estimate for ${savedQuote.clientName}`, body: `Estimate #${savedQuote.id} was sent. Check in with the client, answer questions, and ask for a decision.`, dueDate: shiftDateKey(todayKey(), 2), source: "automation", sourceKey: `proposal:${savedQuote.id}:${todayKey()}`, recipe: "proposal_follow_up", jobId: savedQuote.jobId, clientId: savedQuote.clientId }); } } catch { /* automation is best-effort */ } } ctx.invalidateQueries(); return { id: made.id }; }}),
  convertQuoteToJob: defineAction({ request: z.object({ id: z.number().int().positive(), today: clientTodaySchema }), response: z.object({ jobId: z.number() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const rows = await db.select().from(schema.quotes).where(eq(schema.quotes.id, args.id)).limit(1); const q = rows[0]; if (!q) throw new Error("Quote not found."); if (q.jobId) return { jobId: q.jobId }; const now = new Date(); const madeRows = await db.insert(schema.jobs).values({ clientId: q.clientId, clientName: q.clientName, clientPhone: q.clientPhone, clientEmail: q.clientEmail, jobAddress: q.jobAddress || "Address pending", jobType: q.jobType || "Quoted work", notes: `Converted from quote #${q.id}`, jobDate: clientToday(args), amountDue: q.total, createdAt: now, updatedAt: now }).returning({ id: schema.jobs.id }); const made = madeRows[0]; if (!made) throw new Error("Could not create job."); await db.update(schema.quotes).set({ jobId: made.id, updatedAt: now }).where(eq(schema.quotes.id, q.id)); ctx.invalidateQueries(); return { jobId: made.id }; }}),

  listInvoices: defineAction({ request: z.object({}), response: z.object({ invoices: z.array(invoiceSchema) }), async handler(ctx) { const db = ctx.db<typeof schema>(); const rows = await db.select().from(schema.invoices).orderBy(desc(schema.invoices.createdAt), desc(schema.invoices.id)); const payments = await db.select().from(schema.payments).orderBy(desc(schema.payments.paymentDate)); const setting=(await db.select().from(schema.settings).where(eq(schema.settings.id,1)).limit(1))[0]; const fee={type:setting?.lateFeeType??"flat",value:Number(setting?.lateFeeValue??0),graceDays:setting?.lateFeeGraceDays??0}; return { invoices: rows.map((row) => invoiceShape(row, payments.filter((p) => p.invoiceId === row.id), fee)) }; }}),

  // Build 3: global search across clients, jobs, estimates, and invoices.
  globalSearch: defineAction({ request: z.object({ term: z.string().max(120) }), response: z.object({ clients: z.array(z.object({ id: z.number(), title: z.string(), detail: z.string() })), jobs: z.array(z.object({ id: z.number(), title: z.string(), detail: z.string() })), quotes: z.array(z.object({ id: z.number(), title: z.string(), detail: z.string() })), invoices: z.array(z.object({ id: z.number(), title: z.string(), detail: z.string() })) }), async handler(ctx, args) {
    const db = ctx.db<typeof schema>(); const term = args.term.trim(); const pattern = `%${term}%`;
    if (!term) return { clients: [], jobs: [], quotes: [], invoices: [] };
    const clientRows = await db.select({ id: schema.clients.id, name: schema.clients.name, phone: schema.clients.phone }).from(schema.clients).where(or(like(schema.clients.name, pattern), like(schema.clients.phone, pattern), like(schema.clients.email, pattern))).orderBy(sql`"clients"."name" COLLATE NOCASE ASC`).limit(6);
    const jobRows = await db.select({ id: schema.jobs.id, clientName: schema.jobs.clientName, jobType: schema.jobs.jobType, jobAddress: schema.jobs.jobAddress }).from(schema.jobs).where(or(like(schema.jobs.clientName, pattern), like(schema.jobs.jobType, pattern), like(schema.jobs.jobAddress, pattern))).orderBy(desc(schema.jobs.jobDate)).limit(6);
    const quoteRows = await db.select({ id: schema.quotes.id, clientName: schema.quotes.clientName, total: schema.quotes.total }).from(schema.quotes).where(or(like(schema.quotes.clientName, pattern), like(schema.quotes.jobType, pattern))).orderBy(desc(schema.quotes.createdAt)).limit(6);
    const invoiceRows = await db.select({ id: schema.invoices.id, clientName: schema.invoices.clientName, total: schema.invoices.total }).from(schema.invoices).where(or(like(schema.invoices.clientName, pattern), like(schema.invoices.jobType, pattern))).orderBy(desc(schema.invoices.createdAt)).limit(6);
    return {
      clients: clientRows.map((c) => ({ id: c.id, title: c.name, detail: c.phone })),
      jobs: jobRows.map((j) => ({ id: j.id, title: `${j.clientName} · ${j.jobType}`, detail: j.jobAddress })),
      quotes: quoteRows.map((q) => ({ id: q.id, title: `${q.clientName} · ${q.total}`, detail: `EST-${q.id}` })),
      invoices: invoiceRows.map((i) => ({ id: i.id, title: `${i.clientName} · ${i.total}`, detail: `INV-${i.id}` })),
    };
  }}),
  saveInvoice: defineAction({ request: z.object({ invoiceNumber: z.string().trim().max(40).default(""), quoteId: z.number().int().positive().nullable().default(null), jobId: z.number().int().positive().nullable().default(null), clientId: z.number().int().positive().nullable().default(null), clientName: z.string().trim().min(1).max(160), clientPhone: z.string().trim().max(80), clientEmail: z.string().trim().email().max(200).or(z.literal("")), jobAddress: z.string().trim().max(240), shippingAddress: z.string().trim().max(240).default(""), jobType: z.string().trim().max(120), lineItems: z.array(invoiceItemRequestSchema).min(1).max(50), subtotal: z.string().max(80), discountType: adjustmentTypeSchema, discountValue: z.string().max(80), taxType: adjustmentTypeSchema, taxValue: z.string().max(80), total: z.string().max(80), footnote: z.string().max(3000), issueDate: z.string().max(10), dueDate: z.string().max(10), status: invoiceStatusSchema, recurringFrequency: z.enum(["none", "daily", "weekly", "monthly", "quarterly"]).default("none"), nextDueDate: z.string().max(10).default(""), recurringEndDate: z.string().max(10).default(""), cardPaymentsEnabled: z.boolean().default(true), cardFeeEnabled: z.boolean().default(false), theme: quoteThemeSchema, font: documentFontSchema, accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/), customizeJson: customizeJsonSchema }).extend(documentVisibilitySchema.shape), response: z.object({ id: z.number() }), async handler(ctx, args) { const now = new Date(); const db = ctx.db<typeof schema>(); await assertInvoiceLimit(ctx, db); const baseCents = moneyStringToCents(args.total); const cardFeeCents = cardProcessingFeeCents(baseCents, args.cardFeeEnabled && args.cardPaymentsEnabled); /* Doc-only (Danny 2026-10-15): no upsertClient — the invoice keeps args.clientId as a link only and its own snapshot fields; the client record is never written by a document. */ const clientId = args.clientId; const companyId = workspaceIdentity(ctx).workspaceCompanyId; const requestedNumber = args.invoiceNumber.trim(); let invoiceNumber = await nextInvoiceNumber(db, companyId); if (requestedNumber) { invoiceNumber = canonicalizeInvoiceNumberInput(requestedNumber); await assertInvoiceNumberFree(db, companyId, invoiceNumber); } const rows = await db.insert(schema.invoices).values({ ...args, companyId, invoiceNumber, clientId, lineItemsJson: JSON.stringify(normalizeLineItems(args.lineItems)), subtotal: normalizeMoney(args.subtotal, "0.00"), discountValue: normalizeMoney(args.discountValue, "0.00"), taxValue: normalizeMoney(args.taxValue, "0.00"), total: centsToMoneyString(baseCents + cardFeeCents), cardFeeCents, createdAt: now, updatedAt: now }).returning({ id: schema.invoices.id }); const made = rows[0]; if (!made) throw new Error("Could not save invoice."); ctx.invalidateQueries(); return { id: made.id }; }}),
  // One-tap estimate -> invoice: copies line items, client, and job from the
  // (accepted, or latest) version of the quote series into a new invoice using
  // the shared INV-0001+ numbering. Marks the quote via
  // quotes.converted_to_invoice_id (migration 0045). Idempotent: a second call
  // returns the invoice created by the first.
  convertQuoteToInvoice: defineAction({ request: z.object({ quoteId: z.number().int().positive(), today: clientTodaySchema, amount: z.string().max(80).optional() }), response: z.object({ invoiceId: z.number() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const requested=(await db.select().from(schema.quotes).where(eq(schema.quotes.id,args.quoteId)).limit(1))[0];if(!requested)throw new Error("Quote not found.");if(requested.convertedToInvoiceId)return{invoiceId:requested.convertedToInvoiceId};await assertInvoiceLimit(ctx, db);const seriesId=requested.seriesId??requested.id;const versions=(await db.select().from(schema.quotes)).filter(q=>(q.seriesId??q.id)===seriesId);const q=[...versions].filter(v=>v.accepted).sort((a,b)=>b.versionNumber-a.versionNumber)[0]??[...versions].sort((a,b)=>b.versionNumber-a.versionNumber)[0];if(!q)throw new Error("Quote not found.");if(q.convertedToInvoiceId)return{invoiceId:q.convertedToInvoiceId};const prior=(await db.select().from(schema.invoices).where(eq(schema.invoices.quoteId,q.id)).limit(1))[0];const now=new Date();if(prior&&!args.amount){await db.update(schema.quotes).set({convertedToInvoiceId:prior.id,updatedAt:now}).where(eq(schema.quotes.id,q.id));return{invoiceId:prior.id};}
 // Estimate options (0076): conversion bills base lines + ACCEPTED options
 // only. The accepted snapshot (frozen at acceptance) is authoritative; if
 // the quote was never formally accepted, fall back to the client's live
 // selection and freeze it now. Unaccepted options are dropped here and
 // never reach the invoice. Options are priced add-ons: they extend the
 // base subtotal/total directly (base discount/tax already applied).
 const optionState=parseOptionSelection(q.optionSelectionJson);
 const acceptedSnapshot=optionState.accepted??(optionState.selected.length?buildAcceptedOptionsSnapshot(q):null);
 const hasOptionalLines=parseStoredQuoteLines(q.lineItemsJson).some(line=>line.optional);
 // No optionals involved: keep the historical verbatim copy byte-for-byte.
 const baseLines=parseStoredQuoteLines(q.lineItemsJson).filter(line=>!line.optional).map(line=>({name:line.name,description:line.description,amount:line.amount,quantity:line.quantity,discount:line.discount,unit:line.unit,...(line.isTitle?{isTitle:true as const}:{})}));
 const acceptedLines=(acceptedSnapshot?.items??[]).map(item=>({name:item.name,description:item.description,amount:item.amount,quantity:item.quantity,discount:item.discount,unit:item.unit}));
 const invoiceLineItemsJson=!hasOptionalLines&&!acceptedSnapshot?q.lineItemsJson:JSON.stringify([...baseLines,...acceptedLines]);
 const optionsSum=acceptedSnapshot?safeMoney(acceptedSnapshot.optionsTotal):0;
 const invoiceSubtotal=!hasOptionalLines&&!acceptedSnapshot?q.subtotal:(safeMoney(q.subtotal)+optionsSum).toFixed(2);
 const invoiceTotal=!hasOptionalLines&&!acceptedSnapshot?q.total:(safeMoney(q.total)+optionsSum).toFixed(2);
 if(acceptedSnapshot&&!optionState.accepted)await db.update(schema.quotes).set({optionSelectionJson:serializeOptionSelection({selected:optionState.selected,accepted:acceptedSnapshot}),updatedAt:now}).where(eq(schema.quotes.id,q.id));
 const invoiceNumber=await nextInvoiceNumber(db, workspaceIdentity(ctx).workspaceCompanyId); const invoiceCustomizeJson=(()=>{try{const c=JSON.parse(q.customizeJson) as Record<string,unknown>;if(c.headline==="ESTIMATE")c.headline="INVOICE";else if(c.headline==="ESTIMADO")c.headline="FACTURA";return JSON.stringify(c);}catch{return q.customizeJson;}})(); // Round 2 UX item 2: partial / progress conversion. When the caller
 // passes an amount below the full estimate total, bill just that amount
 // as a single-line progress invoice (job link carried automatically)
 // and leave the estimate convertible for the remainder; only when the
 // cumulative billed amount reaches the full total does the quote get
 // its convertedToInvoiceId marker.
 const partialAmount=args.amount?safeMoney(args.amount):0;
 const priorInvoices=await db.select().from(schema.invoices).where(eq(schema.invoices.quoteId,q.id));
 const alreadyBilled=priorInvoices.reduce((sum,inv)=>sum+safeMoney(inv.total),0);
 if(partialAmount>0&&(partialAmount<safeMoney(invoiceTotal)||alreadyBilled>0)){
   const billAmount=Math.min(partialAmount,Math.max(0,safeMoney(invoiceTotal)-alreadyBilled));
   if(billAmount<=0&&priorInvoices[0])return{invoiceId:priorInvoices[0].id};
   if(billAmount>0){
     const pNumber=await nextInvoiceNumber(db, workspaceIdentity(ctx).workspaceCompanyId);
     const pLines=JSON.stringify([{name:q.jobType?`Progress payment — ${q.jobType}`:"Progress payment",description:"",amount:billAmount.toFixed(2),quantity:"1",discount:"0",unit:""}]);
     const pMade=(await db.insert(schema.invoices).values({ companyId: workspaceIdentity(ctx).workspaceCompanyId, quoteId: q.id, jobId: q.jobId, clientId: q.clientId, clientName: q.clientName, clientPhone: q.clientPhone, clientEmail: q.clientEmail, jobAddress: q.jobAddress, shippingAddress: q.shippingAddress, jobType: q.jobType, lineItemsJson: pLines, subtotal: billAmount.toFixed(2), discountType: "percent", discountValue: "0", taxType: "percent", taxValue: "0", total: billAmount.toFixed(2), footnote: q.footnote, invoiceNumber: pNumber, issueDate: clientToday(args), dueDate: "", status: "draft", theme: q.theme, font: q.font, accentColor: q.accentColor, showTaxLine: q.showTaxLine, showDiscountLine: q.showDiscountLine, showPaidLine: q.showPaidLine, showPaymentTerms: q.showPaymentTerms, showFooterNotes: q.showFooterNotes, showLogo: q.showLogo, showCompanyInfo: q.showCompanyInfo, customizeJson: invoiceCustomizeJson, imagesPerPage: q.imagesPerPage, depositType: "none", depositValue: "0", createdAt: now, updatedAt: now }).returning({ id: schema.invoices.id }))[0];
     if(!pMade)throw new Error("Could not create invoice.");
     if(alreadyBilled+billAmount>=safeMoney(invoiceTotal)-0.001)await db.update(schema.quotes).set({convertedToInvoiceId:pMade.id,updatedAt:now}).where(eq(schema.quotes.id,q.id));
     ctx.invalidateQueries();return{invoiceId:pMade.id};
   }
 }
 const madeRows = await db.insert(schema.invoices).values({ companyId: workspaceIdentity(ctx).workspaceCompanyId, quoteId: q.id, jobId: q.jobId, clientId: q.clientId, clientName: q.clientName, clientPhone: q.clientPhone, clientEmail: q.clientEmail, jobAddress: q.jobAddress, shippingAddress: q.shippingAddress, jobType: q.jobType, lineItemsJson: invoiceLineItemsJson, subtotal: invoiceSubtotal, discountType: q.discountType, discountValue: q.discountValue, taxType: q.taxType, taxValue: q.taxValue, total: invoiceTotal, footnote: q.footnote, invoiceNumber, issueDate: clientToday(args), dueDate: "", status: "draft", theme: q.theme, font: q.font, accentColor: q.accentColor, showTaxLine: q.showTaxLine, showDiscountLine: q.showDiscountLine, showPaidLine: q.showPaidLine, showPaymentTerms: q.showPaymentTerms, showFooterNotes: q.showFooterNotes, showLogo: q.showLogo, showCompanyInfo: q.showCompanyInfo, customizeJson: invoiceCustomizeJson, imagesPerPage: q.imagesPerPage, depositType: q.depositType, depositValue: q.depositValue, createdAt: now, updatedAt: now }).returning({ id: schema.invoices.id }); const made = madeRows[0]; if (!made) throw new Error("Could not create invoice."); try { const companyId = workspaceIdentity(ctx).workspaceCompanyId; const quoteAtts = await db.select().from(schema.documentAttachments).where(and(eq(schema.documentAttachments.docType, "quote"), eq(schema.documentAttachments.docId, q.id), eq(schema.documentAttachments.companyId, companyId))).orderBy(schema.documentAttachments.sortOrder, schema.documentAttachments.id); for (const a of quoteAtts) { await db.insert(schema.documentAttachments).values({ companyId, docType: "invoice", docId: made.id, kind: a.kind, blobKey: a.blobKey, fileName: a.fileName, contentType: a.contentType, sortOrder: a.sortOrder, createdAt: now }); } } catch { /* attachments are additive — never fail conversion */ } await db.update(schema.quotes).set({ convertedToInvoiceId: made.id, updatedAt: now }).where(eq(schema.quotes.id, q.id)); ctx.invalidateQueries(); return { invoiceId: made.id }; }}),
  // Onboarding sample data. Idempotent-ish rule (deliberately simple and safe):
  // refuses when the company already has ANY jobs (real or sample); deleting
  // all jobs re-arms the action. Everything is prefixed "[SAMPLE]" and
  // deletable through the normal UI (Clients / Jobs / Estimates).
  loadSampleData: defineAction({ request: z.object({}), response: z.object({ clientId: z.number(), jobId: z.number(), quoteId: z.number() }), async handler(ctx) { const db = ctx.db<typeof schema>(); const identity = workspaceIdentity(ctx); const existingJobs = await db.select({ id: schema.jobs.id }).from(schema.jobs).where(eq(schema.jobs.companyId, identity.workspaceCompanyId)).limit(1); if (existingJobs.length > 0) throw new Error("Sample data can only be loaded into an empty account. Delete your existing jobs first (sample records included) to reload it."); const now = new Date(); const today = now.toISOString().slice(0, 10); const marker = "[SAMPLE]"; const clientRows = await db.insert(schema.clients).values({ name: `${marker} Maria Garcia`, phone: "(555) 010-2233", email: "sample.client@example.com", address: "123 Sample St, Tampa, FL 33601", notes: "Sample client created by the onboarding tour. Safe to delete.", tags: JSON.stringify(["sample"]), createdAt: now, updatedAt: now }).returning({ id: schema.clients.id }); const clientId = clientRows[0]?.id; if (!clientId) throw new Error("Could not create the sample client."); const jobRows = await db.insert(schema.jobs).values({ clientId, clientName: `${marker} Maria Garcia`, clientPhone: "(555) 010-2233", clientEmail: "sample.client@example.com", jobAddress: "123 Sample St, Tampa, FL 33601", jobType: `${marker} Kitchen remodel`, notes: "Sample job created by the onboarding tour. Safe to delete.", isSample: true, jobDate: today, createdAt: now, updatedAt: now }).returning({ id: schema.jobs.id }); const jobId = jobRows[0]?.id; if (!jobId) throw new Error("Could not create the sample job."); const lineItems = [{ description: `${marker} Cabinet and hardware installation`, amount: "4800.00" }, { description: `${marker} Countertop replacement`, amount: "2200.00" }]; const quoteRows = await db.insert(schema.quotes).values({ clientId, clientName: `${marker} Maria Garcia`, clientPhone: "(555) 010-2233", clientEmail: "sample.client@example.com", jobAddress: "123 Sample St, Tampa, FL 33601", jobType: `${marker} Kitchen remodel`, jobId, lineItemsJson: JSON.stringify(lineItems), subtotal: "7000.00", discountType: "percent", discountValue: "0", taxType: "percent", taxValue: "0", total: "7000.00", footnote: "Sample estimate created by the onboarding tour. Safe to delete.", createdAt: now, updatedAt: now }).returning({ id: schema.quotes.id }); const quoteId = quoteRows[0]?.id; if (!quoteId) throw new Error("Could not create the sample estimate."); ctx.invalidateQueries(); return { clientId, jobId, quoteId }; }}),
  // Recurring invoice schedules: a template invoice + weekly/monthly cadence.
  // The in-process scheduler (runRecurringInvoiceTick, called from server.mjs)
  // clones due templates with fresh INV numbers and advances nextRunDate.
  createRecurringSchedule: defineAction({ request: z.object({ invoiceId: z.number().int().positive(), frequency: z.enum(["weekly", "monthly"]), today: clientTodaySchema }), response: z.object({ id: z.number() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const template = (await db.select().from(schema.invoices).where(eq(schema.invoices.id, args.invoiceId)).limit(1))[0]; if (!template) throw new Error("Invoice not found."); const active = (await db.select().from(schema.recurringInvoiceSchedules).where(and(eq(schema.recurringInvoiceSchedules.invoiceId, args.invoiceId), eq(schema.recurringInvoiceSchedules.active, true))).limit(1))[0]; if (active) throw new Error("This invoice already has an active recurring schedule."); const today = clientToday(args); const rows = await db.insert(schema.recurringInvoiceSchedules).values({ companyId: workspaceIdentity(ctx).workspaceCompanyId, invoiceId: args.invoiceId, frequency: args.frequency, nextRunDate: advanceRecurringDate(today, args.frequency), active: true, createdAt: new Date() }).returning({ id: schema.recurringInvoiceSchedules.id }); const made = rows[0]; if (!made) throw new Error("Could not create the recurring schedule."); ctx.invalidateQueries(); return { id: made.id }; }}),
  listRecurringSchedules: defineAction({ request: z.object({}), response: z.object({ schedules: z.array(z.object({ id: z.number(), invoiceId: z.number(), invoiceNumber: z.string(), clientName: z.string(), total: z.string(), frequency: z.enum(["weekly", "monthly"]), nextRunDate: z.string(), active: z.boolean(), lastGeneratedInvoiceId: z.number().nullable(), createdAt: z.string() })) }), async handler(ctx) { const db = ctx.db<typeof schema>(); const companyId = workspaceIdentity(ctx).workspaceCompanyId; const rows = await db.select().from(schema.recurringInvoiceSchedules).where(eq(schema.recurringInvoiceSchedules.companyId, companyId)).orderBy(desc(schema.recurringInvoiceSchedules.nextRunDate)); const invoices = await db.select().from(schema.invoices); const byId = new Map(invoices.map((row) => [row.id, row])); return { schedules: rows.map((s) => { const template = byId.get(s.invoiceId); return { id: s.id, invoiceId: s.invoiceId, invoiceNumber: template?.invoiceNumber || `INV-${String(s.invoiceId).padStart(4, "0")}`, clientName: template?.clientName ?? "", total: template?.total ?? "0", frequency: s.frequency, nextRunDate: s.nextRunDate, active: s.active, lastGeneratedInvoiceId: s.lastGeneratedInvoiceId, createdAt: s.createdAt.toISOString() }; }) }; }}),
  cancelRecurringSchedule: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = ctx.db<typeof schema>(); const companyId = workspaceIdentity(ctx).workspaceCompanyId; await db.update(schema.recurringInvoiceSchedules).set({ active: false }).where(and(eq(schema.recurringInvoiceSchedules.id, args.id), eq(schema.recurringInvoiceSchedules.companyId, companyId))); ctx.invalidateQueries(); return { ok: true }; }}),
  // Daily job log: one entry per job per day (upsert on (job_id, log_date)).
      updateInvoiceStatus: defineAction({ request: z.object({ id: z.number().int().positive(), status: invoiceStatusSchema }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { await ctx.db<typeof schema>().update(schema.invoices).set({ status: args.status, updatedAt: new Date() }).where(eq(schema.invoices.id, args.id)); ctx.invalidateQueries(); return { ok: true }; }}),
  toggleInvoicePaid: defineAction({ request: z.object({ id: z.number().int().positive(), paid: z.boolean(), today: clientTodaySchema }), response: z.object({ ok: z.literal(true) }), async handler(ctx,args):Promise<{ok:true}>{const db=ctx.db<typeof schema>();const row=(await db.select().from(schema.invoices).where(eq(schema.invoices.id,args.id)).limit(1))[0];if(!row)throw new Error("Invoice not found.");const auto=(await db.select().from(schema.payments).where(eq(schema.payments.invoiceId,args.id))).filter(p=>p.note==="__paid_toggle__");if(args.paid){if(!auto.length){const all=await db.select().from(schema.payments).where(eq(schema.payments.invoiceId,args.id));const paid=all.reduce((sum,p)=>sum+Number(p.amount||0),0);const balance=Math.max(0,Number(row.total||0)-paid);if(balance>0)await db.insert(schema.payments).values({invoiceId:args.id,amount:balance.toFixed(2),paymentDate:clientToday(args),method:"Marked paid",note:"__paid_toggle__",createdAt:new Date()});}await db.update(schema.invoices).set({status:"paid",updatedAt:new Date()}).where(eq(schema.invoices.id,args.id));
      // Chunk D push: invoice marked paid.
      if (row.status !== "paid") {
        try {
          const label = row.invoiceNumber || `INV-${row.id}`;
          await sendPushToCompany(db, row.companyId, {
            titleEn: `Invoice ${label} paid`, titleEs: `Factura ${label} pagada`,
            bodyEn: `${row.clientName}`, bodyEs: `${row.clientName}`,
            url: "/app/",
          });
        } catch { /* push is best-effort */ }
      }
    }else{for(const payment of auto)await db.delete(schema.payments).where(eq(schema.payments.id,payment.id));await db.update(schema.invoices).set({status:"draft",updatedAt:new Date()}).where(eq(schema.invoices.id,args.id));}ctx.invalidateQueries();return{ok:true};} }),
  duplicateInvoice: defineAction({ request:z.object({id:z.number().int().positive()}),response:z.object({id:z.number()}),async handler(ctx,args){const db=ctx.db<typeof schema>();const row=(await db.select().from(schema.invoices).where(eq(schema.invoices.id,args.id)).limit(1))[0];if(!row)throw new Error("Invoice not found.");await assertInvoiceLimit(ctx, db);const now=new Date();/* A duplicate is a NEW document: it must get the next invoice number (the old {...row} spread kept the original's number, so the copy looked identical to the source), never the original's payments/signatures/links (separate tables, not copied). */const invoiceNumber=await nextInvoiceNumber(db, row.companyId);const made=await db.insert(schema.invoices).values({...row,id:undefined,invoiceNumber,quoteId:null,status:"draft",issueDate:now.toISOString().slice(0,10),dueDate:"",recurringFrequency:"none",nextDueDate:"",seriesId:null,parentInvoiceId:row.id,recurringEndDate:"",recurringCancelled:false,createdAt:now,updatedAt:now}).returning({id:schema.invoices.id});const next=made[0];if(!next)throw new Error("Could not duplicate invoice.");try{const companyId=workspaceIdentity(ctx).workspaceCompanyId;const srcAtts=await db.select().from(schema.documentAttachments).where(and(eq(schema.documentAttachments.docType,"invoice"),eq(schema.documentAttachments.docId,row.id),eq(schema.documentAttachments.companyId,companyId))).orderBy(schema.documentAttachments.sortOrder,schema.documentAttachments.id);for(const a of srcAtts){await db.insert(schema.documentAttachments).values({companyId,docType:"invoice",docId:next.id,kind:a.kind,blobKey:a.blobKey,fileName:a.fileName,contentType:a.contentType,sortOrder:a.sortOrder,createdAt:now});}}catch{/* attachments are additive — never fail duplication */}ctx.invalidateQueries();return{id:next.id};} }),
  duplicateQuote: defineAction({ request:z.object({id:z.number().int().positive()}),response:z.object({id:z.number()}),async handler(ctx,args){const db=ctx.db<typeof schema>();const row=(await db.select().from(schema.quotes).where(eq(schema.quotes.id,args.id)).limit(1))[0];if(!row)throw new Error("Estimate not found.");const now=new Date();const made=await db.insert(schema.quotes).values({...row,id:undefined,jobId:null,seriesId:null,parentQuoteId:row.id,versionNumber:1,superseded:false,accepted:false,sentAt:"",automationStatus:"awaiting",lostReason:null,lostNote:"",optionSelectionJson:"{}",createdAt:now,updatedAt:now}).returning({id:schema.quotes.id});const next=made[0];if(!next)throw new Error("Could not duplicate estimate.");ctx.invalidateQueries();return{id:next.id};} }),
  updateInvoiceDocument: defineAction({ request:z.object({id:z.number().int().positive(),invoiceNumber:z.string().trim().min(1).max(40).optional(),issueDate:z.string().max(10).optional(),dueDate:z.string().max(10).optional(),lineItems:z.array(invoiceItemRequestSchema).min(1).max(50),discountType:adjustmentTypeSchema,discountValue:z.string().max(80),taxType:adjustmentTypeSchema,taxValue:z.string().max(80),subtotal:z.string().max(80),total:z.string().max(80),footnote:z.string().max(3000),depositType:depositTypeSchema.default("none"),depositValue:z.string().max(80).default("0"),cardPaymentsEnabled:z.boolean().optional(),cardFeeEnabled:z.boolean().optional()}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{const {id,depositType,depositValue:rawDeposit,cardPaymentsEnabled:cardPayArg,cardFeeEnabled:cardFeeArg,invoiceNumber:invoiceNumberArg,...values}=args;const depositValue=normalizeMoney(rawDeposit,"0.00");const db=ctx.db<typeof schema>();const existing=(await db.select().from(schema.invoices).where(eq(schema.invoices.id,id)).limit(1))[0];const cardPaymentsEnabled=cardPayArg??existing?.cardPaymentsEnabled??true;const cardFeeEnabled=cardFeeArg??existing?.cardFeeEnabled??false;/* Card fee (0100): the editor echoes the fee-inclusive total (its pre-fee recompute + the stored cardFeeCents), so strip the stored fee to recover the pre-fee base — a fee never stacks on a fee — then recompute from the current totals and toggles. */const baseCents=moneyStringToCents(normalizeMoney(args.total,"0.00"))-(existing?.cardFeeCents??0);const cardFeeCents=cardProcessingFeeCents(baseCents,cardFeeEnabled&&cardPaymentsEnabled);const canonicalInvoiceNumberValue=invoiceNumberArg!==undefined?canonicalizeInvoiceNumberInput(invoiceNumberArg):undefined; if(canonicalInvoiceNumberValue!==undefined&&existing&&canonicalInvoiceNumberValue!==existing.invoiceNumber)await assertInvoiceNumberFree(db,existing.companyId,canonicalInvoiceNumberValue,id); const finalInvoiceNumber=canonicalInvoiceNumberValue??existing?.invoiceNumber; await db.update(schema.invoices).set({...values,invoiceNumber:finalInvoiceNumber,depositType,depositValue,cardPaymentsEnabled,cardFeeEnabled,cardFeeCents,lineItemsJson:JSON.stringify(normalizeLineItems(args.lineItems)),subtotal:normalizeMoney(args.subtotal,"0.00"),discountValue:normalizeMoney(args.discountValue,"0.00"),taxValue:normalizeMoney(args.taxValue,"0.00"),total:centsToMoneyString(baseCents+cardFeeCents),updatedAt:new Date()}).where(eq(schema.invoices.id,id));ctx.invalidateQueries();return{ok:true};} }),
  // Card payment controls (0100): the invoice detail screen's two switches
  // write through here — the same fee recompute as the document saves,
  // based on the stored row (base = stored total - stored fee).
  setInvoiceCardOptions: defineAction({ request: z.object({ id: z.number().int().positive(), cardPaymentsEnabled: z.boolean().optional(), cardFeeEnabled: z.boolean().optional() }), response: z.object({ ok: z.literal(true), cardPaymentsEnabled: z.boolean(), cardFeeEnabled: z.boolean(), cardFeeCents: z.number(), total: z.string() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const row = (await db.select().from(schema.invoices).where(eq(schema.invoices.id, args.id)).limit(1))[0]; if (!row) throw new Error("Invoice not found."); const cardPaymentsEnabled = args.cardPaymentsEnabled ?? row.cardPaymentsEnabled; const cardFeeEnabled = args.cardFeeEnabled ?? row.cardFeeEnabled; const baseCents = moneyStringToCents(row.total) - row.cardFeeCents; const cardFeeCents = cardProcessingFeeCents(baseCents, cardFeeEnabled && cardPaymentsEnabled); const total = centsToMoneyString(baseCents + cardFeeCents); await db.update(schema.invoices).set({ cardPaymentsEnabled, cardFeeEnabled, cardFeeCents, total, updatedAt: new Date() }).where(eq(schema.invoices.id, args.id)); ctx.invalidateQueries(); return { ok: true as const, cardPaymentsEnabled, cardFeeEnabled, cardFeeCents, total }; } }),
  updateQuoteDocument: defineAction({ request:z.object({id:z.number().int().positive(),expiryDate:z.string().max(10).optional(),lineItems:z.array(quoteItemRequestSchema).min(1).max(50),discountType:adjustmentTypeSchema,discountValue:z.string().max(80),taxType:adjustmentTypeSchema,taxValue:z.string().max(80),subtotal:z.string().max(80),total:z.string().max(80),footnote:z.string().max(3000),depositType:depositTypeSchema.default("none"),depositValue:z.string().max(80).default("0")}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{const {id,depositType,depositValue:rawDeposit,...values}=args;const depositValue=normalizeMoney(rawDeposit,"0.00");if(depositType==="percent"&&(Number(depositValue)<0||Number(depositValue)>100))throw new Error("Deposit percent must be 0-100.");if(depositType==="fixed"&&Number(depositValue)<0)throw new Error("Deposit amount cannot be negative.");await ctx.db<typeof schema>().update(schema.quotes).set({...values,depositType,depositValue,lineItemsJson:JSON.stringify(normalizeLineItems(args.lineItems)),subtotal:normalizeMoney(args.subtotal,"0.00"),discountValue:normalizeMoney(args.discountValue,"0.00"),taxValue:normalizeMoney(args.taxValue,"0.00"),total:normalizeMoney(args.total,"0.00"),updatedAt:new Date()}).where(eq(schema.quotes.id,id));ctx.invalidateQueries();return{ok:true};} }),
  deleteInvoice: defineAction({request:z.object({id:z.number().int().positive()}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{const db=ctx.db<typeof schema>();const sigs=await db.select().from(schema.financialDocumentSignatures).where(and(eq(schema.financialDocumentSignatures.documentKind,"invoice"),eq(schema.financialDocumentSignatures.documentId,args.id)));for(const sig of sigs)await ctx.blobs.delete(sig.signatureBlobKey);await db.delete(schema.financialDocumentSignatures).where(and(eq(schema.financialDocumentSignatures.documentKind,"invoice"),eq(schema.financialDocumentSignatures.documentId,args.id)));for(const a of await db.select().from(schema.documentAttachments).where(and(eq(schema.documentAttachments.docType,"invoice"),eq(schema.documentAttachments.docId,args.id)))){await ctx.blobs.delete(a.blobKey);}await db.delete(schema.documentAttachments).where(and(eq(schema.documentAttachments.docType,"invoice"),eq(schema.documentAttachments.docId,args.id)));await db.update(schema.paymentMilestones).set({invoiceId:null,updatedAt:new Date()}).where(eq(schema.paymentMilestones.invoiceId,args.id));await db.delete(schema.invoices).where(eq(schema.invoices.id,args.id));ctx.invalidateQueries();return{ok:true};} }),
  deleteQuote: defineAction({request:z.object({id:z.number().int().positive()}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{const db=ctx.db<typeof schema>();const sigs=await db.select().from(schema.financialDocumentSignatures).where(and(eq(schema.financialDocumentSignatures.documentKind,"quote"),eq(schema.financialDocumentSignatures.documentId,args.id)));for(const sig of sigs)await ctx.blobs.delete(sig.signatureBlobKey);await db.delete(schema.financialDocumentSignatures).where(and(eq(schema.financialDocumentSignatures.documentKind,"quote"),eq(schema.financialDocumentSignatures.documentId,args.id)));for(const a of await db.select().from(schema.documentAttachments).where(and(eq(schema.documentAttachments.docType,"quote"),eq(schema.documentAttachments.docId,args.id)))){await ctx.blobs.delete(a.blobKey);}await db.delete(schema.documentAttachments).where(and(eq(schema.documentAttachments.docType,"quote"),eq(schema.documentAttachments.docId,args.id)));await db.delete(schema.quotes).where(eq(schema.quotes.id,args.id));ctx.invalidateQueries();return{ok:true};} }),
  // ---- Build 0.6: document attachments (images + PDFs) ----
  uploadDocumentAttachment: defineAction({ request: z.object({ docType: z.enum(["quote", "invoice"]), docId: z.number().int().positive(), kind: z.enum(["image", "pdf"]), fileName: z.string().trim().min(1).max(240), contentType: z.string().max(120), dataBase64: z.string().min(1).max(20_000_000) }), response: documentAttachmentSchema, async handler(ctx, args) {
    const companyId = await assertDocumentAttachmentAccess(ctx, args.docType, args.docId);
    if (args.kind === "image" && !["image/jpeg", "image/png", "image/webp"].includes(args.contentType)) throw new Error("Only JPEG, PNG, or WebP images are supported.");
    if (args.kind === "pdf" && args.contentType !== "application/pdf") throw new Error("Only PDF files are supported here.");
    const bytes = Buffer.from(args.dataBase64, "base64");
    if (bytes.length > 15_000_000) throw new Error("That file is too large (15MB max).");
    if (bytes.length < 10) throw new Error("That file looks empty.");
    const db = ctx.db<typeof schema>();
    const last = (await db.select({ sortOrder: schema.documentAttachments.sortOrder }).from(schema.documentAttachments).where(and(eq(schema.documentAttachments.docType, args.docType), eq(schema.documentAttachments.docId, args.docId))).orderBy(desc(schema.documentAttachments.sortOrder)).limit(1))[0];
    const ext = args.kind === "pdf" ? "pdf" : args.contentType === "image/png" ? "png" : args.contentType === "image/webp" ? "webp" : "jpg";
    const key = `attachments/${args.docType}/${args.docId}/${crypto.randomUUID()}.${ext}`;
    await ctx.blobs.put(key, bytes, { contentType: args.contentType });
    const made = (await db.insert(schema.documentAttachments).values({ companyId, docType: args.docType, docId: args.docId, kind: args.kind, blobKey: key, fileName: args.fileName, contentType: args.contentType, sortOrder: (last?.sortOrder ?? -1) + 1, createdAt: new Date() }).returning())[0];
    if (!made) { await ctx.blobs.delete(key); throw new Error("The attachment could not be saved."); }
    await touchDocumentForAttachments(ctx, args.docType, args.docId);
    ctx.invalidateQueries();
    return hydrateDocumentAttachment(ctx, made);
  } }),
  // Batch 5 #6: attach EXISTING job media — pick the job's photos and
  // files from the document's attachments screen instead of
  // re-uploading them. Each pick COPIES the blob into the attachments
  // namespace, so deleting the attachment later can never destroy the
  // job's own photo or file. Only kinds the document PDF can carry
  // (JPEG/PNG/WebP images, PDFs) are attachable; anything else is
  // skipped and the count reports what actually attached.
  attachJobMediaToDocument: defineAction({ request: z.object({ docType: z.enum(["quote", "invoice"]), docId: z.number().int().positive(), photoIds: z.array(z.number().int().positive()).max(24).default([]), jobFileIds: z.array(z.number().int().positive()).max(24).default([]) }), response: z.object({ attached: z.number() }), async handler(ctx, args) { const companyId = await assertDocumentAttachmentAccess(ctx, args.docType, args.docId); const db = ctx.db<typeof schema>(); const table = args.docType === "quote" ? schema.quotes : schema.invoices; const doc = (await db.select({ jobId: table.jobId }).from(table).where(eq(table.id, args.docId)).limit(1))[0]; if (!doc?.jobId) throw new Error("This document isn't linked to a job yet — link it to a job to attach its photos and files."); const last = (await db.select({ sortOrder: schema.documentAttachments.sortOrder }).from(schema.documentAttachments).where(and(eq(schema.documentAttachments.docType, args.docType), eq(schema.documentAttachments.docId, args.docId))).orderBy(desc(schema.documentAttachments.sortOrder)).limit(1))[0]; let sort = last?.sortOrder ?? -1; const now = new Date(); let attached = 0; const extFor = (contentType: string) => contentType === "image/png" ? "png" : contentType === "image/webp" ? "webp" : contentType === "application/pdf" ? "pdf" : "jpg"; const copyIn = async (blobKey: string, fileName: string, contentType: string, kind: "image" | "pdf") => { const bytes = await ctx.blobs.get(blobKey); if (!bytes) return false; const key = `attachments/${args.docType}/${args.docId}/${crypto.randomUUID()}.${extFor(contentType)}`; await ctx.blobs.put(key, bytes, { contentType }); await db.insert(schema.documentAttachments).values({ companyId, docType: args.docType, docId: args.docId, kind, blobKey: key, fileName, contentType, sortOrder: ++sort, createdAt: now }); attached++; return true; }; for (const photoId of args.photoIds) { const photo = (await db.select().from(schema.photos).where(and(eq(schema.photos.id, photoId), eq(schema.photos.jobId, doc.jobId))).limit(1))[0]; if (!photo || !["image/jpeg", "image/png", "image/webp"].includes(photo.contentType)) continue; await copyIn(photo.blobKey, photo.filename, photo.contentType, "image"); } for (const fileId of args.jobFileIds) { const file = (await db.select().from(schema.jobFiles).where(and(eq(schema.jobFiles.id, fileId), eq(schema.jobFiles.jobId, doc.jobId))).limit(1))[0]; if (!file) continue; if (file.contentType === "application/pdf") await copyIn(file.blobKey, file.filename || file.title || "document.pdf", file.contentType, "pdf"); else if (["image/jpeg", "image/png", "image/webp"].includes(file.contentType)) await copyIn(file.blobKey, file.filename || file.title || "image.jpg", file.contentType, "image"); } if (attached) { await touchDocumentForAttachments(ctx, args.docType, args.docId); ctx.invalidateQueries(); } return { attached }; }}),
  listDocumentAttachments: defineAction({ request: z.object({ docType: z.enum(["quote", "invoice"]), docId: z.number().int().positive() }), response: z.object({ attachments: z.array(documentAttachmentSchema), imagesPerPage: z.number(), jobId: z.number().nullable(), jobPhotos: z.array(z.object({ id: z.number(), url: z.string().nullable(), stage: z.string(), caption: z.string() })), jobFiles: z.array(z.object({ id: z.number(), title: z.string(), fileName: z.string(), contentType: z.string() })) }), async handler(ctx, args) {
    const companyId = await assertDocumentAttachmentAccess(ctx, args.docType, args.docId);
    const db = ctx.db<typeof schema>();
    const table = args.docType === "quote" ? schema.quotes : schema.invoices;
    const doc = (await db.select({ imagesPerPage: table.imagesPerPage, jobId: table.jobId }).from(table).where(eq(table.id, args.docId)).limit(1))[0];
    const rows = await db.select().from(schema.documentAttachments).where(and(eq(schema.documentAttachments.docType, args.docType), eq(schema.documentAttachments.docId, args.docId), eq(schema.documentAttachments.companyId, companyId))).orderBy(asc(schema.documentAttachments.sortOrder), asc(schema.documentAttachments.id));
    // Batch 5 #6: the linked job's attachable media, for the
    // "attach from this job" picker (document-carryable kinds only).
    let jobPhotos: Array<{ id: number; url: string | null; stage: string; caption: string }> = [];
    let jobFiles: Array<{ id: number; title: string; fileName: string; contentType: string }> = [];
    if (doc?.jobId) {
      const photoRows = (await db.select().from(schema.photos).where(eq(schema.photos.jobId, doc.jobId)).orderBy(desc(schema.photos.createdAt))).filter((p) => ["image/jpeg", "image/png", "image/webp"].includes(p.contentType));
      jobPhotos = await Promise.all(photoRows.map(async (p) => { let url: string | null = null; try { url = await ctx.blobs.getUrl(p.blobKey); } catch { url = null; } return { id: p.id, url, stage: p.stage, caption: p.caption }; }));
      const fileRows = await db.select().from(schema.jobFiles).where(eq(schema.jobFiles.jobId, doc.jobId)).orderBy(desc(schema.jobFiles.createdAt));
      jobFiles = fileRows.filter((f) => f.contentType === "application/pdf" || ["image/jpeg", "image/png", "image/webp"].includes(f.contentType)).map((f) => ({ id: f.id, title: f.title, fileName: f.filename, contentType: f.contentType }));
    }
    return { attachments: await Promise.all(rows.map((r) => hydrateDocumentAttachment(ctx, r))), imagesPerPage: doc?.imagesPerPage ?? 1, jobId: doc?.jobId ?? null, jobPhotos, jobFiles };
  } }),
  deleteDocumentAttachment: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> {
    const db = ctx.db<typeof schema>();
    const companyId = workspaceIdentity(ctx).workspaceCompanyId;
    const row = (await db.select().from(schema.documentAttachments).where(and(eq(schema.documentAttachments.id, args.id), eq(schema.documentAttachments.companyId, companyId))).limit(1))[0];
    if (!row) throw new Error("Attachment not found.");
    await db.delete(schema.documentAttachments).where(eq(schema.documentAttachments.id, args.id));
    await ctx.blobs.delete(row.blobKey);
    await touchDocumentForAttachments(ctx, row.docType, row.docId);
    ctx.invalidateQueries();
    return { ok: true };
  } }),
  setDocumentImagesPerPage: defineAction({ request: z.object({ docType: z.enum(["quote", "invoice"]), docId: z.number().int().positive(), perPage: z.union([z.literal(1), z.literal(2), z.literal(4)]) }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> {
    if (args.perPage !== 1 && args.perPage !== 2 && args.perPage !== 4) throw new Error("Images per page must be 1, 2, or 4.");
    await assertDocumentAttachmentAccess(ctx, args.docType, args.docId);
    const db = ctx.db<typeof schema>();
    const table = args.docType === "quote" ? schema.quotes : schema.invoices;
    await db.update(table).set({ imagesPerPage: args.perPage, updatedAt: new Date() }).where(eq(table.id, args.docId));
    ctx.invalidateQueries();
    return { ok: true };
  } }),
  getFinancialSignature: defineAction({request:z.object({kind:z.enum(["invoice","quote"]),id:z.number().int().positive()}),response:z.object({signature:z.object({signerName:z.string(),signedAt:z.string(),url:z.string()}).nullable()}),async handler(ctx,args){const rows=await ctx.db<typeof schema>().select().from(schema.financialDocumentSignatures).where(and(eq(schema.financialDocumentSignatures.documentKind,args.kind),eq(schema.financialDocumentSignatures.documentId,args.id))).limit(1);const row=rows[0];return{signature:row?{signerName:row.signerName,signedAt:row.signedAt.toISOString(),url:await ctx.blobs.getUrl(row.signatureBlobKey)}:null};} }),
  saveFinancialSignature: defineAction({request:z.object({kind:z.enum(["invoice","quote"]),id:z.number().int().positive(),signerName:z.string().trim().min(1).max(160),signatureDataBase64:z.string().min(1).max(5_000_000)}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{const db=ctx.db<typeof schema>();const exists=args.kind==="invoice"?(await db.select({id:schema.invoices.id}).from(schema.invoices).where(eq(schema.invoices.id,args.id)).limit(1))[0]:(await db.select({id:schema.quotes.id}).from(schema.quotes).where(eq(schema.quotes.id,args.id)).limit(1))[0];if(!exists)throw new Error("Document not found.");const prior=(await db.select().from(schema.financialDocumentSignatures).where(and(eq(schema.financialDocumentSignatures.documentKind,args.kind),eq(schema.financialDocumentSignatures.documentId,args.id))).limit(1))[0];if(prior){await db.delete(schema.financialDocumentSignatures).where(eq(schema.financialDocumentSignatures.id,prior.id));await ctx.blobs.delete(prior.signatureBlobKey);}const key=`financial-signatures/${args.kind}/${args.id}/${crypto.randomUUID()}.png`;await ctx.blobs.put(key,Buffer.from(args.signatureDataBase64,"base64"),{contentType:"image/png"});await db.insert(schema.financialDocumentSignatures).values({documentKind:args.kind,documentId:args.id,signerName:args.signerName,signatureBlobKey:key,signedAt:new Date()});ctx.invalidateQueries();return{ok:true};} }),

  updateQuoteDesign: defineAction({ request: z.object({ id: z.number().int().positive(), theme: quoteThemeSchema, font: documentFontSchema, accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/), customizeJson: customizeJsonSchema }).extend(documentVisibilitySchema.shape), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const { id, customizeJson, ...design } = args; await ctx.db<typeof schema>().update(schema.quotes).set({ ...design, customizeJson, updatedAt: new Date() }).where(eq(schema.quotes.id, id)); ctx.invalidateQueries(); return { ok: true }; }}),
  updateInvoiceDesign: defineAction({ request: z.object({ id: z.number().int().positive(), theme: quoteThemeSchema, font: documentFontSchema, accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/), customizeJson: customizeJsonSchema }).extend(documentVisibilitySchema.shape), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const { id, customizeJson, ...design } = args; await ctx.db<typeof schema>().update(schema.invoices).set({ ...design, customizeJson, updatedAt: new Date() }).where(eq(schema.invoices.id, id)); ctx.invalidateQueries(); return { ok: true }; }}),
  saveDocumentDesignDefault: defineAction({ request: z.object({ theme: quoteThemeSchema, font: documentFontSchema, accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/), customizeJson: customizeJsonSchema }).extend(documentVisibilitySchema.shape), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = ctx.db<typeof schema>(); const values = { defaultQuoteTheme: args.theme, defaultDocumentFont: args.font, accentColor: args.accentColor, defaultShowTaxLine: args.showTaxLine, defaultShowDiscountLine: args.showDiscountLine, defaultShowPaidLine: args.showPaidLine, defaultShowPaymentTerms: args.showPaymentTerms, defaultShowFooterNotes: args.showFooterNotes, defaultShowLogo: args.showLogo, defaultShowCompanyInfo: args.showCompanyInfo, defaultCustomizeJson: args.customizeJson, updatedAt: new Date() }; const current = await db.select({ id: schema.settings.id }).from(schema.settings).where(eq(schema.settings.companyId, workspaceIdentity(ctx).workspaceCompanyId)).limit(1); if (current[0]) await db.update(schema.settings).set(values).where(eq(schema.settings.companyId, workspaceIdentity(ctx).workspaceCompanyId)); else await db.insert(schema.settings).values({ companyName: "", ...values }); ctx.invalidateQueries(); return { ok: true }; }}),

  startTimer: defineAction({ request: z.object({ jobId: z.number().int().positive(), crewMember: z.string().trim().max(160).default(""), note: z.string().trim().max(500).default("") }), response: z.object({ id: z.number() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const active = await db.select().from(schema.timeEntries).where(and(eq(schema.timeEntries.jobId, args.jobId))).orderBy(desc(schema.timeEntries.startedAt)); const existing = active.find((row) => !row.endedAt); if (existing) return { id: existing.id }; const rows = await db.insert(schema.timeEntries).values({ jobId: args.jobId, crewMember: args.crewMember, startedAt: new Date(), note: args.note, createdAt: new Date() }).returning({ id: schema.timeEntries.id }); const made = rows[0]; if (!made) throw new Error("Could not start timer."); ctx.invalidateQueries(); return { id: made.id }; }}),
  stopTimer: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { await ctx.db<typeof schema>().update(schema.timeEntries).set({ endedAt: new Date() }).where(eq(schema.timeEntries.id, args.id)); ctx.invalidateQueries(); return { ok: true }; }}),
  deleteTimeEntry: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { await ctx.db<typeof schema>().delete(schema.timeEntries).where(eq(schema.timeEntries.id, args.id)); ctx.invalidateQueries(); return { ok: true }; }}),
  addReceipt: defineAction({ request: z.object({ jobId: z.number().int().positive(), vendor: z.string().trim().max(160), amount: z.string().trim().min(1).max(80), purchaseDate: z.string().max(10), note: z.string().trim().max(1000), filename: z.string().min(1).max(240), contentType: z.enum(["image/jpeg", "image/png", "image/webp"]), dataBase64: z.string().min(1).max(20_000_000) }), response: z.object({ id: z.number() }), async handler(ctx, args) { const key = `receipts/${args.jobId}/${crypto.randomUUID()}`; await ctx.blobs.put(key, Buffer.from(args.dataBase64, "base64"), { contentType: args.contentType }); const rows = await ctx.db<typeof schema>().insert(schema.receipts).values({ jobId: args.jobId, vendor: args.vendor, amount: normalizeMoney(args.amount, "0.00"), purchaseDate: args.purchaseDate, note: args.note, blobKey: key, filename: args.filename, contentType: args.contentType, createdAt: new Date() }).returning({ id: schema.receipts.id }); const made = rows[0]; if (!made) throw new Error("Could not save receipt."); ctx.invalidateQueries(); return { id: made.id }; }}),
  deleteReceipt: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = ctx.db<typeof schema>(); const rows = await db.select().from(schema.receipts).where(eq(schema.receipts.id, args.id)).limit(1); const row = rows[0]; if (row) { await db.delete(schema.receipts).where(eq(schema.receipts.id, args.id)); await ctx.blobs.delete(row.blobKey); } ctx.invalidateQueries(); return { ok: true }; }}),
  saveCrewTask: defineAction({ request: z.object({ id: z.number().int().positive().nullable().default(null), jobId: z.number().int().positive(), text: z.string().trim().min(1).max(500), completed: z.boolean().default(false) }), response: z.object({ id: z.number() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); if (args.id) { await db.update(schema.crewTasks).set({ text: args.text, completed: args.completed, updatedAt: new Date() }).where(eq(schema.crewTasks.id, args.id)); ctx.invalidateQueries(); return { id: args.id }; } const rows = await db.insert(schema.crewTasks).values({ jobId: args.jobId, text: args.text, completed: args.completed, createdAt: new Date(), updatedAt: new Date() }).returning({ id: schema.crewTasks.id }); const made = rows[0]; if (!made) throw new Error("Could not save task."); ctx.invalidateQueries(); return { id: made.id }; }}),
  deleteCrewTask: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { await ctx.db<typeof schema>().delete(schema.crewTasks).where(eq(schema.crewTasks.id, args.id)); ctx.invalidateQueries(); return { ok: true }; }}),
  addVoiceNote: defineAction({ request: z.object({ jobId: z.number().int().positive(), title: z.string().trim().max(160), filename: z.string().min(1).max(240), contentType: z.string().min(1).max(100), durationSeconds: z.number().int().min(0).max(600), dataBase64: z.string().min(1).max(20_000_000) }), response: z.object({ id: z.number() }), async handler(ctx, args) { const key = `voice/${args.jobId}/${crypto.randomUUID()}`; await ctx.blobs.put(key, Buffer.from(args.dataBase64, "base64"), { contentType: args.contentType }); const rows = await ctx.db<typeof schema>().insert(schema.voiceNotes).values({ jobId: args.jobId, title: args.title, blobKey: key, filename: args.filename, contentType: args.contentType, durationSeconds: args.durationSeconds, createdAt: new Date() }).returning({ id: schema.voiceNotes.id }); const made = rows[0]; if (!made) throw new Error("Could not save voice note."); ctx.invalidateQueries(); return { id: made.id }; }}),
  deleteVoiceNote: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = ctx.db<typeof schema>(); const rows = await db.select().from(schema.voiceNotes).where(eq(schema.voiceNotes.id, args.id)).limit(1); const row = rows[0]; if (row) { await db.delete(schema.voiceNotes).where(eq(schema.voiceNotes.id, args.id)); await ctx.blobs.delete(row.blobKey); } ctx.invalidateQueries(); return { ok: true }; }}),
  addPayment: defineAction({ request: z.object({ invoiceId: z.number().int().positive(), amount: z.string().trim().min(1).max(80), paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), method: z.string().trim().max(80), note: z.string().trim().max(500) }), response: z.object({ id: z.number() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const rows = await db.insert(schema.payments).values({ ...args, amount: normalizeMoney(args.amount, "0.00"), createdAt: new Date() }).returning({ id: schema.payments.id }); const made = rows[0]; if (!made) throw new Error("Could not save payment."); const invoiceRows = await db.select().from(schema.invoices).where(eq(schema.invoices.id, args.invoiceId)).limit(1); const inv = invoiceRows[0]; if (inv) { const wasPaid = inv.status === "paid"; const payments = await db.select().from(schema.payments).where(eq(schema.payments.invoiceId, inv.id)); const paid = payments.reduce((sum, p) => sum + Number(p.amount.replace(/[^0-9.-]/g, "") || 0), 0); const total = Number(inv.total.replace(/[^0-9.-]/g, "") || 0); const nowPaid = paid >= total && total > 0; if (nowPaid) await db.update(schema.invoices).set({ status: "paid", updatedAt: new Date() }).where(eq(schema.invoices.id, inv.id)); else await db.update(schema.invoices).set({ updatedAt: new Date() }).where(eq(schema.invoices.id, inv.id)); /* Partial payments bump updatedAt too: the client-link PDF caches key on it, so any payment change must invalidate the cached render (Danny 2026-10-12). */
      // Chunk D push: invoice just paid in full.
      if (nowPaid && !wasPaid) {
        try {
          const label = inv.invoiceNumber || `INV-${inv.id}`;
          const amount = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(total);
          await sendPushToCompany(db, inv.companyId, {
            titleEn: `Invoice ${label} paid`, titleEs: `Factura ${label} pagada`,
            bodyEn: `${inv.clientName} — ${amount}`, bodyEs: `${inv.clientName} — ${amount}`,
            url: "/app/",
          });
        } catch { /* push is best-effort */ }
      }
    } ctx.invalidateQueries(); return { id: made.id }; }}),
  deletePayment: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = ctx.db<typeof schema>(); const payment = (await db.select().from(schema.payments).where(eq(schema.payments.id, args.id)).limit(1))[0]; await db.delete(schema.payments).where(eq(schema.payments.id, args.id)); if (payment) await db.update(schema.invoices).set({ updatedAt: new Date() }).where(eq(schema.invoices.id, payment.invoiceId)); /* Bump the parent invoice's updatedAt: the client-link PDF caches key on it, so a deleted payment invalidates the cached render (Danny 2026-10-12). */ ctx.invalidateQueries(); return { ok: true }; }}),
  updateInvoiceRecurrence: defineAction({ request: z.object({ id: z.number().int().positive(), recurringFrequency: z.enum(["none", "daily", "weekly", "monthly", "quarterly"]), nextDueDate: z.string().max(10), recurringEndDate: z.string().max(10).default("") }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db=ctx.db<typeof schema>(); const row=(await db.select().from(schema.invoices).where(eq(schema.invoices.id,args.id)).limit(1))[0]; if(!row)throw new Error("Invoice not found."); await db.update(schema.invoices).set({ recurringFrequency: args.recurringFrequency, nextDueDate: args.recurringFrequency === "none" ? "" : args.nextDueDate, recurringEndDate: args.recurringFrequency === "none" ? "" : args.recurringEndDate, recurringCancelled: args.recurringFrequency === "none", seriesId: row.seriesId ?? row.id, parentInvoiceId: null, updatedAt: new Date() }).where(eq(schema.invoices.id, args.id)); ctx.invalidateQueries(); return { ok: true }; }}),
  cancelRecurringInvoice: defineAction({request:z.object({id:z.number().int().positive()}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{await ctx.db<typeof schema>().update(schema.invoices).set({recurringCancelled:true,recurringFrequency:"none",nextDueDate:"",updatedAt:new Date()}).where(eq(schema.invoices.id,args.id));ctx.invalidateQueries();return{ok:true};}}),
  generateRecurringInvoice: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ invoiceId: z.number() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const row=(await db.select().from(schema.invoices).where(eq(schema.invoices.id,args.id)).limit(1))[0]; if(!row||row.recurringFrequency==="none"||row.recurringCancelled)throw new Error("Recurring invoice not found."); const issue=row.nextDueDate||new Date().toISOString().slice(0,10); if(row.recurringEndDate&&issue>row.recurringEndDate)throw new Error("Recurring series has ended."); const seriesId=row.seriesId??row.id; const existing=(await db.select().from(schema.invoices)).find(i=>i.seriesId===seriesId&&i.issueDate===issue&&i.parentInvoiceId===row.id); if(existing)return{invoiceId:existing.id}; const next=advanceRecurringDate(issue,row.recurringFrequency); const madeRows=await db.insert(schema.invoices).values({companyId:row.companyId,invoiceNumber:await nextInvoiceNumber(db, row.companyId),quoteId:null,jobId:row.jobId,clientId:row.clientId,clientName:row.clientName,clientPhone:row.clientPhone,clientEmail:row.clientEmail,jobAddress:row.jobAddress,jobType:row.jobType,lineItemsJson:row.lineItemsJson,subtotal:row.subtotal,discountType:row.discountType,discountValue:row.discountValue,taxType:row.taxType,taxValue:row.taxValue,total:row.total,cardPaymentsEnabled:row.cardPaymentsEnabled,cardFeeEnabled:row.cardFeeEnabled,cardFeeCents:row.cardFeeCents,footnote:row.footnote,issueDate:issue,dueDate:issue,status:"draft",recurringFrequency:"none",nextDueDate:"",seriesId,parentInvoiceId:row.id,theme:row.theme,font:row.font,accentColor:row.accentColor,customizeJson:row.customizeJson,createdAt:new Date(),updatedAt:new Date()}).returning({id:schema.invoices.id}); const made=madeRows[0];if(!made)throw new Error("Could not generate invoice.");const ended=Boolean(row.recurringEndDate&&next>row.recurringEndDate);await db.update(schema.invoices).set({nextDueDate:ended?"":next,recurringCancelled:ended,recurringFrequency:ended?"none":row.recurringFrequency,updatedAt:new Date()}).where(eq(schema.invoices.id,row.id));ctx.invalidateQueries();return{invoiceId:made.id};} }),
  processRecurringInvoices: defineAction({request:z.object({runDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).default("")}),response:z.object({generated:z.number()}),async handler(ctx,args){const db=ctx.db<typeof schema>();const today=args.runDate||new Date().toISOString().slice(0,10);const rows=await db.select().from(schema.invoices);let generated=0;for(const row of rows.filter(i=>i.parentInvoiceId===null&&i.recurringFrequency!=="none"&&!i.recurringCancelled&&i.nextDueDate&&i.nextDueDate<=today)){const issue=row.nextDueDate;if(row.recurringEndDate&&issue>row.recurringEndDate){await db.update(schema.invoices).set({recurringFrequency:"none",recurringCancelled:true,nextDueDate:"",updatedAt:new Date()}).where(eq(schema.invoices.id,row.id));continue;}const seriesId=row.seriesId??row.id;const existing=rows.find(i=>i.seriesId===seriesId&&i.issueDate===issue&&i.parentInvoiceId===row.id);if(!existing){await db.insert(schema.invoices).values({companyId:row.companyId,quoteId:null,jobId:row.jobId,clientId:row.clientId,clientName:row.clientName,clientPhone:row.clientPhone,clientEmail:row.clientEmail,jobAddress:row.jobAddress,jobType:row.jobType,lineItemsJson:row.lineItemsJson,subtotal:row.subtotal,discountType:row.discountType,discountValue:row.discountValue,taxType:row.taxType,taxValue:row.taxValue,total:row.total,cardPaymentsEnabled:row.cardPaymentsEnabled,cardFeeEnabled:row.cardFeeEnabled,cardFeeCents:row.cardFeeCents,footnote:row.footnote,issueDate:issue,dueDate:issue,status:"draft",recurringFrequency:"none",nextDueDate:"",seriesId,parentInvoiceId:row.id,theme:row.theme,font:row.font,accentColor:row.accentColor,customizeJson:row.customizeJson,createdAt:new Date(),updatedAt:new Date()});generated++;}const next=advanceRecurringDate(issue,row.recurringFrequency === "none" ? "monthly" : row.recurringFrequency);const ended=Boolean(row.recurringEndDate&&next>row.recurringEndDate);await db.update(schema.invoices).set({nextDueDate:ended?"":next,recurringCancelled:ended,recurringFrequency:ended?"none":row.recurringFrequency,updatedAt:new Date()}).where(eq(schema.invoices.id,row.id));}if(generated)ctx.invalidateQueries();return{generated};} }),
  saveCertificate: defineAction({ request: z.object({ jobId: z.number().int().positive(), completionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), warrantyTerms: z.string().trim().max(5000) }), response: z.object({ id: z.number() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const rows = await db.select().from(schema.completionCertificates).where(eq(schema.completionCertificates.jobId, args.jobId)).limit(1); const row = rows[0]; let id:number; if (row) { await db.update(schema.completionCertificates).set({ completionDate: args.completionDate, warrantyTerms: args.warrantyTerms, updatedAt: new Date() }).where(eq(schema.completionCertificates.id, row.id)); id=row.id; } else { const madeRows = await db.insert(schema.completionCertificates).values({ ...args, createdAt: new Date(), updatedAt: new Date() }).returning({ id: schema.completionCertificates.id }); const made = madeRows[0]; if (!made) throw new Error("Could not save certificate."); id=made.id; } const job=(await db.select().from(schema.jobs).where(eq(schema.jobs.id,args.jobId)).limit(1))[0]; const existing=(await db.select().from(schema.warranties).where(eq(schema.warranties.jobId,args.jobId)).limit(1))[0]; const expiry=new Date(`${args.completionDate}T12:00:00`);expiry.setMonth(expiry.getMonth()+12);const warranty={clientId:job?.clientId??null,terms:args.warrantyTerms,startDate:args.completionDate,durationMonths:12,expiryDate:expiry.toISOString().slice(0,10),updatedAt:new Date()};if(existing)await db.update(schema.warranties).set(warranty).where(eq(schema.warranties.id,existing.id));else await db.insert(schema.warranties).values({jobId:args.jobId,...warranty,createdAt:new Date()});ctx.invalidateQueries();return { id }; }}),
  listAppointments: defineAction({ request: z.object({}), response: z.object({ appointments: z.array(appointmentSchema) }), async handler(ctx) { const rows = await ctx.db<typeof schema>().select().from(schema.appointments).where(eq(schema.appointments.companyId, workspaceIdentity(ctx).workspaceCompanyId)).orderBy(schema.appointments.startsAt); return { appointments: rows.map((row) => ({ id: row.id, jobId: row.jobId, clientId: row.clientId, clientName: row.clientName, clientPhone: row.clientPhone, startsAt: row.startsAt, notes: row.notes, exteriorWork: row.exteriorWork, status: row.status, crewMember: row.crewMember, etaMinutes: row.etaMinutes, hasShareLink: !!row.shareTokenHash })) }; }}),
  saveAppointment: defineAction({ request: z.object({ id: z.number().int().positive().nullable().default(null), jobId: z.number().int().positive().nullable().default(null), clientId: z.number().int().positive().nullable().default(null), clientName: z.string().trim().min(1).max(160), clientPhone: z.string().trim().max(80), startsAt: z.string().min(1).max(40), notes: z.string().trim().max(2000), exteriorWork: z.boolean().default(false), status: z.enum(["scheduled", "confirmed", "on_my_way", "arrived", "completed", "cancelled"]).default("scheduled"), crewMember: z.string().trim().max(120).default(""), etaMinutes: z.number().int().min(1).max(480).nullable().default(null) }), response: z.object({ id: z.number() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const companyId = workspaceIdentity(ctx).workspaceCompanyId; const now = new Date(); if (args.id) { const existing = (await db.select().from(schema.appointments).where(and(eq(schema.appointments.id, args.id), eq(schema.appointments.companyId, companyId))).limit(1))[0]; if (!existing) throw new Error("Appointment not found."); await db.update(schema.appointments).set({ jobId: args.jobId, clientId: args.clientId, clientName: args.clientName, clientPhone: args.clientPhone, startsAt: args.startsAt, notes: args.notes, exteriorWork: args.exteriorWork, status: args.status, crewMember: args.crewMember, etaMinutes: args.etaMinutes, updatedAt: now }).where(eq(schema.appointments.id, args.id)); ctx.invalidateQueries(); return { id: args.id }; } const rows = await db.insert(schema.appointments).values({ companyId, jobId: args.jobId, clientId: args.clientId, clientName: args.clientName, clientPhone: args.clientPhone, startsAt: args.startsAt, notes: args.notes, exteriorWork: args.exteriorWork, status: args.status, crewMember: args.crewMember, etaMinutes: args.etaMinutes, createdAt: now, updatedAt: now }).returning({ id: schema.appointments.id }); const made = rows[0]; if (!made) throw new Error("Could not save appointment."); ctx.invalidateQueries(); return { id: made.id }; }}),
  // Batch 5 #5: bulk shift — move every non-cancelled appointment on one
  // local date by a whole number of days (weather weeks), keeping each
  // appointment's time of day. startsAt is a local datetime string, so
  // the shift rewrites only the date portion (computed at UTC noon to
  // stay DST-safe).
  bulkShiftAppointments: defineAction({ request: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), days: z.number().int().min(-30).max(30) }), response: z.object({ moved: z.number(), newDate: z.string() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const companyId = workspaceIdentity(ctx).workspaceCompanyId; const shiftedDate = (date: string, days: number) => { const dt = new Date(`${date}T12:00:00Z`); dt.setUTCDate(dt.getUTCDate() + days); return dt.toISOString().slice(0, 10); }; const newDate = shiftedDate(args.date, args.days); if (args.days === 0) return { moved: 0, newDate }; const rows = await db.select().from(schema.appointments).where(eq(schema.appointments.companyId, companyId)); const targets = rows.filter((row) => row.startsAt.slice(0, 10) === args.date && row.status !== "cancelled"); const now = new Date(); for (const row of targets) { await db.update(schema.appointments).set({ startsAt: newDate + row.startsAt.slice(10), updatedAt: now }).where(eq(schema.appointments.id, row.id)); } if (targets.length) ctx.invalidateQueries(); return { moved: targets.length, newDate }; }}),
  deleteAppointment: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { await ctx.db<typeof schema>().delete(schema.appointments).where(and(eq(schema.appointments.id, args.id), eq(schema.appointments.companyId, workspaceIdentity(ctx).workspaceCompanyId))); ctx.invalidateQueries(); return { ok: true }; }}),
  // Phase 3: On My Way — shareable ETA/status page (no live maps).
  shareOnMyWay: defineAction({ request: z.object({ appointmentId: z.number().int().positive() }), response: z.object({ token: z.string(), route: z.string() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const companyId = workspaceIdentity(ctx).workspaceCompanyId; const appt = (await db.select().from(schema.appointments).where(and(eq(schema.appointments.id, args.appointmentId), eq(schema.appointments.companyId, companyId))).limit(1))[0]; if (!appt) throw new Error("Appointment not found."); const token = `${crypto.randomUUID().replace(/-/g, "")}${crypto.randomUUID().replace(/-/g, "")}`; const hash = await hashPortalToken(token); await db.update(schema.appointments).set({ shareTokenHash: hash, shareTokenHint: token.slice(-6), updatedAt: new Date() }).where(eq(schema.appointments.id, appt.id)); ctx.invalidateQueries(); return { token, route: `#onmyway=${encodeURIComponent(token)}` }; } }),
  revokeOnMyWay: defineAction({ request: z.object({ appointmentId: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = ctx.db<typeof schema>(); const companyId = workspaceIdentity(ctx).workspaceCompanyId; await db.update(schema.appointments).set({ shareTokenHash: null, shareTokenHint: "", updatedAt: new Date() }).where(and(eq(schema.appointments.id, args.appointmentId), eq(schema.appointments.companyId, companyId))); ctx.invalidateQueries(); return { ok: true }; } }),
  getOnMyWayStatus: defineAction({ request: z.object({ token: z.string().min(32).max(200) }), response: z.object({ clientName: z.string(), jobType: z.string(), jobAddress: z.string(), status: z.string(), etaMinutes: z.number().nullable(), crewMember: z.string(), updatedAt: z.string() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const hash = await hashPortalToken(args.token); const appt = (await db.select().from(schema.appointments).where(eq(schema.appointments.shareTokenHash, hash)).limit(1))[0]; if (!appt) throw new Error("This link is no longer active."); const job = appt.jobId ? (await db.select({ jobType: schema.jobs.jobType, jobAddress: schema.jobs.jobAddress }).from(schema.jobs).where(eq(schema.jobs.id, appt.jobId)).limit(1))[0] : null; return { clientName: appt.clientName, jobType: job?.jobType ?? "", jobAddress: job?.jobAddress ?? "", status: appt.status, etaMinutes: appt.etaMinutes, crewMember: appt.crewMember, updatedAt: appt.updatedAt.toISOString() }; } }),
  updateOnMyWay: defineAction({ request: z.object({ appointmentId: z.number().int().positive(), status: z.enum(["scheduled", "confirmed", "on_my_way", "arrived", "completed", "cancelled"]), etaMinutes: z.number().int().min(1).max(480).nullable().default(null) }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = ctx.db<typeof schema>(); const companyId = workspaceIdentity(ctx).workspaceCompanyId; const appt = (await db.select().from(schema.appointments).where(and(eq(schema.appointments.id, args.appointmentId), eq(schema.appointments.companyId, companyId))).limit(1))[0]; if (!appt) throw new Error("Appointment not found."); await db.update(schema.appointments).set({ status: args.status, etaMinutes: args.etaMinutes, updatedAt: new Date() }).where(eq(schema.appointments.id, appt.id)); if (appt.jobId && (args.status === "on_my_way" || args.status === "arrived")) { const etaText = args.etaMinutes ? ` (~${args.etaMinutes} min)` : ""; const en = args.status === "on_my_way" ? `On the way${etaText}` : "Arrived on site"; const es = args.status === "on_my_way" ? `En camino${etaText}` : "Llegó al sitio"; await logJobSystemMessage(db, appt.jobId, en, es); } ctx.invalidateQueries(); return { ok: true }; } }),
  listLeads: defineAction({ request: z.object({}), response: z.object({ leads: z.array(leadSchema), winRate: z.number() }), async handler(ctx) { const rows = await ctx.db<typeof schema>().select().from(schema.leads).orderBy(desc(schema.leads.score), desc(schema.leads.updatedAt)); const decided = rows.filter((row) => row.stage === "won" || row.stage === "lost"); const won = decided.filter((row) => row.stage === "won").length; return { leads: rows.map((row) => ({ id: row.id, name: row.name, phone: row.phone, email: row.email, address: row.address, serviceType: row.serviceType, preferredContactTime: row.preferredContactTime, source: row.source, notes: row.notes, stage: row.stage, estimatedValue: row.estimatedValue, projectSize: row.projectSize, engagement: row.engagement, score: row.score, clientId: row.clientId, quoteId: row.quoteId, createdAt: row.createdAt.toISOString() })), winRate: decided.length ? Math.round((won / decided.length) * 100) : 0 }; }}),
  saveLead: defineAction({ request: z.object({ name: z.string().trim().min(1).max(160), phone: z.string().trim().max(80), source: z.string().trim().max(160), notes: z.string().trim().max(2000), projectSize: z.enum(["small","medium","large"]).default("medium"), engagement: z.enum(["slow","normal","fast"]).default("normal"), serviceType: z.string().trim().max(120).default(""), estimatedValue: z.string().trim().max(80).optional() }), response: z.object({ id: z.number(), score: z.number() }), async handler(ctx, args) { const source=args.source.toLowerCase(); const service=args.serviceType.toLowerCase(); const score=Math.min(100,(args.projectSize==="large"?35:args.projectSize==="medium"?24:12)+(args.engagement==="fast"?30:args.engagement==="normal"?18:8)+(/referral|google|website/.test(source)?20:10)+(/kitchen|bath|addition|remodel|paint/.test(service)?15:8)); const db = ctx.db<typeof schema>(); const rows = await db.insert(schema.leads).values({ ...args, estimatedValue: normalizeMoney(args.estimatedValue ?? "", "0"), score, stage: "new", createdAt: new Date(), updatedAt: new Date() }).returning({ id: schema.leads.id }); const made = rows[0]; if (!made) throw new Error("Could not save lead."); await logLeadActivity(db, made.id, "system", "Lead created"); ctx.invalidateQueries(); return { id: made.id, score }; }}),
  updateLeadStage: defineAction({ request: z.object({ id: z.number().int().positive(), stage: leadStageSchema }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = ctx.db<typeof schema>(); const existing = (await db.select({ stage: schema.leads.stage }).from(schema.leads).where(eq(schema.leads.id, args.id)).limit(1))[0]; await db.update(schema.leads).set({ stage: args.stage, updatedAt: new Date() }).where(eq(schema.leads.id, args.id)); if (existing && existing.stage !== args.stage) await logLeadActivity(db, args.id, "stage", `Stage: ${existing.stage} → ${args.stage}`); ctx.invalidateQueries(); return { ok: true }; }}),
  // 0087 (Office CRM): full lead edit from the office pipeline/detail views.
  updateLead: defineAction({ request: z.object({ id: z.number().int().positive(), name: z.string().trim().min(1).max(160), phone: z.string().trim().max(80).default(""), email: z.string().trim().max(200).default(""), address: z.string().trim().max(240).default(""), serviceType: z.string().trim().max(120).default(""), source: z.string().trim().max(160).default(""), notes: z.string().trim().max(2000).default(""), projectSize: z.enum(["small","medium","large"]).default("medium"), engagement: z.enum(["slow","normal","fast"]).default("normal"), estimatedValue: z.string().trim().max(80).default("0") }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = ctx.db<typeof schema>(); const lead = (await db.select({ id: schema.leads.id }).from(schema.leads).where(eq(schema.leads.id, args.id)).limit(1))[0]; if (!lead) throw new Error("Lead not found."); await db.update(schema.leads).set({ name: args.name, phone: args.phone, email: args.email, address: args.address, serviceType: args.serviceType, source: args.source, notes: args.notes, projectSize: args.projectSize, engagement: args.engagement, estimatedValue: normalizeMoney(args.estimatedValue, "0"), updatedAt: new Date() }).where(eq(schema.leads.id, args.id)); ctx.invalidateQueries(); return { ok: true }; }}),
  deleteLead: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = ctx.db<typeof schema>(); // Activities cascade on the FK; sweep them explicitly too so the
  // timeline never outlives the lead even on a connection without FK
  // enforcement enabled.
  await db.delete(schema.leadActivities).where(eq(schema.leadActivities.leadId, args.id)); await db.delete(schema.leads).where(eq(schema.leads.id, args.id)); ctx.invalidateQueries(); return { ok: true }; }}),
  getLeadActivities: defineAction({ request: z.object({ leadId: z.number().int().positive() }), response: z.object({ activities: z.array(leadActivitySchema) }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const rows = await db.select().from(schema.leadActivities).where(eq(schema.leadActivities.leadId, args.leadId)).orderBy(desc(schema.leadActivities.createdAt), desc(schema.leadActivities.id)); return { activities: rows.map((row) => ({ id: row.id, leadId: row.leadId, kind: row.kind, body: row.body, createdAt: row.createdAt.toISOString() })) }; }}),
  addLeadActivity: defineAction({ request: z.object({ leadId: z.number().int().positive(), kind: z.enum(["note", "call", "email", "text"]), body: z.string().trim().min(1).max(4000) }), response: z.object({ id: z.number() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const lead = (await db.select({ id: schema.leads.id }).from(schema.leads).where(eq(schema.leads.id, args.leadId)).limit(1))[0]; if (!lead) throw new Error("Lead not found."); const rows = await db.insert(schema.leadActivities).values({ leadId: args.leadId, kind: args.kind, body: args.body, createdAt: new Date() }).returning({ id: schema.leadActivities.id }); const made = rows[0]; if (!made) throw new Error("Could not save activity."); ctx.invalidateQueries(); return { id: made.id }; }}),
  // 0087 (Office CRM): one-tap conversion — the lead becomes a client (with
  // its REAL email + address, unlike prepareLeadQuote) and a job, and the
  // lead is marked won. Guard: converting twice throws a clear error
  // instead of creating duplicate clients/jobs — a prior conversion is
  // detected by its "Converted to client + job" system activity.
  convertLeadToJob: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ clientId: z.number(), jobId: z.number() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const lead = (await db.select().from(schema.leads).where(eq(schema.leads.id, args.id)).limit(1))[0]; if (!lead) throw new Error("Lead not found."); const prior = (await db.select({ id: schema.leadActivities.id }).from(schema.leadActivities).where(and(eq(schema.leadActivities.leadId, lead.id), eq(schema.leadActivities.kind, "system"), eq(schema.leadActivities.body, "Converted to client + job"))).limit(1))[0]; if (prior) throw new Error("This lead has already been converted to a job."); const clientId = await upsertClient(ctx, { clientId: lead.clientId, name: lead.name, phone: lead.phone, email: lead.email, address: lead.address }); if (!clientId) throw new Error("Could not create client."); const now = new Date(); const jobRows = await db.insert(schema.jobs).values({ companyId: lead.companyId, clientId, clientName: lead.name, clientPhone: lead.phone, clientEmail: lead.email, jobAddress: lead.address, jobType: lead.serviceType, notes: lead.notes, jobDate: now.toISOString().slice(0, 10), createdAt: now, updatedAt: now }).returning({ id: schema.jobs.id }); const job = jobRows[0]; if (!job) throw new Error("Could not create job."); await db.update(schema.leads).set({ stage: "won", clientId, updatedAt: now }).where(eq(schema.leads.id, lead.id)); await logLeadActivity(db, lead.id, "system", "Converted to client + job"); ctx.invalidateQueries(); return { clientId, jobId: job.id }; }}),
  // 0087 (Office CRM): the office home dashboard — pipeline, money, and
  // follow-up aggregates in one call. Money math mirrors getDashboard
  // (payments summed by paymentDate month; outstanding = invoice totals
  // minus payments, floored per invoice at 0).
  getOfficeDashboard: defineAction({ request: z.object({}), response: z.object({ pipelineValue: z.number(), openLeads: z.number(), leadsByStage: z.object({ new: z.number(), contacted: z.number(), quoted: z.number(), won: z.number(), lost: z.number() }), activeJobs: z.number(), invoicedMonth: z.number(), collectedMonth: z.number(), outstanding: z.number(), overdueInvoices: z.array(z.object({ id: z.number(), invoiceNumber: z.string(), clientName: z.string(), total: z.string(), dueDate: z.string() })), followUps: z.array(z.object({ id: z.number(), note: z.string(), reminderDate: z.string(), jobId: z.number().nullable(), clientId: z.number().nullable() })), recentActivity: z.array(z.object({ id: z.number(), leadId: z.number(), leadName: z.string(), kind: leadActivityKindSchema, body: z.string(), createdAt: z.string() })) }), async handler(ctx) { const db = ctx.db<typeof schema>(); const [leadRows, jobRows, invoiceRows, paymentRows, noteRows, activityRows] = await Promise.all([db.select().from(schema.leads), db.select().from(schema.jobs), db.select().from(schema.invoices), db.select().from(schema.payments), db.select().from(schema.internalNotes).orderBy(schema.internalNotes.reminderDate), db.select().from(schema.leadActivities).orderBy(desc(schema.leadActivities.createdAt), desc(schema.leadActivities.id)).limit(10)]); const now = new Date(); const today = now.toISOString().slice(0, 10); const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime(); const money = (value: string) => Number(String(value).replace(/[^0-9.-]/g, "") || 0); const open = leadRows.filter((row) => row.stage !== "won" && row.stage !== "lost"); const pipelineValue = open.reduce((sum, row) => sum + money(row.estimatedValue), 0); const leadsByStage = { new: 0, contacted: 0, quoted: 0, won: 0, lost: 0 }; for (const row of leadRows) leadsByStage[row.stage]++; const invoicedMonth = invoiceRows.filter((row) => row.issueDate && new Date(`${row.issueDate}T12:00:00`).getTime() >= monthStart).reduce((sum, row) => sum + money(row.total), 0); const collectedMonth = paymentRows.filter((p) => new Date(`${p.paymentDate}T12:00:00`).getTime() >= monthStart).reduce((sum, p) => sum + money(p.amount), 0); const outstanding = invoiceRows.reduce((sum, invoice) => { const paid = paymentRows.filter((p) => p.invoiceId === invoice.id).reduce((s, p) => s + money(p.amount), 0); return sum + Math.max(0, money(invoice.total) - paid); }, 0); const leadNameById = new Map(leadRows.map((row) => [row.id, row.name])); return { pipelineValue, openLeads: open.length, leadsByStage, activeJobs: jobRows.filter((row) => !row.completedAt).length, invoicedMonth, collectedMonth, outstanding, overdueInvoices: invoiceRows.filter((row) => isInvoiceOverdue(row, paymentRows.filter((p) => p.invoiceId === row.id).reduce((s, p) => s + money(p.amount), 0), today)).map((row) => ({ id: row.id, invoiceNumber: row.invoiceNumber, clientName: row.clientName, total: row.total, dueDate: row.dueDate })), followUps: noteRows.filter((row) => !row.completed && row.reminderDate && row.reminderDate <= today).map((row) => ({ id: row.id, note: row.note, reminderDate: row.reminderDate, jobId: row.jobId, clientId: row.clientId })), recentActivity: activityRows.map((row) => ({ id: row.id, leadId: row.leadId, leadName: leadNameById.get(row.leadId) ?? "", kind: row.kind, body: row.body, createdAt: row.createdAt.toISOString() })) }; }}),
  // 0087 (Office CRM): global office search across leads, clients, and jobs.
  // ---------------------------------------------------------------------
  // Wave 1 (Office): Production Board, follow-up queue, automation
  // recipes, budget-vs-actual, unified timelines. Helpers live in
  // server/src/wave1.ts. Money leaves these payloads only through
  // applyAccessShaping (seeMoney off blanks board/budget/queue amounts
  // and scrubs timeline amounts, exactly like the job/invoice shapes).
  // ---------------------------------------------------------------------
  getProductionBoard: defineAction({
    request: z.object({}),
    response: z.object({
      stages: z.array(z.object({ key: productionStageSchema, label: z.string() })),
      jobs: z.array(boardJobSchema),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const identity = workspaceIdentity(ctx);
      const companyId = identity.workspaceCompanyId;
      const jobRows = await db.select().from(schema.jobs).where(eq(schema.jobs.companyId, companyId)).orderBy(desc(schema.jobs.updatedAt));
      const activity = await jobLastActivity(db, companyId, jobRows.map((j) => j.id));
      const reviewByJob = new Map<number, string>();
      if (jobRows.length) {
        const reviewLogs = await db.select({ entityId: schema.automationLogs.entityId, sentAt: schema.automationLogs.sentAt }).from(schema.automationLogs)
          .where(and(eq(schema.automationLogs.kind, "review"), eq(schema.automationLogs.channel, "email"), inArray(schema.automationLogs.entityId, jobRows.map((j) => j.id))))
          .orderBy(desc(schema.automationLogs.sentAt));
        for (const log of reviewLogs) if (!reviewByJob.has(log.entityId)) reviewByJob.set(log.entityId, log.sentAt.toISOString());
      }
      const nowMs = Date.now();
      const jobs = [];
      for (const job of jobRows) {
        const budget = await jobBudget(db, job);
        const last = activity.get(job.id) ?? job.updatedAt;
        const idleDays = Math.max(0, Math.floor((nowMs - last.getTime()) / 86_400_000));
        jobs.push({
          id: job.id, clientId: job.clientId, clientName: job.clientName, jobType: job.jobType, jobAddress: job.jobAddress, jobDate: job.jobDate,
          productionStage: job.productionStage,
          contractSum: moneyString(budget.contract), invoiced: moneyString(budget.invoiced), paid: moneyString(budget.paid),
          marginPercent: budget.marginPercent, lowMargin: budget.lowMargin, hasCosts: budget.hasCosts,
          lastActivityAt: last.toISOString(), idleDays,
          stuck: idleDays >= 7 && job.productionStage !== "complete" && job.productionStage !== "paid_in_full",
          reviewRequestedAt: reviewByJob.get(job.id) ?? null,
        });
      }
      return { stages: PRODUCTION_STAGES.map((key) => ({ key, label: PRODUCTION_STAGE_LABELS[key] })), jobs };
    },
  }),

  setJobProductionStage: defineAction({
    request: z.object({ jobId: z.number().int().positive(), stage: productionStageSchema }),
    response: z.object({ ok: z.literal(true), stage: productionStageSchema, reviewFollowUp: z.enum(["emailed", "queued", "already", "none"]) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const identity = workspaceIdentity(ctx);
      const job = (await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.jobId)).limit(1))[0];
      if (!job) throw new Error("Job not found.");
      const from = job.productionStage;
      const to = args.stage;
      let reviewFollowUp: "emailed" | "queued" | "already" | "none" = "none";
      if (from !== to) {
        const now = new Date();
        const patch: { productionStage: typeof to; updatedAt: Date; completedAt?: Date | null } = { productionStage: to, updatedAt: now };
        if ((to === "complete" || to === "paid_in_full") && !job.completedAt) patch.completedAt = now;
        if (to !== "complete" && to !== "paid_in_full" && job.completedAt) patch.completedAt = null;
        await db.update(schema.jobs).set(patch).where(eq(schema.jobs.id, job.id));
        await recordJobEvent(db, { companyId: job.companyId, jobId: job.id, kind: "stage", title: `Stage: ${PRODUCTION_STAGE_LABELS[from]} → ${PRODUCTION_STAGE_LABELS[to]}`, userId: identity.workspaceUserId });
        await logJobSystemMessage(db, job.id, `Production stage moved to ${PRODUCTION_STAGE_LABELS[to]}.`, `La etapa de producción cambió a ${PRODUCTION_STAGE_LABELS[to]}.`);
        // Recipe (job_review): entering Complete fires the review
        // request. The existing mechanism (sendJobReviewEmail) is
        // exactly-once per job; when it can't run (review email off,
        // no review link, no client email) the office gets a task
        // instead. Nothing else is ever auto-sent.
        if (to === "complete" && await automationEnabled(db, job.companyId, "job_review")) {
          const setting = (await db.select().from(schema.settings).where(eq(schema.settings.companyId, job.companyId)).limit(1))[0];
          let emailed = false;
          let already = false;
          if (setting?.reviewRequestsEnabled && (setting.reviewUrl || "").trim() && job.clientEmail) {
            try {
              emailed = await sendJobReviewEmail(ctx, db, { ...job, completedAt: patch.completedAt ?? job.completedAt }, "auto");
              already = !emailed;
            } catch { emailed = false; }
          }
          if (emailed) {
            reviewFollowUp = "emailed";
            await recordJobEvent(db, { companyId: job.companyId, jobId: job.id, kind: "automation", title: "Review request sent", body: "The review-request email went out automatically when the job was marked complete." });
          } else if (already) {
            reviewFollowUp = "already";
          } else {
            const created = await createFollowUp(db, { companyId: job.companyId, title: `Ask ${job.clientName} for a review`, body: "The job is complete. Send the client a review request (or turn on automatic review emails in Settings).", dueDate: todayKey(now), source: "automation", sourceKey: `review-task:job:${job.id}`, recipe: "job_review", jobId: job.id, clientId: job.clientId, createdByUserId: identity.workspaceUserId });
            reviewFollowUp = "queued";
            if (created !== null) {
              await recordJobEvent(db, { companyId: job.companyId, jobId: job.id, kind: "automation", title: "Review-request task queued", body: "A follow-up task was added to ask the client for a review." });
            }
          }
        }
      }
      ctx.invalidateQueries();
      return { ok: true as const, stage: to, reviewFollowUp };
    },
  }),

  getFollowUpQueue: defineAction({
    request: z.object({ includeDone: z.boolean().default(false) }),
    response: z.object({
      items: z.array(followUpItemSchema),
      members: z.array(z.object({ id: z.number(), name: z.string(), role: z.string() })),
      openCount: z.number(), overdueCount: z.number(), dueTodayCount: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const identity = workspaceIdentity(ctx);
      const companyId = identity.workspaceCompanyId;
      // The sweep is deduped and cheap; running it on load keeps the
      // queue fresh between hourly ticks.
      await runAutomationSweep(db, companyId).catch(() => ({ created: 0 }));
      const rows = await db.select().from(schema.followUps).where(eq(schema.followUps.companyId, companyId)).orderBy(asc(schema.followUps.dueDate), desc(schema.followUps.createdAt));
      const [memberRows, leadRows, jobRows, clientRows, invoiceRows, paymentRows, quoteRows] = await Promise.all([
        db.select({ id: schema.authUsers.id, name: schema.authUsers.name, role: schema.authUsers.role }).from(schema.authUsers).where(eq(schema.authUsers.companyId, companyId)),
        db.select({ id: schema.leads.id, name: schema.leads.name, stage: schema.leads.stage }).from(schema.leads).where(eq(schema.leads.companyId, companyId)),
        db.select({ id: schema.jobs.id, jobType: schema.jobs.jobType, clientName: schema.jobs.clientName }).from(schema.jobs).where(eq(schema.jobs.companyId, companyId)),
        db.select({ id: schema.clients.id, name: schema.clients.name }).from(schema.clients).where(eq(schema.clients.companyId, companyId)),
        db.select({ id: schema.invoices.id, invoiceNumber: schema.invoices.invoiceNumber, total: schema.invoices.total, status: schema.invoices.status }).from(schema.invoices).where(eq(schema.invoices.companyId, companyId)),
        db.select().from(schema.payments).where(eq(schema.payments.companyId, companyId)),
        db.select({ id: schema.quotes.id, accepted: schema.quotes.accepted, automationStatus: schema.quotes.automationStatus, convertedToInvoiceId: schema.quotes.convertedToInvoiceId, superseded: schema.quotes.superseded }).from(schema.quotes).where(eq(schema.quotes.companyId, companyId)),
      ]);
      const memberName = new Map(memberRows.map((m) => [m.id, m.name]));
      const leadName = new Map(leadRows.map((l) => [l.id, l.name]));
      const jobLabel = new Map(jobRows.map((j) => [j.id, j.jobType || `Job for ${j.clientName}`]));
      const clientName = new Map(clientRows.map((c) => [c.id, c.name]));
      const invoiceById = new Map(invoiceRows.map((i) => [i.id, i]));
      const paidByInvoice = new Map<number, number>();
      for (const p of paymentRows) paidByInvoice.set(p.invoiceId, (paidByInvoice.get(p.invoiceId) ?? 0) + parseMoneyLoose(p.amount));
      const today = todayKey();
      // Numbers integrity (audit Batch 2): the queue is a PERSISTED table,
      // so a card created while an invoice was open kept nagging after the
      // invoice was paid (its body/due date froze at creation). Reconcile
      // open AUTOMATION items against live state on every load: when the
      // trigger no longer holds — invoice settled or gone, estimate
      // accepted/converted/superseded or gone, lead won/lost or gone —
      // the item resolves itself instead of lying to the user.
      const quoteById = new Map(quoteRows.map((q) => [q.id, q]));
      const leadStageById = new Map(leadRows.map((l) => [l.id, l.stage]));
      const reconcileNow = new Date();
      for (const row of rows) {
        if (row.status !== "open" || row.source !== "automation") continue;
        let settled = false;
        if (row.recipe === "invoice_overdue" || row.invoiceId != null) {
          const invId = row.invoiceId ?? Number(/^overdue-invoice:(\d+)/.exec(row.sourceKey)?.[1] ?? NaN);
          const inv = Number.isFinite(invId) ? invoiceById.get(invId) : undefined;
          if (!inv) settled = true;
          else if (inv.status === "paid") settled = true;
          else if (parseMoneyLoose(inv.total) - (paidByInvoice.get(inv.id) ?? 0) <= 0.005) settled = true;
        } else if (row.recipe === "proposal_follow_up") {
          const quoteId = Number(/^proposal:(\d+):/.exec(row.sourceKey)?.[1] ?? NaN);
          const quote = Number.isFinite(quoteId) ? quoteById.get(quoteId) : undefined;
          if (!quote) settled = true;
          else if (quote.accepted || quote.automationStatus !== "awaiting" || quote.convertedToInvoiceId != null || quote.superseded) settled = true;
        } else if (row.recipe === "lead_stale" && row.leadId != null) {
          const stage = leadStageById.get(row.leadId);
          if (!stage || stage === "won" || stage === "lost") settled = true;
        }
        if (settled) {
          await db.update(schema.followUps).set({ status: "done", completedAt: reconcileNow, updatedAt: reconcileNow }).where(eq(schema.followUps.id, row.id));
          row.status = "done";
          row.completedAt = reconcileNow;
        }
      }
      const items = rows
        .filter((row) => args.includeDone || row.status === "open")
        .map((row) => {
          const invoice = row.invoiceId != null ? invoiceById.get(row.invoiceId) : undefined;
          const balance = invoice ? parseMoneyLoose(invoice.total) - (paidByInvoice.get(invoice.id) ?? 0) : null;
          return {
            id: row.id, title: row.title, body: row.body, dueDate: row.dueDate,
            status: row.status, source: row.source, recipe: row.recipe,
            assigneeUserId: row.assigneeUserId, assigneeName: row.assigneeUserId != null ? (memberName.get(row.assigneeUserId) ?? "") : "",
            leadId: row.leadId, leadName: row.leadId != null ? (leadName.get(row.leadId) ?? "") : "",
            jobId: row.jobId, jobLabel: row.jobId != null ? (jobLabel.get(row.jobId) ?? "") : "",
            clientId: row.clientId, clientName: row.clientId != null ? (clientName.get(row.clientId) ?? "") : "",
            invoiceId: row.invoiceId, invoiceNumber: invoice ? (invoice.invoiceNumber || `#${invoice.id}`) : "",
            amount: balance !== null ? moneyString(balance) : null,
            overdue: row.status === "open" && !!row.dueDate && row.dueDate < today,
            createdAt: row.createdAt.toISOString(), completedAt: row.completedAt?.toISOString() ?? null,
          };
        });
      const open = rows.filter((row) => row.status === "open");
      return {
        items,
        members: memberRows.map((m) => ({ id: m.id, name: m.name, role: m.role })),
        openCount: open.length,
        overdueCount: open.filter((row) => !!row.dueDate && row.dueDate < today).length,
        dueTodayCount: open.filter((row) => row.dueDate === today).length,
      };
    },
  }),

  saveFollowUp: defineAction({
    request: z.object({
      id: z.number().int().positive().optional(),
      title: z.string().trim().min(1).max(300),
      body: z.string().max(2000).default(""),
      dueDate: z.string().max(10).default(""),
      assigneeUserId: z.number().int().positive().nullable().default(null),
      leadId: z.number().int().positive().nullable().default(null),
      jobId: z.number().int().positive().nullable().default(null),
      clientId: z.number().int().positive().nullable().default(null),
      invoiceId: z.number().int().positive().nullable().default(null),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const identity = workspaceIdentity(ctx);
      const companyId = identity.workspaceCompanyId;
      if (args.id) {
        const existing = (await db.select().from(schema.followUps).where(eq(schema.followUps.id, args.id)).limit(1))[0];
        if (!existing || existing.companyId !== companyId) throw new Error("Follow-up not found.");
        await db.update(schema.followUps).set({
          title: args.title, body: args.body, dueDate: args.dueDate,
          assigneeUserId: args.assigneeUserId, leadId: args.leadId, jobId: args.jobId, clientId: args.clientId, invoiceId: args.invoiceId,
          updatedAt: new Date(),
        }).where(eq(schema.followUps.id, args.id));
        ctx.invalidateQueries();
        return { id: args.id };
      }
      const id = await createFollowUp(db, {
        companyId, title: args.title, body: args.body, dueDate: args.dueDate || todayKey(),
        assigneeUserId: args.assigneeUserId, leadId: args.leadId, jobId: args.jobId, clientId: args.clientId, invoiceId: args.invoiceId,
        createdByUserId: identity.workspaceUserId,
      });
      if (id === null) throw new Error("Could not create the follow-up.");
      ctx.invalidateQueries();
      return { id };
    },
  }),

  completeFollowUp: defineAction({
    request: z.object({ id: z.number().int().positive(), completed: z.boolean().default(true) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const identity = workspaceIdentity(ctx);
      const row = (await db.select().from(schema.followUps).where(eq(schema.followUps.id, args.id)).limit(1))[0];
      if (!row || row.companyId !== identity.workspaceCompanyId) throw new Error("Follow-up not found.");
      const now = new Date();
      await db.update(schema.followUps).set({
        status: args.completed ? "done" : "open",
        completedAt: args.completed ? now : null,
        updatedAt: now,
      }).where(eq(schema.followUps.id, args.id));
      if (args.completed && row.jobId) {
        await recordJobEvent(db, { companyId: row.companyId, jobId: row.jobId, kind: "note", title: `Follow-up completed: ${row.title}`, userId: identity.workspaceUserId });
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  snoozeFollowUp: defineAction({
    request: z.object({ id: z.number().int().positive(), days: z.number().int().min(1).max(90) }),
    response: z.object({ ok: z.literal(true), dueDate: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const identity = workspaceIdentity(ctx);
      const row = (await db.select().from(schema.followUps).where(eq(schema.followUps.id, args.id)).limit(1))[0];
      if (!row || row.companyId !== identity.workspaceCompanyId) throw new Error("Follow-up not found.");
      const today = todayKey();
      const base = row.dueDate && row.dueDate > today ? row.dueDate : today;
      const dueDate = shiftDateKey(base, args.days);
      await db.update(schema.followUps).set({ dueDate, status: "open", completedAt: null, updatedAt: new Date() }).where(eq(schema.followUps.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const, dueDate };
    },
  }),

  getAutomationSettings: defineAction({
    request: z.object({}),
    response: z.object({ recipes: z.array(automationRecipeSchema) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const identity = workspaceIdentity(ctx);
      const settings = await getRecipeSettings(db, identity.workspaceCompanyId);
      return { recipes: AUTOMATION_RECIPES.map((r) => ({ key: r.key, label: r.label, description: r.description, enabled: settings[r.key] })) };
    },
  }),

  updateAutomationSettings: defineAction({
    request: z.object({ recipes: z.record(z.string(), z.boolean()) }),
    response: z.object({ recipes: z.array(automationRecipeSchema) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const identity = workspaceIdentity(ctx);
      const companyId = identity.workspaceCompanyId;
      const current = await getRecipeSettings(db, companyId);
      const next: Record<string, boolean> = { ...current };
      for (const recipe of AUTOMATION_RECIPES) {
        if (typeof args.recipes[recipe.key] === "boolean") next[recipe.key] = args.recipes[recipe.key] as boolean;
      }
      const existing = (await db.select().from(schema.officeAutomationSettings).where(eq(schema.officeAutomationSettings.companyId, companyId)).limit(1))[0];
      if (existing) {
        await db.update(schema.officeAutomationSettings).set({ recipesJson: JSON.stringify(next), updatedAt: new Date() }).where(eq(schema.officeAutomationSettings.companyId, companyId));
      } else {
        await db.insert(schema.officeAutomationSettings).values({ companyId, recipesJson: JSON.stringify(next), updatedAt: new Date() });
      }
      ctx.invalidateQueries();
      return { recipes: AUTOMATION_RECIPES.map((r) => ({ key: r.key, label: r.label, description: r.description, enabled: next[r.key] ?? true })) };
    },
  }),

  getJobBudget: defineAction({
    request: z.object({ jobId: z.number().int().positive() }),
    response: z.object({ budget: jobBudgetSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const job = (await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.jobId)).limit(1))[0];
      if (!job) throw new Error("Job not found.");
      const budget = await jobBudget(db, job);
      return {
        budget: {
          contract: moneyString(budget.contract), invoiced: moneyString(budget.invoiced), paid: moneyString(budget.paid), costs: moneyString(budget.costs),
          materials: moneyString(budget.costBreakdown.materials), labor: moneyString(budget.costBreakdown.labor),
          expenses: moneyString(budget.costBreakdown.expenses), subcontractors: moneyString(budget.costBreakdown.subcontractors),
          hasCosts: budget.hasCosts, marginPercent: budget.marginPercent, lowMargin: budget.lowMargin,
        },
      };
    },
  }),

  getJobTimeline: defineAction({
    request: z.object({ jobId: z.number().int().positive() }),
    response: z.object({ events: z.array(timelineEventSchema) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const job = (await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.jobId)).limit(1))[0];
      if (!job) throw new Error("Job not found.");
      return { events: await buildJobTimeline(db, job) };
    },
  }),

  getClientTimeline: defineAction({
    request: z.object({ clientId: z.number().int().positive() }),
    response: z.object({ events: z.array(timelineEventSchema) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const client = (await db.select().from(schema.clients).where(eq(schema.clients.id, args.clientId)).limit(1))[0];
      if (!client) throw new Error("Client not found.");
      return { events: await buildClientTimeline(db, client) };
    },
  }),

  getOfficeSearch: defineAction({ request: z.object({ query: z.string().trim().max(120) }), response: z.object({ leads: z.array(z.object({ id: z.number(), name: z.string(), phone: z.string(), stage: leadStageSchema })), clients: z.array(z.object({ id: z.number(), name: z.string(), phone: z.string(), email: z.string() })), jobs: z.array(z.object({ id: z.number(), clientName: z.string(), jobAddress: z.string(), jobType: z.string() })) }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const term = args.query.toLowerCase(); if (!term) return { leads: [], clients: [], jobs: [] }; const [leadRows, clientRows, jobRows] = await Promise.all([db.select().from(schema.leads), db.select().from(schema.clients), db.select().from(schema.jobs)]); const hit = (values: (string | null | undefined)[]) => searchMatches(values, args.query); return { leads: leadRows.filter((row) => hit([row.name, row.phone, row.email, row.address, row.serviceType])).slice(0, 8).map((row) => ({ id: row.id, name: row.name, phone: row.phone, stage: row.stage })), clients: clientRows.filter((row) => hit([row.name, row.phone, row.email, row.address, ...clientAddressesOf(row).map((entry) => entry.address)])).slice(0, 8).map((row) => ({ id: row.id, name: row.name, phone: row.phone, email: row.email })), jobs: jobRows.filter((row) => hit([row.clientName, row.clientPhone, row.clientEmail, row.jobAddress, row.jobType])).slice(0, 8).map((row) => ({ id: row.id, clientName: row.clientName, jobAddress: row.jobAddress, jobType: row.jobType })) }; }}),
  prepareLeadQuote: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ clientId: z.number() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const rows = await db.select().from(schema.leads).where(eq(schema.leads.id, args.id)).limit(1); const lead = rows[0]; if (!lead) throw new Error("Lead not found."); const clientId = await upsertClient(ctx, { clientId: lead.clientId, name: lead.name, phone: lead.phone, email: "", address: "" }); if (!clientId) throw new Error("Could not create client."); await db.update(schema.leads).set({ clientId, stage: "quoted", updatedAt: new Date() }).where(eq(schema.leads.id, lead.id)); ctx.invalidateQueries(); return { clientId }; }}),
  getJobOperations: defineAction({ request: z.object({ jobId: z.number().int().positive() }), response: z.object({ selections: z.array(selectionSchema), dailyLogs: z.array(dailyLogSchema), internalNotes: z.array(internalNoteSchema), milestones: z.array(milestoneSchema), profitability: z.object({ quoted: z.number(), invoiced: z.number(), variance: z.number(), variancePercent: z.number().nullable(), materials: z.number(), expenses: z.number(), subcontractors: z.number(), laborHours: z.number(), laborCost: z.number(), profit: z.number(), margin: z.number(), changeOrdersTotal: z.number(), selectionBudget: z.number(), selectionActual: z.number(), budgetTotal: z.number() }) }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const { job } = await requireJobCompany(ctx, db, args.jobId); const jobId = job.id; const [selectionRows, logRows, noteRows, milestoneRows, invoiceRows, receiptRows, timeRows, settingRows, expenseRows, subcontractorRows, jobQuoteRows, documentRows] = await Promise.all([db.select().from(schema.selections).where(eq(schema.selections.jobId, jobId)).orderBy(desc(schema.selections.createdAt)), db.select().from(schema.dailyLogs).where(eq(schema.dailyLogs.jobId, jobId)).orderBy(desc(schema.dailyLogs.logDate)), db.select().from(schema.internalNotes).where(eq(schema.internalNotes.jobId, jobId)).orderBy(desc(schema.internalNotes.createdAt)), db.select().from(schema.paymentMilestones).where(eq(schema.paymentMilestones.jobId, jobId)).orderBy(schema.paymentMilestones.id), db.select().from(schema.invoices).where(eq(schema.invoices.jobId, jobId)), db.select().from(schema.receipts).where(eq(schema.receipts.jobId, jobId)), db.select().from(schema.timeEntries).where(eq(schema.timeEntries.jobId, jobId)), db.select().from(schema.settings).where(eq(schema.settings.companyId, workspaceIdentity(ctx).workspaceCompanyId)).limit(1), db.select().from(schema.businessExpenses).where(eq(schema.businessExpenses.jobId, jobId)), db.select().from(schema.subcontractors).where(eq(schema.subcontractors.jobId, jobId)), db.select().from(schema.quotes).where(eq(schema.quotes.jobId, jobId)), db.select().from(schema.documents).where(and(eq(schema.documents.jobId, jobId), eq(schema.documents.kind, "change_order")))]); const now = Date.now(); const invoiced = invoiceRows.reduce((sum, row) => sum + Number(row.total.replace(/[^0-9.-]/g, "") || 0), 0); const quoted = jobQuoteRows.reduce((sum,row)=>sum+Number(row.total.replace(/[^0-9.-]/g,"")||0),0); const materials = receiptRows.reduce((sum, row) => sum + Number(row.amount.replace(/[^0-9.-]/g, "") || 0), 0); const laborHours = timeRows.reduce((sum, row) => sum + Math.max(0, ((row.endedAt?.getTime() ?? now) - row.startedAt.getTime()) / 3600000), 0); const laborCost = laborHours * Number(settingRows[0]?.hourlyCostRate.replace(/[^0-9.-]/g, "") || 0); const expenses = expenseRows.reduce((sum,row)=>sum+Number(row.amount.replace(/[^0-9.-]/g,"")||0),0); const subcontractors = subcontractorRows.reduce((sum,row)=>sum+Number(row.agreedAmount.replace(/[^0-9.-]/g,"")||0),0); const profit = invoiced - materials - laborCost - expenses - subcontractors; const changeOrdersTotal = documentRows.reduce((sum,row)=>sum+Number(String(row.amount).replace(/[^0-9.-]/g,"")||0),0); const selectionBudget = selectionRows.reduce((sum,row)=>sum+Number(String(row.estimatedCost).replace(/[^0-9.-]/g,"")||0),0); const selectionActual = selectionRows.reduce((sum,row)=>sum+Number(String(row.actualCost).replace(/[^0-9.-]/g,"")||0),0); return { selections: await Promise.all(selectionRows.map(async (row) => ({ id: row.id, jobId: row.jobId, category: row.category, item: row.item, vendor: row.vendor, photoUrl: row.photoBlobKey ? await ctx.blobs.getUrl(row.photoBlobKey) : null, approvalStatus: row.approvalStatus, leadTimeDays: row.leadTimeDays, estimatedCost: row.estimatedCost, actualCost: row.actualCost, createdAt: row.createdAt.toISOString() }))), dailyLogs: logRows.map((row) => ({ id: row.id, jobId: row.jobId, logDate: row.logDate, crew: row.crew, hours: row.hours, photoIds: JSON.parse(row.photoIdsJson) as number[], notes: row.notes, blockers: row.blockers, clientSummary: row.clientSummary, sharedWithClient: row.sharedWithClient, createdAt: row.createdAt.toISOString() })), internalNotes: noteRows.map((row) => ({ id: row.id, jobId: row.jobId, clientId: row.clientId, note: row.note, reminderDate: row.reminderDate, completed: row.completed, createdAt: row.createdAt.toISOString() })), milestones: milestoneRows.map((row) => { const linked = row.invoiceId ? invoiceRows.find((inv) => inv.id === row.invoiceId) : undefined; return { id: row.id, jobId: row.jobId, invoiceId: linked ? row.invoiceId : null, invoiceNumber: linked ? (linked.invoiceNumber || `INV-${String(linked.id).padStart(4, "0")}`) : null, invoiceStatus: linked ? linked.status : null, label: row.label, amount: row.amount, percentage: row.percentage, dueDate: row.dueDate, status: row.status, createdAt: row.createdAt.toISOString() }; }), profitability: { quoted, invoiced, variance: invoiced-quoted, variancePercent: quoted>0?(invoiced-quoted)/quoted*100:null, materials, expenses, subcontractors, laborHours, laborCost, profit, margin: invoiced > 0 ? (profit / invoiced) * 100 : 0, changeOrdersTotal, selectionBudget, selectionActual, budgetTotal: quoted + changeOrdersTotal } }; }}),
  saveSelection: defineAction({ request: z.object({ id: z.number().int().positive().nullable().default(null), jobId: z.number().int().positive(), category: z.string().trim().min(1).max(160), item: z.string().trim().min(1).max(300), vendor: z.string().trim().max(160), approvalStatus: z.enum(["pending", "approved", "rejected"]), leadTimeDays: z.number().int().min(0).max(730).default(0), estimatedCost: z.string().trim().max(80).default("0"), actualCost: z.string().trim().max(80).default("0"), photoFilename: z.string().max(240).default(""), photoContentType: z.enum(["", "image/jpeg", "image/png", "image/webp"]), photoDataBase64: z.string().max(20_000_000).default("") }), response: z.object({ id: z.number() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const { job } = await requireJobCompany(ctx, db, args.jobId); let photoBlobKey: string | null = null; if (args.photoDataBase64 && args.photoContentType) { photoBlobKey = `selections/${job.id}/${crypto.randomUUID()}`; await ctx.blobs.put(photoBlobKey, Buffer.from(args.photoDataBase64, "base64"), { contentType: args.photoContentType }); } if (args.id) { const existing = (await db.select().from(schema.selections).where(and(eq(schema.selections.id, args.id), eq(schema.selections.jobId, job.id))).limit(1))[0]; if (!existing) throw new Error("Selection not found."); await db.update(schema.selections).set({ category: args.category, item: args.item, vendor: args.vendor, approvalStatus: args.approvalStatus, leadTimeDays: args.leadTimeDays, estimatedCost: normalizeMoney(args.estimatedCost), actualCost: normalizeMoney(args.actualCost), ...(photoBlobKey ? { photoBlobKey, photoFilename: args.photoFilename, photoContentType: args.photoContentType } : {}), updatedAt: new Date() }).where(eq(schema.selections.id, args.id)); ctx.invalidateQueries(); return { id: args.id }; } const rows = await db.insert(schema.selections).values({ companyId: workspaceIdentity(ctx).workspaceCompanyId, jobId: job.id, category: args.category, item: args.item, vendor: args.vendor, approvalStatus: args.approvalStatus, leadTimeDays: args.leadTimeDays, estimatedCost: normalizeMoney(args.estimatedCost), actualCost: normalizeMoney(args.actualCost), photoBlobKey, photoFilename: args.photoFilename, photoContentType: args.photoContentType, createdAt: new Date(), updatedAt: new Date() }).returning({ id: schema.selections.id }); const made = rows[0]; if (!made) throw new Error("Could not save selection."); ctx.invalidateQueries(); return { id: made.id }; }}),
  updateSelectionStatus: defineAction({ request: z.object({ id: z.number().int().positive(), approvalStatus: z.enum(["pending", "approved", "rejected"]) }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { await ctx.db<typeof schema>().update(schema.selections).set({ approvalStatus: args.approvalStatus, updatedAt: new Date() }).where(eq(schema.selections.id, args.id)); ctx.invalidateQueries(); return { ok: true }; }}),
  saveDailyLog: defineAction({ request: z.object({ jobId: z.number().int().positive(), logDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), crew: z.string().trim().max(1000), hours: z.string().trim().max(80), photoIds: z.array(z.number().int().positive()).max(24), notes: z.string().trim().max(5000), blockers: z.string().trim().max(2000).default(""), clientSummary: z.string().trim().max(2000).default(""), sharedWithClient: z.boolean().default(false) }), response: z.object({ id: z.number() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const existing = (await db.select({ id: schema.dailyLogs.id }).from(schema.dailyLogs).where(and(eq(schema.dailyLogs.jobId, args.jobId), eq(schema.dailyLogs.logDate, args.logDate))).limit(1))[0]; if (existing) { await db.update(schema.dailyLogs).set({ crew: args.crew, hours: args.hours, photoIdsJson: JSON.stringify(args.photoIds), notes: args.notes, blockers: args.blockers, clientSummary: args.clientSummary, sharedWithClient: args.sharedWithClient, updatedAt: new Date() }).where(eq(schema.dailyLogs.id, existing.id)); ctx.invalidateQueries(); return { id: existing.id }; } const rows = await db.insert(schema.dailyLogs).values({ jobId: args.jobId, logDate: args.logDate, crew: args.crew, hours: args.hours, photoIdsJson: JSON.stringify(args.photoIds), notes: args.notes, blockers: args.blockers, clientSummary: args.clientSummary, sharedWithClient: args.sharedWithClient, createdAt: new Date(), updatedAt: new Date() }).returning({ id: schema.dailyLogs.id }); const made = rows[0]; if (!made) throw new Error("Could not save daily log."); ctx.invalidateQueries(); return { id: made.id }; }}),
  saveInternalNote: defineAction({ request: z.object({ jobId: z.number().int().positive().nullable().default(null), clientId: z.number().int().positive().nullable().default(null), note: z.string().trim().min(1).max(5000), reminderDate: z.string().max(10) }), response: z.object({ id: z.number() }), async handler(ctx, args) { const rows = await ctx.db<typeof schema>().insert(schema.internalNotes).values({ ...args, completed: false, createdAt: new Date(), updatedAt: new Date() }).returning({ id: schema.internalNotes.id }); const made = rows[0]; if (!made) throw new Error("Could not save note."); ctx.invalidateQueries(); return { id: made.id }; }}),
  toggleInternalNote: defineAction({ request: z.object({ id: z.number().int().positive(), completed: z.boolean() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { await ctx.db<typeof schema>().update(schema.internalNotes).set({ completed: args.completed, updatedAt: new Date() }).where(eq(schema.internalNotes.id, args.id)); ctx.invalidateQueries(); return { ok: true }; }}),
  saveMilestone: defineAction({ request: z.object({ jobId: z.number().int().positive(), label: z.string().trim().min(1).max(160), amount: z.string().trim().max(80), percentage: z.string().trim().max(80), dueDate: z.string().max(10) }), response: z.object({ id: z.number() }), async handler(ctx, args) { const rows = await ctx.db<typeof schema>().insert(schema.paymentMilestones).values({ ...args, amount: normalizeMoney(args.amount, "0.00"), status: "pending", createdAt: new Date(), updatedAt: new Date() }).returning({ id: schema.paymentMilestones.id }); const made = rows[0]; if (!made) throw new Error("Could not save milestone."); ctx.invalidateQueries(); return { id: made.id }; }}),
  updateMilestoneStatus: defineAction({ request: z.object({ id: z.number().int().positive(), status: z.enum(["pending", "paid"]) }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { await ctx.db<typeof schema>().update(schema.paymentMilestones).set({ status: args.status, updatedAt: new Date() }).where(eq(schema.paymentMilestones.id, args.id)); ctx.invalidateQueries(); return { ok: true }; }}),
  invoiceMilestone: defineAction({ request: z.object({ id: z.number().int().positive(), today: clientTodaySchema }), response: z.object({ invoiceId: z.number() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const milestones = await db.select().from(schema.paymentMilestones).where(eq(schema.paymentMilestones.id, args.id)).limit(1); const milestone = milestones[0]; if (!milestone) throw new Error("Milestone not found."); const { job } = await requireJobCompany(ctx, db, milestone.jobId); if (milestone.invoiceId) return { invoiceId: milestone.invoiceId }; const settingRows = await db.select().from(schema.settings).where(eq(schema.settings.companyId, workspaceIdentity(ctx).workspaceCompanyId)).limit(1); const setting = settingRows[0]; const amount = milestone.amount || "0"; const now = new Date(); const invoiceNumber = await nextInvoiceNumber(db, job.companyId); const rows = await db.insert(schema.invoices).values({ companyId: job.companyId, invoiceNumber, jobId: job.id, clientId: job.clientId, clientName: job.clientName, clientPhone: job.clientPhone, clientEmail: job.clientEmail, jobAddress: job.jobAddress, jobType: job.jobType, lineItemsJson: JSON.stringify([{ description: milestone.label, amount }]), subtotal: amount, total: amount, issueDate: clientToday(args), dueDate: milestone.dueDate, status: "draft", theme: setting?.defaultQuoteTheme ?? "classic", font: setting?.defaultDocumentFont ?? "Inter", accentColor: setting?.accentColor ?? "#1f5a4a", createdAt: now, updatedAt: now }).returning({ id: schema.invoices.id }); const made = rows[0]; if (!made) throw new Error("Could not create invoice."); await db.update(schema.paymentMilestones).set({ invoiceId: made.id, updatedAt: now }).where(eq(schema.paymentMilestones.id, milestone.id)); ctx.invalidateQueries(); return { invoiceId: made.id }; }}),
  // Build 4: crew day-view — one screen for today's schedule: today's jobs,
  // today's appointments, who's assigned (from daily logs crew field), and
  // what's overdue.
  getCrewDayView: defineAction({
    request: z.object({ today: clientTodaySchema }),
    response: z.object({
      date: z.string(),
      jobsToday: z.array(z.object({ id: z.number(), clientName: z.string(), jobType: z.string(), jobAddress: z.string(), jobDate: z.string(), appointmentAt: z.string() })),
      appointmentsToday: z.array(z.object({ id: z.number(), jobId: z.number().nullable(), clientName: z.string(), clientPhone: z.string(), startsAt: z.string(), notes: z.string() })),
      crewToday: z.array(z.string()),
      overdueInvoices: z.array(z.object({ id: z.number(), invoiceNumber: z.string(), clientName: z.string(), total: z.string(), dueDate: z.string() })),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // The client's calendar day, not the server's UTC day — after 7pm ET
      // the UTC date is already tomorrow and today's jobs vanished.
      const today = clientToday(args);
      const [jobRows, appointmentRows, invoiceRows, logRows, paymentRows] = await Promise.all([
        db.select().from(schema.jobs),
        db.select().from(schema.appointments).orderBy(schema.appointments.startsAt),
        db.select().from(schema.invoices),
        db.select({ crew: schema.dailyLogs.crew, logDate: schema.dailyLogs.logDate }).from(schema.dailyLogs),
        db.select().from(schema.payments),
      ]);
      const jobsToday = jobRows
        .filter((j) => j.jobDate === today || (j.appointmentAt && j.appointmentAt.slice(0, 10) === today))
        .map((j) => ({ id: j.id, clientName: j.clientName, jobType: j.jobType, jobAddress: j.jobAddress, jobDate: j.jobDate, appointmentAt: j.appointmentAt }));
      const appointmentsToday = appointmentRows
        .filter((a) => a.startsAt.slice(0, 10) === today)
        .map((a) => ({ id: a.id, jobId: a.jobId, clientName: a.clientName, clientPhone: a.clientPhone, startsAt: a.startsAt, notes: a.notes }));
      const crewToday = [...new Set(logRows.filter((l) => l.logDate === today).flatMap((l) => String(l.crew || "").split(",").map((s) => s.trim()).filter(Boolean)))];
      const overdueInvoices = invoiceRows
        .filter((inv) => isInvoiceOverdue(inv, paymentRows.filter((p) => p.invoiceId === inv.id).reduce((s, p) => s + Number(p.amount.replace(/[^0-9.-]/g, "") || 0), 0), today))
        .map((inv) => ({ id: inv.id, invoiceNumber: inv.invoiceNumber, clientName: inv.clientName, total: inv.total, dueDate: inv.dueDate }));
      return { date: today, jobsToday, appointmentsToday, crewToday, overdueInvoices };
    },
  }),
  getDashboard: defineAction({ request: z.object({}), response: z.object({ revenueMonth: z.number(), expensesMonth: z.number(), actualProfitMonth: z.number(), outstanding: z.number(), hoursWeek: z.number(), winRate: z.number(), appointments: z.array(appointmentSchema), overdueCount: z.number(), quoteFollowupCount: z.number(), reminders: z.array(internalNoteSchema) }), async handler(ctx) { const db = ctx.db<typeof schema>(); const [invoiceRows, paymentRows, timeRows, leadRows, appointmentRows, noteRows, quoteRows, settingRows, expenseRows] = await Promise.all([db.select().from(schema.invoices), db.select().from(schema.payments), db.select().from(schema.timeEntries), db.select().from(schema.leads), db.select().from(schema.appointments).orderBy(schema.appointments.startsAt), db.select().from(schema.internalNotes).orderBy(schema.internalNotes.reminderDate), db.select().from(schema.quotes), db.select().from(schema.settings).where(eq(schema.settings.companyId, workspaceIdentity(ctx).workspaceCompanyId)).limit(1), db.select().from(schema.businessExpenses)]); const now = new Date(); const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime(); const revenueMonth = paymentRows.filter((p) => new Date(`${p.paymentDate}T12:00:00`).getTime() >= monthStart).reduce((sum, p) => sum + Number(p.amount.replace(/[^0-9.-]/g, "") || 0), 0); const expensesMonth = expenseRows.filter((row) => new Date(`${row.expenseDate}T12:00:00`).getTime() >= monthStart).reduce((sum,row)=>sum+Number(row.amount.replace(/[^0-9.-]/g,"")||0),0); const outstanding = invoiceRows.reduce((sum, invoice) => { const paid = paymentRows.filter((p) => p.invoiceId === invoice.id).reduce((s, p) => s + Number(p.amount.replace(/[^0-9.-]/g, "") || 0), 0); return sum + Math.max(0, Number(invoice.total.replace(/[^0-9.-]/g, "") || 0) - paid); }, 0); const day = now.getDay(); const weekStart = new Date(now); weekStart.setDate(now.getDate() - ((day + 6) % 7)); weekStart.setHours(0,0,0,0); const hoursWeek = timeRows.filter((row) => row.startedAt >= weekStart).reduce((sum, row) => sum + Math.max(0, ((row.endedAt?.getTime() ?? now.getTime()) - row.startedAt.getTime()) / 3600000), 0); const decided = leadRows.filter((row) => row.stage === "won" || row.stage === "lost"); const winRate = decided.length ? Math.round(decided.filter((row) => row.stage === "won").length / decided.length * 100) : 0; const today = now.toISOString().slice(0,10); const followDays = settingRows[0]?.quoteFollowUpDays ?? 3; const quoteFollowupCount = quoteRows.filter((q) => !q.jobId && q.sentAt && !q.accepted && q.automationStatus === "awaiting" && q.convertedToInvoiceId == null && !q.superseded && Math.floor((now.getTime() - new Date(`${q.sentAt}T00:00:00`).getTime()) / 86400000) >= followDays).length; return { revenueMonth, expensesMonth, actualProfitMonth: revenueMonth - expensesMonth, outstanding, hoursWeek, winRate, appointments: appointmentRows.filter((row) => row.startsAt.slice(0,10) >= today).slice(0,6).map((row) => ({ id: row.id, jobId: row.jobId, clientId: row.clientId, clientName: row.clientName, clientPhone: row.clientPhone, startsAt: row.startsAt, notes: row.notes, exteriorWork: row.exteriorWork, status: row.status, crewMember: row.crewMember, etaMinutes: row.etaMinutes, hasShareLink: !!row.shareTokenHash })), overdueCount: invoiceRows.filter((row) => isInvoiceOverdue(row, paymentRows.filter((p) => p.invoiceId === row.id).reduce((s, p) => s + Number(p.amount.replace(/[^0-9.-]/g, "") || 0), 0), today)).length, quoteFollowupCount, reminders: noteRows.filter((row) => !row.completed && row.reminderDate && row.reminderDate <= today).map((row) => ({ id: row.id, jobId: row.jobId, clientId: row.clientId, note: row.note, reminderDate: row.reminderDate, completed: row.completed, createdAt: row.createdAt.toISOString() })) }; }}),

  getAutomationCenter: defineAction({
    request: z.object({ today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }),
    response: z.object({
      appointments: z.array(appointmentSchema),
      quoteChase: z.array(z.object({ id:z.number(), clientName:z.string(), clientPhone:z.string(), total:z.string(), daysWaiting:z.number(), score:z.number(), expiryDate:z.string() })),
      paymentEscalations: z.array(z.object({ id:z.number(), invoiceNumber:z.string(), clientName:z.string(), clientPhone:z.string(), balance:z.number(), dueDate:z.string(), daysOverdue:z.number(), stage:z.number(), lastSentAt:z.string().nullable() })),
      materials: z.array(z.object({ selectionId:z.number(), jobId:z.number(), clientName:z.string(), category:z.string(), item:z.string(), jobDate:z.string(), orderByDate:z.string(), daysUntil:z.number(), leadTimeDays:z.number() })),
      quoteExpiry: z.array(z.object({ id:z.number(), clientName:z.string(), clientPhone:z.string(), total:z.string(), expiryDate:z.string(), daysUntil:z.number() })),
      reviews: z.array(z.object({ jobId:z.number(), clientId:z.number().nullable(), clientName:z.string(), clientPhone:z.string(), jobType:z.string(), dueDate:z.string() })),
      reengagement: z.array(z.object({ jobId:z.number(), clientId:z.number().nullable(), clientName:z.string(), clientPhone:z.string(), jobType:z.string(), months:z.number(), dueDate:z.string() })),
      reminders: z.array(internalNoteSchema),
      crew: z.array(z.object({ jobId:z.number(), clientName:z.string(), jobType:z.string(), jobAddress:z.string(), startsAt:z.string(), tasks:z.array(z.string()) })),
    }),
        async handler(ctx, args) {
      // Today/Home hardening: legacy or hand-edited rows can carry nulls or
      // full ISO timestamps where date strings are expected. Coerce
      // defensively and never throw — an error here used to surface as an
      // endless "Loading home" spinner with no retry.
      try {
        const db = ctx.db<typeof schema>();
        const [appointmentRows, quoteRows, invoiceRows, paymentRows, selectionRows, jobRows, certificateRows, noteRows, crewRows, logRows, parameterRows, clientRows] = await Promise.all([
          db.select().from(schema.appointments), db.select().from(schema.quotes), db.select().from(schema.invoices), db.select().from(schema.payments), db.select().from(schema.selections), db.select().from(schema.jobs), db.select().from(schema.completionCertificates), db.select().from(schema.internalNotes), db.select().from(schema.crewTasks), db.select().from(schema.automationLogs), db.select().from(schema.adminParameters).where(eq(schema.adminParameters.id, 1)).limit(1), db.select().from(schema.clients),
        ]);
        // Review/re-engagement cards deep-link to the client record to add a
        // missing phone number. The job row carries a snapshot that can lag
        // behind the client record, so fall back to the live client phone —
        // otherwise the card keeps saying "add the phone" after it was added.
        const liveClientPhone = new Map<number, string>();
        for (const c of clientRows) {
          const phone = safeText((c as { phone?: unknown }).phone);
          if (phone) liveClientPhone.set((c as { id: number }).id, phone);
        }
        const jobClientPhone = (job: { clientId?: number | null; clientPhone?: unknown }) =>
          safeText(job.clientPhone) || (job.clientId != null ? (liveClientPhone.get(job.clientId) ?? "") : "");
        const parameter = parameterRows[0];
        const paymentDay1 = parameter?.paymentDay1 ?? 3; const paymentDay2 = parameter?.paymentDay2 ?? 14; const paymentDay3 = parameter?.paymentDay3 ?? 30;
        const reviewDelay = parameter?.reviewDelayDays ?? 1;
        const reengagementMonths = [parameter?.reengagementMonth1 ?? 6, parameter?.reengagementMonth2 ?? 12];
        const expiryWarning = parameter?.quoteExpiryWarningDays ?? 3;
        const defaultLeadTime = parameter?.materialLeadTimeDays ?? 14;
        const base = new Date(`${args.today}T12:00:00`).getTime();
        const dayMs = 86400000;
        const dayDiff = (date: unknown) => {
          const d = dateOnlyString(date);
          if (!d) return Number.NaN;
          return Math.floor((new Date(`${d}T12:00:00`).getTime() - base) / dayMs);
        };
        const addMonths = (date: unknown, months: number) => {
          const d = dateOnlyString(date);
          if (!d) return "";
          const dt = new Date(`${d}T12:00:00`);
          dt.setMonth(dt.getMonth() + months);
          return dt.toISOString().slice(0, 10);
        };
        const wasSent = (kind: typeof schema.automationLogs.$inferSelect["kind"], entityId: number, stage: string) => logRows.some((l) => l.kind === kind && l.entityId === entityId && l.stage === stage);
        const quoteChase = quoteRows
          .filter((q) => q.automationStatus === "awaiting" && !q.accepted && q.convertedToInvoiceId == null && !q.superseded && Boolean(dateOnlyString(q.sentAt)))
          .map((q) => {
            const diff = dayDiff(q.sentAt);
            const days = Number.isFinite(diff) ? Math.max(0, -diff) : 0;
            return { id: q.id, clientName: safeText(q.clientName), clientPhone: safeText(q.clientPhone), total: safeText(q.total), daysWaiting: days, score: safeMoney(q.total) * days, expiryDate: dateOnlyString(q.expiryDate) };
          })
          .filter((q) => q.daysWaiting > 0)
          .sort((a, b) => b.score - a.score);
        const paymentEscalations = invoiceRows
          .filter((i) => {
            const diff = dayDiff(i.dueDate);
            return i.status !== "paid" && Boolean(dateOnlyString(i.dueDate)) && Number.isFinite(diff) && (diff as number) <= -paymentDay1;
          })
          .map((i) => {
            const paid = paymentRows.filter((p) => p.invoiceId === i.id).reduce((sum, p) => sum + safeMoney(p.amount), 0);
            const days = -dayDiff(i.dueDate);
            const stage = days >= paymentDay3 ? paymentDay3 : days >= paymentDay2 ? paymentDay2 : paymentDay1;
            const latest = logRows.filter((l) => l.kind === "payment" && l.entityId === i.id && l.stage === String(stage)).sort((a, b) => b.sentAt.getTime() - a.sentAt.getTime())[0];
            return { id: i.id, invoiceNumber: safeText(i.invoiceNumber) || `INV-${String(i.id).padStart(4, "0")}`, clientName: safeText(i.clientName), clientPhone: safeText(i.clientPhone), balance: Math.max(0, safeMoney(i.total) - paid), dueDate: dateOnlyString(i.dueDate), daysOverdue: days, stage, lastSentAt: latest?.sentAt?.toISOString?.() ?? null };
          })
          .filter((i) => i.balance > 0)
          .sort((a, b) => b.daysOverdue - a.daysOverdue);
        const materials = selectionRows
          .map((s) => {
            const job = jobRows.find((j) => j.id === s.jobId);
            if (!job) return null;
            const jobDate = dateOnlyString(job.jobDate);
            if (!jobDate) return null;
            const leadTimeDays = s.leadTimeDays > 0 ? s.leadTimeDays : defaultLeadTime;
            const order = new Date(`${jobDate}T12:00:00`);
            order.setDate(order.getDate() - leadTimeDays);
            const orderByDate = order.toISOString().slice(0, 10);
            const daysUntil = dayDiff(orderByDate);
            if (!Number.isFinite(daysUntil)) return null;
            return { selectionId: s.id, jobId: s.jobId, clientName: safeText(job.clientName), category: safeText(s.category), item: safeText(s.item), jobDate, orderByDate, daysUntil, leadTimeDays };
          })
          .filter((v): v is NonNullable<typeof v> => v !== null)
          .filter((v) => v.daysUntil <= 14)
          .sort((a, b) => a.daysUntil - b.daysUntil);
        const quoteExpiry = quoteRows
          .filter((q) => q.automationStatus === "awaiting" && !q.accepted && q.convertedToInvoiceId == null && !q.superseded && Boolean(dateOnlyString(q.expiryDate)))
          .map((q) => ({ id: q.id, clientName: safeText(q.clientName), clientPhone: safeText(q.clientPhone), total: safeText(q.total), expiryDate: dateOnlyString(q.expiryDate), daysUntil: dayDiff(q.expiryDate) }))
          .filter((q) => Number.isFinite(q.daysUntil) && q.daysUntil <= expiryWarning)
          .sort((a, b) => a.daysUntil - b.daysUntil);
        const reviews = certificateRows
          .map((c) => {
            const job = jobRows.find((j) => j.id === c.jobId);
            if (!job) return null;
            const completion = dateOnlyString(c.completionDate);
            if (!completion) return null;
            const d = new Date(`${completion}T12:00:00`);
            d.setDate(d.getDate() + reviewDelay);
            const dueDate = d.toISOString().slice(0, 10);
            return { jobId: job.id, clientId: job.clientId ?? null, clientName: safeText(job.clientName), clientPhone: jobClientPhone(job), jobType: safeText(job.jobType), dueDate };
          })
          .filter((v): v is NonNullable<typeof v> => v !== null)
          .filter((v) => v.dueDate <= args.today && !wasSent("review", v.jobId, "next_day"));
        const reengagement = certificateRows
          .flatMap((c) => {
            const job = jobRows.find((j) => j.id === c.jobId);
            if (!job) return [];
            return reengagementMonths.map((months) => ({ jobId: job.id, clientId: job.clientId ?? null, clientName: safeText(job.clientName), clientPhone: jobClientPhone(job), jobType: safeText(job.jobType), months, dueDate: addMonths(c.completionDate, months) }));
          })
          .filter((v) => v.dueDate !== "" && v.dueDate <= args.today && !wasSent("reengagement", v.jobId, String(v.months)));
        const appointments = appointmentRows
          .filter((a) => dateOnlyString(a.startsAt) === args.today)
          .sort((a, b) => safeText(a.startsAt).localeCompare(safeText(b.startsAt)))
          .map((a) => ({ id: a.id, jobId: a.jobId, clientId: a.clientId, clientName: safeText(a.clientName), clientPhone: safeText(a.clientPhone), startsAt: safeText(a.startsAt), notes: safeText(a.notes), exteriorWork: Boolean(a.exteriorWork), status: (["scheduled", "confirmed", "on_my_way", "arrived", "completed", "cancelled"] as const).includes(a.status as never) ? (a.status as "scheduled" | "confirmed" | "on_my_way" | "arrived" | "completed" | "cancelled") : "scheduled", crewMember: safeText(a.crewMember), etaMinutes: typeof a.etaMinutes === "number" ? a.etaMinutes : null, hasShareLink: !!a.shareTokenHash }));
        const crewFromAppointments = appointments.flatMap((a) => {
          const job = jobRows.find((j) => j.id === a.jobId);
          if (!job) return [];
          return [{ jobId: job.id, clientName: safeText(job.clientName), jobType: safeText(job.jobType), jobAddress: safeText(job.jobAddress), startsAt: a.startsAt, tasks: crewRows.filter((t) => t.jobId === job.id && !t.completed).map((t) => safeText(t.text)) }];
        });
        // Crawl fix (2026-11-06): a job dated today with no appointment was
        // invisible here — Home read "0 jobs today" while the job existed.
        // Date-only jobs join the crew plan at 9:00 (the app's default
        // appointment hour) unless the job carries its own appointment time.
        const crewJobIds = new Set(crewFromAppointments.map((c) => c.jobId));
        const crewFromDates = jobRows
          .filter((j) => !crewJobIds.has(j.id) && (dateOnlyString(j.jobDate) === args.today || dateOnlyString(j.appointmentAt) === args.today))
          .map((j) => ({ jobId: j.id, clientName: safeText(j.clientName), jobType: safeText(j.jobType), jobAddress: safeText(j.jobAddress), startsAt: dateOnlyString(j.appointmentAt) === args.today && safeText(j.appointmentAt).length > 10 ? safeText(j.appointmentAt) : `${args.today}T09:00`, tasks: crewRows.filter((t) => t.jobId === j.id && !t.completed).map((t) => safeText(t.text)) }));
        const crew = [...crewFromAppointments, ...crewFromDates].sort((a, b) => a.startsAt.localeCompare(b.startsAt));
        const reminders = noteRows
          .filter((n) => !n.completed && Boolean(n.reminderDate) && safeText(n.reminderDate) <= args.today)
          .map((n) => ({ id: n.id, jobId: n.jobId, clientId: n.clientId, note: safeText(n.note), reminderDate: safeText(n.reminderDate), completed: Boolean(n.completed), createdAt: (n.createdAt as unknown as Date | null)?.toISOString?.() ?? "" }));
        return { appointments, quoteChase, paymentEscalations, materials, quoteExpiry, reviews, reengagement, reminders, crew };
      } catch (error) {
        console.error("getAutomationCenter failed; returning empty payload so Home can render:", error);
        return { appointments: [], quoteChase: [], paymentEscalations: [], materials: [], quoteExpiry: [], reviews: [], reengagement: [], reminders: [], crew: [] };
      }
    }

  }),
  logAutomationSend: defineAction({ request:z.object({kind:z.enum(["quote_chase","payment","review","reengagement","quote_expiry","crew"]),entityId:z.number().int().positive(),stage:z.string().max(40)}), response:z.object({ok:z.literal(true)}), async handler(ctx,args):Promise<{ok:true}>{const identity=workspaceIdentity(ctx);const db=ctx.db<typeof schema>();const check=await recordSendAttempt(db,identity.workspaceUserId,"sms");if(!check.allowed)throw new Error(check.reason ?? "Send limit reached.");await db.insert(schema.automationLogs).values({...args,channel:"sms",sentAt:new Date()});ctx.invalidateQueries();return{ok:true};} }),
  updateQuoteAutomationStatus: defineAction({ request:z.object({id:z.number().int().positive(),status:z.enum(["awaiting","won","lost"]),lostReason:z.enum(["price","timing","competitor","no_response","other"]).nullable().default(null),lostNote:z.string().trim().max(1000).default("")}), response:z.object({ok:z.literal(true)}), async handler(ctx,args):Promise<{ok:true}>{const db=ctx.db<typeof schema>();const quote=(await db.select().from(schema.quotes).where(eq(schema.quotes.id,args.id)).limit(1))[0];await db.update(schema.quotes).set({automationStatus:args.status,lostReason:args.status==="lost"?args.lostReason:null,lostNote:args.status==="lost"?args.lostNote:"",updatedAt:new Date()}).where(eq(schema.quotes.id,args.id));// Estimate options (0076): the quote detail's "Estimate accepted" toggle
// is the primary acceptance path, so it owns the options snapshot too —
// marking won freezes the client's ticked options; reopening/losing clears
// the snapshot (the live selection is kept).
if(quote){const state=parseOptionSelection(quote.optionSelectionJson);const nextAccepted=args.status==="won"?buildAcceptedOptionsSnapshot(quote):null;await db.update(schema.quotes).set({optionSelectionJson:serializeOptionSelection({selected:state.selected,accepted:nextAccepted})}).where(eq(schema.quotes.id,args.id));}ctx.invalidateQueries();return{ok:true};} }),
  updateSelectionLeadTime: defineAction({ request:z.object({id:z.number().int().positive(),leadTimeDays:z.number().int().min(0).max(730)}), response:z.object({ok:z.literal(true)}), async handler(ctx,args):Promise<{ok:true}>{await ctx.db<typeof schema>().update(schema.selections).set({leadTimeDays:args.leadTimeDays,updatedAt:new Date()}).where(eq(schema.selections.id,args.id));ctx.invalidateQueries();return{ok:true};} }),

  renewQuote: defineAction({ request:z.object({id:z.number().int().positive(),today:z.string().regex(/^\d{4}-\d{2}-\d{2}$/)}), response:z.object({ok:z.literal(true),expiryDate:z.string()}), async handler(ctx,args):Promise<{ok:true;expiryDate:string}>{const d=new Date(`${args.today}T12:00:00`);d.setDate(d.getDate()+30);const expiryDate=d.toISOString().slice(0,10);await ctx.db<typeof schema>().update(schema.quotes).set({expiryDate,automationStatus:"awaiting",updatedAt:new Date()}).where(eq(schema.quotes.id,args.id));ctx.invalidateQueries();return{ok:true,expiryDate};} }),

  getGrowthToolkit: defineAction({
    request: z.object({}),
    response: z.object({ priceBook: z.array(priceBookSchema), templates: z.array(templateSchema), mileage: z.array(mileageSchema), expenses: z.array(expenseSchema), jobs: z.array(z.object({ id: z.number(), label: z.string() })), monthlyMileage: z.number(), monthlyExpenses: z.number(), estimateActual: z.array(z.object({ jobId: z.number(), clientName: z.string(), jobType: z.string(), quoted: z.number(), invoiced: z.number(), variance: z.number(), variancePercent: z.number().nullable() })) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      let templateRows = await db.select().from(schema.quoteTemplates).orderBy(schema.quoteTemplates.name);
      if (templateRows.length === 0) {
        const now = new Date();
        await db.insert(schema.quoteTemplates).values([
          { name: "Kitchen remodel", isStarter: true, lineItemsJson: JSON.stringify([{ description: "Demolition and site protection", amount: "" }, { description: "Cabinet installation", amount: "" }, { description: "Countertop installation", amount: "" }, { description: "Plumbing and electrical finish", amount: "" }, { description: "Final cleanup", amount: "" }]), createdAt: now, updatedAt: now },
          { name: "Bathroom remodel", isStarter: true, lineItemsJson: JSON.stringify([{ description: "Demolition and waterproofing", amount: "" }, { description: "Tile installation", amount: "" }, { description: "Vanity and fixture installation", amount: "" }, { description: "Plumbing and electrical finish", amount: "" }, { description: "Final cleanup", amount: "" }]), createdAt: now, updatedAt: now },
          { name: "Painting", isStarter: true, lineItemsJson: JSON.stringify([{ description: "Surface preparation and protection", amount: "" }, { description: "Primer where required", amount: "" }, { description: "Two finish coats", amount: "" }, { description: "Touch-ups and cleanup", amount: "" }]), createdAt: now, updatedAt: now },
        ]);
        templateRows = await db.select().from(schema.quoteTemplates).orderBy(schema.quoteTemplates.name);
      }
      const [priceRows, mileageRows, expenseRows, jobRows, quoteRows, invoiceRows] = await Promise.all([db.select().from(schema.priceBookItems).orderBy(schema.priceBookItems.name), db.select().from(schema.mileageTrips).orderBy(desc(schema.mileageTrips.tripDate)), db.select().from(schema.businessExpenses).orderBy(desc(schema.businessExpenses.expenseDate)), db.select().from(schema.jobs).orderBy(desc(schema.jobs.jobDate)), db.select().from(schema.quotes), db.select().from(schema.invoices)]);
      const month = new Date().toISOString().slice(0, 7);
      const jobLabel = (id: number | null) => id ? (jobRows.find((job) => job.id === id)?.clientName ?? null) : null;
      const estimateActual = jobRows.map((job) => { const quoted = quoteRows.filter((q) => q.jobId === job.id).reduce((sum, q) => sum + Number(q.total.replace(/[^0-9.-]/g, "") || 0), 0); const invoiced = invoiceRows.filter((i) => i.jobId === job.id).reduce((sum, i) => sum + Number(i.total.replace(/[^0-9.-]/g, "") || 0), 0); const variance = invoiced - quoted; return { jobId: job.id, clientName: job.clientName, jobType: job.jobType, quoted, invoiced, variance, variancePercent: quoted > 0 ? variance / quoted * 100 : null }; }).filter((row) => row.quoted > 0 || row.invoiced > 0);
      return { priceBook: priceRows.map((row) => ({ id: row.id, name: row.name, description: row.description, unitPrice: row.unitPrice, createdAt: row.createdAt.toISOString() })), templates: templateRows.map((row) => ({ id: row.id, name: row.name, lineItems: JSON.parse(row.lineItemsJson) as Array<{ description: string; amount: string }>, isStarter: row.isStarter, createdAt: row.createdAt.toISOString() })), mileage: mileageRows.map((row) => ({ id: row.id, tripDate: row.tripDate, fromLocation: row.fromLocation, toLocation: row.toLocation, miles: row.miles, jobId: row.jobId, jobName: jobLabel(row.jobId), purpose: row.purpose, createdAt: row.createdAt.toISOString() })), expenses: expenseRows.map((row) => ({ id: row.id, expenseDate: row.expenseDate, vendor: row.vendor, amount: row.amount, category: row.category, jobId: row.jobId, jobName: jobLabel(row.jobId), supplierId: row.supplierId, note: row.note, createdAt: row.createdAt.toISOString() })), jobs: jobRows.map((job) => ({ id: job.id, label: `${job.clientName} · ${job.jobType}` })), monthlyMileage: mileageRows.filter((row) => row.tripDate.startsWith(month)).reduce((sum, row) => sum + Number(row.miles.replace(/[^0-9.-]/g, "") || 0), 0), monthlyExpenses: expenseRows.filter((row) => row.expenseDate.startsWith(month)).reduce((sum, row) => sum + Number(row.amount.replace(/[^0-9.-]/g, "") || 0), 0), estimateActual };
    }
  }),
  savePriceBookItem: defineAction({ request: z.object({ id: z.number().int().positive().nullable().default(null), name: z.string().trim().min(1).max(160), description: z.string().trim().max(500), unitPrice: z.string().trim().max(80) }), response: z.object({ id: z.number() }), async handler(ctx, args) { const db=ctx.db<typeof schema>(); const now=new Date(); if(args.id){await db.update(schema.priceBookItems).set({name:args.name,description:args.description,unitPrice:normalizeMoney(args.unitPrice, "0.00"),updatedAt:now}).where(eq(schema.priceBookItems.id,args.id));ctx.invalidateQueries();return{id:args.id};} const rows=await db.insert(schema.priceBookItems).values({name:args.name,description:args.description,unitPrice:normalizeMoney(args.unitPrice, "0.00"),createdAt:now,updatedAt:now}).returning({id:schema.priceBookItems.id});const made=rows[0];if(!made)throw new Error("Could not save price book item.");ctx.invalidateQueries();return{id:made.id};} }),
  deletePriceBookItem: defineAction({ request:z.object({id:z.number().int().positive()}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{await ctx.db<typeof schema>().delete(schema.priceBookItems).where(eq(schema.priceBookItems.id,args.id));ctx.invalidateQueries();return{ok:true};} }),
  saveQuoteTemplate: defineAction({ request:z.object({id:z.number().int().positive().nullable().default(null),name:z.string().trim().min(1).max(160),lineItems:z.array(quoteItemRequestSchema).min(1).max(50)}),response:z.object({id:z.number()}),async handler(ctx,args){const db=ctx.db<typeof schema>();const now=new Date();const name=args.name.trim();if(!name)throw new Error("Template name is required.");if(args.id){await db.update(schema.quoteTemplates).set({name,lineItemsJson:JSON.stringify(normalizeLineItems(args.lineItems)),isStarter:false,updatedAt:now}).where(eq(schema.quoteTemplates.id,args.id));ctx.invalidateQueries();return{id:args.id};}const rows=await db.insert(schema.quoteTemplates).values({name,lineItemsJson:JSON.stringify(normalizeLineItems(args.lineItems)),isStarter:false,createdAt:now,updatedAt:now}).returning({id:schema.quoteTemplates.id});const made=rows[0];if(!made)throw new Error("Could not save template.");ctx.invalidateQueries();return{id:made.id};} }),
  deleteQuoteTemplate: defineAction({ request:z.object({id:z.number().int().positive()}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{await ctx.db<typeof schema>().delete(schema.quoteTemplates).where(eq(schema.quoteTemplates.id,args.id));ctx.invalidateQueries();return{ok:true};} }),
  saveMileageTrip: defineAction({ request:z.object({id:z.number().int().positive().nullable().default(null),tripDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),fromLocation:z.string().trim().max(240),toLocation:z.string().trim().max(240),miles:z.string().trim().min(1).max(40),jobId:z.number().int().positive().nullable().default(null),purpose:z.string().trim().max(500)}),response:z.object({id:z.number()}),async handler(ctx,args){const db=ctx.db<typeof schema>();if(args.id){await db.update(schema.mileageTrips).set({tripDate:args.tripDate,fromLocation:args.fromLocation,toLocation:args.toLocation,miles:args.miles,jobId:args.jobId,purpose:args.purpose}).where(eq(schema.mileageTrips.id,args.id));ctx.invalidateQueries();return{id:args.id};}const rows=await db.insert(schema.mileageTrips).values({tripDate:args.tripDate,fromLocation:args.fromLocation,toLocation:args.toLocation,miles:args.miles,jobId:args.jobId,purpose:args.purpose,createdAt:new Date()}).returning({id:schema.mileageTrips.id});const made=rows[0];if(!made)throw new Error("Could not save trip.");ctx.invalidateQueries();return{id:made.id};} }),
  deleteMileageTrip: defineAction({ request:z.object({id:z.number().int().positive()}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{await ctx.db<typeof schema>().delete(schema.mileageTrips).where(eq(schema.mileageTrips.id,args.id));ctx.invalidateQueries();return{ok:true};} }),
  saveBusinessExpense: defineAction({ request:z.object({id:z.number().int().positive().nullable().default(null),expenseDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),vendor:z.string().trim().max(160),amount:z.string().trim().min(1).max(80),category:z.string().trim().min(1).max(80),jobId:z.number().int().positive().nullable().default(null),supplierId:z.number().int().positive().nullable().default(null),note:z.string().trim().max(1000)}),response:z.object({id:z.number()}),async handler(ctx,args){const db=ctx.db<typeof schema>();if(args.id){await db.update(schema.businessExpenses).set({expenseDate:args.expenseDate,vendor:args.vendor,amount:normalizeMoney(args.amount, "0.00"),category:args.category,jobId:args.jobId,supplierId:args.supplierId,note:args.note}).where(eq(schema.businessExpenses.id,args.id));ctx.invalidateQueries();return{id:args.id};}const rows=await db.insert(schema.businessExpenses).values({expenseDate:args.expenseDate,vendor:args.vendor,amount:normalizeMoney(args.amount, "0.00"),category:args.category,jobId:args.jobId,supplierId:args.supplierId,note:args.note,createdAt:new Date()}).returning({id:schema.businessExpenses.id});const made=rows[0];if(!made)throw new Error("Could not save expense.");ctx.invalidateQueries();return{id:made.id};} }),
  deleteBusinessExpense: defineAction({ request:z.object({id:z.number().int().positive()}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{await ctx.db<typeof schema>().delete(schema.businessExpenses).where(eq(schema.businessExpenses.id,args.id));ctx.invalidateQueries();return{ok:true};} }),
  listSubcontractors: defineAction({ request:z.object({jobId:z.number().int().positive()}),response:z.object({subcontractors:z.array(subcontractorSchema),totalAgreed:z.number(),totalPaid:z.number(),totalBalance:z.number()}),async handler(ctx,args){const rows=await ctx.db<typeof schema>().select().from(schema.subcontractors).where(eq(schema.subcontractors.jobId,args.jobId)).orderBy(schema.subcontractors.name);const subcontractors=rows.map((row)=>{const agreed=Number(row.agreedAmount.replace(/[^0-9.-]/g,"")||0);const paid=Number(row.paidToDate.replace(/[^0-9.-]/g,"")||0);return{id:row.id,jobId:row.jobId,name:row.name,trade:row.trade,phone:row.phone,agreedAmount:row.agreedAmount,paidToDate:row.paidToDate,balance:Math.max(0,agreed-paid),createdAt:row.createdAt.toISOString()}});return{subcontractors,totalAgreed:subcontractors.reduce((s,r)=>s+Number(r.agreedAmount.replace(/[^0-9.-]/g,"")||0),0),totalPaid:subcontractors.reduce((s,r)=>s+Number(r.paidToDate.replace(/[^0-9.-]/g,"")||0),0),totalBalance:subcontractors.reduce((s,r)=>s+r.balance,0)};} }),
  saveSubcontractor: defineAction({ request:z.object({id:z.number().int().positive().nullable().default(null),jobId:z.number().int().positive(),name:z.string().trim().min(1).max(160),trade:z.string().trim().max(120),phone:z.string().trim().max(80),agreedAmount:z.string().trim().max(80),paidToDate:z.string().trim().max(80)}),response:z.object({id:z.number()}),async handler(ctx,args){const db=ctx.db<typeof schema>();const now=new Date();if(args.id){await db.update(schema.subcontractors).set({name:args.name,trade:args.trade,phone:args.phone,agreedAmount:normalizeMoney(args.agreedAmount, "0.00"),paidToDate:normalizeMoney(args.paidToDate, "0.00"),updatedAt:now}).where(eq(schema.subcontractors.id,args.id));ctx.invalidateQueries();return{id:args.id};}const rows=await db.insert(schema.subcontractors).values({jobId:args.jobId,name:args.name,trade:args.trade,phone:args.phone,agreedAmount:normalizeMoney(args.agreedAmount, "0.00"),paidToDate:normalizeMoney(args.paidToDate, "0.00"),createdAt:now,updatedAt:now}).returning({id:schema.subcontractors.id});const made=rows[0];if(!made)throw new Error("Could not save subcontractor.");ctx.invalidateQueries();return{id:made.id};} }),
  deleteSubcontractor: defineAction({ request:z.object({id:z.number().int().positive()}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{await ctx.db<typeof schema>().delete(schema.subcontractors).where(eq(schema.subcontractors.id,args.id));ctx.invalidateQueries();return{ok:true};} }),
  saveShareImage: defineAction({ request:z.object({jobId:z.number().int().positive(),beforePhotoId:z.number().int().positive(),afterPhotoId:z.number().int().positive(),branded:z.boolean(),filename:z.string().min(1).max(240),dataBase64:z.string().min(1).max(30_000_000)}),response:z.object({id:z.number()}),async handler(ctx,args){const db=ctx.db<typeof schema>();const photoRows=await db.select().from(schema.photos);const requested=photoRows.filter(p=>p.jobId===args.jobId&&(p.id===args.beforePhotoId||p.id===args.afterPhotoId));if(requested.length!==2||requested.some(p=>p.excludeFromSocial))throw new Error("A photo marked Not for social cannot be exported.");const key=`share-images/${args.jobId}/${crypto.randomUUID()}.jpg`;await ctx.blobs.put(key,Buffer.from(args.dataBase64,"base64"),{contentType:"image/jpeg"});const rows=await ctx.db<typeof schema>().insert(schema.shareImages).values({jobId:args.jobId,beforePhotoId:args.beforePhotoId,afterPhotoId:args.afterPhotoId,branded:args.branded,blobKey:key,filename:args.filename,createdAt:new Date()}).returning({id:schema.shareImages.id});const made=rows[0];if(!made)throw new Error("Could not save comparison.");ctx.invalidateQueries();return{id:made.id};} }),
  deleteShareImage: defineAction({request:z.object({id:z.number().int().positive()}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{const db=ctx.db<typeof schema>();const row=(await db.select().from(schema.shareImages).where(eq(schema.shareImages.id,args.id)).limit(1))[0];if(row){await db.delete(schema.shareImages).where(eq(schema.shareImages.id,row.id));await ctx.blobs.delete(row.blobKey);}ctx.invalidateQueries();return{ok:true};}}),
  listShareImages: defineAction({ request:z.object({jobId:z.number().int().positive()}),response:z.object({images:z.array(shareImageSchema)}),async handler(ctx,args){const rows=await ctx.db<typeof schema>().select().from(schema.shareImages).where(eq(schema.shareImages.jobId,args.jobId)).orderBy(desc(schema.shareImages.createdAt));return{images:await Promise.all(rows.map(async(row)=>({id:row.id,jobId:row.jobId,beforePhotoId:row.beforePhotoId,afterPhotoId:row.afterPhotoId,branded:row.branded,filename:row.filename,url:await ctx.blobs.getUrl(row.blobKey),createdAt:row.createdAt.toISOString()})))};} }),
  // Photo Proof Pack (0080): persistent Before/After pairs on a job. A pair
  // owns no blob — it points at two photo rows. Unpairing deletes only the
  // pair; the photos stay. Pairs whose photo was deleted are skipped.
  createPhotoPair: defineAction({ request: z.object({ jobId: z.number().int().positive(), beforePhotoId: z.number().int().positive(), afterPhotoId: z.number().int().positive(), label: z.string().trim().max(120).default("") }), response: z.object({ id: z.number() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); if (args.beforePhotoId === args.afterPhotoId) throw new Error("Pick two different photos for a Before/After pair."); const found = await db.select({ id: schema.photos.id }).from(schema.photos).where(and(eq(schema.photos.jobId, args.jobId), inArray(schema.photos.id, [args.beforePhotoId, args.afterPhotoId]))); if (found.length !== 2) throw new Error("Both photos must belong to this job."); const made = await db.insert(schema.photoPairs).values({ jobId: args.jobId, beforePhotoId: args.beforePhotoId, afterPhotoId: args.afterPhotoId, label: args.label }).returning({ id: schema.photoPairs.id }); if (!made[0]) throw new Error("The pair could not be saved."); await db.update(schema.jobs).set({ updatedAt: new Date() }).where(eq(schema.jobs.id, args.jobId)); ctx.invalidateQueries(); return { id: made[0].id }; } }),
  listPhotoPairs: defineAction({ request: z.object({ jobId: z.number().int().positive() }), response: z.object({ pairs: z.array(photoPairSchema) }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const [pairRows, jobPhotos] = await Promise.all([db.select().from(schema.photoPairs).where(eq(schema.photoPairs.jobId, args.jobId)).orderBy(asc(schema.photoPairs.createdAt)), db.select().from(schema.photos).where(eq(schema.photos.jobId, args.jobId))]); const byId = new Map(jobPhotos.map((p) => [p.id, p])); const pairs: z.infer<typeof photoPairSchema>[] = []; for (const row of pairRows) { const b = byId.get(row.beforePhotoId); const a = byId.get(row.afterPhotoId); if (!b || !a) continue; pairs.push({ id: row.id, jobId: row.jobId, label: row.label, before: { id: b.id, stage: b.stage, caption: b.caption, url: await ctx.blobs.getUrl(b.blobKey) }, after: { id: a.id, stage: a.stage, caption: a.caption, url: await ctx.blobs.getUrl(a.blobKey) }, createdAt: row.createdAt.toISOString() }); } return { pairs }; } }),
  updatePhotoPair: defineAction({ request: z.object({ id: z.number().int().positive(), label: z.string().trim().max(120) }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { await ctx.db<typeof schema>().update(schema.photoPairs).set({ label: args.label }).where(eq(schema.photoPairs.id, args.id)); ctx.invalidateQueries(); return { ok: true }; } }),
  deletePhotoPair: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { await ctx.db<typeof schema>().delete(schema.photoPairs).where(eq(schema.photoPairs.id, args.id)); ctx.invalidateQueries(); return { ok: true }; } }),
  getWeatherOutlook: defineAction({ request:z.object({appointmentId:z.number().int().positive()}),response:z.object({available:z.boolean(),location:z.string(),date:z.string(),summary:z.string(),precipitationChance:z.number().nullable(),high:z.number().nullable(),low:z.number().nullable(),unit:z.string(),rainLikely:z.boolean(),asOf:z.string(),source:z.string()}),async handler(ctx,args){const db=ctx.db<typeof schema>();const appointments=await db.select().from(schema.appointments).where(eq(schema.appointments.id,args.appointmentId)).limit(1);const appointment=appointments[0];if(!appointment||!appointment.exteriorWork)return{available:false,location:"",date:"",summary:"",precipitationChance:null,high:null,low:null,unit:"°F",rainLikely:false,asOf:new Date().toISOString(),source:""};const jobs=appointment.jobId?await db.select().from(schema.jobs).where(eq(schema.jobs.id,appointment.jobId)).limit(1):[];const location=jobs[0]?.jobAddress||appointment.clientName;try{const result=await ctx.tool.weather(`${location} weather forecast for ${appointment.startsAt.slice(0,10)}`,{since:appointment.startsAt.slice(0,10),until:appointment.startsAt.slice(0,10),language_code:"en"});const day=result.content.forecast_days.find((item)=>item.date===appointment.startsAt.slice(0,10))??result.content.forecast_days[0];const chance=day?.precipitation_chance??null;const summary=day?.summary??result.content.summary;return{available:Boolean(day),location:result.content.location||location,date:appointment.startsAt.slice(0,10),summary,precipitationChance:chance,high:day?.high??null,low:day?.low??null,unit:result.content.conditions.unit,rainLikely:(chance??0)>=40||/rain|storm|shower/i.test(summary),asOf:new Date().toISOString(),source:result.content.sources[0]?.title??"Weather forecast"};}catch{return{available:false,location,date:appointment.startsAt.slice(0,10),summary:"",precipitationChance:null,high:null,low:null,unit:"°F",rainLikely:false,asOf:new Date().toISOString(),source:""};}} }),

  getExpansionSuite: defineAction({ request:z.object({today:z.string().regex(/^\d{4}-\d{2}-\d{2}$/)}), response:z.object({
    jobs:z.array(z.object({id:z.number(),label:z.string(),clientId:z.number().nullable(),clientName:z.string(),clientPhone:z.string()})), clients:z.array(z.object({id:z.number(),name:z.string(),phone:z.string()})),
    warranties:z.array(z.object({id:z.number(),jobId:z.number(),clientId:z.number().nullable(),jobLabel:z.string(),clientName:z.string(),clientPhone:z.string(),terms:z.string(),startDate:z.string(),durationMonths:z.number(),expiryDate:z.string(),status:z.enum(["active","expiring","expired"])})),
    lossReport:z.array(z.object({reason:z.string(),count:z.number(),value:z.number()})),
    crewHours:z.array(z.object({crewMember:z.string(),jobId:z.number(),jobLabel:z.string(),hours:z.number()})),
    suppliers:z.array(z.object({id:z.number(),name:z.string(),category:z.string(),phone:z.string(),email:z.string(),notes:z.string(),orderCount:z.number(),orderTotal:z.number()})),
    plans:z.array(z.object({id:z.number(),clientId:z.number().nullable(),clientName:z.string(),clientPhone:z.string(),title:z.string(),tasks:z.string(),startDate:z.string(),intervalMonths:z.number(),nextDueDate:z.string(),lastJobId:z.number().nullable(),active:z.boolean()})),
    scans:z.array(z.object({id:z.number(),jobId:z.number().nullable(),expenseId:z.number().nullable(),title:z.string(),kind:z.enum(["receipt","contract","other"]),filename:z.string(),url:z.string(),createdAt:z.string()})),
    videos:z.array(z.object({id:z.number(),jobId:z.number(),jobLabel:z.string(),caption:z.string(),branded:z.boolean(),filename:z.string(),contentType:z.string(),url:z.string(),createdAt:z.string()}))
  }), async handler(ctx,args){const db=ctx.db<typeof schema>();const [jobRows,clientRows,warrantyRows,quoteRows,timeRows,supplierRows,expenseRows,receiptRows,planRows,scanRows,videoRows]=await Promise.all([db.select().from(schema.jobs),db.select().from(schema.clients),db.select().from(schema.warranties),db.select().from(schema.quotes),db.select().from(schema.timeEntries),db.select().from(schema.suppliers),db.select().from(schema.businessExpenses),db.select().from(schema.receipts),db.select().from(schema.maintenancePlans),db.select().from(schema.scannedDocuments),db.select().from(schema.slideshowVideos)]);const jobLabel=(id:number)=>{const j=jobRows.find(x=>x.id===id);return j?`${j.clientName} · ${j.jobType}`:`Job #${id}`};const today=new Date(`${args.today}T12:00:00`).getTime();const lossKeys=["price","timing","competitor","no_response","other"] as const;const weekStart=new Date(`${args.today}T12:00:00`);weekStart.setDate(weekStart.getDate()-((weekStart.getDay()+6)%7));weekStart.setHours(0,0,0,0);return{jobs:jobRows.map(j=>({id:j.id,label:jobLabel(j.id),clientId:j.clientId,clientName:j.clientName,clientPhone:j.clientPhone})),clients:clientRows.map(c=>({id:c.id,name:c.name,phone:c.phone})),warranties:warrantyRows.map(w=>{const j=jobRows.find(x=>x.id===w.jobId);const days=Math.ceil((new Date(`${w.expiryDate}T12:00:00`).getTime()-today)/86400000);return{id:w.id,jobId:w.jobId,clientId:w.clientId??null,jobLabel:jobLabel(w.jobId),clientName:j?.clientName??"",clientPhone:j?.clientPhone??"",terms:w.terms,startDate:w.startDate,durationMonths:w.durationMonths,expiryDate:w.expiryDate,status:(days<0?"expired":days<=60?"expiring":"active") as "active"|"expiring"|"expired"}}),lossReport:lossKeys.map(reason=>{const rows=quoteRows.filter(q=>q.automationStatus==="lost"&&q.lostReason===reason);return{reason,count:rows.length,value:rows.reduce((s,q)=>s+Number(q.total.replace(/[^0-9.-]/g,"")||0),0)}}),crewHours:timeRows.filter(t=>t.startedAt>=weekStart).map(t=>({crewMember:t.crewMember||"Unassigned",jobId:t.jobId,jobLabel:jobLabel(t.jobId),hours:Math.max(0,((t.endedAt?.getTime()??Date.now())-t.startedAt.getTime())/3600000)})),suppliers:supplierRows.map(s=>{const orders=[...expenseRows.filter(e=>e.supplierId===s.id).map(e=>e.amount),...receiptRows.filter(r=>r.supplierId===s.id).map(r=>r.amount)];return{id:s.id,name:s.name,category:s.category,phone:s.phone,email:s.email,notes:s.notes,orderCount:orders.length,orderTotal:orders.reduce((n,v)=>n+Number(v.replace(/[^0-9.-]/g,"")||0),0)}}),plans:planRows.map(p=>({id:p.id,clientId:p.clientId,clientName:p.clientName,clientPhone:p.clientPhone,title:p.title,tasks:p.tasks,startDate:p.startDate,intervalMonths:p.intervalMonths,nextDueDate:p.nextDueDate,lastJobId:p.lastJobId,active:p.active})),scans:await Promise.all(scanRows.map(async s=>({id:s.id,jobId:s.jobId,expenseId:s.expenseId,title:s.title,kind:s.kind,filename:s.filename,url:await ctx.blobs.getUrl(s.blobKey),createdAt:s.createdAt.toISOString()}))),videos:await Promise.all(videoRows.map(async v=>({id:v.id,jobId:v.jobId,jobLabel:jobLabel(v.jobId),caption:v.caption,branded:v.branded,filename:v.filename,contentType:v.contentType,url:await ctx.blobs.getUrl(v.blobKey),createdAt:v.createdAt.toISOString()})))};} }),
  saveWarranty: defineAction({request:z.object({id:z.number().int().positive().nullable().default(null),jobId:z.number().int().positive(),terms:z.string().trim().max(5000),startDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),durationMonths:z.number().int().min(1).max(240)}),response:z.object({id:z.number()}),async handler(ctx,args){const db=ctx.db<typeof schema>();const job=(await db.select().from(schema.jobs).where(eq(schema.jobs.id,args.jobId)).limit(1))[0];const d=new Date(`${args.startDate}T12:00:00`);d.setMonth(d.getMonth()+args.durationMonths);const values={jobId:args.jobId,clientId:job?.clientId??null,terms:args.terms,startDate:args.startDate,durationMonths:args.durationMonths,expiryDate:d.toISOString().slice(0,10),updatedAt:new Date()};if(args.id){await db.update(schema.warranties).set(values).where(eq(schema.warranties.id,args.id));ctx.invalidateQueries();return{id:args.id};}const rows=await db.insert(schema.warranties).values({...values,createdAt:new Date()}).returning({id:schema.warranties.id});const made=rows[0];if(!made)throw new Error("Could not save warranty.");ctx.invalidateQueries();return{id:made.id};}}),
  saveSupplier: defineAction({request:z.object({id:z.number().int().positive().nullable().default(null),name:z.string().trim().min(1).max(160),category:z.string().trim().max(120),phone:z.string().trim().max(80),email:z.string().trim().email().or(z.literal("")),notes:z.string().trim().max(2000)}),response:z.object({id:z.number()}),async handler(ctx,args){const db=ctx.db<typeof schema>();const now=new Date();if(args.id){await db.update(schema.suppliers).set({name:args.name,category:args.category,phone:args.phone,email:args.email,notes:args.notes,updatedAt:now}).where(eq(schema.suppliers.id,args.id));ctx.invalidateQueries();return{id:args.id};}const rows=await db.insert(schema.suppliers).values({...args,id:undefined,createdAt:now,updatedAt:now}).returning({id:schema.suppliers.id});const made=rows[0];if(!made)throw new Error("Could not save supplier.");ctx.invalidateQueries();return{id:made.id};}}),
  saveMaintenancePlan: defineAction({request:z.object({id:z.number().int().positive().nullable().default(null),clientId:z.number().int().positive().nullable().default(null),clientName:z.string().trim().min(1).max(160),clientPhone:z.string().trim().max(80),title:z.string().trim().min(1).max(200),tasks:z.string().trim().max(3000),startDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),intervalMonths:z.number().int().min(1).max(120),active:z.boolean().default(true)}),response:z.object({id:z.number()}),async handler(ctx,args){const db=ctx.db<typeof schema>();const d=new Date(`${args.startDate}T12:00:00`);d.setMonth(d.getMonth()+args.intervalMonths);const values={clientId:args.clientId,clientName:args.clientName,clientPhone:args.clientPhone,title:args.title,tasks:args.tasks,startDate:args.startDate,intervalMonths:args.intervalMonths,nextDueDate:d.toISOString().slice(0,10),active:args.active,updatedAt:new Date()};if(args.id){await db.update(schema.maintenancePlans).set(values).where(eq(schema.maintenancePlans.id,args.id));ctx.invalidateQueries();return{id:args.id};}const rows=await db.insert(schema.maintenancePlans).values({...values,lastJobId:null,createdAt:new Date()}).returning({id:schema.maintenancePlans.id});const made=rows[0];if(!made)throw new Error("Could not save plan.");ctx.invalidateQueries();return{id:made.id};}}),
  completeMaintenancePlan: defineAction({
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ jobId: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const plan = (await db.select().from(schema.maintenancePlans).where(eq(schema.maintenancePlans.id, args.id)).limit(1))[0];
      if (!plan) throw new Error("Plan not found.");
      const today = new Date().toISOString().slice(0, 10);
      if (plan.lastJobId && plan.nextDueDate > today) return { jobId: plan.lastJobId };

      const cycleDueDate = plan.nextDueDate;
      const existing = (await db.select().from(schema.jobs).where(and(eq(schema.jobs.maintenancePlanId, plan.id), eq(schema.jobs.maintenanceDueDate, cycleDueDate))).limit(1))[0];
      const now = new Date();
      const inserted = existing ? [] : await db.insert(schema.jobs).values({
        clientId: plan.clientId,
        clientName: plan.clientName,
        clientPhone: plan.clientPhone,
        jobAddress: "Address pending",
        jobType: plan.title,
        notes: plan.tasks,
        jobDate: cycleDueDate,
        maintenancePlanId: plan.id,
        maintenanceDueDate: cycleDueDate,
        createdAt: now,
        updatedAt: now,
      }).onConflictDoNothing().returning({ id: schema.jobs.id });
      const made = existing ?? inserted[0] ?? (await db.select().from(schema.jobs).where(and(eq(schema.jobs.maintenancePlanId, plan.id), eq(schema.jobs.maintenanceDueDate, cycleDueDate))).limit(1))[0];
      if (!made) throw new Error("Could not create maintenance job.");

      const next = new Date(`${cycleDueDate}T12:00:00`);
      next.setMonth(next.getMonth() + plan.intervalMonths);
      await db.update(schema.maintenancePlans).set({ lastJobId: made.id, nextDueDate: next.toISOString().slice(0, 10), updatedAt: now }).where(and(eq(schema.maintenancePlans.id, plan.id), eq(schema.maintenancePlans.nextDueDate, cycleDueDate)));
      ctx.invalidateQueries();
      return { jobId: made.id };
    }
  }),
  saveScannedDocument: defineAction({
    request: z.object({
      jobId: z.number().int().positive().nullable().default(null),
      expenseId: z.number().int().positive().nullable().default(null),
      title: z.string().trim().min(1).max(200),
      kind: z.enum(["receipt", "contract", "other"]),
      filename: z.string().min(1).max(240),
      dataBase64: z.string().min(1).max(30_000_000),
      expenseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).or(z.literal("")).default(""),
      vendor: z.string().trim().max(160).default(""),
      amount: z.string().trim().max(80).default(""),
      category: z.string().trim().max(80).default("materials"),
      note: z.string().trim().max(1000).default(""),
    }),
    response: z.object({ id: z.number(), expenseId: z.number().nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let expenseId = args.kind === "receipt" ? args.expenseId : null;
      let createdExpenseId: number | null = null;
      if (args.kind === "receipt" && !expenseId) {
        if (!args.expenseDate || !args.amount) throw new Error("Receipt date and amount are required.");
        const expenseRows = await db.insert(schema.businessExpenses).values({
          expenseDate: args.expenseDate,
          vendor: args.vendor || args.title,
          amount: normalizeMoney(args.amount, "0.00"),
          category: args.category || "materials",
          jobId: args.jobId,
          supplierId: null,
          note: args.note,
          createdAt: new Date(),
        }).returning({ id: schema.businessExpenses.id });
        createdExpenseId = expenseRows[0]?.id ?? null;
        expenseId = createdExpenseId;
        if (!expenseId) throw new Error("Could not create expense from receipt.");
      }
      if (expenseId) {
        const expense = (await db.select({ id: schema.businessExpenses.id }).from(schema.businessExpenses).where(eq(schema.businessExpenses.id, expenseId)).limit(1))[0];
        if (!expense) throw new Error("Expense not found.");
      }

      const key = `scans/${args.jobId ?? "general"}/${crypto.randomUUID()}.pdf`;
      await ctx.blobs.put(key, Buffer.from(args.dataBase64, "base64"), { contentType: "application/pdf" });
      try {
        const rows = await db.insert(schema.scannedDocuments).values({ jobId: args.jobId, expenseId, title: args.title, kind: args.kind, blobKey: key, filename: args.filename, createdAt: new Date() }).returning({ id: schema.scannedDocuments.id });
        const made = rows[0];
        if (!made) throw new Error("Could not save scan.");
        ctx.invalidateQueries();
        return { id: made.id, expenseId };
      } catch (error) {
        await ctx.blobs.delete(key);
        if (createdExpenseId) await db.delete(schema.businessExpenses).where(eq(schema.businessExpenses.id, createdExpenseId));
        throw error;
      }
    }
  }),
  // Document scanner standalone (2026-11-24): link / re-link / unlink a
  // saved scan. Mirrors linkQuoteToJob's company scoping: the scan must
  // belong to the caller's company and the target job is resolved through
  // requireJobCompany. jobId: null unlinks to General — linking is always
  // an option, never forced. A receipt scan's linked business expense
  // follows the scan (the expense was created with the scan's jobId, so
  // job costing stays attached to the same job as its receipt PDF).
  setScannedDocumentJob: defineAction({
    request: z.object({ scanId: z.number().int().positive(), jobId: z.number().int().positive().nullable() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const scan = (await db.select().from(schema.scannedDocuments).where(eq(schema.scannedDocuments.id, args.scanId)).limit(1))[0];
      if (!scan || scan.companyId !== workspaceIdentity(ctx).workspaceCompanyId) throw new Error("Scan not found.");
      if (args.jobId !== null) {
        const { job } = await requireJobCompany(ctx, db, args.jobId);
        if (job.companyId !== scan.companyId) throw new Error("Scan not found.");
      }
      await db.update(schema.scannedDocuments).set({ jobId: args.jobId }).where(eq(schema.scannedDocuments.id, args.scanId));
      if (scan.expenseId) {
        await db.update(schema.businessExpenses).set({ jobId: args.jobId }).where(eq(schema.businessExpenses.id, scan.expenseId));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
  saveSlideshowVideo: defineAction({request:z.object({jobId:z.number().int().positive(),caption:z.string().trim().max(2000),branded:z.boolean(),filename:z.string().min(1).max(240),contentType:z.string().max(100),dataBase64:z.string().min(1).max(80_000_000),photoIds:z.array(z.number().int().positive()).min(1).max(100)}),response:z.object({id:z.number()}),async handler(ctx,args){const db=ctx.db<typeof schema>();const {job}=await requireJobCompany(ctx,db,args.jobId);const photoRows=await db.select().from(schema.photos);const requested=photoRows.filter(p=>args.photoIds.includes(p.id)&&p.jobId===job.id);if(requested.length!==args.photoIds.length||requested.some(p=>p.excludeFromSocial))throw new Error("A photo marked Not for social cannot be exported.");const key=`slideshows/${job.id}/${crypto.randomUUID()}`;await ctx.blobs.put(key,Buffer.from(args.dataBase64,"base64"),{contentType:args.contentType});const rows=await ctx.db<typeof schema>().insert(schema.slideshowVideos).values({jobId:job.id,caption:args.caption,branded:args.branded,blobKey:key,filename:args.filename,contentType:args.contentType,createdAt:new Date()}).returning({id:schema.slideshowVideos.id});const made=rows[0];if(!made)throw new Error("Could not save video.");ctx.invalidateQueries();return{id:made.id};}}),
  getTaxExport: defineAction({request:z.object({year:z.number().int().min(2000).max(2100)}),response:z.object({rows:z.array(z.object({month:z.string(),type:z.enum(["revenue","expense","materials"]),category:z.string(),date:z.string(),description:z.string(),amount:z.number()}))}),async handler(ctx,args){const db=ctx.db<typeof schema>();const [payments,invoices,expenses,receipts,jobs]=await Promise.all([db.select().from(schema.payments),db.select().from(schema.invoices),db.select().from(schema.businessExpenses),db.select().from(schema.receipts),db.select().from(schema.jobs)]);const prefix=String(args.year);const rows=[...payments.filter(p=>p.paymentDate.startsWith(prefix)).map(p=>{const inv=invoices.find(i=>i.id===p.invoiceId);return{month:p.paymentDate.slice(0,7),type:"revenue" as const,category:p.method||"payment",date:p.paymentDate,description:inv?`${inv.clientName} · ${inv.jobType}`:`Invoice #${p.invoiceId}`,amount:Number(p.amount.replace(/[^0-9.-]/g,"")||0)}}),...expenses.filter(e=>e.expenseDate.startsWith(prefix)).map(e=>({month:e.expenseDate.slice(0,7),type:"expense" as const,category:e.category,date:e.expenseDate,description:[e.vendor,e.note].filter(Boolean).join(" · "),amount:Number(e.amount.replace(/[^0-9.-]/g,"")||0)})),...receipts.filter(r=>r.purchaseDate.startsWith(prefix)).map(r=>({month:r.purchaseDate.slice(0,7),type:"materials" as const,category:"job materials",date:r.purchaseDate,description:`${r.vendor}${jobs.find(j=>j.id===r.jobId)?` · ${jobs.find(j=>j.id===r.jobId)?.clientName}`:""}`,amount:Number(r.amount.replace(/[^0-9.-]/g,"")||0)}))];return{rows:rows.sort((a,b)=>a.date.localeCompare(b.date))};}}),


  // ---------------------------------------------------------------------
  // Exports (accountant-grade, Danny 2026-10-27): the company's own books
  // as spreadsheet files + a batch PDF ZIP of invoices. Transport follows
  // exportBackup: the action returns { filename, dataBase64 } and the
  // client decodes + downloads. Gating is layered like everything else:
  // OFFICE_ACTIONS in the role map (Field is refused outright) and the
  // seeMoney switch family in assertAccessAllowed (a member whose money
  // switch is off is refused server-side, never just hidden in the UI).
  // Every query is scoped to the caller's companyId — a login can only
  // ever export its own company's data. CSV amounts are plain numbers
  // derived through invoiceShape, so Paid/Balance columns reconcile with
  // what the app screens show.
  exportInvoicesCsv: defineAction({
    request: exportRequestSchema,
    response: exportFileResponseSchema,
    async handler(ctx, args) {
      const { rows, suffix } = await exportInvoiceRows(ctx, args);
      const csv = toCsv(
        ["Invoice Number", "Status", "Client", "Client Email", "Job", "Job Address", "Issue Date", "Due Date", "Subtotal", "Discount", "Tax", "Total", "Paid", "Late Fee", "Balance"],
        rows.map(({ row, shaped, jobLabel }) => {
          const subtotal = moneyNum(row.subtotal);
          const discount = round2(row.discountType === "percent" ? (subtotal * moneyNum(row.discountValue)) / 100 : moneyNum(row.discountValue));
          const tax = round2(moneyNum(row.total) - subtotal + discount);
          return [shaped.invoiceNumber, row.status, row.clientName, row.clientEmail, jobLabel, row.jobAddress, shaped.issueDate || effectiveDateKey(row), row.dueDate, fmtMoneyNum(subtotal), fmtMoneyNum(discount), fmtMoneyNum(tax), fmtMoneyNum(row.total), shaped.paidApplied, shaped.lateFeeAccrued, shaped.balanceRemaining];
        }),
      );
      return { filename: `crewkat-invoices-${suffix}.csv`, dataBase64: Buffer.from(csv, "utf8").toString("base64"), rowCount: rows.length };
    },
  }),
  exportPaymentsCsv: defineAction({
    request: exportRequestSchema,
    response: exportFileResponseSchema,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const companyId = workspaceIdentity(ctx).workspaceCompanyId;
      const range = exportPeriodRange(args);
      const invoiceRows = await db.select().from(schema.invoices).where(eq(schema.invoices.companyId, companyId));
      const invoiceById = new Map(invoiceRows.map((r) => [r.id, r]));
      const paymentRows = (await db.select().from(schema.payments).where(eq(schema.payments.companyId, companyId)))
        .filter((p) => invoiceById.has(p.invoiceId) && inExportRange(p.paymentDate, range))
        .sort((a, b) => a.paymentDate.localeCompare(b.paymentDate) || a.id - b.id);
      const csv = toCsv(
        ["Date", "Invoice Number", "Client", "Method", "Amount", "Note"],
        paymentRows.map((p) => {
          const inv = invoiceById.get(p.invoiceId);
          return [p.paymentDate, inv ? inv.invoiceNumber || `INV-${String(inv.id).padStart(4, "0")}` : "", inv?.clientName ?? "", p.method, fmtMoneyNum(p.amount), p.note];
        }),
      );
      return { filename: `crewkat-payments-${exportPeriodSuffix(args, range)}.csv`, dataBase64: Buffer.from(csv, "utf8").toString("base64"), rowCount: paymentRows.length };
    },
  }),
  exportExpensesCsv: defineAction({
    request: exportRequestSchema,
    response: exportFileResponseSchema,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const companyId = workspaceIdentity(ctx).workspaceCompanyId;
      const range = exportPeriodRange(args);
      const jobRows = await db.select().from(schema.jobs).where(eq(schema.jobs.companyId, companyId));
      const jobById = new Map(jobRows.map((j) => [j.id, j]));
      const jobLabel = (jobId: number | null) => {
        const job = jobId ? jobById.get(jobId) : undefined;
        return job ? job.jobType || job.clientName : "";
      };
      type Row = [string, string, string, string, string, string, string];
      const expenseRows: Row[] = (await db.select().from(schema.businessExpenses).where(eq(schema.businessExpenses.companyId, companyId)))
        .filter((e) => inExportRange(e.expenseDate, range))
        .map((e): Row => [e.expenseDate, e.vendor, e.category, jobLabel(e.jobId), fmtMoneyNum(e.amount), e.note, "Expense"]);
      // Receipts are job costs too (the Wave 1 budget and getTaxExport
      // both count them); they carry no category of their own, so they
      // ride under the same "Job materials" label the tax export uses.
      const receiptRows: Row[] = (await db.select().from(schema.receipts).where(eq(schema.receipts.companyId, companyId)))
        .filter((r) => inExportRange(r.purchaseDate, range))
        .map((r): Row => [r.purchaseDate, r.vendor, "Job materials", jobLabel(r.jobId), fmtMoneyNum(r.amount), r.note, "Receipt"]);
      const all = [...expenseRows, ...receiptRows].sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
      const csv = toCsv(["Date", "Vendor", "Category", "Job", "Amount", "Note", "Source"], all);
      return { filename: `crewkat-expenses-${exportPeriodSuffix(args, range)}.csv`, dataBase64: Buffer.from(csv, "utf8").toString("base64"), rowCount: all.length };
    },
  }),
  exportInvoicesPdfZip: defineAction({
    request: exportRequestSchema,
    response: exportFileResponseSchema,
    async handler(ctx, args) {
      const { rows, suffix } = await exportInvoiceRows(ctx, args);
      if (rows.length > EXPORT_PDF_ZIP_MAX) {
        throw new Error(`That period has ${rows.length} invoices — the PDF bundle caps at ${EXPORT_PDF_ZIP_MAX}. Pick a shorter period.`);
      }
      const entries: Record<string, Uint8Array> = {};
      const usedNames = new Set<string>();
      for (const { row, shaped } of rows) {
        const payload: DocumentLinkPdfPayload = {
          kind: "invoice", documentId: row.id,
          clientName: row.clientName, jobAddress: row.jobAddress, jobType: row.jobType,
          lineItems: JSON.parse(row.lineItemsJson) as DocumentLinkPdfPayload["lineItems"],
          subtotal: row.subtotal, total: row.total, footnote: row.footnote,
          invoiceNumber: row.invoiceNumber, issueDate: row.issueDate, dueDate: row.dueDate, expiryDate: "", status: row.status,
          paidToDate: shaped.paidToDate, lateFeeAccrued: shaped.lateFeeAccrued, totalWithLateFee: shaped.totalWithLateFee,
          discountType: row.discountType, discountValue: row.discountValue, taxType: row.taxType, taxValue: row.taxValue,
          theme: row.theme, font: row.font, accentColor: row.accentColor,
          showTaxLine: row.showTaxLine, showDiscountLine: row.showDiscountLine, showPaidLine: row.showPaidLine,
          showPaymentTerms: row.showPaymentTerms, showFooterNotes: row.showFooterNotes, showLogo: row.showLogo, showCompanyInfo: row.showCompanyInfo,
          customizeJson: row.customizeJson, depositType: row.depositType, depositValue: row.depositValue,
        };
        const { bytes, filename } = await buildDocumentLinkPdf(ctx, payload, "en");
        let name = filename;
        let n = 2;
        while (usedNames.has(name)) { name = filename.replace(/\.pdf$/, `-${n}.pdf`); n++; }
        usedNames.add(name);
        entries[name] = bytes;
      }
      const zip = zipSync(entries);
      return { filename: `crewkat-invoices-${suffix}.zip`, dataBase64: Buffer.from(zip).toString("base64"), rowCount: rows.length };
    },
  }),

  getDocumentParameters: defineAction({ request:z.object({}), response:z.object({defaultTaxRate:z.string()}), async handler(ctx){const row=(await ctx.db<typeof schema>().select().from(schema.adminParameters).where(eq(schema.adminParameters.id,1)).limit(1))[0];return{defaultTaxRate:row?.defaultTaxRate??"0"};} }),
  getAdminConsole: defineAction({
    request: z.object({ table: z.string().max(80).default("jobs") }),
    response: z.object({
      allowed: z.boolean(),
      currentUser: z.object({ id: z.number(), name: z.string(), role: z.enum(["owner", "crew"]) }).nullable(),
      inbox: z.array(z.object({ id: z.number(), kind: z.enum(["support", "problem", "question", "general", "feature"]), subject: z.string(), message: z.string(), language: languageSchema, status: z.enum(["open", "resolved"]), isUnread: z.boolean(), createdAt: z.string(), resolvedAt: z.string().nullable() })),
      users: z.array(z.object({ id: z.number(), name: z.string(), role: z.enum(["owner", "crew"]), isCurrent: z.boolean(), active: z.boolean(), createdAt: z.string() })),
      exitFeedback: z.array(z.object({ id: z.number(), userName: z.string(), role: z.string(), reason: z.string(), details: z.string(), createdAt: z.string() })),
      parameters: z.object({ paymentDay1: z.number(), paymentDay2: z.number(), paymentDay3: z.number(), reviewDelayDays: z.number(), reengagementMonth1: z.number(), reengagementMonth2: z.number(), quoteExpiryWarningDays: z.number(), materialLeadTimeDays: z.number(), defaultTaxRate: z.string(), hourlyLaborCost: z.string() }),
      tables: z.array(z.object({ key: z.string(), count: z.number() })),
      recentRows: z.array(z.object({ id: z.string(), title: z.string(), detail: z.string(), date: z.string() })),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let userRows = await db.select().from(schema.appUsers).orderBy(schema.appUsers.id);
      if (userRows.length === 0) {
        await db.insert(schema.appUsers).values({ name: "Danny", role: "owner", isCurrent: true, active: true, createdAt: new Date(), updatedAt: new Date() });
        userRows = await db.select().from(schema.appUsers).orderBy(schema.appUsers.id);
      }
      const current = userRows.find((user) => user.isCurrent && user.active) ?? null;
      if (!current || current.role !== "owner") return { allowed: false, currentUser: current ? { id: current.id, name: current.name, role: current.role } : null, inbox: [], users: [], exitFeedback: [], parameters: { paymentDay1: 3, paymentDay2: 14, paymentDay3: 30, reviewDelayDays: 1, reengagementMonth1: 6, reengagementMonth2: 12, quoteExpiryWarningDays: 3, materialLeadTimeDays: 14, defaultTaxRate: "0", hourlyLaborCost: "0" }, tables: [], recentRows: [] };
      let parameter = (await db.select().from(schema.adminParameters).where(eq(schema.adminParameters.companyId, workspaceIdentity(ctx).workspaceCompanyId)).limit(1))[0];
      if (!parameter) {
        await db.insert(schema.adminParameters).values({ updatedAt: new Date() });
        parameter = (await db.select().from(schema.adminParameters).where(eq(schema.adminParameters.companyId, workspaceIdentity(ctx).workspaceCompanyId)).limit(1))[0];
      }
      if (!parameter) throw new Error("Admin parameters are unavailable.");
      const collections = await Promise.all([
        db.select().from(schema.clients), db.select().from(schema.jobs), db.select().from(schema.photos), db.select().from(schema.documents), db.select().from(schema.quotes), db.select().from(schema.invoices), db.select().from(schema.punchItems), db.select().from(schema.punchSignoffs), db.select().from(schema.progressUpdates), db.select().from(schema.settings), db.select().from(schema.timeEntries), db.select().from(schema.receipts), db.select().from(schema.crewTasks), db.select().from(schema.voiceNotes), db.select().from(schema.payments), db.select().from(schema.completionCertificates), db.select().from(schema.appointments), db.select().from(schema.leads), db.select().from(schema.selections), db.select().from(schema.dailyLogs), db.select().from(schema.internalNotes), db.select().from(schema.paymentMilestones), db.select().from(schema.automationLogs), db.select().from(schema.supportReports), db.select().from(schema.priceBookItems), db.select().from(schema.quoteTemplates), db.select().from(schema.mileageTrips), db.select().from(schema.businessExpenses), db.select().from(schema.subcontractors), db.select().from(schema.shareImages), db.select().from(schema.warranties), db.select().from(schema.slideshowVideos), db.select().from(schema.scannedDocuments), db.select().from(schema.suppliers), db.select().from(schema.maintenancePlans), db.select().from(schema.appUsers), db.select().from(schema.adminParameters),
      ]);
      const keys = ["clients","jobs","photos","documents","quotes","invoices","punch_items","punch_signoffs","progress_updates","settings","time_entries","receipts","crew_tasks","voice_notes","payments","completion_certificates","appointments","leads","selections","daily_logs","internal_notes","payment_milestones","automation_logs","support_reports","price_book_items","quote_templates","mileage_trips","business_expenses","subcontractors","share_images","warranties","slideshow_videos","scanned_documents","suppliers","maintenance_plans","app_users","admin_parameters"];
      const tables = keys.map((key, index) => ({ key, count: collections[index]?.length ?? 0 }));
      const selectedIndex = keys.indexOf(args.table);
      const selected = selectedIndex >= 0 ? collections[selectedIndex] ?? [] : [];
      const recentRows = selected.slice(-8).reverse().map((value, index) => {
        const row = value as unknown as Record<string, unknown>;
        const id = String(row.id ?? index + 1);
        const title = String(row.name ?? row.clientName ?? row.title ?? row.subject ?? row.item ?? row.label ?? row.jobType ?? `${args.table.replaceAll("_", " ")} #${id}`);
        const detail = String(row.status ?? row.stage ?? row.kind ?? row.role ?? row.vendor ?? row.category ?? row.phone ?? row.email ?? "Stored record");
        const rawDate = row.updatedAt ?? row.createdAt ?? row.paymentDate ?? row.issueDate ?? row.jobDate ?? row.startsAt ?? row.expenseDate ?? row.tripDate ?? "";
        const date = rawDate instanceof Date ? rawDate.toISOString() : String(rawDate);
        return { id, title, detail, date };
      });
      const inboxRows = await db.select().from(schema.supportReports).orderBy(desc(schema.supportReports.createdAt));
      const exitRows = await db.select().from(schema.appUserExitFeedback).orderBy(desc(schema.appUserExitFeedback.createdAt)).limit(20);
      return {
        allowed: true,
        currentUser: { id: current.id, name: current.name, role: current.role },
        inbox: inboxRows.map((row) => ({ id: row.id, kind: row.kind, subject: row.subject, message: row.message, language: row.language, status: row.status, isUnread: row.isUnread, createdAt: row.createdAt.toISOString(), resolvedAt: row.resolvedAt?.toISOString() ?? null })),
        users: userRows.map((row) => ({ id: row.id, name: row.name, role: row.role, isCurrent: row.isCurrent, active: row.active, createdAt: row.createdAt.toISOString() })),
        exitFeedback: exitRows.map((row) => ({ id: row.id, userName: row.userName, role: row.role, reason: row.reason, details: row.details, createdAt: row.createdAt.toISOString() })),
        parameters: { paymentDay1: parameter.paymentDay1, paymentDay2: parameter.paymentDay2, paymentDay3: parameter.paymentDay3, reviewDelayDays: parameter.reviewDelayDays, reengagementMonth1: parameter.reengagementMonth1, reengagementMonth2: parameter.reengagementMonth2, quoteExpiryWarningDays: parameter.quoteExpiryWarningDays, materialLeadTimeDays: parameter.materialLeadTimeDays, defaultTaxRate: parameter.defaultTaxRate, hourlyLaborCost: parameter.hourlyLaborCost },
        tables,
        recentRows,
      };
    },
  }),
  updateSupportReport: defineAction({ request: z.object({ id: z.number().int().positive(), status: z.enum(["open", "resolved"]), isUnread: z.boolean() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db=ctx.db<typeof schema>(); const current=(await db.select().from(schema.appUsers).where(eq(schema.appUsers.isCurrent,true)).limit(1))[0]; if(!current||current.role!=="owner") throw new Error("Owner access required."); await db.update(schema.supportReports).set({status:args.status,isUnread:args.isUnread,resolvedAt:args.status==="resolved"?new Date():null,updatedAt:new Date()}).where(eq(schema.supportReports.id,args.id)); ctx.invalidateQueries(); return{ok:true}; } }),
  addAppUser: defineAction({ request: z.object({ name: z.string().trim().min(1).max(160), role: z.enum(["owner", "crew"]) }), response: z.object({ id: z.number() }), async handler(ctx,args){const db=ctx.db<typeof schema>();const current=(await db.select().from(schema.appUsers).where(eq(schema.appUsers.isCurrent,true)).limit(1))[0];if(!current||current.role!=="owner")throw new Error("Owner access required.");const rows=await db.insert(schema.appUsers).values({name:args.name,role:args.role,isCurrent:false,active:true,createdAt:new Date(),updatedAt:new Date()}).returning({id:schema.appUsers.id});const made=rows[0];if(!made)throw new Error("Could not add user.");ctx.invalidateQueries();return{id:made.id};} }),
  updateAppUser: defineAction({ request: z.object({ id: z.number().int().positive(), role: z.enum(["owner", "crew"]), active: z.boolean() }), response:z.object({ok:z.literal(true)}), async handler(ctx,args):Promise<{ok:true}>{const db=ctx.db<typeof schema>();const current=(await db.select().from(schema.appUsers).where(eq(schema.appUsers.isCurrent,true)).limit(1))[0];if(!current||current.role!=="owner")throw new Error("Owner access required.");await db.update(schema.appUsers).set({role:args.role,active:args.active,updatedAt:new Date()}).where(eq(schema.appUsers.id,args.id));ctx.invalidateQueries();return{ok:true};} }),
  // Build 0.6: delete an app user with 2-step client confirmation. Protected:
  // never the current user, never the Stallions (primary) account, and never
  // the last active owner (prevents lockout).
  deleteAppUser: defineAction({ request: z.object({ id: z.number().int().positive(), reason: z.enum(["too_expensive", "not_using_enough", "missing_features", "switched_tool", "business_closed", "temporary_break", "other"]).default("other"), details: z.string().trim().max(1000).default("") }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> {
    const db = ctx.db<typeof schema>();
    const current = (await db.select().from(schema.appUsers).where(eq(schema.appUsers.isCurrent, true)).limit(1))[0];
    if (!current || current.role !== "owner") throw new Error("Owner access required.");
    const target = (await db.select().from(schema.appUsers).where(eq(schema.appUsers.id, args.id)).limit(1))[0];
    if (!target) throw new Error("User not found.");
    if (target.isCurrent) throw new Error("You cannot delete your own account.");
    if (/stallions/i.test(target.name)) throw new Error("The Stallions account cannot be deleted.");
    if (target.role === "owner" && target.active) {
      const owners = await db.select({ id: schema.appUsers.id }).from(schema.appUsers).where(and(eq(schema.appUsers.role, "owner"), eq(schema.appUsers.active, true)));
      if (owners.length <= 1) throw new Error("You cannot delete the last owner account.");
    }
    // Record why they left so it shows in Admin -> Users.
    await db.insert(schema.appUserExitFeedback).values({
      companyId: target.companyId,
      userName: target.name,
      role: target.role,
      reason: args.reason,
      details: args.details,
      createdAt: new Date(),
    });
    await db.delete(schema.appUsers).where(eq(schema.appUsers.id, args.id));
    ctx.invalidateQueries();
    return { ok: true };
  } }),
  updateAdminParameters: defineAction({ request: z.object({ paymentDay1:z.number().int().min(1).max(365),paymentDay2:z.number().int().min(1).max(365),paymentDay3:z.number().int().min(1).max(365),reviewDelayDays:z.number().int().min(0).max(90),reengagementMonth1:z.number().int().min(1).max(120),reengagementMonth2:z.number().int().min(1).max(120),quoteExpiryWarningDays:z.number().int().min(0).max(90),materialLeadTimeDays:z.number().int().min(0).max(730),defaultTaxRate:z.string().trim().max(20),hourlyLaborCost:z.string().trim().max(80) }), response:z.object({ok:z.literal(true)}), async handler(ctx,args):Promise<{ok:true}>{if(!(args.paymentDay1<args.paymentDay2&&args.paymentDay2<args.paymentDay3))throw new Error("Payment days must increase.");if(!(args.reengagementMonth1<args.reengagementMonth2))throw new Error("Re-engagement months must increase.");const db=ctx.db<typeof schema>();const current=(await db.select().from(schema.appUsers).where(eq(schema.appUsers.isCurrent,true)).limit(1))[0];if(!current||current.role!=="owner")throw new Error("Owner access required.");const exists=(await db.select().from(schema.adminParameters).where(eq(schema.adminParameters.id,1)).limit(1))[0];if(exists)await db.update(schema.adminParameters).set({...args,updatedAt:new Date()}).where(eq(schema.adminParameters.id,1));else await db.insert(schema.adminParameters).values({id:1,...args,updatedAt:new Date()});const setting=(await db.select().from(schema.settings).where(eq(schema.settings.id,1)).limit(1))[0];if(setting)await db.update(schema.settings).set({hourlyCostRate:args.hourlyLaborCost,updatedAt:new Date()}).where(eq(schema.settings.id,1));ctx.invalidateQueries();return{ok:true};} }),

  // ---------------------------------------------------------------------
  // Track 1c: team & staff accounts. A company admin creates staff logins
  // on the SAME company (same company_id — one system, one dataset),
  // assigns each a role (admin / office / field), and can deactivate or
  // reactivate them. Enforcement is NOT here alone: these action names
  // sit in ADMIN_ACTIONS, so protectActions rejects non-admin callers
  // before the handler runs, and requireCompanyAdmin re-checks inside.
  // The owner row (role "owner") is never editable through this surface.
  listTeamMembers: defineAction({
    request: z.object({}),
    // Tier 2: the response also carries the company's crew sign-in code
    // and tier flag, so the Team section can show crew how to sign in
    // and render the upgrade prompt on the "app" tier.
    response: z.object({ members: z.array(teamMemberSchema), crewCode: z.string(), tier: z.enum(["app", "office"]) }),
    async handler(ctx) {
      const { identity, admin } = await requireCompanyAdmin(ctx);
      const db = platformDb(ctx);
      const company = await ensureCompanyRow(db, identity.workspaceCompanyId);
      const rows = await db.select().from(schema.authUsers)
        .where(eq(schema.authUsers.companyId, identity.workspaceCompanyId))
        .orderBy(schema.authUsers.createdAt, schema.authUsers.id);
      return {
        crewCode: company.crewCode ?? "",
        tier: company.tier,
        members: rows.map((row) => {
          const overrides = parseAccessOverrides(row.accessOverrides);
          const teamRole = productRoleOf(row.role);
          return { id: row.id, name: row.name, email: row.email, role: row.role, teamRole, active: !row.deactivatedAt, isSelf: row.id === admin.id, createdAt: row.createdAt.toISOString(), credentialType: row.credentialType ?? "email", overrides, access: effectiveAccess(teamRole, overrides) };
        }),
      };
    },
  }),
  createStaffAccount: defineAction({
    request: z.object({ name: z.string().trim().min(2).max(120), email: z.string().trim().email().max(200), password: z.string().min(10).max(200), role: z.enum(["admin", "office", "field"]) }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const { identity, admin } = await requireCompanyAdmin(ctx);
      const db = platformDb(ctx);
      // Tier 2 packaging: staff logins are an Office-tier capability.
      await assertOfficeTier(db, identity.workspaceCompanyId);
      const email = normalizedEmail(args.email);
      const duplicate = (await db.select({ id: schema.authUsers.id }).from(schema.authUsers).where(eq(schema.authUsers.email, email)).limit(1))[0];
      if (duplicate) throw new Error("An account with this email already exists. They should sign in with that email instead.");
      const now = new Date();
      const salt = randomHex(16);
      const referralCode = await uniqueReferralCode(db);
      const made = (await db.insert(schema.authUsers).values({
        name: args.name.trim(), email,
        passwordHash: await derivePassword(args.password, salt, AUTH_PASSWORD_ITERATIONS),
        passwordSalt: salt, passwordIterations: AUTH_PASSWORD_ITERATIONS,
        // The admin creates the login and vouches for the address, so the
        // staff member can sign in immediately (no verification round
        // trip). They can reset the password from the sign-in screen at
        // any time.
        emailVerifiedAt: now,
        companyId: identity.workspaceCompanyId,
        role: args.role,
        // Staff inherit the company's current plan tier at creation so
        // premium-gated work actions behave the same for the whole team.
        // (Billing itself stays on the owner's row — subscription fields
        // are NOT copied; the staff row is not a subscriber.)
        tier: admin.tier,
        marketplaceTermsAcceptedAt: now, marketplaceTermsVersion: MARKETPLACE_TERMS_VERSION, termsAcceptedAt: now, termsVersion: TERMS_OF_SERVICE_VERSION,
        referralCode, createdAt: now, updatedAt: now,
      }).returning({ id: schema.authUsers.id }))[0];
      if (!made) throw new Error("The staff account could not be created.");
      ctx.invalidateQueries();
      return { id: made.id };
    },
  }),
  updateStaffMember: defineAction({
    request: z.object({ userId: z.number().int().positive(), role: z.enum(["admin", "office", "field"]).optional(), active: z.boolean().optional() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const { identity, admin } = await requireCompanyAdmin(ctx);
      const db = platformDb(ctx);
      const target = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.id, args.userId)).limit(1))[0];
      if (!target || target.companyId !== identity.workspaceCompanyId) throw new Error("Team member not found.");
      if (target.id === admin.id) throw new Error("You can't change your own role or deactivate your own login.");
      if (target.role === "owner") throw new Error("The account owner's role can't be changed from here.");
      const nextRole = args.role ?? target.role;
      const nextActive = args.active ?? !target.deactivatedAt;
      // The company must always keep at least one active admin login.
      const removesAdmin = productRoleOf(target.role) === "admin" && !target.deactivatedAt && !(productRoleOf(nextRole) === "admin" && nextActive);
      if (removesAdmin) {
        const others = await db.select({ id: schema.authUsers.id, role: schema.authUsers.role }).from(schema.authUsers)
          .where(and(eq(schema.authUsers.companyId, identity.workspaceCompanyId), ne(schema.authUsers.id, target.id), isNull(schema.authUsers.deactivatedAt)));
        if (!others.some((row) => productRoleOf(row.role) === "admin")) {
          throw new Error("Your company needs at least one active admin — promote someone else first.");
        }
      }
      const patch: { role?: "admin" | "office" | "field"; deactivatedAt?: Date | null; updatedAt: Date } = { updatedAt: new Date() };
      if (args.role !== undefined) patch.role = args.role;
      if (args.active !== undefined) patch.deactivatedAt = args.active ? null : new Date();
      await db.update(schema.authUsers).set(patch).where(eq(schema.authUsers.id, target.id));
      if (args.active === false) {
        // Kill live sessions now; requireSession's deactivatedAt check
        // covers any proof that slips through in the meantime.
        await db.update(schema.authSessions).set({ revokedAt: new Date() })
          .where(and(eq(schema.authSessions.userId, target.id), isNull(schema.authSessions.revokedAt)));
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  // Tier 2: create a CREW LOGIN — a Field-preset member with no email
  // and no password. They sign in with the company crew code + the PIN
  // minted here (crewLogin). The plaintext PIN is returned exactly
  // once, in this response, for the admin to hand to the member; only
  // its PBKDF2 hash is stored. The row's password fields hold an
  // unusable random secret (same pattern as Google-created accounts),
  // so the email login can never authenticate as this member.
  createCrewLogin: defineAction({
    request: z.object({ name: z.string().trim().min(2).max(120), overrides: accessOverridesSchema.default({}) }),
    response: z.object({ id: z.number(), pin: z.string(), crewCode: z.string() }),
    async handler(ctx, args) {
      const { identity, admin } = await requireCompanyAdmin(ctx);
      const db = platformDb(ctx);
      await assertOfficeTier(db, identity.workspaceCompanyId);
      const company = await ensureCompanyRow(db, identity.workspaceCompanyId);
      const now = new Date();
      const pin = await generateUniqueCrewPin(db, identity.workspaceCompanyId);
      const pinSalt = randomHex(16);
      const passwordSalt = randomHex(16);
      const referralCode = await uniqueReferralCode(db);
      const overrides = serializeAccessOverrides(args.overrides);
      const made = (await db.insert(schema.authUsers).values({
        name: args.name.trim(),
        // Synthetic, non-deliverable address: the email column is NOT
        // NULL UNIQUE, but a crew login has no email — this value is
        // never displayed or mailed (the Team UI keys off
        // credentialType) and can never receive a reset code.
        email: `crew-${identity.workspaceCompanyId}-${randomHex(6)}@crew.invalid`,
        passwordHash: await derivePassword(randomHex(32), passwordSalt, AUTH_PASSWORD_ITERATIONS),
        passwordSalt, passwordIterations: AUTH_PASSWORD_ITERATIONS,
        emailVerifiedAt: now,
        companyId: identity.workspaceCompanyId,
        role: "field",
        credentialType: "crew_pin",
        pinHash: await derivePassword(pin, pinSalt, AUTH_PASSWORD_ITERATIONS),
        pinSalt,
        accessOverrides: overrides,
        tier: admin.tier,
        marketplaceTermsAcceptedAt: now, marketplaceTermsVersion: MARKETPLACE_TERMS_VERSION, termsAcceptedAt: now, termsVersion: TERMS_OF_SERVICE_VERSION,
        referralCode, createdAt: now, updatedAt: now,
      }).returning({ id: schema.authUsers.id }))[0];
      if (!made) throw new Error("The crew login could not be created.");
      ctx.invalidateQueries();
      return { id: made.id, pin, crewCode: company.crewCode ?? "" };
    },
  }),
  // Tier 2: re-issue a crew member's PIN (the old one stops working
  // immediately). The new plaintext PIN is returned once, like at
  // creation. Only crew logins have PINs; email logins reset through
  // the normal password flow.
  resetCrewPin: defineAction({
    request: z.object({ userId: z.number().int().positive() }),
    response: z.object({ pin: z.string() }),
    async handler(ctx, args) {
      const { identity } = await requireCompanyAdmin(ctx);
      const db = platformDb(ctx);
      const target = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.id, args.userId)).limit(1))[0];
      if (!target || target.companyId !== identity.workspaceCompanyId || target.credentialType !== "crew_pin") {
        throw new Error("Crew member not found.");
      }
      const pin = await generateUniqueCrewPin(db, identity.workspaceCompanyId, target.id);
      const pinSalt = randomHex(16);
      await db.update(schema.authUsers).set({
        pinHash: await derivePassword(pin, pinSalt, AUTH_PASSWORD_ITERATIONS),
        pinSalt, updatedAt: new Date(),
      }).where(eq(schema.authUsers.id, target.id));
      ctx.invalidateQueries();
      return { pin };
    },
  }),
  // Tier 2: set a member's access switches. The patch is per-switch:
  // true/false stores an override, null clears it back to the role
  // preset, absent leaves it untouched. Applies to staff accounts
  // (office/field, either credential type) — never the owner's row
  // (Admins are never switch-limited; see effectiveAccess).
  setMemberAccess: defineAction({
    request: z.object({ userId: z.number().int().positive(), overrides: accessOverridesPatchSchema }),
    response: z.object({ ok: z.literal(true), overrides: accessOverridesSchema, access: effectiveAccessSchema }),
    async handler(ctx, args) {
      const { identity } = await requireCompanyAdmin(ctx);
      const db = platformDb(ctx);
      await assertOfficeTier(db, identity.workspaceCompanyId);
      const target = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.id, args.userId)).limit(1))[0];
      if (!target || target.companyId !== identity.workspaceCompanyId) throw new Error("Team member not found.");
      if (target.role === "owner") throw new Error("The account owner's access can't be limited — owners always have full access.");
      const next: AccessOverrides = { ...parseAccessOverrides(target.accessOverrides) };
      for (const key of ACCESS_SWITCHES) {
        const value = args.overrides[key];
        if (value === null) delete next[key];
        else if (typeof value === "boolean") next[key] = value;
      }
      await db.update(schema.authUsers).set({ accessOverrides: serializeAccessOverrides(next), updatedAt: new Date() })
        .where(eq(schema.authUsers.id, target.id));
      ctx.invalidateQueries();
      return { ok: true as const, overrides: next, access: effectiveAccess(productRoleOf(target.role), next) };
    },
  }),

  createPortalLink: defineAction({ request: z.object({ jobId: z.number().int().positive(), expiresInDays: z.union([z.literal(30), z.literal(90), z.literal(365), z.literal(0)]).default(90) }), response: z.object({ token: z.string(), shortCode: z.string(), route: z.string(), expiresAt: z.string().nullable() }), async handler(ctx, args) { const db=ctx.db<typeof schema>(); const job=(await db.select().from(schema.jobs).where(eq(schema.jobs.id,args.jobId)).limit(1))[0]; if(!job) throw new Error("Job not found."); const token=`${crypto.randomUUID().replace(/-/g,"")}${crypto.randomUUID().replace(/-/g,"")}`; const hash=await hashPortalToken(token); const shortCode=await uniquePortalShortCode(ctx); await db.update(schema.portalTokens).set({revokedAt:new Date()}).where(and(eq(schema.portalTokens.jobId,args.jobId),isNull(schema.portalTokens.revokedAt))); const expiresAt=args.expiresInDays===0?null:new Date(Date.now()+args.expiresInDays*86400000); await db.insert(schema.portalTokens).values({jobId:args.jobId,tokenHash:hash,tokenHint:token.slice(-6),shortCode,expiresAt,createdAt:new Date()}); ctx.invalidateQueries(); return{token,shortCode,route:`p/${encodeURIComponent(shortCode)}`,expiresAt:expiresAt?.toISOString()??null}; } }),
  revokePortalLink: defineAction({ request:z.object({jobId:z.number().int().positive()}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{await ctx.db<typeof schema>().update(schema.portalTokens).set({revokedAt:new Date()}).where(and(eq(schema.portalTokens.jobId,args.jobId),isNull(schema.portalTokens.revokedAt)));ctx.invalidateQueries();return{ok:true};} }),
  getPortalLinkInfo: defineAction({ request: z.object({ jobId: z.number().int().positive() }), response: z.object({ link: z.object({ hint: z.string(), shortCode: z.string().nullable(), expiresAt: z.string().nullable(), expired: z.boolean(), viewCount: z.number(), firstViewedAt: z.string().nullable(), lastViewedAt: z.string().nullable(), createdAt: z.string() }).nullable() }), async handler(ctx, args) { const db=ctx.db<typeof schema>(); const link=(await db.select().from(schema.portalTokens).where(and(eq(schema.portalTokens.jobId,args.jobId),isNull(schema.portalTokens.revokedAt))).orderBy(desc(schema.portalTokens.createdAt)).limit(1))[0]; if(!link) return{link:null}; let shortCode=link.shortCode; if(!shortCode){ shortCode=await uniquePortalShortCode(ctx); await db.update(schema.portalTokens).set({shortCode}).where(eq(schema.portalTokens.id,link.id)); } return{link:{hint:link.tokenHint,shortCode,expiresAt:link.expiresAt?.toISOString()??null,expired:link.expiresAt?link.expiresAt.getTime()<Date.now():false,viewCount:link.viewCount,firstViewedAt:link.firstViewedAt?.toISOString()??null,lastViewedAt:link.lastViewedAt?.toISOString()??null,createdAt:link.createdAt.toISOString()}}; } }),
  rotatePortalLink: defineAction({ request: z.object({ jobId: z.number().int().positive(), expiresInDays: z.union([z.literal(30), z.literal(90), z.literal(365), z.literal(0)]).default(90) }), response: z.object({ token: z.string(), shortCode: z.string(), route: z.string(), expiresAt: z.string().nullable() }), async handler(ctx, args): Promise<{token:string;shortCode:string;route:string;expiresAt:string|null}> { const db=ctx.db<typeof schema>(); const job=(await db.select().from(schema.jobs).where(eq(schema.jobs.id,args.jobId)).limit(1))[0]; if(!job) throw new Error("Job not found."); const token=`${crypto.randomUUID().replace(/-/g,"")}${crypto.randomUUID().replace(/-/g,"")}`; const hash=await hashPortalToken(token); const shortCode=await uniquePortalShortCode(ctx); const now=new Date(); const expiresAt=args.expiresInDays===0?null:new Date(now.getTime()+args.expiresInDays*86400000); await db.batch([db.update(schema.portalTokens).set({revokedAt:now}).where(and(eq(schema.portalTokens.jobId,args.jobId),isNull(schema.portalTokens.revokedAt))),db.insert(schema.portalTokens).values({jobId:args.jobId,tokenHash:hash,tokenHint:token.slice(-6),shortCode,expiresAt,createdAt:now})]); ctx.invalidateQueries(); return{token,shortCode,route:`p/${encodeURIComponent(shortCode)}`,expiresAt:expiresAt?.toISOString()??null}; } }),
  getPortalData: defineAction({ request:z.object({token:z.string().min(8).max(200)}),response:z.object({job:z.object({id:z.number(),clientName:z.string(),jobType:z.string(),jobAddress:z.string()}),company:z.object({name:z.string(),phone:z.string(),email:z.string(),website:z.string(),address:z.string(),licenseNumber:z.string(),accentColor:z.string(),logoUrl:z.string().nullable()}),photos:z.array(z.object({id:z.number(),stage:stageSchema,caption:z.string(),url:z.string()})),photoPairs:z.array(z.object({id:z.number(),label:z.string(),before:z.object({url:z.string(),caption:z.string()}),after:z.object({url:z.string(),caption:z.string()})})),appointments:z.array(z.object({id:z.number(),startsAt:z.string(),notes:z.string()})),selections:z.array(selectionSchema),changeOrders:z.array(z.object({id:z.number(),title:z.string(),description:z.string(),bodyText:z.string().default(""),amount:z.string(),originalUrl:z.string().nullable(),contractorSignerName:z.string().default(""),contractorSignatureUrl:z.string().nullable().default(null),contractorSignedAt:z.string().nullable().default(null),clientSignerName:z.string(),clientSignatureUrl:z.string().nullable().default(null),clientSignedAt:z.string().nullable(),coNumber:z.number().nullable().default(null),displayTitle:z.string().default(""),contractSumBefore:z.string().default(""),newContractSum:z.string().default(""),referenceContract:z.string().default(""),dateIso:z.string().default(""),href:z.string().nullable().default(null)})),estimates:z.array(z.object({id:z.number(),total:z.string(),sentAt:z.string(),accepted:z.boolean(),lineItems:z.array(z.object({description:z.string(),amount:z.string()})),options:z.array(quoteOptionRowSchema),selectedOptionKeys:z.array(z.string()),acceptedOptions:acceptedOptionsSchema.nullable(),optionsTotal:z.string(),totalWithOptions:z.string(),href:z.string().nullable()})),invoices:z.array(z.object({id:z.number(),invoiceNumber:z.string(),total:z.string(),status:z.string(),dueDate:z.string(),balanceDue:z.string(),cardPaymentsEnabled:z.boolean(),cardFeeCents:z.number(),href:z.string().nullable(),payments:z.array(z.object({id:z.number(),amount:z.string(),paymentDate:z.string(),method:z.string()}))})),jobDocuments:z.array(z.object({id:z.number(),kind:z.enum(["contract","change_order"]),title:z.string(),displayTitle:z.string().default(""),amount:z.string().default(""),coNumber:z.number().nullable().default(null),clientSignedAt:z.string().nullable(),href:z.string().nullable()})),files:z.array(z.object({id:z.number(),title:z.string(),filename:z.string(),url:z.string(),createdAt:z.string()})),payNowAvailable:z.boolean()}),async handler(ctx,args){const db=ctx.db<typeof schema>();const access=await requirePortalAccess(ctx,args.token,{logView:true});const job=(await db.select().from(schema.jobs).where(eq(schema.jobs.id,access.jobId)).limit(1))[0];if(!job)throw new Error("Job not found.");const portalSettings=(await db.select().from(schema.settings).where(eq(schema.settings.id,1)).limit(1))[0];const portalCompany={name:portalSettings?.companyName??"",phone:portalSettings?.phone??"",email:portalSettings?.email??"",website:portalSettings?.website??"",address:portalSettings?.address??"",licenseNumber:portalSettings?.licenseNumber??"",accentColor:portalSettings?.accentColor??"#1f5a4a",logoUrl:portalSettings?.logoBlobKey?await ctx.blobs.getUrl(portalSettings.logoBlobKey):null};const [photos,appointments,selections,documents,quotes,invoices,payments,photoPairRows,jobFileRows]=await Promise.all([db.select().from(schema.photos).where(eq(schema.photos.jobId,job.id)).orderBy(schema.photos.createdAt),db.select().from(schema.appointments).where(eq(schema.appointments.jobId,job.id)).orderBy(schema.appointments.startsAt),db.select().from(schema.selections).where(eq(schema.selections.jobId,job.id)).orderBy(schema.selections.id),db.select().from(schema.documents).where(eq(schema.documents.jobId,job.id)).orderBy(desc(schema.documents.createdAt)),db.select().from(schema.quotes).where(and(eq(schema.quotes.jobId,job.id),eq(schema.quotes.superseded,false))).orderBy(desc(schema.quotes.createdAt)),db.select().from(schema.invoices).where(eq(schema.invoices.jobId,job.id)).orderBy(desc(schema.invoices.createdAt)),db.select().from(schema.payments),db.select().from(schema.photoPairs).where(eq(schema.photoPairs.jobId,job.id)).orderBy(asc(schema.photoPairs.createdAt)),db.select().from(schema.jobFiles).where(eq(schema.jobFiles.jobId,job.id)).orderBy(desc(schema.jobFiles.createdAt),desc(schema.jobFiles.id))]);const portalLinkKinds=[...documents.map(d=>d.kind),"quote" as const,"invoice" as const];const portalLinkIds=[...documents.map(d=>d.id),...quotes.map(q=>q.id),...invoices.map(i=>i.id)];const hrefByKey=new Map<string,string>();if(portalLinkIds.length){const linkRows=await db.select().from(schema.documentLinks).where(and(inArray(schema.documentLinks.documentKind,[...new Set(portalLinkKinds)]),inArray(schema.documentLinks.documentId,portalLinkIds),isNull(schema.documentLinks.revokedAt))).orderBy(desc(schema.documentLinks.createdAt));const nowMs=Date.now();for(const r of linkRows){if(!r.shortCode||r.expiresAt.getTime()<=nowMs)continue;const key=`${r.documentKind}:${r.documentId}`;if(!hrefByKey.has(key))hrefByKey.set(key,`/d/${r.shortCode}`);}}const docHref=(kind:string,id:number)=>hrefByKey.get(`${kind}:${id}`)??null;const coOrdered=[...documents].sort((a,b)=>a.createdAt.getTime()-b.createdAt.getTime()||a.id-b.id);const coChain=changeOrderChain(job,coOrdered);const coRef=referenceContractTitle(coOrdered);const coDisplay=(d:typeof documents[number])=>{const m=coChain.get(d.id);return d.kind==="change_order"&&m?changeOrderDisplayTitle(d,m.number):d.title;};const today=new Date().toISOString();const paySettings=(await db.select().from(schema.settings).where(eq(schema.settings.companyId,job.companyId)).limit(1))[0];const payNowAvailable=!!paySettings?.stripeConnectAccountId&&!!paySettings.stripeChargesEnabled&&(await companyProActive(db,job.companyId));return{payNowAvailable,job:{id:job.id,clientName:job.clientName,jobType:job.jobType,jobAddress:job.jobAddress},company:portalCompany,photos:await Promise.all(photos.filter(p=>!p.excludeFromSocial).map(async p=>({id:p.id,stage:p.stage,caption:p.caption,url:await ctx.blobs.getUrl(p.blobKey)}))),photoPairs:await (async()=>{const byId=new Map(photos.map(p=>[p.id,p]));const out:Array<{id:number;label:string;before:{url:string;caption:string};after:{url:string;caption:string}}> =[];for(const row of photoPairRows){const b=byId.get(row.beforePhotoId);const a=byId.get(row.afterPhotoId);if(!b||!a||b.excludeFromSocial||a.excludeFromSocial)continue;out.push({id:row.id,label:row.label,before:{url:await ctx.blobs.getUrl(b.blobKey),caption:b.caption},after:{url:await ctx.blobs.getUrl(a.blobKey),caption:a.caption}});}return out;})(),appointments:appointments.filter(a=>a.startsAt>=today).map(a=>({id:a.id,startsAt:a.startsAt,notes:a.notes})),selections:await Promise.all(selections.map(async s=>({id:s.id,jobId:s.jobId,category:s.category,item:s.item,vendor:s.vendor,photoUrl:s.photoBlobKey?await ctx.blobs.getUrl(s.photoBlobKey):null,approvalStatus:s.approvalStatus,leadTimeDays:s.leadTimeDays,estimatedCost:s.estimatedCost,actualCost:s.actualCost,createdAt:s.createdAt.toISOString()}))),changeOrders:await Promise.all(documents.filter(d=>d.kind==="change_order").map(async d=>{const m=coChain.get(d.id);return{id:d.id,title:d.title,description:d.description,bodyText:d.bodyText,amount:d.amount,originalUrl:d.originalBlobKey?await ctx.blobs.getUrl(d.originalBlobKey):null,contractorSignerName:d.signerName,contractorSignatureUrl:d.signatureBlobKey?await ctx.blobs.getUrl(d.signatureBlobKey):null,contractorSignedAt:d.signedAt?.toISOString()??null,clientSignerName:d.clientSignerName,clientSignatureUrl:d.clientSignatureBlobKey?await ctx.blobs.getUrl(d.clientSignatureBlobKey):null,clientSignedAt:d.clientSignedAt?.toISOString()??null,coNumber:m?.number??null,displayTitle:m?changeOrderDisplayTitle(d,m.number):d.title,contractSumBefore:m?.contractSumBefore??"",newContractSum:m?.newContractSum??"",referenceContract:coRef,dateIso:d.createdAt.toISOString().slice(0,10),href:docHref("change_order",d.id)};})),estimates:quotes.map(q=>{const payload=quoteOptionsPayload(q);return{id:q.id,total:q.total,sentAt:q.sentAt,accepted:q.accepted,lineItems:(JSON.parse(q.lineItemsJson) as Array<{description:string;amount:string;optional?:boolean}>).filter(i=>!i.optional).map(i=>({description:i.description,amount:i.amount})),options:payload.options,selectedOptionKeys:payload.selectedOptionKeys,acceptedOptions:payload.acceptedOptions,optionsTotal:payload.optionsTotal,totalWithOptions:payload.totalWithOptions,href:docHref("quote",q.id)};}),invoices:invoices.map(inv=>{const invPayments=payments.filter(p=>p.invoiceId===inv.id).sort((a,b)=>a.paymentDate<b.paymentDate?-1:a.paymentDate>b.paymentDate?1:a.id-b.id);const paid=invPayments.reduce((s,p)=>s+Number(String(p.amount).replace(/[^0-9.-]/g,"")||0),0);const total=Number(String(inv.total).replace(/[^0-9.-]/g,"")||0);return{id:inv.id,invoiceNumber:inv.invoiceNumber,total:inv.total,status:inv.status,dueDate:inv.dueDate,balanceDue:Math.max(0,total-paid).toFixed(2),cardPaymentsEnabled:inv.cardPaymentsEnabled,cardFeeCents:inv.cardFeeCents,href:docHref("invoice",inv.id),payments:invPayments.map(p=>({id:p.id,amount:p.amount,paymentDate:p.paymentDate,method:p.method}))};}),jobDocuments:documents.map(d=>({id:d.id,kind:d.kind,title:d.title,displayTitle:coDisplay(d),amount:d.amount,coNumber:coChain.get(d.id)?.number??null,clientSignedAt:d.clientSignedAt?.toISOString()??null,href:docHref(d.kind,d.id)})),files:await Promise.all(jobFileRows.filter(f=>f.sharedWithClient).map(async f=>({id:f.id,title:f.title,filename:f.filename,url:await ctx.blobs.getUrl(f.blobKey),createdAt:f.createdAt.toISOString()}))) };} }),
  // Portal photo download (Danny 2026-10-20): the portal token is the only
  // credential. Serves ONLY a photo of the token's own job, and only one
  // the portal itself lists (excludeFromSocial photos never reach the
  // portal payload, so they are not downloadable either). Bytes return as
  // base64 — the action transport is JSON; the client turns them into a
  // Blob download with the original filename (same mechanism as the PDF
  // downloads), which forces a real download instead of opening the image.
  getPortalPhotoDownload: defineAction({ request: z.object({ token: z.string().min(8).max(200), photoId: z.number().int().positive() }), response: z.object({ filename: z.string(), contentType: z.string(), dataBase64: z.string() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const access = await requirePortalAccess(ctx, args.token, { logView: false }); const photo = (await db.select().from(schema.photos).where(eq(schema.photos.id, args.photoId)).limit(1))[0]; if (!photo || photo.jobId !== access.jobId || photo.excludeFromSocial) throw new Error("Photo not found."); const bytes = await ctx.blobs.get(photo.blobKey); if (!bytes) throw new Error("Photo not found."); return { filename: photo.filename, contentType: photo.contentType, dataBase64: Buffer.from(bytes).toString("base64") }; } }),
  portalUpdateSelection: defineAction({request:z.object({token:z.string().min(8).max(200),selectionId:z.number().int().positive(),status:z.enum(["approved","rejected"])}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{const db=ctx.db<typeof schema>();const access=await requirePortalAccess(ctx,args.token,{logView:false});const selection=(await db.select().from(schema.selections).where(eq(schema.selections.id,args.selectionId)).limit(1))[0];if(!selection||selection.jobId!==access.jobId)throw new Error("Selection not found.");await db.update(schema.selections).set({approvalStatus:args.status}).where(eq(schema.selections.id,selection.id));await logPortalEvent(ctx,access.id,args.status==="approved"?"approve_selection":"reject_selection");ctx.invalidateQueries();return{ok:true};} }),
  // Estimate options (0076): the client ticks/un-ticks optional line items on
  // the estimate's client page. The bearer <redacted> is either a document link
  // for THIS quote or the job's portal link — the same two tokens a client
  // already uses to view the estimate. Selections key on the line items'
  // stable ids and persist on the quote; an accepted snapshot (if any) is
  // never rewritten here — ticks after acceptance update the live selection
  // only, and the contractor sees both.
  saveQuoteOptionSelection: defineAction({
    request: z.object({ token: z.string().min(8).max(200), quoteId: z.number().int().positive(), selectedKeys: z.array(z.string().trim().min(1).max(80)).max(100) }),
    response: z.object({ ok: z.literal(true), selectedOptionKeys: z.array(z.string()), optionsTotal: z.string(), totalWithOptions: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let quote: typeof schema.quotes.$inferSelect | undefined;
      let portalAccessId: number | null = null;
      try {
        const link = await resolveDocumentLinkToken(ctx, args.token);
        if (link.documentKind === "quote" && link.documentId === args.quoteId) {
          quote = (await db.select().from(schema.quotes).where(eq(schema.quotes.id, args.quoteId)).limit(1))[0];
        }
      } catch { /* not a document-link token — try the portal token below */ }
      if (!quote) {
        const access = await requirePortalAccess(ctx, args.token, { logView: false });
        const row = (await db.select().from(schema.quotes).where(eq(schema.quotes.id, args.quoteId)).limit(1))[0];
        if (!row || row.jobId !== access.jobId) throw new Error("Estimate not found.");
        quote = row;
        portalAccessId = access.id;
      }
      // Self-heal: an optional line stored without an id (only possible from
      // a pre-0076 writer) gets its minted id persisted so tick keys stay
      // stable across reads.
      const storedLines = parseStoredQuoteLines(quote.lineItemsJson);
      const healedJson = JSON.stringify(storedLines);
      if (healedJson !== quote.lineItemsJson && storedLines.some((line) => line.optional)) {
        await db.update(schema.quotes).set({ lineItemsJson: healedJson }).where(eq(schema.quotes.id, quote.id));
        quote = { ...quote, lineItemsJson: healedJson };
      }
      const validKeys = new Set(optionalQuoteLines(quote).map((line) => line.id));
      const selected = [...new Set(args.selectedKeys)].filter((key) => validKeys.has(key));
      const state = parseOptionSelection(quote.optionSelectionJson);
      await db.update(schema.quotes).set({ optionSelectionJson: serializeOptionSelection({ selected, accepted: state.accepted }), updatedAt: new Date() }).where(eq(schema.quotes.id, quote.id));
      if (portalAccessId !== null) await logPortalEvent(ctx, portalAccessId, "approve_selection");
      const payload = quoteOptionsPayload({ lineItemsJson: quote.lineItemsJson, total: quote.total, optionSelectionJson: serializeOptionSelection({ selected, accepted: state.accepted }) });
      ctx.invalidateQueries();
      return { ok: true as const, selectedOptionKeys: payload.selectedOptionKeys, optionsTotal: payload.optionsTotal, totalWithOptions: payload.totalWithOptions };
    },
  }),
  portalSignChangeOrder: defineAction({request:z.object({token:z.string().min(8).max(200),documentId:z.number().int().positive(),signerName:z.string().trim().min(1).max(160),signatureDataBase64:z.string().min(1).max(5_000_000),lang:z.enum(["en","es"]).default("en")}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{const db=ctx.db<typeof schema>();const access=await requirePortalAccess(ctx,args.token,{logView:false});const document=(await db.select().from(schema.documents).where(eq(schema.documents.id,args.documentId)).limit(1))[0];if(!document||document.jobId!==access.jobId||document.kind!=="change_order")throw new Error("Change order not found.");if(document.clientSignedAt)return{ok:true};const key=`client-signatures/${access.jobId}/${crypto.randomUUID()}.png`;await ctx.blobs.put(key,Buffer.from(args.signatureDataBase64,"base64"),{contentType:"image/png"});const portalSignedAt=new Date();await db.update(schema.documents).set({clientSignerName:args.signerName,clientSignatureBlobKey:key,clientSignedAt:portalSignedAt}).where(eq(schema.documents.id,document.id));if(document.originalBlobKey){await refreshDocumentCanonicalPdf(ctx,{...document,clientSignerName:args.signerName,clientSignatureBlobKey:key,clientSignedAt:portalSignedAt},{clientImageBytes:new Uint8Array(Buffer.from(args.signatureDataBase64,"base64")),clientSignedAt:portalSignedAt,locale:await documentDateLocale(ctx,document.companyId)});}else{await refreshChangeOrderCanonicalPdf(ctx,{...document,clientSignerName:args.signerName,clientSignatureBlobKey:key,clientSignedAt:portalSignedAt},args.lang);}await logPortalEvent(ctx,access.id,"sign");const jobCompany=(await db.select({companyId:schema.jobs.companyId}).from(schema.jobs).where(eq(schema.jobs.id,document.jobId)).limit(1))[0];if(jobCompany)await notifyCompanyEvent(ctx,jobCompany.companyId,"notifyDocSigned","document-signed",`Client signed "${document.title}"`,"Un cliente firmó tu documento",`doc-signed:${document.id}`);ctx.invalidateQueries();return{ok:true};} }),
  // Change-order documents (Danny 2026-10-21): the portal's download of a
  // change order — the SAME canonical file the document link and the
  // owner's copy serve (stored signed canonical once signed; the
  // uploaded original for uploaded COs; otherwise the server-rendered
  // formal document). Portal-token scoped to the token's own job.
  getPortalChangeOrderPdf: defineAction({request:z.object({token:z.string().min(8).max(200),documentId:z.number().int().positive(),lang:z.enum(["en","es"]).default("en")}),response:z.object({pdfBase64:z.string(),filename:z.string()}),async handler(ctx,args):Promise<{pdfBase64:string;filename:string}>{const db=ctx.db<typeof schema>();const access=await requirePortalAccess(ctx,args.token,{logView:false});const document=(await db.select().from(schema.documents).where(eq(schema.documents.id,args.documentId)).limit(1))[0];if(!document||document.jobId!==access.jobId||document.kind!=="change_order")throw new Error("Change order not found.");const blobKey=document.clientSignedPdfBlobKey??document.originalBlobKey??null;if(blobKey){const bytes=await ctx.blobs.get(blobKey);if(bytes&&bytes.length>0){const safeTitle=document.title.replace(/[^A-Za-z0-9._-]+/g,"_").replace(/^_+|_+$/g,"")||"document";return{pdfBase64:Buffer.from(bytes).toString("base64"),filename:document.clientSignedAt?`${safeTitle}-signed.pdf`:(document.originalFilename||`${safeTitle}.pdf`)};}}const built=await buildChangeOrderPdfForDocument(ctx,document.id,args.lang);return{pdfBase64:Buffer.from(built.bytes).toString("base64"),filename:built.filename};} }),
  createDocumentLink: defineAction({ request: z.object({ kind: documentKindSchema, id: z.number().int().positive() }), response: z.object({ token: z.string(), shortCode: z.string(), hint: z.string(), expiresAt: z.string() }), async handler(ctx, args) { const db=ctx.db<typeof schema>(); if(!await documentLinkTargetExists(ctx,args.kind,args.id)) throw new Error("Document not found."); const token=`${crypto.randomUUID().replace(/-/g,"")}${crypto.randomUUID().replace(/-/g,"")}`; const hash=await hashLinkToken(token); const shortCode=await uniqueDocumentShortCode(ctx); const now=new Date(); const expiresAt=new Date(now.getTime()+30*86400000); /* Build 0.5 (item 2): links are no longer revoked on re-share — previously shared links stay valid until explicitly revoked, so a link sent to a client can't silently die. */ await db.insert(schema.documentLinks).values({documentKind:args.kind,documentId:args.id,tokenHash:hash,tokenHint:token.slice(-6),shortCode,expiresAt,createdAt:now}); ctx.invalidateQueries(); return{token,shortCode,hint:token.slice(-6),expiresAt:expiresAt.toISOString()}; } }),
  // Office parity item 10 (2026-11-24): direct email send for a
  // document. Office could only create/copy the client link; the phone
  // hands documents off through share targets. This mints a fresh
  // document link (same row createDocumentLink writes — previously
  // shared links stay valid) and emails it to the client through the
  // attachment-capable mailer, from the company's own identity.
  emailDocumentLink: defineAction({ request: z.object({ kind: documentKindSchema, id: z.number().int().positive(), email: z.string().trim().email().max(200), message: z.string().trim().max(1000).default("") }), response: z.object({ ok: z.literal(true), shortCode: z.string() }), async handler(ctx, args): Promise<{ ok: true; shortCode: string }> {
    const db = ctx.db<typeof schema>();
    if (!await documentLinkTargetExists(ctx, args.kind, args.id)) throw new Error("Document not found.");
    let label = "Document";
    let clientName = "";
    if (args.kind === "invoice") {
      const row = (await db.select().from(schema.invoices).where(eq(schema.invoices.id, args.id)).limit(1))[0];
      if (row) { label = `Invoice ${row.invoiceNumber || `INV-${String(row.id).padStart(4, "0")}`}`; clientName = row.clientName; }
    } else if (args.kind === "quote") {
      const row = (await db.select().from(schema.quotes).where(eq(schema.quotes.id, args.id)).limit(1))[0];
      if (row) { label = row.jobType ? `Estimate — ${row.jobType}` : `Estimate #${row.id}`; clientName = row.clientName; }
    } else if (args.kind === "contract" || args.kind === "change_order") {
      const row = (await db.select().from(schema.documents).where(eq(schema.documents.id, args.id)).limit(1))[0];
      if (row) label = row.title || (args.kind === "contract" ? "Contract" : "Change order");
    } else {
      label = "Work summary";
    }
    const token = `${crypto.randomUUID().replace(/-/g, "")}${crypto.randomUUID().replace(/-/g, "")}`;
    const hash = await hashLinkToken(token);
    const shortCode = await uniqueDocumentShortCode(ctx);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 30 * 86400000);
    await db.insert(schema.documentLinks).values({ documentKind: args.kind, documentId: args.id, tokenHash: hash, tokenHint: token.slice(-6), shortCode, expiresAt, createdAt: now });
    const companyId = workspaceIdentity(ctx).workspaceCompanyId;
    const settings = (await db.select().from(schema.settings).where(eq(schema.settings.companyId, companyId)).limit(1))[0]
      ?? (await db.select().from(schema.settings).where(eq(schema.settings.id, 1)).limit(1))[0];
    const companyName = settings?.companyName ?? "";
    const url = `${appPublicUrl()}/d/${shortCode}`;
    const needsSign = args.kind === "contract" || args.kind === "change_order";
    const result = await ctx.executePrivileged(privileged.sendBackupEmail, {
      to: args.email,
      subject: `${label}${companyName ? ` from ${companyName}` : ""}`,
      text: `Hi ${clientName || "there"},\n\n${args.message ? `${args.message}\n\n` : ""}${companyName || "Your contractor"} shared "${label}" with you. Open it here:\n\n${url}\n\nYou can view${needsSign ? " and sign" : ""} the document on that page — no account needed. The link stays valid for 30 days.\n\n— ${companyName || "Crewkat"}`,
      attachments: [],
    });
    if (!result || (result as { delivery?: string }).delivery !== "sent") throw new Error("We couldn't send the email. Please try again.");
    if (args.kind === "quote") {
      const row = (await db.select({ sentAt: schema.quotes.sentAt }).from(schema.quotes).where(eq(schema.quotes.id, args.id)).limit(1))[0];
      if (row && !row.sentAt) await db.update(schema.quotes).set({ sentAt: now.toISOString().slice(0, 10), updatedAt: now }).where(eq(schema.quotes.id, args.id));
    }
    ctx.invalidateQueries();
    return { ok: true as const, shortCode };
  } }),
  getDocumentLinkInfo: defineAction({ request: z.object({ kind: documentKindSchema, id: z.number().int().positive() }), response: z.object({ link: z.object({ hint: z.string(), shortCode: z.string().nullable(), expiresAt: z.string(), expired: z.boolean(), viewCount: z.number(), firstViewedAt: z.string().nullable(), lastViewedAt: z.string().nullable(), createdAt: z.string() }).nullable() }), async handler(ctx, args) { const link=await getActiveDocumentLinkRow(ctx,args.kind,args.id); if(!link) return{link:null}; return{link:{hint:link.tokenHint,shortCode:link.shortCode,expiresAt:link.expiresAt.toISOString(),expired:link.expiresAt.getTime()<Date.now(),viewCount:link.viewCount,firstViewedAt:link.firstViewedAt?.toISOString()??null,lastViewedAt:link.lastViewedAt?.toISOString()??null,createdAt:link.createdAt.toISOString()}}; } }),
  revokeDocumentLink: defineAction({ request: z.object({ kind: documentKindSchema, id: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx,args): Promise<{ok:true}> { await ctx.db<typeof schema>().update(schema.documentLinks).set({revokedAt:new Date()}).where(and(eq(schema.documentLinks.documentKind,args.kind),eq(schema.documentLinks.documentId,args.id),isNull(schema.documentLinks.revokedAt))); ctx.invalidateQueries(); return{ok:true}; } }),
  // Work summaries (0094, SimplySub steals Item 1): generate a frozen,
  // client-ready snapshot of a job's logs/notes/photos for a date range,
  // store it, and share it through the document_links token family
  // (kind "work_summary") — createDocumentLink / revokeDocumentLink /
  // getDocumentLinkInfo work on summaries unchanged.
  createWorkSummary: defineAction({ request: z.object({ jobId: z.number().int().positive(), preset: z.enum(["today", "this_week", "custom"]).default("custom"), rangeStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).default(""), rangeEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).default(""), narrative: z.string().max(20000).default(""), polishedWithAi: z.boolean().default(false) }), response: z.object({ summary: workSummarySummarySchema, content: workSummaryContentSchema }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const { identity, job } = await requireJobCompany(ctx, db, args.jobId); const { rangeStart, rangeEnd } = summaryRangeOrThrow(args); const content = await buildWorkSummaryContent(db, (key) => ctx.blobs.getUrl(key), job, rangeStart, rangeEnd); const finalNarrative = (args.narrative ?? "").trim(); if (finalNarrative) { content.narrative = finalNarrative; content.polishedWithAi = args.polishedWithAi === true; } const rows = await db.insert(schema.workSummaries).values({ companyId: job.companyId, jobId: job.id, rangeStart, rangeEnd, preset: args.preset, contentJson: JSON.stringify(content), createdByUserId: identity.workspaceUserId, createdAt: new Date() }).returning({ id: schema.workSummaries.id }); const made = rows[0]; if (!made) throw new Error("Could not create the work summary."); const row = (await db.select().from(schema.workSummaries).where(eq(schema.workSummaries.id, made.id)).limit(1))[0]!; await recordJobEvent(db, { companyId: job.companyId, jobId: job.id, kind: "note", title: "Work summary created", body: `${rangeStart} → ${rangeEnd} · ${content.logs.length} log${content.logs.length === 1 ? "" : "s"} · ${content.photos.length} photo${content.photos.length === 1 ? "" : "s"}`, userId: identity.workspaceUserId }); ctx.invalidateQueries(); return { summary: await workSummaryShape(ctx, row), content }; } }),
  previewWorkSummary: defineAction({ request: z.object({ jobId: z.number().int().positive(), preset: z.enum(["today", "this_week", "custom"]).default("custom"), rangeStart: z.string().max(10).default(""), rangeEnd: z.string().max(10).default("") }), response: z.object({ content: workSummaryContentSchema, narrative: z.string() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const { job } = await requireJobCompany(ctx, db, args.jobId); const { rangeStart, rangeEnd } = summaryRangeOrThrow(args); const content = await buildWorkSummaryContent(db, (key) => ctx.blobs.getUrl(key), job, rangeStart, rangeEnd); return { content, narrative: buildWorkSummaryNarrative(content) }; } }),
  polishWorkSummary: defineAction({ request: z.object({ jobId: z.number().int().positive(), text: z.string().trim().min(1).max(20000), lang: z.enum(["en", "es"]).default("en"), rangeStart: z.string().max(10).default(""), rangeEnd: z.string().max(10).default("") }), response: z.object({ text: z.string() }), privileged: [privileged.getAiStatus, privileged.aiComplete], async handler(ctx, args) { const db = ctx.db<typeof schema>(); const { job } = await requireJobCompany(ctx, db, args.jobId); await requireAiReady(ctx, db, job.companyId); const prompts = buildSummaryPolishAiPrompt({ lang: (args.lang === "es" ? "es" : "en") as AiLang, jobType: job.jobType, clientName: job.clientName, rangeStart: args.rangeStart ?? "", rangeEnd: args.rangeEnd ?? "", text: args.text }); const result = await ctx.executePrivileged(privileged.aiComplete, { system: prompts.system, user: prompts.user, maxTokens: 2000 }); if (!result.configured || !result.text) throw new Error("AI is unavailable right now."); await recordAiUsage(db, job.companyId); return { text: result.text.trim() }; } }),
  // Batch 5 #7: weekly client update — a DRAFT in the job's progress
  // composer (look-back + look-ahead, EN/ES). The template assembles
  // the draft from the job's real week (daily logs, sent updates,
  // photos, upcoming appointments) with no AI involved; when the AI
  // hookup is live AND the company is entitled and under the cap, the
  // template is polished through the same aiComplete plumbing as
  // polishWorkSummary. Unlike the other AI actions this one never
  // refuses for configuration/entitlement/cap — it degrades to the
  // template (source says which). Nothing is saved or sent here; the
  // contractor reviews, edits and sends via saveProgressUpdate.
  draftWeeklyClientUpdate: defineAction({ request: z.object({ jobId: z.number().int().positive(), lang: z.enum(["en", "es"]).default("en") }), response: z.object({ text: z.string(), source: z.enum(["ai", "template"]) }), privileged: [privileged.getAiStatus, privileged.aiComplete], async handler(ctx, args) { const db = ctx.db<typeof schema>(); const { job } = await requireJobCompany(ctx, db, args.jobId); const lang = (args.lang === "es" ? "es" : "en") as AiLang; const now = new Date(); const todayKey = now.toLocaleDateString("en-CA"); const weekAgoKey = new Date(now.getTime() - 7 * 86400000).toLocaleDateString("en-CA"); const weekAheadKey = new Date(now.getTime() + 7 * 86400000).toLocaleDateString("en-CA"); const weekAgoMs = now.getTime() - 7 * 86400000; const logs = (await db.select().from(schema.dailyLogs).where(eq(schema.dailyLogs.jobId, job.id))).filter((l) => l.logDate >= weekAgoKey && l.logDate <= todayKey).sort((a, b) => a.logDate.localeCompare(b.logDate)); const doneLines: string[] = []; const seenLines = new Set<string>(); for (const l of logs) { const line = (l.clientSummary || l.notes || "").trim(); if (line && !seenLines.has(line)) { seenLines.add(line); doneLines.push(line); } } const sentUpdates = (await db.select().from(schema.progressUpdates).where(eq(schema.progressUpdates.jobId, job.id))).filter((u) => u.status === "sent" && u.createdAt.getTime() >= weekAgoMs).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()); for (const u of sentUpdates) { const line = u.note.trim(); if (line && !seenLines.has(line)) { seenLines.add(line); doneLines.push(line); } } const photoCount = (await db.select({ id: schema.photos.id, createdAt: schema.photos.createdAt }).from(schema.photos).where(eq(schema.photos.jobId, job.id))).filter((p) => p.createdAt.getTime() >= weekAgoMs).length; const upcoming = (await db.select().from(schema.appointments).where(eq(schema.appointments.jobId, job.id))).filter((a) => a.startsAt.slice(0, 10) >= todayKey && a.startsAt.slice(0, 10) <= weekAheadKey && a.status !== "cancelled" && a.status !== "completed").sort((a, b) => a.startsAt.localeCompare(b.startsAt)); const fmtDay = (startsAt: string) => new Intl.DateTimeFormat(lang === "es" ? "es-US" : "en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(startsAt.length === 16 ? `${startsAt}:00` : startsAt)); const upcomingLines = upcoming.map((a) => `${fmtDay(a.startsAt)}${a.notes.trim() ? ` — ${a.notes.trim()}` : ""}`); const companyName = await companyNameForNudge(db, job.companyId); const template = buildWeeklyUpdateTemplate({ lang, clientName: job.clientName, jobType: job.jobType, companyName, doneLines, photoCount, upcomingLines }); try { const status = await ctx.executePrivileged(privileged.getAiStatus, {}); if (status.configured && (await companyAiEntitled(db, job.companyId)) && (await aiUsageCount(db, job.companyId)) < status.monthlyCap) { const prompts = buildWeeklyUpdateAiPrompt({ lang, jobType: job.jobType, clientName: job.clientName, template }); const result = await ctx.executePrivileged(privileged.aiComplete, { system: prompts.system, user: prompts.user, maxTokens: 1200 }); if (result.configured && result.text?.trim()) { await recordAiUsage(db, job.companyId); return { text: result.text.trim(), source: "ai" as const }; } } } catch { /* AI is an enhancement here — any failure keeps the template. */ } return { text: template, source: "template" as const }; } }),
  listWorkSummaries: defineAction({ request: z.object({ jobId: z.number().int().positive() }), response: z.object({ summaries: z.array(workSummarySummarySchema) }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const { job } = await requireJobCompany(ctx, db, args.jobId); const rows = await db.select().from(schema.workSummaries).where(eq(schema.workSummaries.jobId, job.id)).orderBy(desc(schema.workSummaries.createdAt), desc(schema.workSummaries.id)); return { summaries: await Promise.all(rows.map((row) => workSummaryShape(ctx, row))) }; } }),
  getWorkSummary: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ summary: workSummarySummarySchema, content: workSummaryContentSchema }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const row = (await db.select().from(schema.workSummaries).where(eq(schema.workSummaries.id, args.id)).limit(1))[0]; if (!row) throw new Error("Work summary not found."); await requireJobCompany(ctx, db, row.jobId); return { summary: await workSummaryShape(ctx, row), content: parseWorkSummaryContent(row.contentJson) }; } }),
  deleteWorkSummary: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = ctx.db<typeof schema>(); const row = (await db.select().from(schema.workSummaries).where(eq(schema.workSummaries.id, args.id)).limit(1))[0]; if (!row) throw new Error("Work summary not found."); await requireJobCompany(ctx, db, row.jobId); const links = await db.select({ id: schema.documentLinks.id }).from(schema.documentLinks).where(and(eq(schema.documentLinks.documentKind, "work_summary"), eq(schema.documentLinks.documentId, row.id))); if (links.length) { await db.delete(schema.documentLinkEvents).where(inArray(schema.documentLinkEvents.linkId, links.map((l) => l.id))); await db.delete(schema.documentLinks).where(and(eq(schema.documentLinks.documentKind, "work_summary"), eq(schema.documentLinks.documentId, row.id))); } await db.delete(schema.workSummaries).where(eq(schema.workSummaries.id, row.id)); ctx.invalidateQueries(); return { ok: true }; } }),
  // Job loads / dump-run log (0095, SimplySub steals Item 2): log a
  // hauling run against a job. A costed load posts its cost into the
  // job's business_expenses in lockstep (category "hauling" — see
  // syncJobLoadExpense above), so the job cost view and
  // budget-vs-actual include it with no extra plumbing; a load with an
  // empty/0 cost is proof-only and posts nothing. Attestation is the
  // "logged by" form: the caller's user id + name snapshot + the
  // attested flag/timestamp set from the UI checkbox.
  createJobLoad: defineAction({ request: jobLoadInputSchema.extend({ jobId: z.number().int().positive() }), response: z.object({ load: jobLoadSchema }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const { identity, job } = await requireJobCompany(ctx, db, args.jobId); let photoBlobKey: string | null = null; if (args.photoDataBase64 && args.photoContentType) { photoBlobKey = `job-loads/${job.id}/${crypto.randomUUID()}`; await ctx.blobs.put(photoBlobKey, Buffer.from(args.photoDataBase64, "base64"), { contentType: args.photoContentType }); } const logger = (await db.select({ name: schema.authUsers.name }).from(schema.authUsers).where(eq(schema.authUsers.id, identity.workspaceUserId)).limit(1))[0]; const now = new Date(); const rows = await db.insert(schema.jobLoads).values({ companyId: job.companyId, jobId: job.id, expenseId: null, loadDate: args.date, kind: args.kind, quantity: args.quantity, unit: args.unit, cost: normalizeJobLoadCost(args.cost), vendor: args.vendor, notes: args.notes, photoBlobKey, photoFilename: args.photoFilename, photoContentType: args.photoContentType, loggedByUserId: identity.workspaceUserId, loggedByName: logger?.name ?? "", attested: args.attested, attestedAt: args.attested ? now : null, createdAt: now, updatedAt: now }).returning({ id: schema.jobLoads.id }); const made = rows[0]; if (!made) { if (photoBlobKey) { try { await ctx.blobs.delete(photoBlobKey); } catch { /* best-effort */ } } throw new Error("Could not save the load."); } const row = (await db.select().from(schema.jobLoads).where(eq(schema.jobLoads.id, made.id)).limit(1))[0]!; await syncJobLoadExpense(db, row); const synced = (await db.select().from(schema.jobLoads).where(eq(schema.jobLoads.id, made.id)).limit(1))[0]!; ctx.invalidateQueries(); return { load: await jobLoadShape(ctx, synced) }; } }),
  listJobLoads: defineAction({ request: z.object({ jobId: z.number().int().positive() }), response: z.object({ loads: z.array(jobLoadSchema), count: z.number(), totalCost: z.string() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const { job } = await requireJobCompany(ctx, db, args.jobId); const rows = await db.select().from(schema.jobLoads).where(eq(schema.jobLoads.jobId, job.id)).orderBy(desc(schema.jobLoads.loadDate), desc(schema.jobLoads.id)); const total = rows.reduce((sum, row) => sum + (row.cost ? Number(row.cost) || 0 : 0), 0); return { loads: await Promise.all(rows.map((row) => jobLoadShape(ctx, row))), count: rows.length, totalCost: total.toFixed(2) }; } }),
  updateJobLoad: defineAction({ request: jobLoadInputSchema.extend({ id: z.number().int().positive(), removePhoto: z.boolean().default(false) }), response: z.object({ load: jobLoadSchema }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const { load } = await requireJobLoad(ctx, db, args.id); let photoBlobKey = load.photoBlobKey; let photoFilename = load.photoFilename; let photoContentType = load.photoContentType; let staleBlobKey: string | null = null; if (args.photoDataBase64 && args.photoContentType) { photoBlobKey = `job-loads/${load.jobId}/${crypto.randomUUID()}`; await ctx.blobs.put(photoBlobKey, Buffer.from(args.photoDataBase64, "base64"), { contentType: args.photoContentType }); photoFilename = args.photoFilename; photoContentType = args.photoContentType; staleBlobKey = load.photoBlobKey; } else if (args.removePhoto) { staleBlobKey = load.photoBlobKey; photoBlobKey = null; photoFilename = ""; photoContentType = ""; } const now = new Date(); await db.update(schema.jobLoads).set({ loadDate: args.date, kind: args.kind, quantity: args.quantity, unit: args.unit, cost: normalizeJobLoadCost(args.cost), vendor: args.vendor, notes: args.notes, photoBlobKey, photoFilename, photoContentType, attested: args.attested, attestedAt: args.attested ? (load.attested && load.attestedAt ? load.attestedAt : now) : null, updatedAt: now }).where(eq(schema.jobLoads.id, load.id)); if (staleBlobKey && staleBlobKey !== photoBlobKey) { try { await ctx.blobs.delete(staleBlobKey); } catch { /* best-effort blob cleanup, like sibling updates */ } } const row = (await db.select().from(schema.jobLoads).where(eq(schema.jobLoads.id, load.id)).limit(1))[0]!; await syncJobLoadExpense(db, row); const synced = (await db.select().from(schema.jobLoads).where(eq(schema.jobLoads.id, load.id)).limit(1))[0]!; ctx.invalidateQueries(); return { load: await jobLoadShape(ctx, synced) }; } }),
  deleteJobLoad: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = ctx.db<typeof schema>(); const { load } = await requireJobLoad(ctx, db, args.id); if (load.expenseId) { await db.delete(schema.businessExpenses).where(eq(schema.businessExpenses.id, load.expenseId)); } await db.delete(schema.jobLoads).where(eq(schema.jobLoads.id, load.id)); if (load.photoBlobKey) { try { await ctx.blobs.delete(load.photoBlobKey); } catch { /* best-effort blob cleanup, like sibling deletes */ } } ctx.invalidateQueries(); return { ok: true }; } }),

  // ---------------------------------------------------------------------
  // Safety (0096): toolbox talks + member credentials (Office only).
  // Reads are Office+; every mutation below is Admin-classified in
  // permissions.ts, so protectActions rejects Office/Field callers
  // before these handlers run.
  // ---------------------------------------------------------------------
  listSafetyTalks: defineAction({ request: z.object({}), response: z.object({ talks: z.array(safetyTalkSchema) }), async handler() { return { talks: SAFETY_TALKS.map((t) => ({ slug: t.slug, titleEn: t.titleEn, titleEs: t.titleEs, bulletsEn: t.bulletsEn, bulletsEs: t.bulletsEs })) }; } }),
  listSafetySessions: defineAction({ request: z.object({ jobId: z.number().int().positive().nullable().default(null), memberUserId: z.number().int().positive().nullable().default(null) }), response: z.object({ sessions: z.array(safetySessionSchema) }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const identity = workspaceIdentity(ctx); let rows = await db.select().from(schema.safetySessions).where(eq(schema.safetySessions.companyId, identity.workspaceCompanyId)).orderBy(desc(schema.safetySessions.sessionDate), desc(schema.safetySessions.id)); if (args.jobId) rows = rows.filter((r) => r.jobId === args.jobId); if (args.memberUserId) { const attended = new Set((await db.select({ sessionId: schema.safetySessionAttendees.sessionId }).from(schema.safetySessionAttendees).where(eq(schema.safetySessionAttendees.userId, args.memberUserId))).map((a) => a.sessionId)); rows = rows.filter((r) => r.presenterUserId === args.memberUserId || attended.has(r.id)); } return { sessions: await Promise.all(rows.map((row) => safetySessionShape(ctx, db, row))) }; } }),
  getSafetySession: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ session: safetySessionSchema }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const { session } = await requireSafetySession(ctx, db, args.id); return { session: await safetySessionShape(ctx, db, session) }; } }),
  createSafetySession: defineAction({ request: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), talkSlug: z.string().max(80).default(""), lang: z.enum(["en", "es"]).default("en"), customTitle: z.string().trim().max(200).default(""), customBody: z.string().trim().max(5000).default(""), presenterUserId: z.number().int().positive(), attendeeUserIds: z.array(z.number().int().positive()).max(100).default([]), jobId: z.number().int().positive().nullable().default(null), signatureDataBase64: z.string().max(5_000_000).default("") }), response: z.object({ session: safetySessionSchema }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const identity = workspaceIdentity(ctx); const companyId = identity.workspaceCompanyId; const presenter = await requireCompanyMember(db, companyId, args.presenterUserId); const attendeeIds = [...new Set(args.attendeeUserIds)]; const attendees: Array<{ id: number; name: string }> = []; for (const uid of attendeeIds) attendees.push(await requireCompanyMember(db, companyId, uid)); let job: typeof schema.jobs.$inferSelect | null = null; if (args.jobId) { const found = await requireJobCompany(ctx, db, args.jobId); job = found.job; } const library = args.talkSlug ? getSafetyTalk(args.talkSlug) : null; if (args.talkSlug && !library) throw new Error("That talk is not in the library."); if (!library && !args.customTitle) throw new Error("Pick a library talk or enter a custom talk title."); const title = library ? (args.lang === "es" ? library.titleEs : library.titleEn) : args.customTitle; const bullets = library ? (args.lang === "es" ? library.bulletsEs : library.bulletsEn) : []; const now = new Date(); const rows = await db.insert(schema.safetySessions).values({ companyId, jobId: job?.id ?? null, sessionDate: args.date, talkSlug: library?.slug ?? null, talkTitle: title, talkPointsJson: JSON.stringify(bullets), customBody: args.customBody, presenterUserId: presenter.id, presenterName: presenter.name, signatureBlobKey: null, createdByUserId: identity.workspaceUserId, createdAt: now, updatedAt: now }).returning({ id: schema.safetySessions.id }); const made = rows[0]; if (!made) throw new Error("Could not save the session."); let signatureBlobKey: string | null = null; if (args.signatureDataBase64) { signatureBlobKey = `safety-sessions/${made.id}/presenter-signature.png`; await ctx.blobs.put(signatureBlobKey, Buffer.from(args.signatureDataBase64, "base64"), { contentType: "image/png" }); await db.update(schema.safetySessions).set({ signatureBlobKey, updatedAt: new Date() }).where(eq(schema.safetySessions.id, made.id)); } if (attendees.length) { await db.insert(schema.safetySessionAttendees).values(attendees.map((a) => ({ companyId, sessionId: made.id, userId: a.id, attendeeName: a.name, createdAt: now }))); } const row = (await db.select().from(schema.safetySessions).where(eq(schema.safetySessions.id, made.id)).limit(1))[0]!; ctx.invalidateQueries(); return { session: await safetySessionShape(ctx, db, row) }; } }),
  deleteSafetySession: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = ctx.db<typeof schema>(); const { session } = await requireSafetySession(ctx, db, args.id); await db.delete(schema.safetySessionAttendees).where(eq(schema.safetySessionAttendees.sessionId, session.id)); await db.delete(schema.safetySessions).where(eq(schema.safetySessions.id, session.id)); if (session.signatureBlobKey) { try { await ctx.blobs.delete(session.signatureBlobKey); } catch { /* best-effort blob cleanup, like sibling deletes */ } } ctx.invalidateQueries(); return { ok: true }; } }),
  getSafetySessionPdf: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ pdfBase64: z.string(), filename: z.string() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const { session } = await requireSafetySession(ctx, db, args.id); const shape = await safetySessionShape(ctx, db, session); const settingsRow = (await db.select().from(schema.settings).where(eq(schema.settings.companyId, session.companyId)).limit(1))[0] ?? (await db.select().from(schema.settings).where(eq(schema.settings.id, 1)).limit(1))[0]; let signatureDataUrl: string | null = null; if (session.signatureBlobKey) { try { const bytes = await ctx.blobs.get(session.signatureBlobKey); if (bytes && bytes.length > 0) signatureDataUrl = `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`; } catch { /* the signature line still certifies */ } } const built = buildSafetySessionPdf({ companyName: settingsRow?.companyName ?? "", companyPhone: settingsRow?.phone ?? "", companyEmail: settingsRow?.email ?? "", companyAddress: settingsRow?.address ?? "", licenseNumber: settingsRow?.licenseNumber ?? "", accentColor: settingsRow?.accentColor ?? "#1f5a4a", title: shape.title, date: shape.date, jobLabel: shape.jobLabel, presenterName: shape.presenterName, bullets: shape.bullets, customBody: shape.customBody, attendees: shape.attendees.map((a) => a.name), signatureDataUrl }); if (built.bytes.length < 100 || String.fromCharCode(...built.bytes.slice(0, 5)) !== "%PDF-") throw new Error("The session PDF could not be generated."); return { pdfBase64: Buffer.from(built.bytes).toString("base64"), filename: built.filename }; } }),
  listMemberCredentials: defineAction({ request: z.object({ userId: z.number().int().positive().nullable().default(null) }), response: z.object({ credentials: z.array(memberCredentialSchema) }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const identity = workspaceIdentity(ctx); let rows = await db.select().from(schema.memberCredentials).where(eq(schema.memberCredentials.companyId, identity.workspaceCompanyId)).orderBy(schema.memberCredentials.expiresOn, schema.memberCredentials.id); if (args.userId) rows = rows.filter((r) => r.userId === args.userId); return { credentials: await Promise.all(rows.map((row) => memberCredentialShape(ctx, row))) }; } }),
  saveMemberCredential: defineAction({ request: z.object({ id: z.number().int().positive().nullable().default(null), userId: z.number().int().positive(), type: memberCredentialTypeSchema, customLabel: z.string().trim().max(120).default(""), number: z.string().trim().max(120).default(""), expiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).or(z.literal("")).default(""), attachmentFilename: z.string().trim().max(240).default(""), attachmentContentType: z.string().max(120).default(""), attachmentDataBase64: z.string().max(8_000_000).default(""), removeAttachment: z.boolean().default(false) }), response: z.object({ credential: memberCredentialSchema }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const identity = workspaceIdentity(ctx); const companyId = identity.workspaceCompanyId; const member = await requireCompanyMember(db, companyId, args.userId); if (args.type === "custom" && !args.customLabel) throw new Error("Name the custom credential type."); const now = new Date(); if (args.id) { const { credential } = await requireMemberCredential(ctx, db, args.id); let attachmentBlobKey = credential.attachmentBlobKey; let attachmentFilename = credential.attachmentFilename; let attachmentContentType = credential.attachmentContentType; let staleBlobKey: string | null = null; if (args.attachmentDataBase64) { attachmentBlobKey = `member-credentials/${credential.id}/${crypto.randomUUID()}`; await ctx.blobs.put(attachmentBlobKey, Buffer.from(args.attachmentDataBase64, "base64"), { contentType: args.attachmentContentType || "application/octet-stream" }); attachmentFilename = args.attachmentFilename; attachmentContentType = args.attachmentContentType; staleBlobKey = credential.attachmentBlobKey; } else if (args.removeAttachment) { staleBlobKey = credential.attachmentBlobKey; attachmentBlobKey = null; attachmentFilename = ""; attachmentContentType = ""; } await db.update(schema.memberCredentials).set({ userId: member.id, memberName: member.name, type: args.type, customLabel: args.customLabel, number: args.number, expiresOn: args.expiresOn, attachmentBlobKey, attachmentFilename, attachmentContentType, updatedAt: now }).where(eq(schema.memberCredentials.id, credential.id)); if (staleBlobKey && staleBlobKey !== attachmentBlobKey) { try { await ctx.blobs.delete(staleBlobKey); } catch { /* best-effort */ } } const row = (await db.select().from(schema.memberCredentials).where(eq(schema.memberCredentials.id, credential.id)).limit(1))[0]!; ctx.invalidateQueries(); return { credential: await memberCredentialShape(ctx, row) }; } const rows = await db.insert(schema.memberCredentials).values({ companyId, userId: member.id, memberName: member.name, type: args.type, customLabel: args.customLabel, number: args.number, expiresOn: args.expiresOn, attachmentBlobKey: null, attachmentFilename: "", attachmentContentType: "", createdAt: now, updatedAt: now }).returning({ id: schema.memberCredentials.id }); const made = rows[0]; if (!made) throw new Error("Could not save the credential."); if (args.attachmentDataBase64) { const key = `member-credentials/${made.id}/${crypto.randomUUID()}`; await ctx.blobs.put(key, Buffer.from(args.attachmentDataBase64, "base64"), { contentType: args.attachmentContentType || "application/octet-stream" }); await db.update(schema.memberCredentials).set({ attachmentBlobKey: key, attachmentFilename: args.attachmentFilename, attachmentContentType: args.attachmentContentType, updatedAt: new Date() }).where(eq(schema.memberCredentials.id, made.id)); } const row = (await db.select().from(schema.memberCredentials).where(eq(schema.memberCredentials.id, made.id)).limit(1))[0]!; ctx.invalidateQueries(); return { credential: await memberCredentialShape(ctx, row) }; } }),
  deleteMemberCredential: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = ctx.db<typeof schema>(); const { credential } = await requireMemberCredential(ctx, db, args.id); await db.delete(schema.memberCredentials).where(eq(schema.memberCredentials.id, credential.id)); if (credential.attachmentBlobKey) { try { await ctx.blobs.delete(credential.attachmentBlobKey); } catch { /* best-effort blob cleanup */ } } ctx.invalidateQueries(); return { ok: true }; } }),
  getSafetyDashboard: defineAction({ request: z.object({ today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }), response: z.object({ today: z.string(), sessionCount: z.number(), sessionsThisMonth: z.number(), credentialCount: z.number(), buckets: z.object({ expired: z.array(memberCredentialSchema), due30: z.array(memberCredentialSchema), due90: z.array(memberCredentialSchema), ok: z.array(memberCredentialSchema), noExpiry: z.array(memberCredentialSchema) }), counts: z.object({ expired: z.number(), due30: z.number(), due90: z.number(), ok: z.number(), noExpiry: z.number() }), recentSessions: z.array(safetySessionSchema) }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const identity = workspaceIdentity(ctx); const companyId = identity.workspaceCompanyId; const today = args.today ?? safetyTodayKey(); const credRows = await db.select().from(schema.memberCredentials).where(eq(schema.memberCredentials.companyId, companyId)).orderBy(schema.memberCredentials.expiresOn, schema.memberCredentials.id); const shaped = await Promise.all(credRows.map((row) => memberCredentialShape(ctx, row, today))); const buckets = { expired: shaped.filter((c) => c.bucket === "expired"), due30: shaped.filter((c) => c.bucket === "due30"), due90: shaped.filter((c) => c.bucket === "due90"), ok: shaped.filter((c) => c.bucket === "ok"), noExpiry: shaped.filter((c) => c.bucket === "no_expiry") }; const sessionRows = await db.select().from(schema.safetySessions).where(eq(schema.safetySessions.companyId, companyId)).orderBy(desc(schema.safetySessions.sessionDate), desc(schema.safetySessions.id)); const monthPrefix = today.slice(0, 7); return { today, sessionCount: sessionRows.length, sessionsThisMonth: sessionRows.filter((r) => r.sessionDate.startsWith(monthPrefix)).length, credentialCount: shaped.length, buckets, counts: { expired: buckets.expired.length, due30: buckets.due30.length, due90: buckets.due90.length, ok: buckets.ok.length, noExpiry: buckets.noExpiry.length }, recentSessions: await Promise.all(sessionRows.slice(0, 10).map((row) => safetySessionShape(ctx, db, row))) }; } }),

  // Public (no session): the token IS the credential, resolved through
  // the same document_links machinery as resolveDocumentLink (hash or
  // short code; revoked/expired rejected identically). Records the view
  // on the link row + a document_link_events row, like document links.
  resolveWorkSummaryLink: defineAction({ request: z.object({ token: z.string().min(8).max(200), userAgent: z.string().max(500).default("") }), response: z.object({ summaryId: z.number(), company: z.object({ name: z.string(), phone: z.string(), email: z.string(), website: z.string(), address: z.string(), licenseNumber: z.string(), accentColor: z.string(), logoUrl: z.string().nullable() }), content: workSummaryContentSchema, linkExpiresAt: z.string() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const link = await resolveDocumentLinkToken(ctx, args.token); if (link.documentKind !== "work_summary") throw new Error("This link is no longer active."); const row = (await db.select().from(schema.workSummaries).where(eq(schema.workSummaries.id, link.documentId)).limit(1))[0]; if (!row || row.companyId !== link.companyId) throw new Error("This link is no longer active."); const now = new Date(); await db.update(schema.documentLinks).set({ viewCount: link.viewCount + 1, firstViewedAt: link.firstViewedAt ?? now, lastViewedAt: now }).where(eq(schema.documentLinks.id, link.id)); await db.insert(schema.documentLinkEvents).values({ companyId: link.companyId, linkId: link.id, eventType: "view", userAgent: args.userAgent.slice(0, 300), occurredAt: now }); const settingsRow = (await db.select().from(schema.settings).where(eq(schema.settings.companyId, row.companyId)).limit(1))[0]; const company = { name: settingsRow?.companyName ?? "", phone: settingsRow?.phone ?? "", email: settingsRow?.email ?? "", website: settingsRow?.website ?? "", address: settingsRow?.address ?? "", licenseNumber: settingsRow?.licenseNumber ?? "", accentColor: settingsRow?.accentColor ?? "#1f5a4a", logoUrl: settingsRow?.logoBlobKey ? await ctx.blobs.getUrl(settingsRow.logoBlobKey) : null }; return { summaryId: row.id, company, content: parseWorkSummaryContent(row.contentJson), linkExpiresAt: link.expiresAt.toISOString() }; } }),
  deleteDocument: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx,args): Promise<{ok:true}> { const db=ctx.db<typeof schema>(); const doc=(await db.select().from(schema.documents).where(eq(schema.documents.id,args.id)).limit(1))[0]; if(!doc) throw new Error("Document not found."); await db.delete(schema.documentLinks).where(and(eq(schema.documentLinks.documentKind,doc.kind),eq(schema.documentLinks.documentId,args.id))); await db.delete(schema.documents).where(eq(schema.documents.id,args.id)); for(const key of [doc.originalBlobKey,doc.signatureBlobKey,doc.clientSignatureBlobKey,doc.clientSignedPdfBlobKey]){ if(key){ try{ await ctx.blobs.delete(key); }catch{ /* best-effort blob cleanup, like the sibling deletes */ } } } ctx.invalidateQueries(); return{ok:true}; } }),
  // Portal shared files (0083): view-only files on a job. Upload stores the
  // blob + a job_files row (shared by default); the portal serves shared
  // rows only. No signing machinery is involved — see getPortalData.
  uploadJobFile: defineAction({ request: z.object({ jobId: z.number().int().positive(), title: z.string().trim().max(120).default(""), filename: z.string().trim().min(1).max(240), contentType: z.enum(["application/pdf", "image/jpeg", "image/png", "image/webp"]), dataBase64: z.string().min(1).max(24_000_000) }), response: z.object({ id: z.number() }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); if (!["application/pdf", "image/jpeg", "image/png", "image/webp"].includes(args.contentType)) throw new Error("Only PDF, JPEG, PNG, or WebP files are supported."); const bytes = Buffer.from(args.dataBase64, "base64"); if (bytes.length > 15_000_000) throw new Error("File is too large (max 15 MB)."); if (bytes.length < 10) throw new Error("That file looks empty."); const job = (await db.select({ id: schema.jobs.id }).from(schema.jobs).where(eq(schema.jobs.id, args.jobId)).limit(1))[0]; if (!job) throw new Error("Job not found."); const safeName = args.filename.replace(/[^a-zA-Z0-9._-]/g, "-"); const key = `job-files/${args.jobId}/${crypto.randomUUID()}-${safeName}`; await ctx.blobs.put(key, bytes, { contentType: args.contentType }); const rows = await db.insert(schema.jobFiles).values({ jobId: args.jobId, title: args.title || args.filename, filename: args.filename, blobKey: key, contentType: args.contentType, sizeBytes: bytes.length, createdAt: new Date() }).returning({ id: schema.jobFiles.id }); const made = rows[0]; if (!made) { await ctx.blobs.delete(key); throw new Error("Could not save file."); } ctx.invalidateQueries(); return { id: made.id }; }}),
  setJobFileShared: defineAction({ request: z.object({ id: z.number().int().positive(), shared: z.boolean() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { await ctx.db<typeof schema>().update(schema.jobFiles).set({ sharedWithClient: args.shared }).where(eq(schema.jobFiles.id, args.id)); ctx.invalidateQueries(); return { ok: true }; }}),
  deleteJobFile: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = ctx.db<typeof schema>(); const file = (await db.select().from(schema.jobFiles).where(eq(schema.jobFiles.id, args.id)).limit(1))[0]; if (!file) throw new Error("File not found."); await db.delete(schema.jobFiles).where(eq(schema.jobFiles.id, args.id)); try { await ctx.blobs.delete(file.blobKey); } catch { /* best-effort blob cleanup, like deleteDocument */ } ctx.invalidateQueries(); return { ok: true }; }}),
  resolveDocumentLink: defineAction({ request: z.object({ token: z.string().min(8).max(200), userAgent: z.string().max(500).default("") }), response: z.object({ kind: documentKindSchema, documentId: z.number(), signable: z.boolean(), alreadySigned: z.boolean(), company: z.object({ name: z.string(), phone: z.string(), email: z.string(), website: z.string(), address: z.string(), licenseNumber: z.string(), accentColor: z.string(), logoUrl: z.string().nullable() }), title: z.string(), clientName: z.string(), jobAddress: z.string(), jobType: z.string(), lineItems: z.array(z.object({ description: z.string(), amount: z.string(), name: z.string().optional(), quantity: z.number().optional(), discount: z.string().optional(), unit: z.string().optional(), id: z.string().optional(), optional: z.boolean().optional() })), subtotal: z.string(), total: z.string(), dateLabel: z.string(), dateValue: z.string(), footnote: z.string(), bodyText: z.string(), description: z.string(), amount: z.string(), contractorSignerName: z.string(), linkExpiresAt: z.string(), shortCode: z.string().nullable(),
    // Estimate options (0076): tickable option rows + selection state for the
    // client page (empty for non-quote documents).
    options: z.array(quoteOptionRowSchema).default([]), selectedOptionKeys: z.array(z.string()).default([]), acceptedOptions: acceptedOptionsSchema.nullable().default(null), optionsTotal: z.string().default("0.00"), totalWithOptions: z.string().default(""),
    // Signatures fix (2026-10-14): uploaded-PDF contract links carry their
    // real pages (hasOriginalPdf) so the signer sees the actual document.
    hasOriginalPdf: z.boolean().default(false), originalFilename: z.string().default(""),
    // Signature placement (0078): client-role fields for compositing.
    signatureFields: signatureFieldsSchema.default({}),
    // Fill-in fields (0082): client-role definitions + stored values.
    fillFields: fillFieldsSchema.default([]),
    fillValues: fillValuesSchema.default({}),
    // Signing flow v2 (2026-10-17): completion panel signer + timestamp.
    clientSignerName: z.string().default(""),
    clientSignedAt: z.string().nullable().default(null),
    // Change-order documents (Danny 2026-10-21): formal CO data for
    // change_order links (null otherwise).
    changeOrder: z.object({ number: z.number(), displayTitle: z.string(), scopeLabel: z.string(), dateIso: z.string(), referenceContract: z.string(), contractSumBefore: z.string(), amount: z.string(), newContractSum: z.string(), contractorSignatureUrl: z.string().nullable(), contractorSignedAt: z.string().nullable(), clientSignatureUrl: z.string().nullable().default(null) }).nullable().default(null),
    // Build 0.3 (item 8): the actual document design, so the client link can
    // render the real PDF instead of a plain-HTML mock.
    invoiceNumber: z.string(), issueDate: z.string(), dueDate: z.string(), expiryDate: z.string(), status: z.string(), discountType: z.string(), discountValue: z.string(), taxType: z.string(), taxValue: z.string(), theme: z.string(), font: z.string(), accentColor: z.string(), showTaxLine: z.boolean(), showDiscountLine: z.boolean(), showPaidLine: z.boolean(), showPaymentTerms: z.boolean(), showFooterNotes: z.boolean(), showLogo: z.boolean(), showCompanyInfo: z.boolean(), customizeJson: z.string(), attachedImages: z.array(z.object({ fileName: z.string(), url: z.string() })).default([]), payNowAvailable: z.boolean().default(false), cardFeeCents: z.number().default(0),
    // Invoice money parity (fix 2026-11-01): the invoice branch of
    // getDocumentLinkPayload computes paidToDate / lateFeeAccrued /
    // totalWithLateFee from the payments table and every financial
    // branch returns depositType / depositValue — but none of the five
    // were declared here, so the runtime's response safeParse
    // (server.mjs) stripped them in production. The client page gates
    // its Pay Now section on totalWithLateFee - paidToDate > 0, which
    // collapsed to 0 - 0 and hid the Pay button even with
    // payNowAvailable: true (Danny's INV-0048). The handler's base
    // payload supplies the trio's defaults on the non-invoice branches;
    // shapes match invoiceSchema / depositTypeSchema.
    paidToDate: z.string().default(""), credit: z.string().default("0.00"), lateFeeAccrued: z.string().default(""), totalWithLateFee: z.string().default(""), depositType: depositTypeSchema.default("none"), depositValue: z.string().default("0") }), async handler(ctx, args) {
    // Build 0.4: payload assembly moved to getDocumentLinkPayload (shared with
    // getDocumentLinkPdf); this handler keeps the view counting + notify.
    const { link, payload } = await getDocumentLinkPayload(ctx, args.token);
    const db = ctx.db<typeof schema>();
    const now = new Date();
    // Build 2: notify the company the first time a shared invoice/estimate is viewed each day (avoids spam from repeat opens).
    const dayAgo = new Date(now.getTime() - 24*3600_000);
    const recentView = (await db.select({ id: schema.documentLinkEvents.id }).from(schema.documentLinkEvents).where(and(eq(schema.documentLinkEvents.linkId, link.id), eq(schema.documentLinkEvents.eventType, "view"), gte(schema.documentLinkEvents.occurredAt, dayAgo))).limit(1))[0];
    const notifyView = !recentView && (link.documentKind === "invoice" || link.documentKind === "quote");
    // Contract opened (Danny 2026-10-18): contract + change-order links
    // notify the owner on the FIRST open only — never on reopens. The
    // 0 -> 1 viewCount transition is claimed with a conditional update
    // (WHERE view_count = 0), so two simultaneous first opens cannot both
    // fire; the loser falls through to the normal increment below.
    const isSignableDoc = link.documentKind === "contract" || link.documentKind === "change_order";
    let claimedFirstDocView = false;
    if (isSignableDoc && link.viewCount === 0) {
      const claimed = await db.update(schema.documentLinks).set({ viewCount: 1, firstViewedAt: link.firstViewedAt ?? now, lastViewedAt: now }).where(and(eq(schema.documentLinks.id, link.id), eq(schema.documentLinks.viewCount, 0))).returning({ id: schema.documentLinks.id });
      claimedFirstDocView = claimed.length > 0;
    }
    if (!claimedFirstDocView) {
      await db.update(schema.documentLinks).set({ viewCount: link.viewCount + 1, firstViewedAt: link.firstViewedAt ?? now, lastViewedAt: now }).where(eq(schema.documentLinks.id, link.id));
    }
    await db.insert(schema.documentLinkEvents).values({ linkId: link.id, eventType: "view", userAgent: args.userAgent.slice(0, 300), occurredAt: now });
    // Wave 2 item 8 (hot proposal): the SECOND open of the same
    // estimate/contract/change order across all its links queues one
    // follow-up (deduped by sourceKey) when the recipe is on.
    // Best-effort — analytics never block the client's page.
    if (link.documentKind === "quote" || link.documentKind === "contract" || link.documentKind === "change_order") {
      try {
        const siblings = await db.select({ id: schema.documentLinks.id }).from(schema.documentLinks).where(and(eq(schema.documentLinks.companyId, link.companyId), eq(schema.documentLinks.documentKind, link.documentKind), eq(schema.documentLinks.documentId, link.documentId)));
        const views = (await db.select({ id: schema.documentLinkEvents.id }).from(schema.documentLinkEvents).where(and(eq(schema.documentLinkEvents.eventType, "view"), inArray(schema.documentLinkEvents.linkId, siblings.map((l) => l.id))))).length;
        if (views === 2 && (await automationEnabled(db, link.companyId, "hot_proposal"))) {
          let hotJobId: number | null = null;
          let hotClientId: number | null = null;
          if (link.documentKind === "quote") {
            const q = (await db.select({ jobId: schema.quotes.jobId, clientId: schema.quotes.clientId }).from(schema.quotes).where(eq(schema.quotes.id, link.documentId)).limit(1))[0];
            hotJobId = q?.jobId ?? null;
            hotClientId = q?.clientId ?? null;
          } else {
            const d = (await db.select({ jobId: schema.documents.jobId }).from(schema.documents).where(eq(schema.documents.id, link.documentId)).limit(1))[0];
            hotJobId = d?.jobId ?? null;
          }
          const kindLabel = link.documentKind === "quote" ? "estimate" : link.documentKind === "contract" ? "contract" : "change order";
          const who = payload.clientName.trim() || "The client";
          await createFollowUp(db, { companyId: link.companyId, title: `Hot proposal: ${who} opened the ${kindLabel} again`, body: `${who} has now opened this ${kindLabel} twice — a good moment to call while it's top of mind.`, dueDate: todayKey(now), source: "automation", sourceKey: `hot-proposal:${link.documentKind}:${link.documentId}`, recipe: "hot_proposal", jobId: hotJobId, clientId: hotClientId });
          if (hotJobId) await recordJobEvent(db, { companyId: link.companyId, jobId: hotJobId, kind: "automation", title: "Hot proposal alert queued", body: `${who} opened the ${kindLabel} a second time.`, userId: null });
        }
      } catch { /* best-effort */ }
    }
    if (notifyView && link.documentKind === "invoice") await notifyCompanyEvent(ctx, link.companyId, "notifyInvoiceViewed", "document-viewed", `Client viewed invoice #${payload.documentId}`, "Un cliente vio tu factura", `invoice:${payload.documentId}`);
    if (notifyView && link.documentKind === "quote") await notifyCompanyEvent(ctx, link.companyId, "notifyEstimateViewed", "document-viewed", `Client viewed estimate #${payload.documentId}`, "Un cliente vio tu estimado", `quote:${payload.documentId}`);
    if (claimedFirstDocView) {
      // Same plumbing as the signed notification; notifyCompanyEvent is
      // best-effort (never throws), so a notification failure can never
      // break the public page load.
      const who = payload.clientName.trim();
      if (link.documentKind === "contract") {
        await notifyCompanyEvent(ctx, link.companyId, "notifyContractViewed", "document-opened",
          who ? `${who} opened the contract "${payload.title}"` : `Client opened the contract "${payload.title}"`,
          who ? `${who} abrió el contrato "${payload.title}"` : `Un cliente abrió el contrato "${payload.title}"`,
          `doc-opened:${link.documentId}`);
      } else {
        await notifyCompanyEvent(ctx, link.companyId, "notifyContractViewed", "document-opened",
          who ? `${who} opened the change order "${payload.title}"` : `Client opened the change order "${payload.title}"`,
          who ? `${who} abrió la orden de cambio "${payload.title}"` : `Un cliente abrió la orden de cambio "${payload.title}"`,
          `doc-opened:${link.documentId}`);
      }
    }
    return payload;
  } }),
  // Build 0.4 (item 2): server-rendered PDF for client document links, served
  // by GET /doc/:token/pdf. Chrome on Android cannot render blob: PDF URLs in
  // an <iframe>, so the client link embeds this endpoint instead. No view
  // counting here — resolveDocumentLink owns that side effect.
  getDocumentLinkPdf: defineAction({ request: z.object({ token: z.string().min(8).max(200), lang: z.enum(["en", "es"]).default("en") }), response: z.object({ pdfBase64: z.string(), filename: z.string(), kind: z.string() }), async handler(ctx, args): Promise<{ pdfBase64: string; filename: string; kind: string }> {
    return documentLinkPdfBase64(ctx, args.token, args.lang);
  } }),
  // Signing flow v2 (2026-10-17): the signed-only sibling of
  // getDocumentLinkPdf for the completion screen's Download button —
  // serves the client-signed final PDF and errors while the document is
  // unsigned (getDocumentLinkPdf would serve the original instead).
  // Same token validation; no view counting.
  getDocumentLinkSignedPdf: defineAction({ request: z.object({ token: z.string().min(8).max(200), lang: z.enum(["en", "es"]).default("en") }), response: z.object({ pdfBase64: z.string(), filename: z.string(), kind: z.string() }), async handler(ctx, args): Promise<{ pdfBase64: string; filename: string; kind: string }> {
    const { link, bytes, filename } = await loadClientSignedPdf(ctx, args.token);
    return { pdfBase64: bytes.toString("base64"), filename, kind: link.documentKind };
  } }),
  // Signing flow v2 (2026-10-17): "Email me a copy" on the completion
  // screen (DocuSign sends the completed document to every party; our
  // link signer is anonymous, so they ask for it explicitly). Signed-only,
  // rate-limited (checkDocLinkEmailRateLimit), sent through the same
  // attachment-capable email path as the backup mailer.
  emailDocumentLinkSignedCopy: defineAction({ request: z.object({ token: z.string().min(8).max(200), email: z.string().trim().email().max(200), lang: z.enum(["en", "es"]).default("en") }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(args.email)) throw new Error("Enter a valid email address.");
    await checkDocLinkEmailRateLimit(ctx, args.token);
    const { link, doc, bytes, filename } = await loadClientSignedPdf(ctx, args.token);
    const db = ctx.db<typeof schema>();
    const settings = (await db.select().from(schema.settings).where(eq(schema.settings.companyId, link.companyId)).limit(1))[0]
      ?? (await db.select().from(schema.settings).where(eq(schema.settings.id, 1)).limit(1))[0];
    const companyName = settings?.companyName ?? "";
    const es = args.lang === "es";
    const result = await ctx.executePrivileged(privileged.sendBackupEmail, {
      to: args.email,
      subject: es ? `Tu copia firmada de "${doc.title}"` : `Your signed copy of "${doc.title}"`,
      text: es
        ? `Hola,\n\nAdjuntamos la copia firmada de "${doc.title}"${companyName ? ` de ${companyName}` : ""}.\n\nGuárdala para tus registros.\n\n— ${companyName || "Crewkat"}`
        : `Hi,\n\nYour signed copy of "${doc.title}"${companyName ? ` from ${companyName}` : ""} is attached.\n\nKeep it for your records.\n\n— ${companyName || "Crewkat"}`,
      attachments: [{ filename, contentType: "application/pdf", dataBase64: bytes.toString("base64") }],
    });
    if (!result || (result as { delivery?: string }).delivery !== "sent") throw new Error("We couldn't send the email. Please try again.");
    return { ok: true as const };
  } }),
  // Phase 2: server-rasterized document pages for the public client link, so
  // the document displays inline as images on every browser (the in-app
  // PdfFrame approach). Same token validation + PDF bytes as
  // getDocumentLinkPdf; no view counting (resolveDocumentLink owns it).
  getDocumentLinkPdfPages: defineAction({ request: z.object({ token: z.string().min(8).max(200), lang: z.enum(["en", "es"]).default("en") }), response: z.object({ pagesBase64: z.array(z.string()).max(20), filename: z.string(), kind: z.string() }), privileged: [privileged.renderPdfPages], async handler(ctx, args): Promise<{ pagesBase64: string[]; filename: string; kind: string }> {
    const { payload } = await getDocumentLinkPayload(ctx, args.token);
    const kind = payload.kind;
    if (kind !== "invoice" && kind !== "quote" && kind !== "contract" && kind !== "change_order") throw new Error("This document is only available as a web page.");
    const cacheKey = `${kind}:${payload.documentId}:${args.lang}`;
    const updatedAtMs = (payload as { updatedAtMs?: number }).updatedAtMs ?? 0;
    // Canonical PDF (2026-10-17): a document's bytes can change WITHOUT
    // its updatedAtMs moving (a placement save refreshes the stored
    // canonical), so document hits also compare the canonical blob key.
    const pdfVersion = (payload as { pdfVersion?: string }).pdfVersion ?? "";
    const hit = docPdfPagesCache.get(cacheKey);
    if (hit && hit.updatedAtMs === updatedAtMs && (hit.pdfVersion ?? "") === pdfVersion) {
      return { pagesBase64: hit.pagesBase64, filename: hit.filename, kind };
    }
    const { pdfBase64, filename } = await documentLinkPdfBase64(ctx, args.token, args.lang);
    const { pagesBase64 } = await ctx.executePrivileged(privileged.renderPdfPages, { dataBase64: pdfBase64 });
    if (docPdfPagesCache.size >= DOC_PDF_PAGES_CACHE_MAX) {
      const oldest = docPdfPagesCache.keys().next().value;
      if (oldest) docPdfPagesCache.delete(oldest);
    }
    docPdfPagesCache.set(cacheKey, { pagesBase64, filename, updatedAtMs, pdfVersion });
    return { pagesBase64, filename, kind };
  } }),
  // Lightweight side-effect-free probe for the /doc/:token/pdf endpoint's
  // HEAD check — validates the token without generating the PDF.
  validateDocumentLinkPdf: defineAction({ request: z.object({ token: z.string().min(8).max(200) }), response: z.object({ ok: z.literal(true), kind: z.string() }), async handler(ctx, args): Promise<{ ok: true; kind: string }> {
    const { payload } = await getDocumentLinkPayload(ctx, args.token);
    const kind = payload.kind;
    if (kind !== "invoice" && kind !== "quote") {
      // Uploaded-PDF contracts have real bytes to serve (the original, or
      // the signed final once signed); text-only contracts stay web-only.
      // Change orders always have bytes (Danny 2026-10-21): an uploaded
      // original, the stored canonical once signed, or the server-rendered
      // formal document for a generated CO.
      if (!((kind === "contract" || kind === "change_order") && (kind === "change_order" || payload.hasOriginalPdf || payload.alreadySigned))) throw new Error("This document is only available as a web page.");
    }
    return { ok: true as const, kind };
  } }),
  submitDocumentSignature: defineAction({ request: z.object({ token: z.string().min(8).max(200), signerName: z.string().trim().min(1).max(160), signatureDataBase64: z.string().min(1).max(5_000_000), signedPdfDataBase64: z.string().min(1).max(30_000_000), userAgent: z.string().max(500).default(""), fillValues: fillValuesSchema.optional(), consented: z.literal(true) }), response: z.object({ ok: z.literal(true), signedAt: z.string() }), async handler(ctx,args): Promise<{ok:true;signedAt:string}> {
    // Signing flow v2 (2026-10-17): e-sign consent is part of the audit
    // record — the sign page's "I agree to sign this document
    // electronically" checkbox must be ticked, and the server refuses a
    // submission that doesn't carry the assertion (the schema's literal
    // covers the wire; this check covers direct handler calls).
    if((args as {consented?: unknown}).consented!==true)throw new Error("Please agree to sign electronically before signing.");
    const db=ctx.db<typeof schema>(); const link=await resolveDocumentLinkToken(ctx,args.token);
    if(link.documentKind!=="contract"&&link.documentKind!=="change_order")throw new Error("This document cannot be signed.");
    const doc=(await db.select().from(schema.documents).where(eq(schema.documents.id,link.documentId)).limit(1))[0];if(!doc||doc.kind!==link.documentKind)throw new Error("This document is no longer available.");
    if(doc.clientSignedAt)throw new Error("This document was already signed.");
    const pdfBytes=Buffer.from(args.signedPdfDataBase64,"base64"); if(pdfBytes.length<100)throw new Error("The signed file looks invalid.");
    // Fill-in fields (0082): accept values for CLIENT-role fields only
    // (anything else in the submission is ignored), require every required
    // client field to be answered, and draw the values into the stored
    // signed PDF — the browser composites the signature stamps, while the
    // fill values composite here so contractor prefills (which never leave
    // the server) land in the same final file. Text documents carry no
    // placed fields; their values are still merged for the record.
    const fillFields=parseFillFields(doc.fillFieldsJson);
    const clientFillFields=fillFields.filter((f)=>f.role==="client");
    const acceptedFill: FillValues={};
    if(args.fillValues){for(const f of clientFillFields){const v=args.fillValues[f.id];if(v!==undefined)acceptedFill[f.id]=v;}}
    for(const f of clientFillFields){if(!f.required)continue;const v=acceptedFill[f.id];const ok=f.kind==="checkbox"?v===true:typeof v==="string"&&v.trim().length>0;if(!ok)throw new Error("Please complete all required fields before signing.");}
    const mergedFill: FillValues={...parseFillValues(doc.fillValuesJson),...acceptedFill};
    let finalPdfBytes: Buffer=pdfBytes;
    if(fillFields.length&&doc.originalBlobKey){finalPdfBytes=Buffer.from(await compositeFillFields(pdfBytes,fillFields,mergedFill));}
    const digest=await crypto.subtle.digest("SHA-256",finalPdfBytes); const hash=Array.from(new Uint8Array(digest)).map(v=>v.toString(16).padStart(2,"0")).join("");
    const now=new Date(); const sigKey=`client-signatures/${doc.jobId}/${crypto.randomUUID()}.png`; const pdfKey=`client-signed-pdfs/${doc.jobId}/${crypto.randomUUID()}.pdf`;
    await ctx.blobs.put(sigKey,Buffer.from(args.signatureDataBase64,"base64"),{contentType:"image/png"});
    await ctx.blobs.put(pdfKey,finalPdfBytes,{contentType:"application/pdf"});
    await db.update(schema.documents).set({clientSignerName:args.signerName,clientSignatureBlobKey:sigKey,clientSignedAt:now,clientSignedPdfBlobKey:pdfKey,clientSignatureHash:hash,clientSignedUserAgent:args.userAgent.slice(0,300),fillValuesJson:JSON.stringify(mergedFill)}).where(eq(schema.documents.id,doc.id));
    await db.insert(schema.documentLinkEvents).values({linkId:link.id,eventType:"sign",userAgent:args.userAgent.slice(0,300),occurredAt:now});
    // Wave 1 recipe (contract_welcome): a signed CONTRACT queues a
    // welcome-message task in the Office follow-up queue. Nothing is
    // sent to the client automatically — the office sends it. The job
    // is guaranteed to exist (documents always belong to a job), so
    // "ensure job exists/linked" is satisfied by construction.
    // Best-effort: automation must never fail a signing.
    if (doc.kind === "contract") {
      try {
        if (await automationEnabled(db, link.companyId, "contract_welcome")) {
          const job = (await db.select().from(schema.jobs).where(eq(schema.jobs.id, doc.jobId)).limit(1))[0];
          if (job) {
            const created = await createFollowUp(db, { companyId: link.companyId, title: `Send a welcome message to ${job.clientName}`, body: `"${doc.title}" was signed. Send the client a short welcome: thanks for signing, what happens next, and when the work starts.`, dueDate: todayKey(now), source: "automation", sourceKey: `welcome:doc:${doc.id}`, recipe: "contract_welcome", jobId: job.id, clientId: job.clientId });
            if (created !== null) {
              await recordJobEvent(db, { companyId: link.companyId, jobId: job.id, kind: "automation", title: "Welcome-message task queued", body: `Contract "${doc.title}" signed — a welcome task was added to the follow-up queue.` });
            }
          }
        }
      } catch { /* automation is best-effort */ }
    }
    // Build 2: tell the company a client signed their document (in-app + push, preference-gated).
    await notifyCompanyEvent(ctx,link.companyId,"notifyDocSigned","document-signed",`Client signed "${doc.title}"`,"Un cliente firmó tu documento",`doc-signed:${doc.id}`);
    // Signing flow v2 (2026-10-17): DocuSign-style completion emails —
    // every workspace owner gets "<signer> signed <title>" with the
    // signed PDF attached (recipient resolved like the security-alert
    // emails: the account's auth users), and the client gets their
    // signed copy at the job's email when one is on file. Best-effort
    // end to end: an email failure must never fail the signing, which
    // is already stored above.
    try {
      const signedAttachment = { filename: signedPdfFilename(doc.title), contentType: "application/pdf", dataBase64: finalPdfBytes.toString("base64") };
      const owners = await db.select({ email: schema.authUsers.email, name: schema.authUsers.name }).from(schema.authUsers).where(eq(schema.authUsers.companyId, link.companyId));
      for (const owner of owners) {
        if (!owner.email) continue;
        try {
          await ctx.executePrivileged(privileged.sendBackupEmail, {
            to: owner.email,
            subject: `${args.signerName} signed "${doc.title}"`,
            text: `Hi ${owner.name || "there"},\n\n${args.signerName} just signed "${doc.title}" through your Crewkat document link. The signed PDF is attached, and the signed copy is filed on the document in your app.\n\n— The Crewkat team`,
            attachments: [signedAttachment],
          });
        } catch { /* per-recipient best-effort */ }
      }
      const job = (await db.select().from(schema.jobs).where(eq(schema.jobs.id, doc.jobId)).limit(1))[0];
      const clientEmail = (job?.clientEmail ?? "").trim();
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail)) {
        try {
          await ctx.executePrivileged(privileged.sendBackupEmail, {
            to: clientEmail,
            subject: `Your signed copy of "${doc.title}"`,
            text: `Hi ${job?.clientName || "there"},\n\nThanks for signing "${doc.title}". Your signed copy is attached — keep it for your records.\n\n— The Crewkat team`,
            attachments: [signedAttachment],
          });
        } catch { /* best-effort */ }
      }
    } catch { /* completion emails are best-effort; the signature is already stored */ }
    ctx.invalidateQueries(); return{ok:true,signedAt:now.toISOString()};
  } }),
  // Phase 1: per-document activity timeline (estimate / invoice). Derived
  // from existing authoritative data — no new table: quote sent/accepted/
  // converted, document-link shared/viewed, payment-reminder automation logs,
  // recorded payments, and signatures.
  getDocumentTimeline: defineAction({
    request: z.object({ kind: z.enum(["quote", "invoice"]), id: z.number().int().positive() }),
    response: z.object({ events: z.array(z.object({ type: z.string(), at: z.string().nullable(), detail: z.string().default("") })) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const events: Array<{ type: string; at: string | null; detail: string }> = [];
      const push = (type: string, at: Date | string | null | undefined, detail = "") => {
        let iso: string | null = null;
        if (at instanceof Date && !Number.isNaN(at.getTime())) iso = at.toISOString();
        else if (typeof at === "string" && at.trim()) {
          const d = new Date(/T/.test(at) ? at : `${at}T12:00:00`);
          if (!Number.isNaN(d.getTime())) iso = d.toISOString();
        }
        events.push({ type, at: iso, detail });
      };
      const pushLinkEvents = async (kind: "quote" | "invoice", id: number) => {
        const links = await db.select().from(schema.documentLinks)
          .where(and(eq(schema.documentLinks.documentKind, kind), eq(schema.documentLinks.documentId, id)))
          .orderBy(schema.documentLinks.createdAt);
        for (const link of links) push("shared", link.createdAt, "Link shared");
        const firstViews = links.map((l) => l.firstViewedAt).filter((d): d is Date => !!d);
        const totalViews = links.reduce((s, l) => s + l.viewCount, 0);
        if (firstViews.length) push("viewed", new Date(Math.min(...firstViews.map((d) => d.getTime()))), totalViews > 1 ? `${totalViews} views` : "First view");
        return links;
      };
      if (args.kind === "quote") {
        const quote = (await db.select().from(schema.quotes).where(eq(schema.quotes.id, args.id)).limit(1))[0];
        if (!quote) throw new Error("Estimate not found.");
        push("created", quote.createdAt);
        if (quote.sentAt) push("sent", quote.sentAt, "Sent to client");
        await pushLinkEvents("quote", quote.id);
        if (quote.estimateNudgeSentAt) push("reminder", quote.estimateNudgeSentAt, "Follow-up reminder sent");
        if (quote.accepted) push("approved", quote.updatedAt, "Estimate approved");
        if (quote.convertedToInvoiceId) push("converted", quote.updatedAt, "Converted to invoice");
      } else {
        const invoice = (await db.select().from(schema.invoices).where(eq(schema.invoices.id, args.id)).limit(1))[0];
        if (!invoice) throw new Error("Invoice not found.");
        push("created", invoice.createdAt);
        if (invoice.status !== "draft") push("sent", invoice.updatedAt, "Sent to client");
        await pushLinkEvents("invoice", invoice.id);
        const reminders = await db.select().from(schema.automationLogs)
          .where(and(eq(schema.automationLogs.kind, "payment"), eq(schema.automationLogs.entityId, invoice.id)))
          .orderBy(schema.automationLogs.sentAt);
        for (const r of reminders) push("reminder", r.sentAt, r.stage || "Payment reminder");
        const paymentRows = await db.select().from(schema.payments).where(eq(schema.payments.invoiceId, invoice.id)).orderBy(schema.payments.paymentDate);
        for (const p of paymentRows) push("paid", p.paymentDate, `Payment ${p.amount}${p.method ? ` · ${p.method}` : ""}`);
      }
      events.sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
      return { events };
    },
  }),
  // Phase 1: first-run activation checklist. Steps are computed live from real
  // data; only dismissal is persisted per user.
  getOnboardingChecklist: defineAction({
    request: z.object({}),
    response: z.object({
      steps: z.array(z.object({ key: z.string(), titleEn: z.string(), titleEs: z.string(), done: z.boolean() })),
      dismissed: z.boolean(),
      allDone: z.boolean(),
    }),
    async handler(ctx) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const [clients, jobs, quotes, invoices, payments, paidInvoices] = await Promise.all([
        db.select({ id: schema.clients.id }).from(schema.clients).limit(1),
        db.select({ id: schema.jobs.id }).from(schema.jobs).limit(1),
        db.select({ sentAt: schema.quotes.sentAt }).from(schema.quotes).where(ne(schema.quotes.sentAt, "")).limit(1),
        db.select({ id: schema.invoices.id }).from(schema.invoices).limit(1),
        db.select({ id: schema.payments.id }).from(schema.payments).limit(1),
        // "Record a payment" also completes when an invoice is fully paid
        // under the invoice model's own paid flag (status "paid"): invoices
        // marked paid before the payments table existed — or via paths that
        // never wrote a payments row — have no row to find, which used to
        // strand the checklist at 4 of 5 forever.
        db.select({ id: schema.invoices.id }).from(schema.invoices).where(eq(schema.invoices.status, "paid")).limit(1),
      ]);
      const steps = [
        { key: "add_client", titleEn: "Add your first client", titleEs: "Agrega tu primer cliente", done: clients.length > 0 },
        { key: "create_job", titleEn: "Create a job", titleEs: "Crea un trabajo", done: jobs.length > 0 },
        { key: "send_estimate", titleEn: "Send an estimate", titleEs: "Envía un presupuesto", done: quotes.length > 0 },
        { key: "send_invoice", titleEn: "Send an invoice", titleEs: "Envía una factura", done: invoices.length > 0 },
        { key: "receive_payment", titleEn: "Record a payment", titleEs: "Registra un pago", done: payments.length > 0 || paidInvoices.length > 0 },
      ];
      const row = (await db.select().from(schema.onboardingChecklist).where(eq(schema.onboardingChecklist.userId, identity.workspaceUserId)).limit(1))[0];
      const dismissed = !!row?.dismissedAt;
      const allDone = steps.every((s) => s.done);
      if (allDone && row && !row.completedAt) {
        await db.update(schema.onboardingChecklist).set({ completedAt: new Date(), updatedAt: new Date() }).where(eq(schema.onboardingChecklist.id, row.id));
      }
      return { steps, dismissed, allDone };
    },
  }),
  dismissOnboardingChecklist: defineAction({
    request: z.object({}),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx): Promise<{ ok: true }> {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const row = (await db.select().from(schema.onboardingChecklist).where(eq(schema.onboardingChecklist.userId, identity.workspaceUserId)).limit(1))[0];
      const now = new Date();
      if (row) await db.update(schema.onboardingChecklist).set({ dismissedAt: now, updatedAt: now }).where(eq(schema.onboardingChecklist.id, row.id));
      else await db.insert(schema.onboardingChecklist).values({ userId: identity.workspaceUserId, dismissedAt: now });
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
  // Phase 1: undo for job completion — reopens a completed job.
  reopenJob: defineAction({
    request: z.object({ jobId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const job = (await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.jobId)).limit(1))[0];
      if (!job) throw new Error("Job not found.");
      if (!job.completedAt) return { ok: true };
      await db.update(schema.jobs).set({ completedAt: null, completionOverrideNote: "", updatedAt: new Date() }).where(eq(schema.jobs.id, args.jobId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
  // Phase 1: undo for estimate approval — clears the accepted flag across the series.
  unacceptQuote: defineAction({
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const quote = (await db.select().from(schema.quotes).where(eq(schema.quotes.id, args.id)).limit(1))[0];
      if (!quote) throw new Error("Estimate not found.");
      const seriesId = quote.seriesId ?? quote.id;
      const versions = (await db.select().from(schema.quotes)).filter((q) => (q.seriesId ?? q.id) === seriesId);
      for (const version of versions) {
        // Estimate options (0076): un-accepting also clears the accepted
        // options snapshot on that version (live tick state is kept).
        if (version.accepted) await db.update(schema.quotes).set({ accepted: false, automationStatus: "awaiting", lostReason: null, lostNote: "", optionSelectionJson: serializeOptionSelection({ selected: parseOptionSelection(version.optionSelectionJson).selected, accepted: null }), updatedAt: new Date() }).where(eq(schema.quotes.id, version.id));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
  // Phase 1: manual review-request send for one job (the scheduler covers the
  // automatic path). Idempotent — already-requested jobs return emailed:false.
  // Feature 1 (Danny 2026-11-01): `resend: true` is the explicit human
  // override — it sends again despite the shared exactly-once record, logs a
  // fresh automation_logs row, and writes a job-timeline event, so the
  // Office panel can show "Review requested · <date>" and offer Resend.
  sendReviewRequest: defineAction({
    request: z.object({ jobId: z.number().int().positive(), resend: z.boolean().default(false) }),
    response: z.object({ ok: z.literal(true), emailed: z.boolean(), reviewRequestedAt: z.string().nullable() }),
    async handler(ctx, args): Promise<{ ok: true; emailed: boolean; reviewRequestedAt: string | null }> {
      const db = ctx.db<typeof schema>();
      const job = (await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.jobId)).limit(1))[0];
      if (!job) throw new Error("Job not found.");
      const emailed = await sendJobReviewEmail(ctx, db, job, "manual", args.resend);
      if (emailed) {
        await recordJobEvent(db, { companyId: job.companyId, jobId: job.id, kind: "automation", title: args.resend ? "Review request re-sent" : "Review request sent", body: args.resend ? "The review-request email was re-sent manually." : "The review-request email was sent manually.", userId: workspaceIdentity(ctx).workspaceUserId });
      }
      const requestedAt = await reviewRequestedAtForJob(db, job.id);
      ctx.invalidateQueries();
      return { ok: true, emailed, reviewRequestedAt: requestedAt?.toISOString() ?? null };
    },
  }),
  // ---------------------------------------------------------------------
  // Promotions (0092): Office email campaigns. Compose (template
  // composer or custom creative) → one of the three recipient modes →
  // preview the resolved count → send once via the existing Resend
  // path. Sent campaigns are locked; duplicate copies one to a draft.
  // ---------------------------------------------------------------------
  listCampaigns: defineAction({
    request: z.object({}),
    response: z.object({ campaigns: z.array(z.object({ id: z.number(), name: z.string(), type: z.enum(["promotion", "blog"]), status: z.enum(["draft", "sending", "sent"]), subject: z.string(), recipientMode: z.enum(["individual", "never_closed", "all"]), recipientCount: z.number(), sentCount: z.number(), failedCount: z.number(), sentAt: z.string().nullable(), createdAt: z.string(), updatedAt: z.string() })) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.campaigns).where(eq(schema.campaigns.companyId, workspaceIdentity(ctx).workspaceCompanyId)).orderBy(desc(schema.campaigns.updatedAt));
      return { campaigns: rows.map((c) => ({ id: c.id, name: c.name, type: c.type, status: c.status, subject: c.subject, recipientMode: c.recipientMode, recipientCount: c.recipientCount, sentCount: c.sentCount, failedCount: c.failedCount, sentAt: c.sentAt?.toISOString() ?? null, createdAt: c.createdAt.toISOString(), updatedAt: c.updatedAt.toISOString() })) };
    },
  }),
  getCampaign: defineAction({
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ campaign: z.object({ id: z.number(), name: z.string(), type: z.enum(["promotion", "blog"]), status: z.enum(["draft", "sending", "sent"]), subject: z.string(), prompt: z.string(), headline: z.string(), bodyText: z.string(), ctaLabel: z.string(), ctaUrl: z.string(), imageBlobKey: z.string().nullable(), imageUrl: z.string().nullable(), customHtml: z.string(), recipientMode: z.enum(["individual", "never_closed", "all"]), recipientClientIds: z.array(z.number()), recipientCount: z.number(), sentCount: z.number(), failedCount: z.number(), sentAt: z.string().nullable(), createdAt: z.string(), updatedAt: z.string(), recipients: z.array(z.object({ id: z.number(), clientId: z.number().nullable(), clientName: z.string(), email: z.string(), status: z.enum(["sent", "failed"]), error: z.string(), sentAt: z.string().nullable() })) }).nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const c = (await db.select().from(schema.campaigns).where(eq(schema.campaigns.id, args.id)).limit(1))[0];
      if (!c) return { campaign: null };
      const recipientRows = await db.select().from(schema.campaignRecipients).where(eq(schema.campaignRecipients.campaignId, c.id)).orderBy(schema.campaignRecipients.id);
      let ids: number[] = [];
      try { ids = (JSON.parse(c.recipientClientIdsJson) as unknown[]).filter((x): x is number => typeof x === "number"); } catch { ids = []; }
      return { campaign: { id: c.id, name: c.name, type: c.type, status: c.status, subject: c.subject, prompt: c.prompt, headline: c.headline, bodyText: c.bodyText, ctaLabel: c.ctaLabel, ctaUrl: c.ctaUrl, imageBlobKey: c.imageBlobKey, imageUrl: c.imageBlobKey ? await ctx.blobs.getUrl(c.imageBlobKey) : null, customHtml: c.customHtml, recipientMode: c.recipientMode, recipientClientIds: ids, recipientCount: c.recipientCount, sentCount: c.sentCount, failedCount: c.failedCount, sentAt: c.sentAt?.toISOString() ?? null, createdAt: c.createdAt.toISOString(), updatedAt: c.updatedAt.toISOString(), recipients: recipientRows.map((r) => ({ id: r.id, clientId: r.clientId, clientName: r.clientName, email: r.email, status: r.status, error: r.error, sentAt: r.sentAt?.toISOString() ?? null })) } };
    },
  }),
  saveCampaign: defineAction({
    request: z.object({ id: z.number().int().positive().nullable().default(null), name: z.string().trim().min(1).max(160), type: z.enum(["promotion", "blog"]), subject: z.string().trim().max(200).default(""), prompt: z.string().max(1000).default(""), headline: z.string().trim().max(300).default(""), bodyText: z.string().max(50_000).default(""), ctaLabel: z.string().trim().max(80).default(""), ctaUrl: z.string().trim().max(500).default(""), imageBlobKey: z.string().max(300).nullable().default(null), customHtml: z.string().max(100_000).default(""), recipientMode: z.enum(["individual", "never_closed", "all"]), recipientClientIds: z.array(z.number().int().positive()).max(2000).default([]) }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const identity = workspaceIdentity(ctx);
      const now = new Date();
      const values = { name: args.name, type: args.type, subject: args.subject, prompt: args.prompt, headline: args.headline, bodyText: args.bodyText, ctaLabel: args.ctaLabel, ctaUrl: args.ctaUrl, imageBlobKey: args.imageBlobKey, customHtml: args.customHtml, recipientMode: args.recipientMode, recipientClientIdsJson: JSON.stringify(args.recipientClientIds), updatedAt: now };
      if (args.id) {
        const existing = (await db.select().from(schema.campaigns).where(eq(schema.campaigns.id, args.id)).limit(1))[0];
        if (!existing) throw new Error("Campaign not found.");
        if (existing.status !== "draft") throw new Error("Sent campaigns are locked — duplicate this campaign to send a new version.");
        await db.update(schema.campaigns).set(values).where(eq(schema.campaigns.id, args.id));
        ctx.invalidateQueries();
        return { id: args.id };
      }
      const rows = await db.insert(schema.campaigns).values({ ...values, companyId: identity.workspaceCompanyId, createdByUserId: identity.workspaceUserId, createdAt: now }).returning({ id: schema.campaigns.id });
      const made = rows[0];
      if (!made) throw new Error("The campaign could not be saved.");
      ctx.invalidateQueries();
      return { id: made.id };
    },
  }),
  deleteCampaign: defineAction({
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.campaigns).where(eq(schema.campaigns.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
  duplicateCampaign: defineAction({
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const identity = workspaceIdentity(ctx);
      const source = (await db.select().from(schema.campaigns).where(eq(schema.campaigns.id, args.id)).limit(1))[0];
      if (!source) throw new Error("Campaign not found.");
      const now = new Date();
      const rows = await db.insert(schema.campaigns).values({ companyId: source.companyId, name: `${source.name} (copy)`.slice(0, 160), type: source.type, status: "draft", subject: source.subject, prompt: source.prompt, headline: source.headline, bodyText: source.bodyText, ctaLabel: source.ctaLabel, ctaUrl: source.ctaUrl, imageBlobKey: source.imageBlobKey, customHtml: source.customHtml, recipientMode: source.recipientMode, recipientClientIdsJson: source.recipientClientIdsJson, createdByUserId: identity.workspaceUserId, createdAt: now, updatedAt: now }).returning({ id: schema.campaigns.id });
      const made = rows[0];
      if (!made) throw new Error("The campaign could not be duplicated.");
      ctx.invalidateQueries();
      return { id: made.id };
    },
  }),
  // AI features (0098): the availability state both AI surfaces render
  // from (Promotions composer + work-summary draft) — configured /
  // entitled / this month's usage vs the cap, without generating.
  getAiAvailability: defineAction({
    request: z.object({}),
    response: z.object({ configured: z.boolean(), entitled: z.boolean(), usedThisMonth: z.number(), monthlyCap: z.number() }),
    privileged: [privileged.getAiStatus],
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const companyId = workspaceIdentity(ctx).workspaceCompanyId;
      const status = await ctx.executePrivileged(privileged.getAiStatus, {});
      return {
        configured: status.configured,
        entitled: await companyAiEntitled(db, companyId),
        usedThisMonth: await aiUsageCount(db, companyId),
        monthlyCap: status.monthlyCap,
      };
    },
  }),
  generateCampaignContent: defineAction({
    request: z.object({ type: z.enum(["promotion", "blog"]), prompt: z.string().trim().min(3).max(1000), mode: z.enum(["template", "ai"]).default("template"), lang: z.enum(["en", "es"]).default("en"), audience: z.enum(["individual", "never_closed", "all"]).default("all") }),
    response: z.object({ subject: z.string(), headline: z.string(), bodyText: z.string(), ctaLabel: z.string(), ctaUrl: z.string() }),
    privileged: [privileged.getAiStatus, privileged.aiComplete],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const companyId = workspaceIdentity(ctx).workspaceCompanyId;
      const setting = (await db.select().from(schema.settings).where(eq(schema.settings.companyId, companyId)).limit(1))[0];
      const base = { type: args.type, prompt: args.prompt, companyName: setting?.companyName ?? "", phone: setting?.phone ?? "", website: setting?.website ?? "", reviewUrl: setting?.reviewUrl ?? "", serviceArea: setting?.serviceArea ?? "" };
      // Template mode is the original composer, byte-identical — the
      // fallback whenever AI is off, unconfigured, or not entitled.
      if (args.mode !== "ai") return composeCampaignContent(base);
      // AI mode (0098): Danny's original Promotions direction —
      // content generated from a simple user prompt. The result lands
      // in the composer as an editable draft; nothing ever auto-sends.
      await requireAiReady(ctx, db, companyId);
      const lang: AiLang = args.lang === "es" ? "es" : "en";
      const audience: AiAudience = args.audience === "individual" || args.audience === "never_closed" ? args.audience : "all";
      const prompts = buildPromoAiPrompt({ lang, type: args.type, brief: args.prompt, audience, companyName: base.companyName, phone: base.phone, website: base.website, serviceArea: base.serviceArea });
      const result = await ctx.executePrivileged(privileged.aiComplete, { system: prompts.system, user: prompts.user, maxTokens: 1200 });
      if (!result.configured || !result.text) throw new Error("AI is unavailable right now.");
      const parsed = parseAiPromoContent(result.text);
      const template = composeCampaignContent(base);
      const esCta: Record<string, string> = { "Claim this offer": "Reclamar esta oferta", "Ask about financing": "Preguntar por financiamiento", "Get my free estimate": "Pedir mi estimado gratis" };
      const content = {
        subject: parsed.subject || template.subject,
        headline: parsed.headline || parsed.subject || template.headline,
        bodyText: parsed.bodyText || result.text.trim(),
        ctaLabel: args.lang === "es" ? (esCta[template.ctaLabel] ?? template.ctaLabel) : template.ctaLabel,
        ctaUrl: template.ctaUrl,
      };
      await recordAiUsage(db, companyId);
      return content;
    },
  }),
  previewCampaignRecipients: defineAction({
    request: z.object({ mode: z.enum(["individual", "never_closed", "all"]), clientIds: z.array(z.number().int().positive()).max(2000).default([]) }),
    response: z.object({ count: z.number(), suppressedCount: z.number(), noEmailCount: z.number(), recipients: z.array(z.object({ clientId: z.number(), name: z.string(), email: z.string() })) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const resolved = await resolveCampaignRecipients(db, workspaceIdentity(ctx).workspaceCompanyId, args.mode, args.clientIds);
      return { count: resolved.recipients.length, suppressedCount: resolved.suppressedCount, noEmailCount: resolved.noEmailCount, recipients: resolved.recipients.slice(0, 500).map((r) => ({ clientId: r.clientId, name: r.clientName, email: r.email })) };
    },
  }),
  uploadCampaignImage: defineAction({
    request: z.object({ filename: z.string().min(1).max(240), contentType: z.enum(["image/jpeg", "image/png", "image/webp", "image/gif"]), dataBase64: z.string().min(1).max(30_000_000) }),
    response: z.object({ blobKey: z.string(), url: z.string() }),
    async handler(ctx, args) {
      const key = `campaigns/${crypto.randomUUID()}`;
      await ctx.blobs.put(key, Buffer.from(args.dataBase64, "base64"), { contentType: args.contentType });
      return { blobKey: key, url: await ctx.blobs.getUrl(key) };
    },
  }),
  sendCampaign: defineAction({
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true), sent: z.number(), failed: z.number(), total: z.number() }),
    async handler(ctx, args): Promise<{ ok: true; sent: number; failed: number; total: number }> {
      const db = ctx.db<typeof schema>();
      const campaign = (await db.select().from(schema.campaigns).where(eq(schema.campaigns.id, args.id)).limit(1))[0];
      if (!campaign) throw new Error("Campaign not found.");
      if (campaign.status === "sent") throw new Error("This campaign was already sent — duplicate it to send a new version.");
      if (!campaign.subject.trim() && !campaign.headline.trim()) throw new Error("Add a subject line before sending.");
      let clientIds: number[] = [];
      try { clientIds = (JSON.parse(campaign.recipientClientIdsJson) as unknown[]).filter((x): x is number => typeof x === "number"); } catch { clientIds = []; }
      const resolved = await resolveCampaignRecipients(db, campaign.companyId, campaign.recipientMode, clientIds);
      if (resolved.recipients.length === 0) throw new Error("No recipients resolved for this campaign — check the audience (everyone may be unsubscribed or missing an email).");
      if (resolved.recipients.length > 1000) throw new Error("This campaign resolves to more than 1,000 recipients — narrow the audience before sending.");
      const setting = (await db.select().from(schema.settings).where(eq(schema.settings.companyId, campaign.companyId)).limit(1))[0];
      const imageUrl = campaign.imageBlobKey ? await ctx.blobs.getUrl(campaign.imageBlobKey) : null;
      const subject = campaign.subject.trim() || campaign.headline.trim();
      const now = new Date();
      await db.update(schema.campaigns).set({ status: "sending", updatedAt: now }).where(eq(schema.campaigns.id, campaign.id));
      let sent = 0;
      let failed = 0;
      for (const recipient of resolved.recipients) {
        const token = [crypto.randomUUID(), crypto.randomUUID()].join("").replace(/-/g, "");
        const unsubscribeUrl = `${appPublicUrl()}/u/${token}`;
        const rendered = renderCampaignEmail({ companyName: setting?.companyName ?? "", phone: setting?.phone ?? "", serviceArea: setting?.serviceArea ?? "", accentColor: setting?.accentColor ?? "#1f5a4a", headline: campaign.headline, bodyText: campaign.bodyText, ctaLabel: campaign.ctaLabel, ctaUrl: campaign.ctaUrl, imageUrl, customHtml: campaign.customHtml, unsubscribeUrl });
        let status: "sent" | "failed" = "sent";
        let error = "";
        try {
          const result = await ctx.executePrivileged(privileged.sendNudgeEmail, { to: recipient.email, subject, text: rendered.text, html: rendered.html });
          if (result.delivery !== "sent") { status = "failed"; error = "The email provider did not accept this message."; }
        } catch (err) {
          status = "failed";
          error = err instanceof Error ? err.message.slice(0, 300) : "Send failed.";
        }
        if (status === "sent") sent++; else failed++;
        await db.insert(schema.campaignRecipients).values({ companyId: campaign.companyId, campaignId: campaign.id, clientId: recipient.clientId, clientName: recipient.clientName, email: recipient.email, status, error, unsubscribeToken: token, sentAt: status === "sent" ? new Date() : null, createdAt: new Date() });
      }
      await db.update(schema.campaigns).set({ status: "sent", recipientCount: resolved.recipients.length, sentCount: sent, failedCount: failed, sentAt: new Date(), updatedAt: new Date() }).where(eq(schema.campaigns.id, campaign.id));
      ctx.invalidateQueries();
      return { ok: true, sent, failed, total: resolved.recipients.length };
    },
  }),
  // ---------------------------------------------------------------------
  // Wave 2 Item 8: proposal analytics — per-document engagement from
  // the link view events: sent → first opened → view count → signed.
  // Only facts the events support: quote acceptance carries no
  // timestamp in the schema, so signedAt stays null for quotes rather
  // than inventing one.
  // ---------------------------------------------------------------------
  getProposalAnalytics: defineAction({
    request: z.object({}),
    response: z.object({
      items: z.array(z.object({
        kind: z.enum(["quote", "contract", "change_order"]),
        documentId: z.number(),
        title: z.string(),
        clientName: z.string(),
        jobId: z.number().nullable(),
        sentAt: z.string().nullable(),
        firstViewedAt: z.string().nullable(),
        viewCount: z.number(),
        lastViewedAt: z.string().nullable(),
        views: z.array(z.string()),
        signed: z.boolean(),
        signedAt: z.string().nullable(),
      })),
    }),
    async handler(ctx) {
      const companyId = workspaceIdentity(ctx).workspaceCompanyId;
      const db = ctx.db<typeof schema>();
      const quoteRows = await db.select().from(schema.quotes).where(eq(schema.quotes.companyId, companyId)).orderBy(desc(schema.quotes.updatedAt)).limit(150);
      const docRows = await db.select().from(schema.documents).where(and(eq(schema.documents.companyId, companyId), inArray(schema.documents.kind, ["contract", "change_order"]))).orderBy(desc(schema.documents.createdAt)).limit(150);
      const docJobIds = [...new Set(docRows.map((d) => d.jobId))];
      const docJobs = docJobIds.length ? await db.select({ id: schema.jobs.id, clientName: schema.jobs.clientName }).from(schema.jobs).where(inArray(schema.jobs.id, docJobIds)) : [];
      const docClientName = new Map(docJobs.map((j) => [j.id, j.clientName]));
      type Target = { kind: "quote" | "contract" | "change_order"; id: number };
      const targets: Target[] = [
        ...quoteRows.map((q) => ({ kind: "quote" as const, id: q.id })),
        ...docRows.map((d) => ({ kind: d.kind as "contract" | "change_order", id: d.id })),
      ];
      const targetKeys = new Set(targets.map((t) => `${t.kind}:${t.id}`));
      const links = targets.length
        ? await db.select().from(schema.documentLinks).where(and(eq(schema.documentLinks.companyId, companyId), inArray(schema.documentLinks.documentId, targets.map((t) => t.id)))).orderBy(asc(schema.documentLinks.createdAt))
        : [];
      const linkByKey = new Map<string, Array<typeof schema.documentLinks.$inferSelect>>();
      for (const link of links) {
        const key = `${link.documentKind}:${link.documentId}`;
        if (!targetKeys.has(key)) continue;
        const arr = linkByKey.get(key) ?? [];
        arr.push(link);
        linkByKey.set(key, arr);
      }
      const allLinkIds = [...linkByKey.values()].flat().map((l) => l.id);
      const events = allLinkIds.length
        ? await db.select().from(schema.documentLinkEvents).where(and(eq(schema.documentLinkEvents.eventType, "view"), inArray(schema.documentLinkEvents.linkId, allLinkIds))).orderBy(asc(schema.documentLinkEvents.occurredAt))
        : [];
      const viewsByLink = new Map<number, string[]>();
      for (const e of events) {
        const arr = viewsByLink.get(e.linkId) ?? [];
        arr.push(e.occurredAt.toISOString());
        viewsByLink.set(e.linkId, arr);
      }
      const statsFor = (kind: string, id: number) => {
        const docLinks = linkByKey.get(`${kind}:${id}`) ?? [];
        const views = docLinks.flatMap((l) => viewsByLink.get(l.id) ?? []).sort();
        const linkFirsts = docLinks.map((l) => l.firstViewedAt?.toISOString() ?? null).filter((v): v is string => !!v).sort();
        return {
          firstLinkAt: docLinks[0]?.createdAt.toISOString() ?? null,
          firstViewedAt: views[0] ?? linkFirsts[0] ?? null,
          viewCount: views.length,
          lastViewedAt: views[views.length - 1] ?? null,
          views: views.slice(-50),
        };
      };
      type AnalyticsItem = { kind: "quote" | "contract" | "change_order"; documentId: number; title: string; clientName: string; jobId: number | null; sentAt: string | null; firstViewedAt: string | null; viewCount: number; lastViewedAt: string | null; views: string[]; signed: boolean; signedAt: string | null };
      const items: AnalyticsItem[] = [
        ...quoteRows.map((q) => {
          const s = statsFor("quote", q.id);
          return {
            kind: "quote" as const,
            documentId: q.id,
            title: `Estimate #${q.id}`,
            clientName: q.clientName,
            jobId: q.jobId,
            sentAt: q.sentAt || s.firstLinkAt,
            firstViewedAt: s.firstViewedAt,
            viewCount: s.viewCount,
            lastViewedAt: s.lastViewedAt,
            views: s.views,
            signed: q.accepted === true || q.automationStatus === "won",
            signedAt: null as string | null,
          };
        }),
        ...docRows.map((d) => {
          const s = statsFor(d.kind, d.id);
          return {
            kind: d.kind as "contract" | "change_order",
            documentId: d.id,
            title: d.title || (d.kind === "contract" ? "Contract" : "Change order"),
            clientName: docClientName.get(d.jobId) ?? "",
            jobId: d.jobId,
            sentAt: s.firstLinkAt,
            firstViewedAt: s.firstViewedAt,
            viewCount: s.viewCount,
            lastViewedAt: s.lastViewedAt,
            views: s.views,
            signed: !!(d.clientSignedAt || d.signedAt),
            signedAt: d.clientSignedAt ? d.clientSignedAt.toISOString() : d.signedAt ? d.signedAt.toISOString() : null,
          };
        }),
      ].filter((i) => i.sentAt || i.viewCount > 0);
      items.sort((a, b) => (b.lastViewedAt ?? b.sentAt ?? "").localeCompare(a.lastViewedAt ?? a.sentAt ?? ""));
      return { items };
    },
  }),

  // ---------------------------------------------------------------------
  // Wave 2 Item 9: reputation inbox. Requests derive from the shared
  // review record (automation_logs kind "review" — written by the
  // automation, the scheduler, and manual sends alike). Posted reviews
  // are captured manually until the business's Google account is
  // connected (Business Profile API) — googleConnected stays false
  // and no feed is faked.
  // ---------------------------------------------------------------------
  getReputationInbox: defineAction({
    request: z.object({}),
    response: z.object({
      googleConnected: z.boolean(),
      requests: z.array(z.object({
        logId: z.number(),
        jobId: z.number(),
        jobTitle: z.string(),
        clientId: z.number().nullable(),
        clientName: z.string(),
        stageTitle: z.string(),
        sentAt: z.string(),
        posted: z.boolean(),
        reviewId: z.number().nullable(),
      })),
      reviews: z.array(z.object({
        id: z.number(),
        jobId: z.number().nullable(),
        clientId: z.number().nullable(),
        clientName: z.string(),
        rating: z.number(),
        text: z.string(),
        reviewDate: z.string(),
        source: z.string(),
      })),
    }),
    async handler(ctx) {
      const companyId = workspaceIdentity(ctx).workspaceCompanyId;
      const db = ctx.db<typeof schema>();
      const logs = await db.select().from(schema.automationLogs).where(and(eq(schema.automationLogs.companyId, companyId), eq(schema.automationLogs.kind, "review"))).orderBy(desc(schema.automationLogs.sentAt)).limit(200);
      const reviewRows = await db.select().from(schema.clientReviews).where(eq(schema.clientReviews.companyId, companyId)).orderBy(desc(schema.clientReviews.reviewDate));
      const reviewByJob = new Map<number, typeof schema.clientReviews.$inferSelect>();
      for (const r of reviewRows) if (r.jobId != null && !reviewByJob.has(r.jobId)) reviewByJob.set(r.jobId, r);
      const jobIds = [...new Set(logs.map((l) => l.entityId))];
      const jobRows = jobIds.length ? await db.select({ id: schema.jobs.id, jobType: schema.jobs.jobType, clientName: schema.jobs.clientName, clientId: schema.jobs.clientId }).from(schema.jobs).where(inArray(schema.jobs.id, jobIds)) : [];
      const jobById = new Map(jobRows.map((j) => [j.id, j]));
      // Jobs whose snapshot name is blank fall back to the client
      // record's name so the row never renders nameless.
      const missingClientIds = [...new Set(jobRows.filter((j) => !j.clientName && j.clientId != null).map((j) => j.clientId as number))];
      const clientRows = missingClientIds.length ? await db.select({ id: schema.clients.id, name: schema.clients.name }).from(schema.clients).where(inArray(schema.clients.id, missingClientIds)) : [];
      const clientNameById = new Map(clientRows.map((c) => [c.id, c.name]));
      const seenJobs = new Set<number>();
      const requests = [];
      for (const log of logs) {
        if (seenJobs.has(log.entityId)) continue; // latest request per job
        seenJobs.add(log.entityId);
        const job = jobById.get(log.entityId);
        const posted = reviewByJob.get(log.entityId);
        requests.push({
          logId: log.id,
          jobId: log.entityId,
          jobTitle: job?.jobType || `Job #${log.entityId}`,
          clientId: job?.clientId ?? null,
          clientName: job?.clientName || (job?.clientId != null ? clientNameById.get(job.clientId) ?? "" : ""),
          stageTitle: reviewStageTitle(log.stage),
          sentAt: log.sentAt.toISOString(),
          posted: !!posted,
          reviewId: posted?.id ?? null,
        });
      }
      return {
        googleConnected: false,
        requests,
        reviews: reviewRows.map((r) => ({ id: r.id, jobId: r.jobId, clientId: r.clientId, clientName: r.clientName, rating: r.rating, text: r.text, reviewDate: r.reviewDate, source: r.source })),
      };
    },
  }),
  recordPostedReview: defineAction({
    request: z.object({
      jobId: z.number().int().positive().nullable().default(null),
      clientId: z.number().int().positive().nullable().default(null),
      clientName: z.string().trim().max(160).default(""),
      rating: z.number().int().min(1).max(5),
      text: z.string().trim().max(4000).default(""),
      reviewDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      source: z.enum(["manual", "google"]).default("manual"),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const companyId = workspaceIdentity(ctx).workspaceCompanyId;
      const db = ctx.db<typeof schema>();
      let clientName = args.clientName;
      let clientId = args.clientId;
      if (args.jobId) {
        const job = (await db.select({ clientName: schema.jobs.clientName, clientId: schema.jobs.clientId, companyId: schema.jobs.companyId }).from(schema.jobs).where(eq(schema.jobs.id, args.jobId)).limit(1))[0];
        if (!job || job.companyId !== companyId) throw new Error("Job not found.");
        if (!clientName) clientName = job.clientName;
        if (clientId == null) clientId = job.clientId;
      }
      if (!clientName) throw new Error("A client name is required.");
      const rows = await db.insert(schema.clientReviews).values({ companyId, jobId: args.jobId, clientId, clientName, rating: args.rating, text: args.text, reviewDate: args.reviewDate, source: args.source }).returning({ id: schema.clientReviews.id });
      const made = rows[0];
      if (!made) throw new Error("Could not save the review.");
      ctx.invalidateQueries();
      return { id: made.id };
    },
  }),
  deletePostedReview: defineAction({
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const companyId = workspaceIdentity(ctx).workspaceCompanyId;
      const db = ctx.db<typeof schema>();
      await db.delete(schema.clientReviews).where(and(eq(schema.clientReviews.id, args.id), eq(schema.clientReviews.companyId, companyId)));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  // ---------------------------------------------------------------------
  // Wave 2 Item 10: lead capture form + source reporting. The public
  // page lives at /lead/:code (server.mjs renders it); the code on the
  // company's settings row is the only credential — it names the
  // company, nothing more. Submissions land as Pipeline leads with
  // source "form:<variant>" so the source report can split website /
  // google-profile / anywhere-else-the-link-was-pasted.
  // ---------------------------------------------------------------------
  getLeadCaptureInfo: defineAction({
    request: z.object({}),
    response: z.object({ code: z.string(), url: z.string(), embedSnippet: z.string() }),
    async handler(ctx) {
      const companyId = workspaceIdentity(ctx).workspaceCompanyId;
      const db = ctx.db<typeof schema>();
      const setting = (await db.select().from(schema.settings).where(eq(schema.settings.companyId, companyId)).limit(1))[0];
      if (!setting) throw new Error("Company settings not found.");
      let code = setting.leadFormCode;
      if (!code) {
        code = [crypto.randomUUID(), crypto.randomUUID()].join("").replace(/-/g, "").slice(0, 16);
        await db.update(schema.settings).set({ leadFormCode: code }).where(eq(schema.settings.companyId, companyId));
      }
      const url = `${appPublicUrl()}/lead/${code}`;
      return { code, url, embedSnippet: `<iframe src="${url}" width="100%" height="720" style="border:0;border-radius:12px" title="Request an estimate"></iframe>` };
    },
  }),
  getLeadSourceReport: defineAction({
    request: z.object({}),
    response: z.object({
      rows: z.array(z.object({
        source: z.string(),
        count: z.number(),
        wonCount: z.number(),
        lostCount: z.number(),
        closeRate: z.number(),
        wonValue: z.string(),
      })),
    }),
    async handler(ctx) {
      const companyId = workspaceIdentity(ctx).workspaceCompanyId;
      const db = ctx.db<typeof schema>();
      const leadRows = await db.select({ source: schema.leads.source, stage: schema.leads.stage, estimatedValue: schema.leads.estimatedValue }).from(schema.leads).where(eq(schema.leads.companyId, companyId));
      const bySource = new Map<string, { count: number; won: number; lost: number; wonValue: number }>();
      for (const lead of leadRows) {
        const key = lead.source.trim() || "(no source)";
        const agg = bySource.get(key) ?? { count: 0, won: 0, lost: 0, wonValue: 0 };
        agg.count++;
        if (lead.stage === "won") { agg.won++; agg.wonValue += Number(lead.estimatedValue) || 0; }
        if (lead.stage === "lost") agg.lost++;
        bySource.set(key, agg);
      }
      const rows = [...bySource.entries()].map(([source, agg]) => ({
        source,
        count: agg.count,
        wonCount: agg.won,
        lostCount: agg.lost,
        closeRate: agg.won + agg.lost > 0 ? Math.round((agg.won / (agg.won + agg.lost)) * 100) : 0,
        wonValue: agg.wonValue.toFixed(2),
      })).sort((a, b) => b.count - a.count);
      return { rows };
    },
  }),
  submitLeadForm: defineAction({
    request: z.object({
      code: z.string().trim().min(8).max(40),
      variant: z.string().trim().regex(/^[a-z0-9-]{1,24}$/).default("website"),
      name: z.string().trim().min(2).max(160),
      phone: z.string().trim().min(7).max(40),
      email: z.string().trim().email().max(200).or(z.literal("")).default(""),
      address: z.string().trim().max(240).default(""),
      serviceType: z.string().trim().min(2).max(120),
      message: z.string().trim().max(3000).default(""),
      // Honeypot: humans never see or fill this field.
      company: z.string().max(0).default(""),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      if (args.company) throw new Error("Request rejected.");
      const db = ctx.db<typeof schema>();
      await checkLeadFormRateLimit(ctx);
      const setting = (await db.select({ companyId: schema.settings.companyId }).from(schema.settings).where(eq(schema.settings.leadFormCode, args.code)).limit(1))[0];
      if (!setting) throw new Error("This form is no longer active.");
      const digits = normalizedPhone(args.phone);
      if (digits.length < 10) throw new Error("Enter a valid phone number.");
      // Duplicate suppression, mirroring submitEstimateRequest: the
      // same phone/email may not open more than 3 form leads a day.
      const cutoff = Date.now() - 86_400_000;
      const recent = await db.select().from(schema.leads).where(eq(schema.leads.companyId, setting.companyId)).orderBy(desc(schema.leads.createdAt)).limit(200);
      const duplicates = recent.filter((l) => l.source.startsWith("form:") && l.createdAt.getTime() >= cutoff && (normalizedPhone(l.phone) === digits || (args.email && l.email.toLowerCase() === args.email.toLowerCase())));
      if (duplicates.length >= 3) throw new Error("Too many recent requests. Please call the office.");
      const rows = await db.insert(schema.leads).values({
        companyId: setting.companyId,
        name: args.name,
        phone: args.phone,
        email: args.email,
        address: args.address,
        serviceType: args.serviceType,
        notes: args.message,
        source: `form:${args.variant}`,
        stage: "new",
        createdAt: new Date(),
        updatedAt: new Date(),
      }).returning({ id: schema.leads.id });
      const made = rows[0];
      if (!made) throw new Error("Could not submit the request.");
      ctx.invalidateQueries();
      return { id: made.id };
    },
  }),

  // ---------------------------------------------------------------------
  // Wave 2 Item 7: QuickBooks Online. OAuth connect (per company),
  // two-way sync engine in quickbooks.ts, per-record state in
  // qb_sync_records for the Sync Status centre. Tokens never leave
  // the server; no Intuit env → the whole feature is a setup state.
  // ---------------------------------------------------------------------
  getQuickBooksStatus: defineAction({
    request: z.object({}),
    response: z.object({ configured: z.boolean(), environment: z.string(), status: z.enum(["not_connected", "connected"]), companyName: z.string(), realmHint: z.string().nullable(), hasDefaultItem: z.boolean(), lastSyncAt: z.string().nullable() }),
    async handler(ctx) {
      const companyId = workspaceIdentity(ctx).workspaceCompanyId;
      const db = ctx.db<typeof schema>();
      const platform = await ctx.executePrivileged(privileged.qbPlatformStatus, {});
      const conn = await getQbConnection(db, companyId);
      return {
        configured: platform.configured,
        environment: platform.environment,
        status: conn?.status ?? "not_connected",
        companyName: conn?.companyName ?? "",
        realmHint: conn?.realmId ? `…${conn.realmId.slice(-4)}` : null,
        hasDefaultItem: !!conn?.defaultItemId,
        lastSyncAt: conn?.lastSyncAt?.toISOString() ?? null,
      };
    },
  }),
  getQuickBooksConnectUrl: defineAction({
    request: z.object({}),
    response: z.object({ configured: z.boolean(), url: z.string().nullable() }),
    async handler(ctx) {
      const companyId = workspaceIdentity(ctx).workspaceCompanyId;
      const db = ctx.db<typeof schema>();
      const platform = await ctx.executePrivileged(privileged.qbPlatformStatus, {});
      if (!platform.configured) return { configured: false, url: null };
      const clientId = process.env.QB_CLIENT_ID?.trim();
      if (!clientId) return { configured: false, url: null };
      const state = [crypto.randomUUID(), crypto.randomUUID()].join("").replace(/-/g, "");
      const existing = await getQbConnection(db, companyId);
      if (existing) {
        await db.update(schema.quickbooksConnections).set({ stateToken: state, updatedAt: new Date() }).where(eq(schema.quickbooksConnections.id, existing.id));
      } else {
        await db.insert(schema.quickbooksConnections).values({ companyId, stateToken: state });
      }
      const redirectUri = `${appPublicUrl()}/quickbooks/callback`;
      const url = `https://appcenter.intuit.com/connect/oauth2?client_id=${encodeURIComponent(clientId)}&response_type=code&scope=${encodeURIComponent("com.intuit.quickbooks.accounting")}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}`;
      return { configured: true, url };
    },
  }),
  handleQuickBooksCallback: defineAction({
    request: z.object({ code: z.string().min(1).max(2000), realmId: z.string().min(1).max(40), state: z.string().min(8).max(80) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const conn = (await db.select().from(schema.quickbooksConnections).where(eq(schema.quickbooksConnections.stateToken, args.state)).limit(1))[0];
      if (!conn) throw new Error("This connection link has expired. Start again from Settings.");
      const redirectUri = `${appPublicUrl()}/quickbooks/callback`;
      const tokens = await ctx.executePrivileged(privileged.qbTokenExchange, { code: args.code, redirectUri });
      if (!tokens.configured || !tokens.accessToken || !tokens.refreshToken) throw new Error("Intuit did not complete the connection.");
      await db.update(schema.quickbooksConnections).set({
        realmId: args.realmId,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        accessTokenExpiresAt: new Date(Date.now() + tokens.expiresInSeconds * 1000),
        status: "connected",
        stateToken: "",
        updatedAt: new Date(),
      }).where(eq(schema.quickbooksConnections.id, conn.id));
      // Best-effort: fetch the QB company name for display.
      try {
        const info = await ctx.executePrivileged(privileged.qbApiRequest, { accessToken: tokens.accessToken, realmId: args.realmId, method: "GET", path: `/companyinfo/${encodeURIComponent(args.realmId)}`, body: "" });
        if (info.status >= 200 && info.status < 300) {
          const parsed = JSON.parse(info.body) as { CompanyInfo?: { CompanyName?: string } };
          if (parsed.CompanyInfo?.CompanyName) {
            await db.update(schema.quickbooksConnections).set({ companyName: parsed.CompanyInfo.CompanyName }).where(eq(schema.quickbooksConnections.id, conn.id));
          }
        }
      } catch { /* display name is cosmetic */ }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),
  disconnectQuickBooks: defineAction({
    request: z.object({}),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx) {
      const companyId = workspaceIdentity(ctx).workspaceCompanyId;
      const db = ctx.db<typeof schema>();
      await db.update(schema.quickbooksConnections).set({ status: "not_connected", realmId: "", accessToken: "", refreshToken: "", accessTokenExpiresAt: null, companyName: "", stateToken: "", updatedAt: new Date() }).where(eq(schema.quickbooksConnections.companyId, companyId));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),
  runQuickBooksSync: defineAction({
    request: z.object({}),
    response: z.object({ pushed: z.number(), pulled: z.number(), conflicts: z.number(), errors: z.number(), lastSyncAt: z.string().nullable() }),
    async handler(ctx) {
      const companyId = workspaceIdentity(ctx).workspaceCompanyId;
      const db = ctx.db<typeof schema>();
      const summary = await runQuickBooksSync(ctx, db, companyId);
      const conn = await getQbConnection(db, companyId);
      ctx.invalidateQueries();
      return { ...summary, lastSyncAt: conn?.lastSyncAt?.toISOString() ?? null };
    },
  }),
  listQbSyncRecords: defineAction({
    request: z.object({}),
    response: z.object({
      lastSyncAt: z.string().nullable(),
      records: z.array(z.object({ id: z.number(), entityType: z.string(), entityId: z.number(), label: z.string(), qbId: z.string().nullable(), status: z.string(), error: z.string(), lastSyncedAt: z.string().nullable() })),
    }),
    async handler(ctx) {
      const companyId = workspaceIdentity(ctx).workspaceCompanyId;
      const db = ctx.db<typeof schema>();
      const conn = await getQbConnection(db, companyId);
      const rows = await db.select().from(schema.qbSyncRecords).where(eq(schema.qbSyncRecords.companyId, companyId)).orderBy(desc(schema.qbSyncRecords.updatedAt)).limit(200);
      const clientRows = await db.select({ id: schema.clients.id, name: schema.clients.name }).from(schema.clients).where(eq(schema.clients.companyId, companyId));
      const invoiceRows = await db.select({ id: schema.invoices.id, invoiceNumber: schema.invoices.invoiceNumber, clientName: schema.invoices.clientName }).from(schema.invoices).where(eq(schema.invoices.companyId, companyId));
      const clientName = new Map(clientRows.map((c) => [c.id, c.name]));
      const invoiceLabel = new Map(invoiceRows.map((i) => [i.id, `${i.invoiceNumber || `Invoice #${i.id}`} · ${i.clientName}`]));
      const paymentRows = rows.filter((r) => r.entityType === "payment");
      const paymentInvoice = new Map<number, string>();
      if (paymentRows.length) {
        const pays = await db.select({ id: schema.payments.id, invoiceId: schema.payments.invoiceId, amount: schema.payments.amount }).from(schema.payments).where(inArray(schema.payments.id, paymentRows.map((r) => r.entityId)));
        for (const p of pays) paymentInvoice.set(p.id, `${p.amount} on ${invoiceLabel.get(p.invoiceId) ?? `invoice #${p.invoiceId}`}`);
      }
      return {
        lastSyncAt: conn?.lastSyncAt?.toISOString() ?? null,
        records: rows.map((r) => ({
          id: r.id,
          entityType: r.entityType,
          entityId: r.entityId,
          label: r.entityType === "customer" ? (clientName.get(r.entityId) ?? `Client #${r.entityId}`) : r.entityType === "invoice" ? (invoiceLabel.get(r.entityId) ?? `Invoice #${r.entityId}`) : (paymentInvoice.get(r.entityId) ?? `Payment #${r.entityId}`),
          qbId: r.qbId,
          status: r.status,
          error: r.error,
          lastSyncedAt: r.lastSyncedAt?.toISOString() ?? null,
        })),
      };
    },
  }),

  // ---------------------------------------------------------------------
  // Wave 2 Item 6: Pay Now (Stripe Connect), Pro-only (Danny
  // 2026-11-01). Setup lives in Office Settings AND the phone app's
  // Billing screen; payment starts from the public portal / invoice
  // links (PUBLIC_ACTIONS below) and lands via handleConnectWebhook.
  // ---------------------------------------------------------------------
  getPaymentsSetup: defineAction({
    request: z.object({}),
    response: z.object({ platformConfigured: z.boolean(), status: z.enum(["not_connected", "onboarding", "connected"]), accountHint: z.string().nullable(), chargesEnabled: z.boolean(), payoutsEnabled: z.boolean(), proActive: z.boolean() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      return connectSetupShape(ctx, db, workspaceIdentity(ctx).workspaceCompanyId);
    },
  }),
  startConnectOnboarding: defineAction({
    // surface: which client started onboarding — Stripe returns the user
    // to that same surface (Office desktop vs the phone app). Defaults to
    // Office so existing callers behave exactly as before.
    request: z.object({ surface: z.enum(["office", "app"]).optional() }),
    response: z.object({ url: z.string().nullable(), platformConfigured: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const identity = workspaceIdentity(ctx);
      const setting = (await db.select().from(schema.settings).where(eq(schema.settings.companyId, identity.workspaceCompanyId)).limit(1))[0];
      if (!setting) throw new Error("Company settings not found.");
      // Pro-only (Danny 2026-11-01): refuse BEFORE any Stripe account is
      // created or persisted for a free/lapsed company.
      if (!(await companyProActive(db, identity.workspaceCompanyId))) {
        throw new Error("Online payments are a Pro feature. Upgrade to Crewkat Premium to take card and ACH payments from your invoice links.");
      }
      let accountId = setting.stripeConnectAccountId;
      if (!accountId) {
        const owner = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.id, identity.workspaceUserId)).limit(1))[0];
        const created = await ctx.executePrivileged(privileged.createConnectAccount, { companyId: identity.workspaceCompanyId, email: setting.email || owner?.email || "", companyName: setting.companyName || "Crewkat company" });
        if (!created.configured || !created.accountId) return { url: null, platformConfigured: false };
        accountId = created.accountId;
        await db.update(schema.settings).set({ stripeConnectAccountId: accountId, stripeConnectStatus: "onboarding", updatedAt: new Date() }).where(eq(schema.settings.companyId, identity.workspaceCompanyId));
      }
      const home = args.surface === "app" ? `${appPublicUrl()}/app` : `${appPublicUrl()}/office`;
      const link = await ctx.executePrivileged(privileged.createConnectAccountLink, { accountId, refreshUrl: home, returnUrl: home });
      if (!link.configured || !link.url) return { url: null, platformConfigured: false };
      return { url: link.url, platformConfigured: true };
    },
  }),
  refreshConnectStatus: defineAction({
    request: z.object({}),
    response: z.object({ platformConfigured: z.boolean(), status: z.enum(["not_connected", "onboarding", "connected"]), accountHint: z.string().nullable(), chargesEnabled: z.boolean(), payoutsEnabled: z.boolean(), proActive: z.boolean() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const identity = workspaceIdentity(ctx);
      const setting = (await db.select().from(schema.settings).where(eq(schema.settings.companyId, identity.workspaceCompanyId)).limit(1))[0];
      if (setting?.stripeConnectAccountId) {
        try {
          const account = await ctx.executePrivileged(privileged.getConnectAccount, { accountId: setting.stripeConnectAccountId });
          if (account.configured) {
            const status = account.chargesEnabled ? "connected" : "onboarding";
            await db.update(schema.settings).set({ stripeChargesEnabled: account.chargesEnabled, stripePayoutsEnabled: account.payoutsEnabled, stripeConnectStatus: status, updatedAt: new Date() }).where(eq(schema.settings.companyId, identity.workspaceCompanyId));
          }
        } catch { /* keep the cached state — the setup card stays honest about what we last verified */ }
      }
      return connectSetupShape(ctx, db, identity.workspaceCompanyId);
    },
  }),
  // Express dashboard door (Danny 2026-12-05): the connected company's
  // own Stripe account is an Express account, invisible in the regular
  // Stripe dashboard — this mints the single-use Login Link that opens
  // it. Same gates as onboarding: a connected account must exist and
  // Pay Now is Pro-only, so a lapsed company is refused here too (its
  // recorded payments stay in Crewkat; the live Stripe door waits for
  // Premium). The link lands on the dashboard home — Stripe Login
  // Links take no deep-link target, so invoice payment rows reuse
  // this same action rather than promising a per-payment page.
  getStripeDashboardLink: defineAction({
    request: z.object({}),
    response: z.object({ url: z.string().nullable(), platformConfigured: z.boolean() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const identity = workspaceIdentity(ctx);
      const setting = (await db.select().from(schema.settings).where(eq(schema.settings.companyId, identity.workspaceCompanyId)).limit(1))[0];
      if (!setting?.stripeConnectAccountId) {
        throw new Error("No Stripe account is connected yet. Connect Stripe first, then the dashboard opens from here.");
      }
      if (!(await companyProActive(db, identity.workspaceCompanyId))) {
        throw new Error("Online payments are a Pro feature. Upgrade to Crewkat Premium to open your Stripe dashboard.");
      }
      const link = await ctx.executePrivileged(privileged.createConnectLoginLink, { accountId: setting.stripeConnectAccountId });
      if (!link.configured || !link.url) return { url: null, platformConfigured: false };
      return { url: link.url, platformConfigured: true };
    },
  }),
  listInvoicePaymentAttempts: defineAction({
    request: z.object({}),
    response: z.object({ attempts: z.array(z.object({ id: z.number(), invoiceId: z.number(), invoiceNumber: z.string(), clientName: z.string(), amount: z.string(), method: z.string(), status: z.enum(["pending", "paid", "failed", "expired"]), createdAt: z.string() })) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const companyId = workspaceIdentity(ctx).workspaceCompanyId;
      const rows = await db.select().from(schema.invoicePaymentAttempts).where(eq(schema.invoicePaymentAttempts.companyId, companyId)).orderBy(desc(schema.invoicePaymentAttempts.createdAt)).limit(50);
      const invoiceIds = [...new Set(rows.map((r) => r.invoiceId))];
      const invoices = invoiceIds.length ? await db.select({ id: schema.invoices.id, invoiceNumber: schema.invoices.invoiceNumber, clientName: schema.invoices.clientName }).from(schema.invoices).where(inArray(schema.invoices.id, invoiceIds)) : [];
      const byId = new Map(invoices.map((i) => [i.id, i]));
      return { attempts: rows.map((r) => ({ id: r.id, invoiceId: r.invoiceId, invoiceNumber: byId.get(r.invoiceId)?.invoiceNumber ?? "", clientName: byId.get(r.invoiceId)?.clientName ?? "", amount: r.amount, method: r.method, status: r.status, createdAt: r.createdAt.toISOString() })) };
    },
  }),
  // Public: the portal's Pay button. The portal token is the credential;
  // the invoice must belong to the portal's job.
  createPortalInvoicePayment: defineAction({
    request: z.object({ token: z.string().min(8).max(200), invoiceId: z.number().int().positive() }),
    response: z.object({ url: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const access = await requirePortalAccess(ctx, args.token, { logView: false });
      const invoice = (await db.select().from(schema.invoices).where(eq(schema.invoices.id, args.invoiceId)).limit(1))[0];
      if (!invoice || invoice.jobId !== access.jobId) throw new Error("That invoice is not part of this portal.");
      return startInvoiceCheckout(ctx, db, invoice, `${appPublicUrl()}/app/#portal=${encodeURIComponent(args.token)}`);
    },
  }),
  // Public: the shared invoice link's Pay button — the same link the app
  // sends with the invoice, so a sent invoice is payable with no extra
  // step for the contractor.
  createDocumentInvoicePayment: defineAction({
    request: z.object({ token: z.string().min(8).max(200) }),
    response: z.object({ url: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const link = await resolveDocumentLinkToken(ctx, args.token);
      if (link.documentKind !== "invoice") throw new Error("This link is not an invoice.");
      const invoice = (await db.select().from(schema.invoices).where(eq(schema.invoices.id, link.documentId)).limit(1))[0];
      if (!invoice) throw new Error("This invoice is no longer available.");
      return startInvoiceCheckout(ctx, db, invoice, `${appPublicUrl()}/app/#doc=${encodeURIComponent(args.token)}`);
    },
  }),
  submitEstimateRequest: defineAction({request:z.object({name:z.string().trim().min(2).max(160),phone:z.string().trim().min(7).max(40),email:z.string().trim().email().max(200),address:z.string().trim().min(5).max(240),serviceType:z.string().trim().min(2).max(120),projectDetails:z.string().trim().min(10).max(3000),preferredContactTime:z.string().trim().max(120),preferredDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).or(z.literal("")).default(""),preferredTime:z.string().regex(/^\d{2}:\d{2}$/).or(z.literal("")).default(""),company:z.string().max(0).default("")}),response:z.object({id:z.number()}),async handler(ctx,args){if(args.company)throw new Error("Request rejected.");const db=ctx.db<typeof schema>();const digits=normalizedPhone(args.phone);if(digits.length<10)throw new Error("Enter a valid phone number.");const recent=await db.select().from(schema.leads).orderBy(desc(schema.leads.createdAt));const cutoff=Date.now()-86400000;const duplicates=recent.filter(l=>l.source==="website form"&&l.createdAt.getTime()>=cutoff&&(normalizedPhone(l.phone)===digits||l.email.toLowerCase()===args.email.toLowerCase()));if(duplicates.length>=3)throw new Error("Too many recent requests. Please call the office.");const rows=await db.insert(schema.leads).values({name:args.name,phone:args.phone,email:args.email,address:args.address,serviceType:args.serviceType,preferredContactTime:args.preferredContactTime,source:"website form",notes:args.projectDetails,stage:"new",createdAt:new Date(),updatedAt:new Date()}).returning({id:schema.leads.id});const made=rows[0];if(!made)throw new Error("Could not submit request.");if(args.preferredDate){const startsAt=`${args.preferredDate}T${args.preferredTime||"09:00"}:00`;await db.insert(schema.appointments).values({clientName:args.name,clientPhone:args.phone,startsAt,notes:`Online booking — ${args.serviceType}. ${args.projectDetails}`.slice(0,1000),createdAt:new Date(),updatedAt:new Date()});}ctx.invalidateQueries();return{id:made.id};} }),
  updateJobSiteLocation: defineAction({request:z.object({jobId:z.number().int().positive(),latitude:z.number().min(-90).max(90),longitude:z.number().min(-180).max(180)}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{await ctx.db<typeof schema>().update(schema.jobs).set({latitude:String(args.latitude),longitude:String(args.longitude),updatedAt:new Date()}).where(eq(schema.jobs.id,args.jobId));ctx.invalidateQueries();return{ok:true};} }),
  suggestJobsByLocation: defineAction({request:z.object({latitude:z.number().min(-90).max(90),longitude:z.number().min(-180).max(180)}),response:z.object({jobs:z.array(z.object({id:z.number(),label:z.string(),distanceMiles:z.number()}))}),async handler(ctx,args){const rows=await ctx.db<typeof schema>().select().from(schema.jobs);const rad=(value:number)=>value*Math.PI/180;const miles=(lat:number,lon:number)=>{const dLat=rad(lat-args.latitude),dLon=rad(lon-args.longitude);const a=Math.sin(dLat/2)**2+Math.cos(rad(args.latitude))*Math.cos(rad(lat))*Math.sin(dLon/2)**2;return 3958.8*2*Math.atan2(Math.sqrt(a),Math.sqrt(1-a));};return{jobs:rows.flatMap(j=>{const lat=Number(j.latitude),lon=Number(j.longitude);return Number.isFinite(lat)&&Number.isFinite(lon)?[{id:j.id,label:`${j.clientName} · ${j.jobType}`,distanceMiles:Math.round(miles(lat,lon)*10)/10}]:[]}).sort((a,b)=>a.distanceMiles-b.distanceMiles).slice(0,5)};} }),
  clockInCrew: defineAction({request:z.object({jobId:z.number().int().positive(),crewMember:z.string().trim().min(1).max(160),latitude:z.number().min(-90).max(90).nullable(),longitude:z.number().min(-180).max(180).nullable(),note:z.string().trim().max(500).default("")}),response:z.object({id:z.number()}),async handler(ctx,args){const db=ctx.db<typeof schema>();const {job}=await requireJobCompany(ctx,db,args.jobId);const active=(await db.select().from(schema.timeEntries).orderBy(desc(schema.timeEntries.startedAt))).find(t=>!t.endedAt&&t.crewMember.toLowerCase()===args.crewMember.toLowerCase());if(active)return{id:active.id};const rows=await db.insert(schema.timeEntries).values({jobId:job.id,crewMember:args.crewMember,startedAt:new Date(),clockInLatitude:args.latitude===null?null:String(args.latitude),clockInLongitude:args.longitude===null?null:String(args.longitude),note:args.note,createdAt:new Date()}).returning({id:schema.timeEntries.id});const made=rows[0];if(!made)throw new Error("Could not clock in.");ctx.invalidateQueries();return{id:made.id};} }),
  clockOutCrew: defineAction({request:z.object({id:z.number().int().positive(),latitude:z.number().min(-90).max(90).nullable(),longitude:z.number().min(-180).max(180).nullable()}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{await ctx.db<typeof schema>().update(schema.timeEntries).set({endedAt:new Date(),clockOutLatitude:args.latitude===null?null:String(args.latitude),clockOutLongitude:args.longitude===null?null:String(args.longitude)}).where(eq(schema.timeEntries.id,args.id));ctx.invalidateQueries();return{ok:true};} }),
  getCrewClockStatus: defineAction({request:z.object({}),response:z.object({active:z.array(z.object({id:z.number(),jobId:z.number(),jobLabel:z.string(),crewMember:z.string(),startedAt:z.string(),hours:z.number(),missingGps:z.boolean(),overTwelveHours:z.boolean()})),flagged:z.array(z.object({id:z.number(),jobId:z.number(),jobLabel:z.string(),crewMember:z.string(),startedAt:z.string(),hours:z.number(),missingGps:z.boolean(),overTwelveHours:z.boolean()}))}),async handler(ctx){const db=ctx.db<typeof schema>();const [entries,jobs]=await Promise.all([db.select().from(schema.timeEntries).orderBy(desc(schema.timeEntries.startedAt)),db.select().from(schema.jobs)]);const now=Date.now();const shape=(entry:typeof schema.timeEntries.$inferSelect)=>{const hours=Math.max(0,((entry.endedAt?.getTime()??now)-entry.startedAt.getTime())/3600000);const job=jobs.find(j=>j.id===entry.jobId);return{id:entry.id,jobId:entry.jobId,jobLabel:job?`${job.clientName} · ${job.jobType}`:`Job #${entry.jobId}`,crewMember:entry.crewMember||"Unassigned",startedAt:entry.startedAt.toISOString(),hours,missingGps:!entry.clockInLatitude||!entry.clockInLongitude,overTwelveHours:hours>12};};return{active:entries.filter(e=>!e.endedAt).map(shape),flagged:entries.filter(e=>((e.endedAt?.getTime()??now)-e.startedAt.getTime())>43200000).map(shape).slice(0,20)};} }),
  updateQuoteVersion: defineAction({request:z.object({id:z.number().int().positive(),lineItems:z.array(quoteItemRequestSchema),subtotal:z.string().max(80),total:z.string().max(80)}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{const db=ctx.db<typeof schema>();const row=(await db.select().from(schema.quotes).where(eq(schema.quotes.id,args.id)).limit(1))[0];if(!row)throw new Error("Quote not found.");if(row.superseded||row.accepted||row.sentAt)throw new Error("Only an unsent version can be edited.");await db.update(schema.quotes).set({lineItemsJson:JSON.stringify(normalizeLineItems(args.lineItems)),subtotal:normalizeMoney(args.subtotal),total:normalizeMoney(args.total),updatedAt:new Date()}).where(eq(schema.quotes.id,args.id));ctx.invalidateQueries();return{ok:true};}}),
  // The estimate's materials buy list lives on the quote (0075) so check-offs
  // sync with the account instead of one phone's localStorage.
  saveQuoteMaterials: defineAction({request:z.object({id:z.number().int().positive(),materials:z.array(materialItemSchema).max(200)}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{const db=ctx.db<typeof schema>();const row=(await db.select({id:schema.quotes.id}).from(schema.quotes).where(eq(schema.quotes.id,args.id)).limit(1))[0];if(!row)throw new Error("Quote not found.");await db.update(schema.quotes).set({materialsJson:JSON.stringify(args.materials),updatedAt:new Date()}).where(eq(schema.quotes.id,args.id));ctx.invalidateQueries();return{ok:true};} }),
  createQuoteVersion: defineAction({request:z.object({id:z.number().int().positive()}),response:z.object({id:z.number(),versionNumber:z.number()}),async handler(ctx,args){const db=ctx.db<typeof schema>();const source=(await db.select().from(schema.quotes).where(eq(schema.quotes.id,args.id)).limit(1))[0];if(!source)throw new Error("Quote not found.");const seriesId=source.seriesId??source.id;const versions=(await db.select().from(schema.quotes)).filter(q=>(q.seriesId??q.id)===seriesId);const versionNumber=Math.max(...versions.map(q=>q.versionNumber),0)+1;const now=new Date();const rows=await db.insert(schema.quotes).values({clientId:source.clientId,clientName:source.clientName,clientPhone:source.clientPhone,clientEmail:source.clientEmail,jobAddress:source.jobAddress,jobType:source.jobType,lineItemsJson:source.lineItemsJson,materialsJson:source.materialsJson,optionSelectionJson:serializeOptionSelection({selected:parseOptionSelection(source.optionSelectionJson).selected,accepted:null}),subtotal:source.subtotal,discountType:source.discountType,discountValue:source.discountValue,taxType:source.taxType,taxValue:source.taxValue,total:source.total,footnote:source.footnote,expiryDate:source.expiryDate,sentAt:"",automationStatus:"awaiting",lostReason:null,lostNote:"",theme:source.theme,font:source.font,accentColor:source.accentColor,showTaxLine:source.showTaxLine,showDiscountLine:source.showDiscountLine,showPaidLine:source.showPaidLine,showPaymentTerms:source.showPaymentTerms,showFooterNotes:source.showFooterNotes,showLogo:source.showLogo,showCompanyInfo:source.showCompanyInfo,jobId:source.jobId,seriesId,parentQuoteId:source.id,versionNumber,superseded:false,accepted:false,createdAt:now,updatedAt:now}).returning({id:schema.quotes.id});const made=rows[0];if(!made)throw new Error("Could not create quote version.");ctx.invalidateQueries();return{id:made.id,versionNumber};} }),
  sendQuoteVersion: defineAction({request:z.object({id:z.number().int().positive()}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{const db=ctx.db<typeof schema>();const quote=(await db.select().from(schema.quotes).where(eq(schema.quotes.id,args.id)).limit(1))[0];if(!quote)throw new Error("Quote not found.");const seriesId=quote.seriesId??quote.id;const versions=(await db.select().from(schema.quotes)).filter(q=>(q.seriesId??q.id)===seriesId);for(const version of versions)await db.update(schema.quotes).set({superseded:version.id!==quote.id,updatedAt:new Date()}).where(eq(schema.quotes.id,version.id));await db.update(schema.quotes).set({sentAt:new Date().toISOString().slice(0,10),superseded:false,updatedAt:new Date()}).where(eq(schema.quotes.id,quote.id));
// Wave 1 recipe (proposal_follow_up): an estimate send queues a
// follow-up task due in 2 days. Best-effort — never fail the send.
try {
  if (await automationEnabled(db, quote.companyId, "proposal_follow_up")) {
    const created = await createFollowUp(db, { companyId: quote.companyId, title: `Follow up on the estimate for ${quote.clientName}`, body: `Estimate #${quote.id} was sent. Check in with the client, answer questions, and ask for a decision.`, dueDate: shiftDateKey(todayKey(), 2), source: "automation", sourceKey: `proposal:${quote.id}:${todayKey()}`, recipe: "proposal_follow_up", jobId: quote.jobId, clientId: quote.clientId });
    if (created !== null && quote.jobId) {
      await recordJobEvent(db, { companyId: quote.companyId, jobId: quote.jobId, kind: "automation", title: "Estimate follow-up queued", body: `Estimate #${quote.id} was sent — a follow-up task was added to the queue.` });
    }
  }
} catch { /* automation is best-effort */ }
ctx.invalidateQueries();return{ok:true};} }),
  acceptQuoteVersion: defineAction({request:z.object({id:z.number().int().positive()}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{const db=ctx.db<typeof schema>();const quote=(await db.select().from(schema.quotes).where(eq(schema.quotes.id,args.id)).limit(1))[0];if(!quote)throw new Error("Quote not found.");const seriesId=quote.seriesId??quote.id;const versions=(await db.select().from(schema.quotes)).filter(q=>(q.seriesId??q.id)===seriesId);for(const version of versions){const isAccepted=version.id===quote.id;// Estimate options (0076): accepting freezes this version's client option
// selection into the accepted snapshot; versions losing acceptance drop
// theirs (the live tick state stays for reference).
const versionState=parseOptionSelection(version.optionSelectionJson);const nextSelection=isAccepted?serializeOptionSelection({selected:versionState.selected,accepted:buildAcceptedOptionsSnapshot(version)}):serializeOptionSelection({selected:versionState.selected,accepted:null});await db.update(schema.quotes).set({accepted:isAccepted,superseded:!isAccepted,optionSelectionJson:nextSelection,updatedAt:new Date()}).where(eq(schema.quotes.id,version.id));}ctx.invalidateQueries();return{ok:true};} }),
  getQuoteVersions: defineAction({request:z.object({id:z.number().int().positive()}),response:z.object({versions:z.array(quoteSchema),diffs:z.array(z.object({fromVersion:z.number(),toVersion:z.number(),added:z.array(z.string()),removed:z.array(z.string()),priceChanges:z.array(z.string()),totalChange:z.string()}))}),async handler(ctx,args){const db=ctx.db<typeof schema>();const quote=(await db.select().from(schema.quotes).where(eq(schema.quotes.id,args.id)).limit(1))[0];if(!quote)return{versions:[],diffs:[]};const seriesId=quote.seriesId??quote.id;const versions=(await db.select().from(schema.quotes)).filter(q=>(q.seriesId??q.id)===seriesId).sort((a,b)=>a.versionNumber-b.versionNumber);return{versions:versions.map(quoteShape),diffs:versions.slice(1).map((next,index)=>{const previous=versions[index];if(!previous)return{fromVersion:next.versionNumber-1,toVersion:next.versionNumber,added:[],removed:[],priceChanges:[],totalChange:"0.00"};return{fromVersion:previous.versionNumber,toVersion:next.versionNumber,...quoteDiff(previous,next)};})};} }),


  getFieldIntelligence: defineAction({ request:z.object({today:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),periodStart:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),periodEnd:z.string().regex(/^\d{4}-\d{2}-\d{2}$/)}), response:z.object({
    jobs:z.array(z.object({id:z.number(),label:z.string()})), suppliers:z.array(z.object({id:z.number(),name:z.string()})),
    supplierQuotes:z.array(z.object({id:z.number(),supplierId:z.number(),supplierName:z.string(),jobId:z.number().nullable(),title:z.string(),lineItems:z.array(z.object({description:z.string(),qty:z.number(),unitPrice:z.string()})),total:z.string(),selected:z.boolean()})),
    purchaseOrders:z.array(z.object({id:z.number(),supplierId:z.number(),supplierQuoteId:z.number().nullable(),supplierName:z.string(),jobId:z.number().nullable(),jobLabel:z.string().nullable(),number:z.string(),status:z.enum(["draft","sent","partially_received","received","cancelled"]),lineItems:z.array(z.object({description:z.string(),qty:z.number(),unitPrice:z.string(),receivedQty:z.number()})),total:z.string(),createdAt:z.string()})),
    equipment:z.array(z.object({id:z.number(),name:z.string(),category:z.string(),purchaseDate:z.string(),cost:z.string(),serialNumber:z.string(),assignedTo:z.string(),photoUrl:z.string().nullable(),maintenanceTask:z.string(),maintenanceEveryDays:z.number(),nextMaintenanceDate:z.string(),checkedOutAt:z.string().nullable(),returnedAt:z.string().nullable(),maintenanceDue:z.boolean()})),
    safetyTalks:z.array(z.object({id:z.number(),jobId:z.number(),jobLabel:z.string(),topicKey:z.string(),talkDate:z.string(),checklist:z.array(z.string()),acknowledgements:z.array(z.string())})), incidents:z.array(z.object({id:z.number(),jobId:z.number(),jobLabel:z.string(),incidentDate:z.string(),description:z.string(),severity:z.enum(["near_miss","minor","serious"]),correctiveAction:z.string(),photoUrl:z.string().nullable()})), safetyStreak:z.number(),
    credentials:z.array(z.object({id:z.number(),ownerType:z.enum(["business","subcontractor"]),subcontractorId:z.number().nullable(),ownerLabel:z.string(),kind:z.string(),identifier:z.string(),expiresOn:z.string(),daysRemaining:z.number()})),
    payroll:z.array(z.object({crewMember:z.string(),hours:z.number(),hourlyRate:z.string(),grossPay:z.string()})),
    costAlerts:z.array(z.object({jobId:z.number(),jobLabel:z.string(),quoted:z.number(),cost:z.number(),percent:z.number(),level:z.enum(["warning","urgent"])})),
    today:z.object({poAwaiting:z.number(),maintenanceDue:z.number(),credentialWarnings:z.number(),hotLeads:z.number(),costAlerts:z.number()})
  }), async handler(ctx,args){const db=ctx.db<typeof schema>();const [jobs,suppliers,quotes,pos,equipment,talks,incidents,credentials,rates,times,receipts,expenses,subs,jobQuotes,leads,settings]=await Promise.all([db.select().from(schema.jobs),db.select().from(schema.suppliers),db.select().from(schema.supplierQuotes).orderBy(desc(schema.supplierQuotes.createdAt)),db.select().from(schema.purchaseOrders).orderBy(desc(schema.purchaseOrders.createdAt)),db.select().from(schema.equipment).orderBy(schema.equipment.name),db.select().from(schema.safetyTalks).orderBy(desc(schema.safetyTalks.talkDate)),db.select().from(schema.incidents).orderBy(desc(schema.incidents.incidentDate)),db.select().from(schema.credentials).orderBy(schema.credentials.expiresOn),db.select().from(schema.crewPayRates),db.select().from(schema.timeEntries),db.select().from(schema.receipts),db.select().from(schema.businessExpenses),db.select().from(schema.subcontractors),db.select().from(schema.quotes),db.select().from(schema.leads),db.select().from(schema.settings).where(eq(schema.settings.id,1)).limit(1)]);const jobLabel=(id:number|null)=>{const j=jobs.find(x=>x.id===id);return j?`${j.clientName} · ${j.jobType}`:null};const parseItems=(value:string)=>JSON.parse(value) as Array<{description:string;qty:number;unitPrice:string;receivedQty?:number}>;const day=(value:string)=>Math.ceil((new Date(`${value}T12:00:00`).getTime()-new Date(`${args.today}T12:00:00`).getTime())/86400000);const payroll=Array.from(new Set(times.map(t=>t.crewMember.trim()).filter(Boolean))).map(crewMember=>{const hours=times.filter(t=>t.crewMember.trim()===crewMember&&t.startedAt.toISOString().slice(0,10)>=args.periodStart&&t.startedAt.toISOString().slice(0,10)<=args.periodEnd).reduce((sum,t)=>sum+Math.max(0,((t.endedAt?.getTime()??Date.now())-t.startedAt.getTime())/3600000),0);const hourlyRate=rates.find(r=>r.crewMember.toLowerCase()===crewMember.toLowerCase())?.hourlyRate??"0.00";return{crewMember,hours,hourlyRate,grossPay:(hours*Number(hourlyRate)).toFixed(2)}});const threshold=settings[0]?.costAlertPercent??80;const costAlerts=jobs.flatMap(job=>{const latest=[...jobQuotes].filter(q=>q.jobId===job.id&&(!q.superseded||q.accepted)).sort((a,b)=>b.versionNumber-a.versionNumber)[0];const quoted=Number(latest?.total??job.amountDue??0);const labor=times.filter(t=>t.jobId===job.id).reduce((s,t)=>s+Math.max(0,((t.endedAt?.getTime()??Date.now())-t.startedAt.getTime())/3600000)*Number(settings[0]?.hourlyCostRate??0),0);const cost=receipts.filter(r=>r.jobId===job.id).reduce((s,r)=>s+Number(r.amount),0)+expenses.filter(e=>e.jobId===job.id).reduce((s,e)=>s+Number(e.amount),0)+subs.filter(s=>s.jobId===job.id).reduce((a,s)=>a+Number(s.agreedAmount),0)+labor;const percent=quoted>0?cost/quoted*100:0;return percent>=threshold?[{jobId:job.id,jobLabel:jobLabel(job.id)??`Job #${job.id}`,quoted,cost,percent,level:percent>=100?"urgent" as const:"warning" as const}]:[]});const lastIncident=incidents.map(i=>new Date(`${i.incidentDate}T12:00:00`).getTime()).sort((a,b)=>b-a)[0];const firstTalk=talks.map(t=>new Date(`${t.talkDate}T12:00:00`).getTime()).sort((a,b)=>a-b)[0];const streakStart=lastIncident??firstTalk;const safetyStreak=streakStart===undefined?0:Math.max(0,Math.floor((new Date(`${args.today}T12:00:00`).getTime()-streakStart)/86400000));const credentialData=credentials.map(c=>({id:c.id,ownerType:c.ownerType,subcontractorId:c.subcontractorId,ownerLabel:c.ownerType==="business"?"Business":subs.find(s=>s.id===c.subcontractorId)?.name??"Subcontractor",kind:c.kind,identifier:c.identifier,expiresOn:c.expiresOn,daysRemaining:day(c.expiresOn)}));return{jobs:jobs.map(j=>({id:j.id,label:jobLabel(j.id)??`Job #${j.id}`})),suppliers:suppliers.map(s=>({id:s.id,name:s.name})),supplierQuotes:quotes.map(q=>({id:q.id,supplierId:q.supplierId,supplierName:suppliers.find(s=>s.id===q.supplierId)?.name??"Supplier",jobId:q.jobId,title:q.title,lineItems:parseItems(q.lineItemsJson).map(i=>({description:i.description,qty:i.qty,unitPrice:i.unitPrice})),total:q.total,selected:q.selected})),purchaseOrders:pos.map(p=>({id:p.id,supplierId:p.supplierId,supplierQuoteId:p.supplierQuoteId,jobLabel:jobLabel(p.jobId),supplierName:suppliers.find(s=>s.id===p.supplierId)?.name??"Supplier",jobId:p.jobId,number:p.number,status:p.status,lineItems:parseItems(p.lineItemsJson).map(i=>({...i,receivedQty:i.receivedQty??0})),total:p.total,createdAt:p.createdAt.toISOString()})),equipment:await Promise.all(equipment.map(async e=>({id:e.id,name:e.name,category:e.category,purchaseDate:e.purchaseDate,cost:e.cost,serialNumber:e.serialNumber,assignedTo:e.assignedTo,photoUrl:e.photoBlobKey?await ctx.blobs.getUrl(e.photoBlobKey):null,maintenanceTask:e.maintenanceTask,maintenanceEveryDays:e.maintenanceEveryDays,nextMaintenanceDate:e.nextMaintenanceDate,checkedOutAt:e.checkedOutAt?.toISOString()??null,returnedAt:e.returnedAt?.toISOString()??null,maintenanceDue:Boolean(e.nextMaintenanceDate&&e.nextMaintenanceDate<=args.today)}))),safetyTalks:talks.map(t=>({id:t.id,jobId:t.jobId,jobLabel:jobLabel(t.jobId)??`Job #${t.jobId}`,topicKey:t.topicKey,talkDate:t.talkDate,checklist:JSON.parse(t.checklistJson) as string[],acknowledgements:JSON.parse(t.acknowledgementsJson) as string[]})),incidents:await Promise.all(incidents.map(async i=>({id:i.id,jobId:i.jobId,jobLabel:jobLabel(i.jobId)??`Job #${i.jobId}`,incidentDate:i.incidentDate,description:i.description,severity:i.severity,correctiveAction:i.correctiveAction,photoUrl:i.photoBlobKey?await ctx.blobs.getUrl(i.photoBlobKey):null}))),safetyStreak,credentials:credentialData,payroll,costAlerts,today:{poAwaiting:pos.filter(p=>p.status==="sent"||p.status==="partially_received").length,maintenanceDue:equipment.filter(e=>e.nextMaintenanceDate&&e.nextMaintenanceDate<=args.today).length,credentialWarnings:credentialData.filter(c=>c.daysRemaining<=60).length,hotLeads:leads.filter(l=>l.stage!=="won"&&l.stage!=="lost"&&l.score>=75).length,costAlerts:costAlerts.length}};} }),
  saveSupplierQuote: defineAction({request:z.object({supplierId:z.number().int().positive(),jobId:z.number().int().positive().nullable(),title:z.string().trim().min(1).max(160),lineItems:z.array(z.object({description:z.string().trim().min(1).max(300),qty:z.number().positive().max(100000),unitPrice:z.string().max(80)})).min(1).max(100)}),response:z.object({id:z.number()}),async handler(ctx,args){const items=args.lineItems.map(i=>({...i,unitPrice:normalizeMoney(i.unitPrice,"0.00")}));const total=items.reduce((s,i)=>s+i.qty*Number(i.unitPrice),0).toFixed(2);const rows=await ctx.db<typeof schema>().insert(schema.supplierQuotes).values({supplierId:args.supplierId,jobId:args.jobId,title:args.title,lineItemsJson:JSON.stringify(items),total,createdAt:new Date()}).returning({id:schema.supplierQuotes.id});const made=rows[0];if(!made)throw new Error("Could not save supplier quote.");ctx.invalidateQueries();return{id:made.id};}}),
  createPurchaseOrder: defineAction({request:z.object({supplierQuoteId:z.number().int().positive()}),response:z.object({id:z.number()}),async handler(ctx,args){const db=ctx.db<typeof schema>();const quote=(await db.select().from(schema.supplierQuotes).where(eq(schema.supplierQuotes.id,args.supplierQuoteId)).limit(1))[0];if(!quote)throw new Error("Supplier quote not found.");const competing=(await db.select().from(schema.supplierQuotes)).filter(candidate=>candidate.jobId===quote.jobId&&candidate.title.trim().toLowerCase()===quote.title.trim().toLowerCase());for(const candidate of competing)await db.update(schema.supplierQuotes).set({selected:false}).where(eq(schema.supplierQuotes.id,candidate.id));await db.update(schema.supplierQuotes).set({selected:true}).where(eq(schema.supplierQuotes.id,quote.id));const items=(JSON.parse(quote.lineItemsJson) as Array<{description:string;qty:number;unitPrice:string}>).map(i=>({...i,receivedQty:0}));const rows=await db.insert(schema.purchaseOrders).values({supplierId:quote.supplierId,jobId:quote.jobId,supplierQuoteId:quote.id,number:`PO-${Date.now().toString().slice(-8)}`,status:"draft",lineItemsJson:JSON.stringify(items),total:quote.total,createdAt:new Date(),updatedAt:new Date()}).returning({id:schema.purchaseOrders.id});const made=rows[0];if(!made)throw new Error("Could not create purchase order.");ctx.invalidateQueries();return{id:made.id};}}),
  updatePurchaseOrderStatus: defineAction({request:z.object({id:z.number().int().positive(),status:z.enum(["draft","sent","cancelled"])}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{await ctx.db<typeof schema>().update(schema.purchaseOrders).set({status:args.status,updatedAt:new Date()}).where(eq(schema.purchaseOrders.id,args.id));ctx.invalidateQueries();return{ok:true};}}),
  receivePurchaseOrder: defineAction({request:z.object({id:z.number().int().positive(),received:z.array(z.number().min(0).max(100000))}),response:z.object({status:z.enum(["partially_received","received"]),expenseAmount:z.string()}),async handler(ctx,args){const db=ctx.db<typeof schema>();const po=(await db.select().from(schema.purchaseOrders).where(eq(schema.purchaseOrders.id,args.id)).limit(1))[0];if(!po)throw new Error("Purchase order not found.");if(po.status==="cancelled")throw new Error("Cancelled purchase orders cannot be received.");const items=JSON.parse(po.lineItemsJson) as Array<{description:string;qty:number;unitPrice:string;receivedQty:number}>;let delta=0;const next=items.map((item,index)=>{const target=Math.min(item.qty,args.received[index]??item.receivedQty??0);delta+=Math.max(0,target-(item.receivedQty??0))*Number(item.unitPrice);return{...item,receivedQty:target}});const complete=next.every(i=>i.receivedQty>=i.qty);const status=complete?"received" as const:"partially_received" as const;await db.update(schema.purchaseOrders).set({status,lineItemsJson:JSON.stringify(next),updatedAt:new Date()}).where(eq(schema.purchaseOrders.id,po.id));if(delta>0&&po.jobId){const supplier=(await db.select().from(schema.suppliers).where(eq(schema.suppliers.id,po.supplierId)).limit(1))[0];await db.insert(schema.businessExpenses).values({expenseDate:new Date().toISOString().slice(0,10),vendor:supplier?.name??"Supplier",amount:delta.toFixed(2),category:"materials",jobId:po.jobId,supplierId:po.supplierId,note:`Received ${po.number}`,createdAt:new Date()});}ctx.invalidateQueries();return{status,expenseAmount:delta.toFixed(2)};}}),
  saveEquipment: defineAction({request:z.object({name:z.string().trim().min(1).max(160),category:z.string().trim().max(120),purchaseDate:z.string().max(10),cost:z.string().max(80),serialNumber:z.string().trim().max(160),assignedTo:z.string().trim().max(160),maintenanceTask:z.string().trim().max(300),maintenanceEveryDays:z.number().int().min(1).max(3650),nextMaintenanceDate:z.string().max(10),photoFilename:z.string().max(240).default(""),photoContentType:z.enum(["","image/jpeg","image/png","image/webp"]).default(""),photoDataBase64:z.string().max(20_000_000).default("")}),response:z.object({id:z.number()}),async handler(ctx,args){let photoBlobKey:null|string=null;if(args.photoDataBase64&&args.photoContentType){photoBlobKey=`equipment/${crypto.randomUUID()}`;await ctx.blobs.put(photoBlobKey,Buffer.from(args.photoDataBase64,"base64"),{contentType:args.photoContentType});}const {photoFilename:_f,photoContentType:_t,photoDataBase64:_d,...values}=args;const rows=await ctx.db<typeof schema>().insert(schema.equipment).values({...values,cost:normalizeMoney(args.cost,"0.00"),photoBlobKey,createdAt:new Date(),updatedAt:new Date()}).returning({id:schema.equipment.id});const made=rows[0];if(!made)throw new Error("Could not save equipment.");ctx.invalidateQueries();return{id:made.id};}}),
  setEquipmentCheckout: defineAction({request:z.object({id:z.number().int().positive(),assignedTo:z.string().trim().min(1).max(160),returned:z.boolean()}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{await ctx.db<typeof schema>().update(schema.equipment).set(args.returned?{assignedTo:"shop",returnedAt:new Date(),updatedAt:new Date()}:{assignedTo:args.assignedTo,checkedOutAt:new Date(),returnedAt:null,updatedAt:new Date()}).where(eq(schema.equipment.id,args.id));ctx.invalidateQueries();return{ok:true};}}),
  completeEquipmentMaintenance: defineAction({request:z.object({id:z.number().int().positive()}),response:z.object({nextMaintenanceDate:z.string()}),async handler(ctx,args){const db=ctx.db<typeof schema>();const item=(await db.select().from(schema.equipment).where(eq(schema.equipment.id,args.id)).limit(1))[0];if(!item)throw new Error("Equipment not found.");const next=new Date();next.setDate(next.getDate()+item.maintenanceEveryDays);const nextMaintenanceDate=next.toISOString().slice(0,10);await db.update(schema.equipment).set({nextMaintenanceDate,updatedAt:new Date()}).where(eq(schema.equipment.id,args.id));ctx.invalidateQueries();return{nextMaintenanceDate};}}),
  saveSafetyTalk: defineAction({request:z.object({jobId:z.number().int().positive(),topicKey:z.enum(["ladder","ppe","electrical","heat","silica","fall"]),talkDate:z.string().max(10),checklist:z.array(z.string().max(300)).max(20),acknowledgements:z.array(z.string().trim().min(1).max(160)).min(1).max(30)}),response:z.object({id:z.number()}),async handler(ctx,args){const db=ctx.db<typeof schema>();const {job}=await requireJobCompany(ctx,db,args.jobId);const rows=await db.insert(schema.safetyTalks).values({jobId:job.id,topicKey:args.topicKey,talkDate:args.talkDate,checklistJson:JSON.stringify(args.checklist),acknowledgementsJson:JSON.stringify(args.acknowledgements),createdAt:new Date()}).returning({id:schema.safetyTalks.id});const made=rows[0];if(!made)throw new Error("Could not save safety talk.");ctx.invalidateQueries();return{id:made.id};}}),
  saveIncident: defineAction({request:z.object({jobId:z.number().int().positive(),incidentDate:z.string().max(10),description:z.string().trim().min(1).max(3000),severity:z.enum(["near_miss","minor","serious"]),correctiveAction:z.string().trim().max(3000),photoContentType:z.enum(["","image/jpeg","image/png","image/webp"]).default(""),photoDataBase64:z.string().max(20_000_000).default("")}),response:z.object({id:z.number()}),async handler(ctx,args){const db=ctx.db<typeof schema>();const {job}=await requireJobCompany(ctx,db,args.jobId);let photoBlobKey:null|string=null;if(args.photoDataBase64&&args.photoContentType){photoBlobKey=`incidents/${crypto.randomUUID()}`;await ctx.blobs.put(photoBlobKey,Buffer.from(args.photoDataBase64,"base64"),{contentType:args.photoContentType});}const {photoContentType:_t,photoDataBase64:_d,jobId:_j,...values}=args;const rows=await db.insert(schema.incidents).values({...values,jobId:job.id,photoBlobKey,createdAt:new Date()}).returning({id:schema.incidents.id});const made=rows[0];if(!made)throw new Error("Could not save incident.");ctx.invalidateQueries();return{id:made.id};}}),
  saveCredential: defineAction({request:z.object({ownerType:z.enum(["business","subcontractor"]),subcontractorId:z.number().int().positive().nullable(),kind:z.string().trim().min(1).max(160),identifier:z.string().trim().max(160),expiresOn:z.string().max(10)}),response:z.object({id:z.number()}),async handler(ctx,args){const rows=await ctx.db<typeof schema>().insert(schema.credentials).values({...args,createdAt:new Date(),updatedAt:new Date()}).returning({id:schema.credentials.id});const made=rows[0];if(!made)throw new Error("Could not save credential.");ctx.invalidateQueries();return{id:made.id};}}),
  renewCredential: defineAction({request:z.object({id:z.number().int().positive(),expiresOn:z.string().max(10)}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{await ctx.db<typeof schema>().update(schema.credentials).set({expiresOn:args.expiresOn,renewedAt:new Date(),updatedAt:new Date()}).where(eq(schema.credentials.id,args.id));ctx.invalidateQueries();return{ok:true};}}),
  saveCrewPayRate: defineAction({request:z.object({crewMember:z.string().trim().min(1).max(160),hourlyRate:z.string().max(80)}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{const db=ctx.db<typeof schema>();const current=(await db.select().from(schema.crewPayRates).where(eq(schema.crewPayRates.crewMember,args.crewMember)).limit(1))[0];if(current)await db.update(schema.crewPayRates).set({hourlyRate:normalizeMoney(args.hourlyRate,"0.00"),updatedAt:new Date()}).where(eq(schema.crewPayRates.id,current.id));else await db.insert(schema.crewPayRates).values({crewMember:args.crewMember,hourlyRate:normalizeMoney(args.hourlyRate,"0.00"),updatedAt:new Date()});ctx.invalidateQueries();return{ok:true};}}),
  setJobPhotoRequirements: defineAction({request:z.object({jobId:z.number().int().positive(),requiredStages:z.array(stageSchema).max(3)}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{const ordered=(['before','during','after'] as const).filter(stage=>args.requiredStages.includes(stage));await ctx.db<typeof schema>().update(schema.jobs).set({requiredPhotoStages:ordered.join(','),updatedAt:new Date()}).where(eq(schema.jobs.id,args.jobId));ctx.invalidateQueries();return{ok:true};}}),
  completeJob: defineAction({request:z.object({jobId:z.number().int().positive(),overrideNote:z.string().trim().max(1000).default("")}),response:z.object({ok:z.literal(true),missingStages:z.array(stageSchema)}),async handler(ctx,args):Promise<{ok:true;missingStages:Array<"before"|"during"|"after">}>{const db=ctx.db<typeof schema>();const { job } = await requireJobCompany(ctx, db, args.jobId);const photos=await db.select().from(schema.photos).where(eq(schema.photos.jobId,job.id));const required=job.requiredPhotoStages.split(",").filter((s):s is "before"|"during"|"after"=>s==="before"||s==="during"||s==="after");const missingStages=required.filter(s=>!photos.some(p=>p.stage===s));if(missingStages.length&&!args.overrideNote)throw new Error("Add an override note for missing required photos.");await db.update(schema.jobs).set({completedAt:new Date(),completionOverrideNote:args.overrideNote,updatedAt:new Date()}).where(eq(schema.jobs.id,job.id));if(missingStages.length)await db.insert(schema.completionOverrides).values({jobId:job.id,missingStages:missingStages.join(","),note:args.overrideNote,createdAt:new Date()});await logJobSystemMessage(db,job.id,"Job marked complete","Trabajo marcado como completado");ctx.invalidateQueries();return{ok:true,missingStages};}}),
  deleteFieldTestRecord: defineAction({request:z.object({kind:z.enum(["supplier_quote","purchase_order","equipment","safety_talk","incident","credential","lead","crew_pay_rate","supplier"]),id:z.number().int().positive()}),response:z.object({ok:z.literal(true)}),async handler(ctx,args):Promise<{ok:true}>{const db=ctx.db<typeof schema>();if(args.kind==="supplier_quote")await db.delete(schema.supplierQuotes).where(eq(schema.supplierQuotes.id,args.id));else if(args.kind==="purchase_order"){const row=(await db.select().from(schema.purchaseOrders).where(eq(schema.purchaseOrders.id,args.id)).limit(1))[0];if(row)await db.delete(schema.businessExpenses).where(eq(schema.businessExpenses.note,`Received ${row.number}`));await db.delete(schema.purchaseOrders).where(eq(schema.purchaseOrders.id,args.id));}else if(args.kind==="equipment")await db.delete(schema.equipment).where(eq(schema.equipment.id,args.id));else if(args.kind==="safety_talk")await db.delete(schema.safetyTalks).where(eq(schema.safetyTalks.id,args.id));else if(args.kind==="incident")await db.delete(schema.incidents).where(eq(schema.incidents.id,args.id));else if(args.kind==="lead")await db.delete(schema.leads).where(eq(schema.leads.id,args.id));else if(args.kind==="crew_pay_rate")await db.delete(schema.crewPayRates).where(eq(schema.crewPayRates.id,args.id));else if(args.kind==="supplier")await db.delete(schema.suppliers).where(eq(schema.suppliers.id,args.id));else await db.delete(schema.credentials).where(eq(schema.credentials.id,args.id));ctx.invalidateQueries();return{ok:true};}}),

  renderPdfPreview: defineAction({
    request: z.object({ dataBase64: z.string().min(1).max(30_000_000) }),
    response: z.object({ pagesBase64: z.array(z.string()).max(20) }),
    privileged: [privileged.renderPdfPages],
    async handler(ctx, args) {
      return ctx.executePrivileged(privileged.renderPdfPages, args);
    },
  }),

  exportBackup: defineAction({
    request: z.object({}),
    response: z.object({ filename: z.string(), dataBase64: z.string(), tableCount: z.number(), recordCount: z.number(), attachments: z.array(z.object({ key: z.string(), url: z.string(), contentType: z.string() })), createdAt: z.string() }),
    async handler(ctx) {
      const backup = await createBackup(ctx);
      const attachments: Array<{ key: string; url: string; contentType: string }> = [];
      const seen = new Set<string>();
      for (const rows of Object.values(backup.tables)) for (const row of rows) for (const [column, value] of Object.entries(row)) {
        if (!column.endsWith("_blob_key") || typeof value !== "string" || !value || seen.has(value)) continue;
        seen.add(value);
        const metadata = await ctx.blobs.head(value);
        if (metadata) attachments.push({ key: value, url: await ctx.blobs.getUrl(value), contentType: metadata.contentType || "application/octet-stream" });
      }
      const compressed = gzipSync(strToU8(JSON.stringify(backup)), { level: 6 });
      const date = backup.createdAt.slice(0, 10);
      return { filename: `crewkat-backup-${date}.crewkat`, dataBase64: Buffer.from(compressed).toString("base64"), tableCount: BACKUP_TABLES.length, recordCount: Object.values(backup.tables).reduce((sum, rows) => sum + rows.length, 0), attachments, createdAt: backup.createdAt };
    },
  }),
  restoreBackup: defineAction({
    request: z.object({ dataBase64: z.string().min(1).max(200_000_000) }),
    response: z.object({ ok: z.literal(true), recordCount: z.number(), attachmentCount: z.number(), restoredAt: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; recordCount: number; attachmentCount: number; restoredAt: string }> {
      let parsed: unknown;
      try {
        const compressed = Buffer.from(args.dataBase64, "base64");
        if (compressed.byteLength > 150_000_000) throw new Error("Backup is too large.");
        const text = strFromU8(gunzipSync(compressed));
        if (text.length > 300_000_000) throw new Error("Backup is too large.");
        parsed = JSON.parse(text);
      } catch {
        throw new Error("This is not a valid Crewkat backup file.");
      }
      if (!validBackup(parsed)) throw new Error("This is not a compatible Crewkat backup file.");
      await restoreBackup(ctx, parsed);
      return { ok: true, recordCount: Object.values(parsed.tables).reduce((sum, rows) => sum + rows.length, 0), attachmentCount: Object.keys(parsed.blobs).length, restoredAt: new Date().toISOString() };
    },
  }),
  verifyBackupRoundTrip: defineAction({
    request: z.object({}),
    response: z.object({ ok: z.literal(true), restored: z.literal(true), testRecordRemoved: z.literal(true) }),
    async handler(ctx): Promise<{ ok: true; restored: true; testRecordRemoved: true }> {
      const db = ctx.db<typeof schema>();
      const marker = `Crewkat backup test ${crypto.randomUUID()}`;
      const blobKey = `backup-test/${crypto.randomUUID()}.txt`;
      const testBytes = Buffer.from("Crewkat backup attachment test", "utf8");
      const inserted = await db.insert(schema.clients).values({ name: marker, notes: "Automatic backup test", createdAt: new Date(), updatedAt: new Date() }).returning({ id: schema.clients.id });
      const id = inserted[0]?.id;
      if (!id) throw new Error("Could not create the temporary backup test record.");
      try {
        const backup = await createBackup(ctx);
        backup.blobs[blobKey] = { contentType: "text/plain", dataBase64: testBytes.toString("base64") };
        await db.delete(schema.clients).where(eq(schema.clients.id, id));
        await restoreBackup(ctx, backup);
        const restored = (await db.select({ id: schema.clients.id }).from(schema.clients).where(eq(schema.clients.id, id)).limit(1))[0];
        const restoredBlob = await ctx.blobs.head(blobKey);
        if (!restored || restoredBlob?.sizeBytes !== testBytes.byteLength) throw new Error("Backup restore did not recover the test data and attachment.");
        await db.delete(schema.clients).where(eq(schema.clients.id, id));
        await ctx.blobs.delete(blobKey);
        ctx.invalidateQueries();
        return { ok: true, restored: true, testRecordRemoved: true };
      } catch (error) {
        await db.delete(schema.clients).where(eq(schema.clients.id, id));
        await ctx.blobs.delete(blobKey).catch(() => {});
        throw error;
      }
    },
  }),
  runAutomatedBackup: defineAction({
    request: z.object({ note: z.string().trim().max(500).default("") }),
    response: z.object({
      ok: z.boolean(),
      runId: z.number().nullable(),
      kind: z.string(),
      filePath: z.string().nullable(),
      totalBytes: z.number().nullable(),
      offsiteSent: z.boolean(),
      integrityOk: z.boolean(),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      if (backupInProgress) throw new Error("A backup is already running. Try again in a few minutes.");
      backupInProgress = true;
      try {
        const result = await performBackup(ctx, "manual", args.note);
        if (!result.ok) throw new Error(result.error || "Backup failed.");
        ctx.invalidateQueries();
        return {
          ok: true, runId: result.runId, kind: result.kind, filePath: result.filePath,
          totalBytes: result.totalBytes, offsiteSent: result.offsiteSent, integrityOk: result.integrityOk, error: null,
        };
      } finally {
        backupInProgress = false;
      }
    },
  }),
  getBackupStatus: defineAction({
    request: z.object({}),
    response: z.object({
      configured: z.boolean(),
      backupHourUtc: z.number(),
      runs: z.array(z.object({
        id: z.number(),
        kind: z.string(),
        status: z.string(),
        startedAt: z.string(),
        finishedAt: z.string().nullable(),
        totalBytes: z.number().nullable(),
        offsiteSent: z.boolean(),
        integrityOk: z.boolean().nullable(),
        error: z.string().nullable(),
        notes: z.string().nullable(),
      })),
    }),
    async handler(ctx) {
      const cfg = backupConfig();
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.backupRuns).orderBy(desc(schema.backupRuns.startedAt)).limit(10);
      return {
        configured: Boolean(cfg.alertEmail),
        backupHourUtc: cfg.hour,
        runs: rows.map((row) => ({
          id: row.id,
          kind: row.kind,
          status: row.status,
          startedAt: row.startedAt.toISOString(),
          finishedAt: row.finishedAt?.toISOString() ?? null,
          totalBytes: row.totalBytes,
          offsiteSent: row.offsiteSent,
          integrityOk: row.integrityOk,
          error: row.error,
          notes: row.notes,
        })),
      };
    },
  }),

  // Lightweight gate for the marketplace UI: whether the marketplace is
  // enabled, the current free-plan active-listing limit, and this company's
  // active listing count. Always available (even when disabled) so the client
  // can show the right notice instead of an error.
  marketplaceGate: defineAction({
    request: z.object({}),
    response: z.object({ enabled: z.boolean(), freeListingLimit: z.number(), bonusListings: z.number(), effectiveListingLimit: z.number(), myActiveListingCount: z.number() }),
    async handler(ctx) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db();
      const enabled = await isFeatureEnabled(db, "marketplace_enabled");
      const { base, bonus, effective } = await getEffectiveListingLimit(db);
      const mine = await db.select({ id: schema.marketplaceListings.id }).from(schema.marketplaceListings).where(and(eq(schema.marketplaceListings.companyId, identity.workspaceCompanyId), eq(schema.marketplaceListings.intent, "offer"), eq(schema.marketplaceListings.moderationStatus, "active")));
      return { enabled, freeListingLimit: base, bonusListings: bonus, effectiveListingLimit: effective, myActiveListingCount: mine.length };
    },
  }),

  listMarketplaceListings: defineAction({
    request: z.object({ search: z.string().trim().max(120).default(""), category: marketplaceCategorySchema.nullable().default(null), serviceArea: z.string().trim().max(120).default("") }),
    response: z.object({ listings: z.array(marketplaceListingSchema) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await requireMarketplaceEnabled(db);
      const rows = await db.select().from(schema.marketplaceListings).orderBy(desc(schema.marketplaceListings.promoted), desc(schema.marketplaceListings.createdAt));
      const now = Date.now();
      // Featured (paid bump, unexpired) floats above everything else.
      rows.sort((a, b) => Number(Boolean(b.featuredUntil && b.featuredUntil.getTime() > now)) - Number(Boolean(a.featuredUntil && a.featuredUntil.getTime() > now)));
      const photoRows = await db.select().from(schema.marketplaceListingPhotos).orderBy(schema.marketplaceListingPhotos.sortOrder);
      const search = args.search.toLowerCase();
      const area = args.serviceArea.toLowerCase();
      const categoryTerms: Record<z.infer<typeof marketplaceCategorySchema>, string> = { kitchens: "kitchen cabinet carpenter", bathrooms: "bathroom shower", plumbing: "plumbing plumber", electrical: "electrical electrician", hvac: "hvac air conditioning", roofing: "roof roofers roofing", tile_flooring: "tile flooring floor installer", painting: "painting painter", concrete: "concrete masonry", landscaping: "landscaping lawn", handyman: "handyman repair", equipment: "equipment trailer rental", materials: "materials supplies", other: "other" };
      const filtered = rows.filter((row) => row.moderationStatus === "active" && (!args.category || row.category === args.category) && (!search || [row.title, row.description, row.companyName, row.serviceArea, categoryTerms[row.category]].some((value) => value.toLowerCase().includes(search))) && (!area || row.serviceArea.toLowerCase().includes(area)));
      // Build 0.6 item 22: batch-load unlocked listing IDs so the contact
      // phone stays gated without an N+1 query.
      const myCompanyId = workspaceIdentity(ctx).workspaceCompanyId;
      const unlockedRows = await db.select({ listingId: schema.marketplaceUnlocks.listingId }).from(schema.marketplaceUnlocks).where(eq(schema.marketplaceUnlocks.companyId, myCompanyId));
      const unlockedIds = new Set(unlockedRows.map((r) => r.listingId));
      const verifiedIds = await verifiedCompanyIdSet(db);
      return { listings: await Promise.all(filtered.map((row) => marketplaceListingShape(ctx, row, photoRows, unlockedIds, verifiedIds))) };
    },
  }),
  getMarketplaceListing: defineAction({
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ listing: marketplaceListingSchema.nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await requireMarketplaceEnabled(db);
      const row = (await db.select().from(schema.marketplaceListings).where(eq(schema.marketplaceListings.id, args.id)).limit(1))[0];
      if (!row) return { listing: null };
      // Non-active listings are only visible to their owner (so the owner can
      // see the "under review" state); everyone else gets a not-found.
      if (row.moderationStatus !== "active" && row.companyId !== workspaceIdentity(ctx).workspaceCompanyId) return { listing: null };
      const photoRows = await db.select().from(schema.marketplaceListingPhotos).where(eq(schema.marketplaceListingPhotos.listingId, row.id)).orderBy(schema.marketplaceListingPhotos.sortOrder);
      const myCompanyId = workspaceIdentity(ctx).workspaceCompanyId;
      const unlockedRows = await db.select({ listingId: schema.marketplaceUnlocks.listingId }).from(schema.marketplaceUnlocks).where(and(eq(schema.marketplaceUnlocks.companyId, myCompanyId), eq(schema.marketplaceUnlocks.listingId, row.id))).limit(1);
      const verifiedIds = await verifiedCompanyIdSet(db);
      return { listing: await marketplaceListingShape(ctx, row, photoRows, new Set(unlockedRows.map((r) => r.listingId)), verifiedIds) };
    },
  }),
  // Pro Profile (Danny 2026-10-14): a marketplace pro's public page — all of
  // the pro's info (their company profile from Settings: logo, cover, about,
  // service area, socials) over ALL of their active listings. Reached from
  // the Featured Pro champion card (by company) and from a listing's
  // "Listed by" area (by listing). No ratings/reviews — parked by Danny.
  getMarketplaceProProfile: defineAction({
    request: z.object({ companyId: z.number().int().positive().nullable().default(null), listingId: z.number().int().positive().nullable().default(null) }),
    response: z.object({ profile: z.object({
      companyId: z.number(),
      companyName: z.string(),
      verified: z.boolean(),
      logoUrl: z.string().nullable(),
      coverUrl: z.string().nullable(),
      description: z.string(),
      serviceArea: z.string(),
      website: z.string(),
      facebookUrl: z.string(),
      instagramUrl: z.string(),
      youtubeUrl: z.string(),
      reviewUrl: z.string(),
      offersFreeEstimates: z.boolean(),
      categories: z.array(marketplaceCategorySchema),
      listings: z.array(marketplaceListingSchema),
      newestListingId: z.number().nullable(),
    }).nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await requireMarketplaceEnabled(db);
      let companyId = args.companyId;
      if (companyId == null && args.listingId != null) {
        const listing = (await db.select({ companyId: schema.marketplaceListings.companyId, moderationStatus: schema.marketplaceListings.moderationStatus }).from(schema.marketplaceListings).where(eq(schema.marketplaceListings.id, args.listingId)).limit(1))[0];
        // Same visibility rule as getMarketplaceListing: a non-active
        // listing only resolves for its owner.
        if (!listing || (listing.moderationStatus !== "active" && listing.companyId !== workspaceIdentity(ctx).workspaceCompanyId)) return { profile: null };
        companyId = listing.companyId;
      }
      if (companyId == null) return { profile: null };
      const profileSettings = (await db.select().from(schema.settings).where(eq(schema.settings.companyId, companyId)).limit(1))[0];
      const rows = (await db.select().from(schema.marketplaceListings).where(eq(schema.marketplaceListings.companyId, companyId)).orderBy(desc(schema.marketplaceListings.promoted), desc(schema.marketplaceListings.createdAt))).filter((row) => row.moderationStatus === "active");
      if (!profileSettings && rows.length === 0) return { profile: null };
      const companyName = (profileSettings?.companyName ?? "").trim() || rows[0]?.companyName || "";
      const photoRows = await db.select().from(schema.marketplaceListingPhotos).orderBy(schema.marketplaceListingPhotos.sortOrder);
      const myCompanyId = workspaceIdentity(ctx).workspaceCompanyId;
      const unlockedRows = await db.select({ listingId: schema.marketplaceUnlocks.listingId }).from(schema.marketplaceUnlocks).where(eq(schema.marketplaceUnlocks.companyId, myCompanyId));
      const unlockedIds = new Set(unlockedRows.map((r) => r.listingId));
      const verifiedIds = await verifiedCompanyIdSet(db);
      const listings = await Promise.all(rows.map((row) => marketplaceListingShape(ctx, row, photoRows, unlockedIds, verifiedIds)));
      const categories: Array<z.infer<typeof marketplaceCategorySchema>> = [];
      for (const row of rows) if (!categories.includes(row.category)) categories.push(row.category);
      const newest = rows.reduce<typeof rows[number] | null>((acc, row) => (!acc || row.createdAt.getTime() > acc.createdAt.getTime() ? row : acc), null);
      return { profile: {
        companyId,
        companyName,
        verified: verifiedIds.has(companyId),
        logoUrl: profileSettings?.logoBlobKey ? await ctx.blobs.getUrl(profileSettings.logoBlobKey) : null,
        coverUrl: profileSettings?.coverBlobKey ? await ctx.blobs.getUrl(profileSettings.coverBlobKey) : null,
        description: profileSettings?.profileDescription ?? "",
        serviceArea: profileSettings?.serviceArea ?? "",
        website: profileSettings?.website ?? "",
        facebookUrl: profileSettings?.facebookUrl ?? "",
        instagramUrl: profileSettings?.instagramUrl ?? "",
        youtubeUrl: profileSettings?.youtubeUrl ?? "",
        reviewUrl: profileSettings?.reviewUrl ?? "",
        offersFreeEstimates: profileSettings?.offersFreeEstimates ?? false,
        categories,
        listings,
        newestListingId: newest?.id ?? null,
      } };
    },
  }),
  createMarketplaceListing: defineAction({
    request: z.object({
      title: z.string().trim().min(1).max(180), category: marketplaceCategorySchema,
      intent: z.enum(["need", "offer"]), neededBy: z.string().trim().max(80).default(""), employmentType: z.enum(["full_time", "part_time", "temporary"]), payUnit: z.enum(["hourly", "salary"]),
      priceKind: z.enum(["amount", "free", "contact"]), price: z.string().trim().max(80), originalPrice: z.string().trim().max(80),
      description: z.string().trim().max(5000), serviceArea: z.string().trim().min(1).max(160),
      zipCode: marketplaceZipCodeSchema,
      companyName: z.string().trim().max(180), companyPhone: z.string().trim().max(80),
      bookable: z.boolean().default(false), dailyRate: z.string().trim().max(80).default(""),
      photos: z.array(z.object({ filename: z.string().min(1).max(240), contentType: z.enum(["image/jpeg", "image/png", "image/webp"]), dataBase64: z.string().min(1).max(30_000_000) })).max(8),
    }),
    response: z.object({ id: z.number(), moderation: listingModerationResultSchema }),
    async handler(ctx, args) {
      if (args.priceKind === "amount" && !args.price.trim()) throw new Error("Enter a price or choose Contact for price.");
      if (args.bookable && !args.dailyRate.trim()) throw new Error("Enter a daily rate for this bookable listing.");
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>(); const now = new Date();
      // Build 0.7: the phone-verification gate is removed — listing creation
      // no longer requires phone verification.
      await requireMarketplaceEnabled(db);
      // Admin panel Phase 1: new accounts are rate-limited on listings/day.
      const creator = (await db.select({ createdAt: schema.authUsers.createdAt }).from(schema.authUsers).where(eq(schema.authUsers.id, identity.workspaceUserId)).limit(1))[0];
      if (creator) await checkNewUserListingCap(db, creator.createdAt, identity.workspaceCompanyId);
      if (args.intent === "need") {
        // Wanted posts are quota-exempt (unified marketplace decision) — a
        // light anti-spam cap of 10 per company per day applies instead.
        const dayAgo = new Date(now.getTime() - 24 * 60 * 60_000);
        const recentNeeds = await db.select({ id: schema.marketplaceListings.id }).from(schema.marketplaceListings).where(and(eq(schema.marketplaceListings.companyId, identity.workspaceCompanyId), eq(schema.marketplaceListings.intent, "need"), gte(schema.marketplaceListings.createdAt, dayAgo)));
        if (recentNeeds.length >= 10) throw new Error("You've reached the daily limit for Wanted posts. Try again tomorrow.");
      } else if (identity.workspaceTier === "free") {
        const { effective, bonus } = await getEffectiveListingLimit(db);
        const mine = await db.select({ id: schema.marketplaceListings.id }).from(schema.marketplaceListings).where(and(eq(schema.marketplaceListings.companyId, identity.workspaceCompanyId), eq(schema.marketplaceListings.intent, "offer"), eq(schema.marketplaceListings.moderationStatus, "active")));
        if (mine.length >= effective) throw new Error(`Your free plan includes ${effective} active Marketplace listing${effective === 1 ? "" : "s"}${bonus > 0 ? ` (${bonus} bonus from referrals)` : ""}. Upgrade to Premium for unlimited listings.`);
      }
      const scan = await scanListingForModeration(db, { title: args.title, description: args.description, companyName: args.companyName, serviceArea: args.serviceArea });
      const moderationStatus: ModerationStatus = scan.held ? "pending_review" : scan.clean ? "active" : "auto_rejected";
      const moderationReason = scan.clean && !scan.held ? "" : scan.reasons.join("; ");
      const made = (await db.insert(schema.marketplaceListings).values({ title: args.title, category: args.category, intent: args.intent, neededBy: args.neededBy, employmentType: args.employmentType, payUnit: args.payUnit, priceKind: args.priceKind, price: args.priceKind === "amount" ? normalizeMoney(args.price) : "", originalPrice: args.priceKind === "amount" ? normalizeMoney(args.originalPrice) : "", description: args.description, serviceArea: args.serviceArea, zipCode: normalizeZipCode(args.zipCode), companyName: args.companyName, companyPhone: args.companyPhone, bookable: args.bookable, dailyRate: args.bookable ? normalizeMoney(args.dailyRate) : "", moderationStatus, moderationReason, createdAt: now, updatedAt: now }).returning({ id: schema.marketplaceListings.id }))[0];
      if (!made) throw new Error("The listing could not be saved.");
      if (scan.flagBump > 0) {
        await db.update(schema.marketplaceListings).set({ flagCount: scan.flagBump, updatedAt: now }).where(eq(schema.marketplaceListings.id, made.id));
        const threshold = await getFlagThreshold(db);
        if (scan.flagBump >= threshold && moderationStatus === "active") {
          await db.update(schema.marketplaceListings).set({ moderationStatus: "pending_review", updatedAt: now }).where(eq(schema.marketplaceListings.id, made.id));
        }
      }
      const storedKeys: string[] = [];
      try {
        for (const [index, photo] of args.photos.entries()) {
          const key = `marketplace/${made.id}/${crypto.randomUUID()}-${photo.filename.replace(/[^a-zA-Z0-9._-]/g, "-")}`;
          await ctx.blobs.put(key, Buffer.from(photo.dataBase64, "base64"), { contentType: photo.contentType });
          storedKeys.push(key);
          await db.insert(schema.marketplaceListingPhotos).values({ listingId: made.id, blobKey: key, filename: photo.filename, contentType: photo.contentType, sortOrder: index, createdAt: now });
        }
      } catch (error) {
        await db.delete(schema.marketplaceListings).where(eq(schema.marketplaceListings.id, made.id));
        await Promise.all(storedKeys.map((key) => ctx.blobs.delete(key).catch(() => {})));
        throw error;
      }
      ctx.invalidateQueries();
      // Chunk D: only approved/visible listings trigger saved-search alerts.
      if (moderationStatus === "active") {
        await notifyAlertMatches(ctx, { id: made.id, title: args.title, description: args.description, category: args.category, serviceArea: args.serviceArea, authorUserId: identity.workspaceUserId });
      }
      return { id: made.id, moderation: { flagged: !scan.clean, status: moderationStatus, reasons: scan.reasons } };
    },
    privileged: [privileged.sendSecurityAlert],
  }),
  updateMarketplaceListing: defineAction({
    request: z.object({
      id: z.number().int().positive(),
      title: z.string().trim().min(1).max(180), category: marketplaceCategorySchema,
      intent: z.enum(["need", "offer"]), neededBy: z.string().trim().max(80).default(""), employmentType: z.enum(["full_time", "part_time", "temporary"]), payUnit: z.enum(["hourly", "salary"]),
      priceKind: z.enum(["amount", "free", "contact"]), price: z.string().trim().max(80), originalPrice: z.string().trim().max(80),
      description: z.string().trim().max(5000), serviceArea: z.string().trim().min(1).max(160),
      zipCode: marketplaceZipCodeSchema,
      companyName: z.string().trim().max(180), companyPhone: z.string().trim().max(80),
      bookable: z.boolean().default(false), dailyRate: z.string().trim().max(80).default(""),
      replacePhotos: z.boolean().default(false),
      photos: z.array(z.object({ filename: z.string().min(1).max(240), contentType: z.enum(["image/jpeg", "image/png", "image/webp"]), dataBase64: z.string().min(1).max(30_000_000) })).max(8),
    }),
    response: z.object({ id: z.number(), moderation: listingModerationResultSchema }),
    async handler(ctx, args) {
      if (args.priceKind === "amount" && !args.price.trim()) throw new Error("Enter a price or choose Contact for price.");
      if (args.bookable && !args.dailyRate.trim()) throw new Error("Enter a daily rate for this bookable listing.");
      const db = ctx.db<typeof schema>();
      await requireMarketplaceEnabled(db);
      const existing = (await db.select().from(schema.marketplaceListings).where(and(eq(schema.marketplaceListings.id, args.id), eq(schema.marketplaceListings.companyId, workspaceIdentity(ctx).workspaceCompanyId))).limit(1))[0];
      if (!existing) throw new Error("You can only edit your own listings.");
      // Re-scan on every edit. Flagged edits go to auto_rejected; clean edits
      // never self-promote a listing out of review — only an admin can do that.
      const scan = await scanListingForModeration(db, { title: args.title, description: args.description, companyName: args.companyName, serviceArea: args.serviceArea });
      const moderationStatus: ModerationStatus = scan.held ? "pending_review" : scan.clean ? (existing.moderationStatus as ModerationStatus) : "auto_rejected";
      const moderationReason = scan.clean && !scan.held ? existing.moderationReason : scan.reasons.join("; ");
      const oldPhotos = args.replacePhotos ? await db.select().from(schema.marketplaceListingPhotos).where(eq(schema.marketplaceListingPhotos.listingId, args.id)) : [];
      const now = new Date();
      const newPhotos: Array<{ blobKey: string; filename: string; contentType: "image/jpeg" | "image/png" | "image/webp"; sortOrder: number }> = [];
      try {
        if (args.replacePhotos) {
          for (const [index, photo] of args.photos.entries()) {
            const key = `marketplace/${args.id}/${crypto.randomUUID()}-${photo.filename.replace(/[^a-zA-Z0-9._-]/g, "-")}`;
            await ctx.blobs.put(key, Buffer.from(photo.dataBase64, "base64"), { contentType: photo.contentType });
            newPhotos.push({ blobKey: key, filename: photo.filename, contentType: photo.contentType, sortOrder: index });
          }
        }
        await db.update(schema.marketplaceListings).set({ title: args.title, category: args.category, intent: args.intent, neededBy: args.neededBy, employmentType: args.employmentType, payUnit: args.payUnit, priceKind: args.priceKind, price: args.priceKind === "amount" ? normalizeMoney(args.price) : "", originalPrice: args.priceKind === "amount" ? normalizeMoney(args.originalPrice) : "", description: args.description, serviceArea: args.serviceArea, zipCode: normalizeZipCode(args.zipCode), companyName: args.companyName, companyPhone: args.companyPhone, bookable: args.bookable, dailyRate: args.bookable ? normalizeMoney(args.dailyRate) : "", moderationStatus, moderationReason, updatedAt: now }).where(eq(schema.marketplaceListings.id, args.id));
        if (scan.flagBump > 0) {
          await db.update(schema.marketplaceListings).set({ flagCount: sql`flag_count + ${scan.flagBump}`, updatedAt: now }).where(eq(schema.marketplaceListings.id, args.id));
        }
        if (args.replacePhotos) {
          await db.delete(schema.marketplaceListingPhotos).where(eq(schema.marketplaceListingPhotos.listingId, args.id));
          for (const photo of newPhotos) await db.insert(schema.marketplaceListingPhotos).values({ listingId: args.id, ...photo, createdAt: now });
          await Promise.all(oldPhotos.map((photo) => ctx.blobs.delete(photo.blobKey).catch(() => {})));
        }
      } catch (error) {
        await Promise.all(newPhotos.map((photo) => ctx.blobs.delete(photo.blobKey).catch(() => {})));
        throw error;
      }
      ctx.invalidateQueries();
      return { id: args.id, moderation: { flagged: !scan.clean, status: moderationStatus, reasons: scan.reasons } };
    },
  }),
  deleteMarketplaceListing: defineAction({
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await requireMarketplaceEnabled(db);
      const listing = (await db.select({ id: schema.marketplaceListings.id }).from(schema.marketplaceListings).where(and(eq(schema.marketplaceListings.id, args.id), eq(schema.marketplaceListings.companyId, workspaceIdentity(ctx).workspaceCompanyId))).limit(1))[0];
      if (!listing) throw new Error("You can only delete your own listings.");
      const photos = await db.select({ blobKey: schema.marketplaceListingPhotos.blobKey }).from(schema.marketplaceListingPhotos).where(eq(schema.marketplaceListingPhotos.listingId, args.id));
      const messages = await db.select({ blobKey: schema.marketplaceMessages.imageBlobKey }).from(schema.marketplaceMessages).where(eq(schema.marketplaceMessages.listingId, args.id));
      await db.delete(schema.marketplaceListings).where(eq(schema.marketplaceListings.id, args.id));
      await Promise.all([...photos.map((item) => item.blobKey), ...messages.map((item) => item.blobKey).filter((key): key is string => Boolean(key))].map((key) => ctx.blobs.delete(key).catch(() => {})));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
  marketplaceListingFlag: defineAction({
    request: z.object({
      listingId: z.number().int().positive(),
      reason: z.enum(["spam", "explicit", "illegal", "scam", "misleading", "other"]),
      details: z.string().trim().max(1000).default(""),
    }),
    response: z.object({ ok: z.literal(true), status: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; status: string }> {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>(); const now = new Date();
      await requireMarketplaceEnabled(db);
      const listing = (await db.select().from(schema.marketplaceListings).where(eq(schema.marketplaceListings.id, args.listingId)).limit(1))[0];
      if (!listing) throw new Error("This listing could not be found.");
      if (listing.moderationStatus === "removed") throw new Error("This listing is no longer available.");
      if (listing.companyId === identity.workspaceCompanyId) throw new Error("You can't report your own listing.");
      const existing = (await db.select({ id: schema.marketplaceFlags.id }).from(schema.marketplaceFlags).where(and(eq(schema.marketplaceFlags.listingId, args.listingId), eq(schema.marketplaceFlags.reporterUserId, identity.workspaceUserId))).limit(1))[0];
      if (existing) throw new Error("You've already reported this listing. Our team will review it.");
      const dayAgo = new Date(now.getTime() - 24 * 60 * 60_000);
      const recentFlags = await db.select({ id: schema.marketplaceFlags.id }).from(schema.marketplaceFlags).where(and(eq(schema.marketplaceFlags.reporterUserId, identity.workspaceUserId), gte(schema.marketplaceFlags.createdAt, dayAgo)));
      if (recentFlags.length >= 10) throw new Error("You've reached the daily report limit. Try again tomorrow.");
      await db.insert(schema.marketplaceFlags).values({ listingId: args.listingId, reporterCompanyId: identity.workspaceCompanyId, reporterUserId: identity.workspaceUserId, reason: args.reason, details: args.details, status: "open", createdAt: now });
      await db.update(schema.marketplaceListings).set({ flagCount: sql`flag_count + 1`, updatedAt: now }).where(eq(schema.marketplaceListings.id, args.listingId));
      const updated = (await db.select({ flagCount: schema.marketplaceListings.flagCount, moderationStatus: schema.marketplaceListings.moderationStatus }).from(schema.marketplaceListings).where(eq(schema.marketplaceListings.id, args.listingId)).limit(1))[0];
      let status = updated?.moderationStatus ?? "active";
      const threshold = await getFlagThreshold(db);
      if (status === "active" && (updated?.flagCount ?? 0) >= threshold) {
        await db.update(schema.marketplaceListings).set({ moderationStatus: "pending_review", updatedAt: now }).where(eq(schema.marketplaceListings.id, args.listingId));
        status = "pending_review";
      }
      ctx.invalidateQueries();
      return { ok: true, status };
    },
  }),
  // Build 4: marketplace paid bump — one-time Stripe payment for 7-day featured placement.
  startListingBumpCheckout: defineAction({
    request: z.object({ listingId: z.number().int().positive() }),
    response: z.object({ configured: z.boolean(), checkoutUrl: z.string().nullable(), missing: z.array(z.string()) }),
    privileged: [privileged.createListingBumpCheckout],
    async handler(ctx, args) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const listing = (await db.select().from(schema.marketplaceListings).where(and(eq(schema.marketplaceListings.id, args.listingId), eq(schema.marketplaceListings.companyId, identity.workspaceCompanyId))).limit(1))[0];
      if (!listing) throw new Error("Listing not found.");
      if (listing.moderationStatus !== "active") throw new Error("Only active listings can be featured.");
      const user = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.id, identity.workspaceUserId)).limit(1))[0];
      if (!user) throw new Error("Sign in to continue.");
      return await ctx.executePrivileged(privileged.createListingBumpCheckout, { userId: user.id, companyId: user.companyId, email: user.email, listingId: listing.id });
    },
  }),
  getListingBumpStatus: defineAction({
    request: z.object({ listingId: z.number().int().positive() }),
    response: z.object({ featured: z.boolean(), featuredUntil: z.string().nullable(), configured: z.boolean(), price: z.string().nullable() }),
    privileged: [privileged.getListingBumpPrice],
    async handler(ctx, args) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const listing = (await db.select({ featuredUntil: schema.marketplaceListings.featuredUntil, companyId: schema.marketplaceListings.companyId }).from(schema.marketplaceListings).where(eq(schema.marketplaceListings.id, args.listingId)).limit(1))[0];
      if (!listing || listing.companyId !== identity.workspaceCompanyId) throw new Error("Listing not found.");
      const until = listing.featuredUntil && listing.featuredUntil.getTime() > Date.now() ? listing.featuredUntil : null;
      // Build 3.0: price display is best-effort — a Stripe hiccup must not
      // break the status call the sheet depends on.
      let price: string | null = null;
      try {
        price = (await ctx.executePrivileged(privileged.getListingBumpPrice, {})).priceDisplay;
      } catch {
        price = null;
      }
      return { featured: until !== null, featuredUntil: until?.toISOString() ?? null, configured: Boolean(process.env.STRIPE_BUMP_PRICE_ID?.trim()), price };
    },
  }),
  // Build 0.6 item 22: marketplace contact unlock monetization (hybrid model).
  // Build 0.7: monetization PAUSED — reveals and messaging are free for
  // everyone; unlock tables/status are kept intact for a future re-enable.
  // Consumption order: free (3 lifetime) -> Pro quota (10/month) -> credits.
  getMarketplaceUnlockStatus: defineAction({
    request: z.object({}),
    response: z.object({ freeRemaining: z.number(), freeTotal: z.number(), proQuotaRemaining: z.number(), proQuotaTotal: z.number(), creditBalance: z.number(), isPro: z.boolean() }),
    async handler(ctx) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      return await getMarketplaceUnlockStatus(db, identity.workspaceCompanyId, identity.workspaceUserId);
    },
  }),
  unlockMarketplaceContact: defineAction({
    request: z.object({ listingId: z.number().int().positive() }),
    response: z.object({ phone: z.string(), source: z.enum(["free", "pro_quota", "credit", "owner"]) }),
    async handler(ctx, args) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const companyId = identity.workspaceCompanyId;
      await requireMarketplaceEnabled(db);
      const listing = (await db.select().from(schema.marketplaceListings).where(eq(schema.marketplaceListings.id, args.listingId)).limit(1))[0];
      if (!listing || listing.moderationStatus !== "active") throw new Error("This listing is no longer available.");
      // Owners always see their own contact info — no unlock needed.
      if (listing.companyId === companyId) return { phone: listing.companyPhone, source: "owner" as const };
      // Build 0.7: marketplace monetization is paused — contact reveals are
      // free for everyone. No unlock is consumed; an empty phone is the
      // client's cue to show a gentle "message instead" note.
      ctx.invalidateQueries();
      return { phone: listing.companyPhone ?? "", source: "free" as const };
    },
  }),
  createCreditPackCheckout: defineAction({
    request: z.object({ pack: z.enum(["5", "15"]) }),
    response: z.object({ configured: z.boolean(), checkoutUrl: z.string().nullable(), missing: z.array(z.string()) }),
    privileged: [privileged.createCreditPackCheckout],
    async handler(ctx, args) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const user = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.id, identity.workspaceUserId)).limit(1))[0];
      if (!user) throw new Error("Sign in to continue.");
      return await ctx.executePrivileged(privileged.createCreditPackCheckout, { userId: user.id, companyId: identity.workspaceCompanyId, email: user.email, pack: args.pack });
    },
  }),
  // Build 0.6 item 22: phone verification gate for Marketplace listings.
  // TODO: wire to a real SMS provider (e.g. Twilio Verify). Until then this
  // self-attests the company's phone number from Settings.
  verifyMarketplacePhone: defineAction({
    request: z.object({}),
    response: z.object({ ok: z.literal(true), verified: z.boolean() }),
    async handler(ctx) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const settingsRow = (await db.select().from(schema.settings).where(eq(schema.settings.companyId, identity.workspaceCompanyId)).limit(1))[0];
      if (!settingsRow || !settingsRow.phone.trim()) throw new Error("Add your company phone number in Settings first.");
      // TODO: send a real SMS code via Twilio (or similar) and verify it here.
      await db.update(schema.settings).set({ marketplacePhoneVerified: true, updatedAt: new Date() }).where(eq(schema.settings.id, settingsRow.id));
      ctx.invalidateQueries();
      return { ok: true as const, verified: true };
    },
  }),
  startMarketplaceConversation: defineAction({
    request: z.object({ listingId: z.number().int().positive() }),
    response: z.object({ conversationId: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const identity = workspaceIdentity(ctx);
      const myCompanyId = identity.workspaceCompanyId;
      const listing = (await db.select({ id: schema.marketplaceListings.id, companyId: schema.marketplaceListings.companyId }).from(schema.marketplaceListings).where(eq(schema.marketplaceListings.id, args.listingId)).limit(1))[0];
      if (!listing) throw new Error("This listing is no longer available.");
      if (listing.companyId === myCompanyId) throw new Error("You can't message your own listing.");
      const existing = (await db.select({ id: schema.marketplaceConversations.id }).from(schema.marketplaceConversations).where(and(eq(schema.marketplaceConversations.listingId, args.listingId), eq(schema.marketplaceConversations.inquirerCompanyId, myCompanyId))).limit(1))[0];
      if (existing) { ctx.invalidateQueries(); return { conversationId: existing.id }; }
      // Build 0.7: marketplace monetization is paused — starting a
      // conversation is always free; no contact unlock is consumed.
      try {
        const made = (await db.insert(schema.marketplaceConversations).values({ listingId: args.listingId, ownerCompanyId: listing.companyId, inquirerCompanyId: myCompanyId, lastMessageAt: new Date(), createdAt: new Date() }).returning({ id: schema.marketplaceConversations.id }))[0];
        if (!made) throw new Error("The conversation could not be started.");
        ctx.invalidateQueries();
        return { conversationId: made.id };
      } catch (error) {
        // Lost a get-or-create race: the unique (listing, inquirer) index
        // fired, so the winner's row is the one to return.
        const winner = (await db.select({ id: schema.marketplaceConversations.id }).from(schema.marketplaceConversations).where(and(eq(schema.marketplaceConversations.listingId, args.listingId), eq(schema.marketplaceConversations.inquirerCompanyId, myCompanyId))).limit(1))[0];
        if (winner) { ctx.invalidateQueries(); return { conversationId: winner.id }; }
        throw error;
      }
    },
  }),
  marketplaceConversations: defineAction({
    request: z.object({}),
    response: z.object({ unreadCount: z.number(), conversations: z.array(marketplaceInboxRowSchema) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const identity = workspaceIdentity(ctx);
      const myCompanyId = identity.workspaceCompanyId;
      const convos = await db.select().from(schema.marketplaceConversations).where(or(eq(schema.marketplaceConversations.ownerCompanyId, myCompanyId), eq(schema.marketplaceConversations.inquirerCompanyId, myCompanyId))).orderBy(desc(schema.marketplaceConversations.lastMessageAt));
      if (!convos.length) return { unreadCount: 0, conversations: [] };
      const convoIds = convos.map((c) => c.id);
      const listingIds = [...new Set(convos.map((c) => c.listingId))];
      const listings = await db.select({ id: schema.marketplaceListings.id, title: schema.marketplaceListings.title, companyName: schema.marketplaceListings.companyName }).from(schema.marketplaceListings).where(inArray(schema.marketplaceListings.id, listingIds));
      const listingById = new Map(listings.map((listing) => [listing.id, listing]));
      const companyIds: number[] = [];
      for (const c of convos) companyIds.push(c.ownerCompanyId === myCompanyId ? c.inquirerCompanyId : c.ownerCompanyId);
      // Company names are public (shown on every listing), so read them
      // unscoped; the workspace proxy would only return the caller's own row.
      const names = await marketplaceCompanyNames(platformDb(ctx), companyIds);
      const messages = await db.select().from(schema.marketplaceMessages).where(and(inArray(schema.marketplaceMessages.conversationId, convoIds), eq(schema.marketplaceMessages.hidden, false))).orderBy(desc(schema.marketplaceMessages.createdAt));
      const latestByConvo = new Map<number, typeof messages[number]>();
      const messagesByConvo = new Map<number, typeof messages>();
      for (const message of messages) {
        if (message.conversationId == null) continue;
        if (!latestByConvo.has(message.conversationId)) latestByConvo.set(message.conversationId, message);
        const list = messagesByConvo.get(message.conversationId) ?? [];
        list.push(message);
        messagesByConvo.set(message.conversationId, list);
      }
      const rows = convos.map((convo) => {
        const isInquiry = convo.ownerCompanyId !== myCompanyId;
        const listing = listingById.get(convo.listingId);
        const otherCompanyId = isInquiry ? convo.ownerCompanyId : convo.inquirerCompanyId;
        const otherPartyName = isInquiry ? (listing?.companyName || "Unknown company") : (names.get(otherCompanyId) || `Company ${otherCompanyId}`);
        const latest = latestByConvo.get(convo.id);
        const readAt = isInquiry ? convo.inquirerReadAt : convo.ownerReadAt;
        // Unread for the CALLER only: messages from the other party newer
        // than the caller's own read timestamp. Never leaks the other side.
        const unreadCount = (messagesByConvo.get(convo.id) ?? []).filter((m) => m.senderCompanyId !== myCompanyId && (!readAt || m.createdAt.getTime() > readAt.getTime())).length;
        return {
          id: convo.id,
          listingId: convo.listingId,
          listingTitle: listing?.title || "Listing",
          otherPartyName,
          lastMessage: latest ? (latest.body || (latest.imageBlobKey ? "Photo" : "Message")) : "",
          lastMessageAt: (latest?.createdAt || convo.lastMessageAt).toISOString(),
          unreadCount,
          isInquiry,
        };
      });
      return { unreadCount: rows.reduce((sum, row) => sum + row.unreadCount, 0), conversations: rows };
    },
  }),
  marketplaceConversation: defineAction({
    request: z.object({ conversationId: z.number().int().positive() }),
    response: z.object({ id: z.number(), listingId: z.number(), listingTitle: z.string(), otherPartyName: z.string(), isInquiry: z.boolean(), messages: z.array(marketplaceMessageSchema) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const identity = workspaceIdentity(ctx);
      const myCompanyId = identity.workspaceCompanyId;
      const convo = await marketplaceConversationOrThrow(db, args.conversationId, myCompanyId);
      const isInquiry = convo.ownerCompanyId !== myCompanyId;
      const listing = (await db.select({ title: schema.marketplaceListings.title, companyName: schema.marketplaceListings.companyName }).from(schema.marketplaceListings).where(eq(schema.marketplaceListings.id, convo.listingId)).limit(1))[0];
      const otherCompanyId = isInquiry ? convo.ownerCompanyId : convo.inquirerCompanyId;
      const names = await marketplaceCompanyNames(platformDb(ctx), [myCompanyId, otherCompanyId]);
      const otherPartyName = isInquiry ? (listing?.companyName || "Unknown company") : (names.get(otherCompanyId) || `Company ${otherCompanyId}`);
      const myName = names.get(myCompanyId) || "";
      const rows = await db.select().from(schema.marketplaceMessages).where(and(eq(schema.marketplaceMessages.conversationId, convo.id), eq(schema.marketplaceMessages.hidden, false))).orderBy(schema.marketplaceMessages.createdAt);
      const messages = await Promise.all(rows.map(async (row) => {
        const outgoing = row.senderCompanyId === myCompanyId;
        return { id: row.id, conversationId: convo.id, body: row.body, imageUrl: row.imageBlobKey ? await ctx.blobs.getUrl(row.imageBlobKey) : null, imageFilename: row.imageFilename, outgoing, senderName: outgoing ? myName : otherPartyName, createdAt: row.createdAt.toISOString() };
      }));
      return { id: convo.id, listingId: convo.listingId, listingTitle: listing?.title || "Listing", otherPartyName, isInquiry, messages };
    },
  }),
  markMarketplaceConversationRead: defineAction({
    request: z.object({ conversationId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const identity = workspaceIdentity(ctx);
      const myCompanyId = identity.workspaceCompanyId;
      const convo = await marketplaceConversationOrThrow(db, args.conversationId, myCompanyId);
      const now = new Date();
      // Only the caller's own read timestamp is ever written; the other
      // party's timestamp is untouched and never returned to anyone.
      if (convo.ownerCompanyId === myCompanyId) {
        await db.update(schema.marketplaceConversations).set({ ownerReadAt: now }).where(eq(schema.marketplaceConversations.id, convo.id));
      } else {
        await db.update(schema.marketplaceConversations).set({ inquirerReadAt: now }).where(eq(schema.marketplaceConversations.id, convo.id));
      }
      // Also clear any in-app notifications pointing at this listing so the
      // inbox badge can't get stuck.
      await db.update(schema.userNotifications).set({ isRead: true }).where(and(eq(schema.userNotifications.userId, identity.workspaceUserId), like(schema.userNotifications.link, `%${convo.listingId}%`), eq(schema.userNotifications.isRead, false)));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
  sendMarketplaceMessage: defineAction({
    request: z.object({ conversationId: z.number().int().positive(), body: z.string().trim().max(3000), image: z.object({ filename: z.string().min(1).max(240), contentType: z.enum(["image/jpeg", "image/png", "image/webp"]), dataBase64: z.string().min(1).max(30_000_000) }).nullable() }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      if (!args.body && !args.image) throw new Error("Write a message or add a photo.");
      const db = ctx.db<typeof schema>();
      const identity = workspaceIdentity(ctx);
      const myCompanyId = identity.workspaceCompanyId;
      const convo = await marketplaceConversationOrThrow(db, args.conversationId, myCompanyId);
      const isOwner = convo.ownerCompanyId === myCompanyId;
      const listing = (await db.select({ id: schema.marketplaceListings.id, title: schema.marketplaceListings.title }).from(schema.marketplaceListings).where(eq(schema.marketplaceListings.id, convo.listingId)).limit(1))[0];
      if (!listing) throw new Error("This listing is no longer available.");
      const key = args.image ? `marketplace/messages/${convo.listingId}/${crypto.randomUUID()}-${args.image.filename.replace(/[^a-zA-Z0-9._-]/g, "-")}` : null;
      if (args.image && key) await ctx.blobs.put(key, Buffer.from(args.image.dataBase64, "base64"), { contentType: args.image.contentType });
      try {
        // companyId follows the old convention (listing owner's company) so
        // the listing owner's delete flow keeps working unchanged.
        const made = (await db.insert(schema.marketplaceMessages).values({ companyId: convo.ownerCompanyId, listingId: convo.listingId, conversationId: convo.id, body: args.body, imageBlobKey: key, imageFilename: args.image?.filename ?? "", imageContentType: args.image?.contentType ?? "", sender: isOwner ? "me" : "other", senderCompanyId: myCompanyId, readAt: null, createdAt: new Date() }).returning({ id: schema.marketplaceMessages.id }))[0];
        if (!made) throw new Error("The message could not be saved.");
        const now = new Date();
        // Bump the thread; the recipient's own read timestamp is left alone
        // so their unread count is exactly the messages newer than their
        // last read — no read state is ever fabricated or leaked.
        await db.update(schema.marketplaceConversations).set({ lastMessageAt: now }).where(eq(schema.marketplaceConversations.id, convo.id));
        // Chunk D push: notify ONLY the other participant in this
        // conversation (previously every inquirer on the listing was pinged).
        try {
          const recipientCompanyId = isOwner ? convo.inquirerCompanyId : convo.ownerCompanyId;
          const titleEn = isOwner ? `New reply: ${listing.title}` : `New inquiry: ${listing.title}`;
          const titleEs = isOwner ? `Nueva respuesta: ${listing.title}` : `Nueva consulta: ${listing.title}`;
          const preview = args.body.length > 120 ? `${args.body.slice(0, 120)}…` : args.body;
          // The recipient is the OTHER company in the conversation, so the
          // prefs read and the push must run unscoped (same pattern as
          // marketplaceCompanyNames above): the workspace proxy only returns
          // the caller's own rows, so through `db` the recipient's settings
          // row is invisible (prefs fall back to defaults) and their
          // authUsers lookup returns 0 users — the push would silently go
          // to nobody.
          const notifyDb = platformDb(ctx);
          const prefs = await getNotifyPrefs(notifyDb, recipientCompanyId);
          console.log(`[push] marketplace notify: recipientCompanyId=${recipientCompanyId} isOwner=${isOwner} notifyNewMessage=${prefs.notifyNewMessage}`);
          if (prefs.notifyNewMessage) {
            const pushResult = await sendPushToCompany(notifyDb, recipientCompanyId, { titleEn, titleEs, bodyEn: preview, bodyEs: preview, url: "/app/", listingId: listing.id }, identity.workspaceUserId);
            console.log(`[push] marketplace notify: send completed sent=${pushResult.sent} removed=${pushResult.removed} skipped=${pushResult.skipped}`);
          }
        } catch (error) { console.log(`[push] marketplace notify failed: ${error instanceof Error ? error.message : String(error)}`); }
        ctx.invalidateQueries(); return { id: made.id };
      } catch (error) { if (key) await ctx.blobs.delete(key).catch(() => {}); throw error; }
    },
  }),

  createMarketplaceBooking: defineAction({
    request: z.object({ listingId: z.number().int().positive(), startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), note: z.string().trim().max(2000) }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      if (args.endDate < args.startDate) throw new Error("End date must be on or after the start date.");
      const db = ctx.db<typeof schema>(); const listing = (await db.select().from(schema.marketplaceListings).where(eq(schema.marketplaceListings.id, args.listingId)).limit(1))[0];
      if (!listing?.bookable) throw new Error("This listing is not available for booking.");
      const made = (await db.insert(schema.marketplaceBookingRequests).values({ ...args, status: "requested", createdAt: new Date() }).returning({ id: schema.marketplaceBookingRequests.id }))[0];
      if (!made) throw new Error("The booking request could not be saved.");
      ctx.invalidateQueries(); return { id: made.id };
    },
  }),
  listMarketplaceBookings: defineAction({
    request: z.object({ listingId: z.number().int().positive().nullable().default(null) }),
    response: z.object({ bookings: z.array(marketplaceBookingSchema) }),
    async handler(ctx, args) { const rows = await ctx.db<typeof schema>().select().from(schema.marketplaceBookingRequests).orderBy(desc(schema.marketplaceBookingRequests.createdAt)); return { bookings: rows.filter((row) => !args.listingId || row.listingId === args.listingId).map((row) => ({ id: row.id, listingId: row.listingId, startDate: row.startDate, endDate: row.endDate, note: row.note, status: row.status, createdAt: row.createdAt.toISOString() })) }; },
  }),
  // -------------------------------------------------------------------------
  // Chunk D: referral loop, marketplace alerts, notifications, web push.
  // -------------------------------------------------------------------------

  getReferralStats: defineAction({
    request: z.object({}),
    response: z.object({ referralCode: z.string(), joinedCount: z.number(), bonusListings: z.number(), baseLimit: z.number(), effectiveLimit: z.number() }),
    async handler(ctx) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      let code = (await db.select({ referralCode: schema.authUsers.referralCode }).from(schema.authUsers).where(eq(schema.authUsers.id, identity.workspaceUserId)).limit(1))[0]?.referralCode ?? null;
      if (!code) {
        code = await uniqueReferralCode(db);
        await db.update(schema.authUsers).set({ referralCode: code, updatedAt: new Date() }).where(eq(schema.authUsers.id, identity.workspaceUserId));
      }
      const events = await db.select({ id: schema.referralEvents.id }).from(schema.referralEvents).where(eq(schema.referralEvents.referrerUserId, identity.workspaceUserId));
      const { base, bonus, effective } = await getEffectiveListingLimit(db);
      return { referralCode: code, joinedCount: events.length, bonusListings: bonus, baseLimit: base, effectiveLimit: effective };
    },
  }),

  saveMarketplaceAlert: defineAction({
    request: z.object({ keyword: z.string().trim().min(2).max(80), category: marketplaceCategorySchema.nullable().default(null), serviceArea: z.string().trim().max(120).default("") }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      await requireMarketplaceEnabled(db);
      const existing = await db.select({ id: schema.marketplaceAlerts.id }).from(schema.marketplaceAlerts).where(eq(schema.marketplaceAlerts.userId, identity.workspaceUserId));
      if (existing.length >= 20) throw new Error("You can save up to 20 alerts.");
      const duplicate = (await db.select({ id: schema.marketplaceAlerts.id }).from(schema.marketplaceAlerts).where(and(
        eq(schema.marketplaceAlerts.userId, identity.workspaceUserId),
        eq(schema.marketplaceAlerts.keyword, args.keyword),
      )).limit(1))[0];
      if (duplicate) throw new Error("You already have an alert for that keyword.");
      const made = (await db.insert(schema.marketplaceAlerts).values({
        userId: identity.workspaceUserId,
        keyword: args.keyword,
        category: args.category,
        serviceArea: args.serviceArea.trim() || null,
        createdAt: new Date(),
      }).returning({ id: schema.marketplaceAlerts.id }))[0];
      if (!made) throw new Error("The alert could not be saved.");
      return { id: made.id };
    },
  }),

  listMarketplaceAlerts: defineAction({
    request: z.object({}),
    response: z.object({ alerts: z.array(z.object({ id: z.number(), keyword: z.string(), category: z.string().nullable(), serviceArea: z.string().nullable(), createdAt: z.string() })) }),
    async handler(ctx) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.marketplaceAlerts).where(eq(schema.marketplaceAlerts.userId, identity.workspaceUserId)).orderBy(desc(schema.marketplaceAlerts.createdAt));
      return { alerts: rows.map((row) => ({ id: row.id, keyword: row.keyword, category: row.category, serviceArea: row.serviceArea, createdAt: row.createdAt.toISOString() })) };
    },
  }),

  deleteMarketplaceAlert: defineAction({
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const identity = workspaceIdentity(ctx);
      await ctx.db<typeof schema>().delete(schema.marketplaceAlerts).where(and(eq(schema.marketplaceAlerts.id, args.id), eq(schema.marketplaceAlerts.userId, identity.workspaceUserId)));
      return { ok: true };
    },
  }),

  listNotifications: defineAction({
    request: z.object({}),
    response: z.object({ unreadCount: z.number(), notifications: z.array(z.object({ id: z.number(), kind: z.string(), titleEn: z.string(), titleEs: z.string(), link: z.string(), isRead: z.boolean(), createdAt: z.string() })) }),
    async handler(ctx) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.userNotifications).where(eq(schema.userNotifications.userId, identity.workspaceUserId)).orderBy(desc(schema.userNotifications.createdAt)).limit(50);
      return {
        unreadCount: rows.filter((row) => !row.isRead).length,
        notifications: rows.map((row) => ({ id: row.id, kind: row.kind, titleEn: row.titleEn, titleEs: row.titleEs, link: row.link, isRead: row.isRead, createdAt: row.createdAt.toISOString() })),
      };
    },
  }),

  markNotificationsRead: defineAction({
    request: z.object({ ids: z.array(z.number().int().positive()).max(100).default([]) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const condition = args.ids.length
        ? and(eq(schema.userNotifications.userId, identity.workspaceUserId), inArray(schema.userNotifications.id, args.ids))
        : eq(schema.userNotifications.userId, identity.workspaceUserId);
      await db.update(schema.userNotifications).set({ isRead: true }).where(condition);
      return { ok: true };
    },
  }),

  getVapidPublicKey: defineAction({
    request: z.object({}),
    response: z.object({ publicKey: z.string().nullable() }),
    async handler() {
      return { publicKey: getVapidPublicKey() };
    },
  }),

  savePushSubscription: defineAction({
    request: z.object({ endpoint: z.string().url().max(500), p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(200) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const existing = (await db.select({ id: schema.pushSubscriptions.id }).from(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.endpoint, args.endpoint)).limit(1))[0];
      if (existing) {
        await db.update(schema.pushSubscriptions).set({ userId: identity.workspaceUserId, p256dh: args.p256dh, auth: args.auth }).where(eq(schema.pushSubscriptions.id, existing.id));
      } else {
        await db.insert(schema.pushSubscriptions).values({ userId: identity.workspaceUserId, endpoint: args.endpoint, p256dh: args.p256dh, auth: args.auth, createdAt: new Date() });
      }
      return { ok: true };
    },
  }),

  removePushSubscription: defineAction({
    request: z.object({ endpoint: z.string().trim().max(500) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const identity = workspaceIdentity(ctx);
      await ctx.db<typeof schema>().delete(schema.pushSubscriptions).where(and(eq(schema.pushSubscriptions.endpoint, args.endpoint), eq(schema.pushSubscriptions.userId, identity.workspaceUserId)));
      return { ok: true };
    },
  }),

  // -------------------------------------------------------------------------
  // Platform admin (Danny): moderation queue, users, refunds, settings, audit.
  // Every action below requires is_platform_admin on the caller's auth user.
  // -------------------------------------------------------------------------
  adminModerationQueue: defineAction({
    request: z.object({}),
    response: z.object({
      queue: z.array(z.object({
        listing: z.object({ id: z.number(), title: z.string(), description: z.string(), category: z.string(), companyName: z.string(), companyPhone: z.string(), serviceArea: z.string(), moderationStatus: z.string(), moderationReason: z.string(), flagCount: z.number(), createdAt: z.string(), updatedAt: z.string() }),
        flags: z.array(z.object({ id: z.number(), reason: z.string(), details: z.string(), status: z.string(), reporterCompanyName: z.string(), createdAt: z.string() })),
      })),
    }),
    async handler(ctx) {
      await requireTeamRole(ctx, "admin", "moderator");
      const db = platformDb(ctx);
      const rows = await db.select().from(schema.marketplaceListings).where(inArray(schema.marketplaceListings.moderationStatus, ["auto_rejected", "pending_review"])).orderBy(desc(schema.marketplaceListings.createdAt));
      const listingIds = rows.map((row) => row.id);
      const flagRows = listingIds.length ? await db.select().from(schema.marketplaceFlags).where(inArray(schema.marketplaceFlags.listingId, listingIds)).orderBy(desc(schema.marketplaceFlags.createdAt)) : [];
      const companyIds = new Set<number>();
      for (const row of rows) companyIds.add(row.companyId);
      for (const flag of flagRows) companyIds.add(flag.reporterCompanyId);
      const settingsRows = companyIds.size ? await db.select({ companyId: schema.settings.companyId, companyName: schema.settings.companyName }).from(schema.settings).where(inArray(schema.settings.companyId, [...companyIds])) : [];
      const companyNameById = new Map(settingsRows.map((row) => [row.companyId, row.companyName]));
      const flagsByListing = new Map<number, typeof flagRows>();
      for (const flag of flagRows) {
        const list = flagsByListing.get(flag.listingId) ?? [];
        list.push(flag);
        flagsByListing.set(flag.listingId, list);
      }
      return {
        queue: rows.map((row) => ({
          listing: {
            id: row.id, title: row.title, description: row.description, category: row.category,
            companyName: companyNameById.get(row.companyId) || row.companyName, companyPhone: row.companyPhone,
            serviceArea: row.serviceArea, moderationStatus: row.moderationStatus,
            moderationReason: row.moderationReason, flagCount: row.flagCount,
            createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
          },
          flags: (flagsByListing.get(row.id) ?? []).map((flag) => ({
            id: flag.id, reason: flag.reason, details: flag.details, status: flag.status,
            reporterCompanyName: companyNameById.get(flag.reporterCompanyId) || `Company ${flag.reporterCompanyId}`,
            createdAt: flag.createdAt.toISOString(),
          })),
        })),
      };
    },
  }),
  adminListingDecision: defineAction({
    request: z.object({ listingId: z.number().int().positive(), decision: z.enum(["approve", "remove"]), note: z.string().trim().max(500).default("") }),
    response: z.object({ ok: z.literal(true), status: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; status: string }> {
      const { admin } = await requireTeamRole(ctx, "admin", "moderator");
      const db = platformDb(ctx); const now = new Date();
      const listing = (await db.select().from(schema.marketplaceListings).where(eq(schema.marketplaceListings.id, args.listingId)).limit(1))[0];
      if (!listing) throw new Error("This listing could not be found.");
      const status = args.decision === "approve" ? "active" : "removed";
      await db.update(schema.marketplaceListings).set({
        moderationStatus: status,
        moderationReason: args.decision === "approve" ? "" : (args.note || "Removed by platform admin."),
        updatedAt: now,
      }).where(eq(schema.marketplaceListings.id, args.listingId));
      await db.update(schema.marketplaceFlags).set({ status: args.decision === "approve" ? "reviewed_ok" : "reviewed_removed" }).where(and(eq(schema.marketplaceFlags.listingId, args.listingId), eq(schema.marketplaceFlags.status, "open")));
      await logAdminAction(db, admin.id, args.decision === "approve" ? "listing.approve" : "listing.remove", "marketplace_listing", String(args.listingId), args.note || `${listing.title}`);
      // Chunk D: an approved listing becomes visible, so it triggers alerts.
      if (status === "active") {
        const ownerUser = (await db.select({ id: schema.authUsers.id }).from(schema.authUsers).where(eq(schema.authUsers.companyId, listing.companyId)).limit(1))[0];
        await notifyAlertMatches(ctx, { id: listing.id, title: listing.title, description: listing.description, category: listing.category, serviceArea: listing.serviceArea, authorUserId: ownerUser?.id ?? -1 });
      }
      ctx.invalidateQueries();
      return { ok: true, status };
    },
    privileged: [privileged.sendSecurityAlert],
  }),
  // Mission Control: platform analytics dashboard. All actions require platform admin.
  adminAnalyticsOverview: defineAction({
    request: z.object({}),
    response: z.object({
      totalUsers: z.number(), newToday: z.number(), newThisWeek: z.number(), newThisMonth: z.number(),
      activePremium: z.number(), premiumToday: z.number(), premiumThisWeek: z.number(),
      mrr: z.number(), foundingClaimed: z.number(), foundingRemaining: z.number(),
      cancelledLast30d: z.number(), churnRate: z.number(),
    }),
    async handler(ctx) {
      await requirePlatformAdmin(ctx);
      const db = platformDb(ctx);
      const now = new Date();
      const startOfDay = new Date(now); startOfDay.setHours(0, 0, 0, 0);
      const weekAgo = new Date(now.getTime() - 7 * 86400000);
      const monthAgo = new Date(now.getTime() - 30 * 86400000);

      const users = await db.select({ id: schema.authUsers.id, createdAt: schema.authUsers.createdAt, tier: schema.authUsers.tier, subscriptionStatus: schema.authUsers.subscriptionStatus }).from(schema.authUsers);
      const totalUsers = users.length;
      const newToday = users.filter((u) => u.createdAt >= startOfDay).length;
      const newThisWeek = users.filter((u) => u.createdAt >= weekAgo).length;
      const newThisMonth = users.filter((u) => u.createdAt >= monthAgo).length;

      const premiumUsers = users.filter((u) => u.tier === "premium");
      const activePremium = premiumUsers.length;
      const foundingClaimed = users.filter((u) => u.subscriptionStatus === "founding_member").length;
      const foundingRemaining = Math.max(0, 100 - foundingClaimed);

      // New premium subscriptions from lifecycle events (accurate timestamps).
      const subEvents = await db.select().from(schema.subscriptionEvents).where(inArray(schema.subscriptionEvents.eventType, ["subscribed", "founding_claimed", "play_subscribed"]));
      const premiumToday = subEvents.filter((e) => e.createdAt >= startOfDay).length;
      const premiumThisWeek = subEvents.filter((e) => e.createdAt >= weekAgo).length;

      // MRR: monthly × $19 + annual × $189/12 + play monthly × $19. Founding/lifetime excluded.
      const latestPlanByUser = new Map<number, string>();
      const sortedEvents = [...subEvents].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      for (const e of sortedEvents) {
        if (!latestPlanByUser.has(e.userId)) latestPlanByUser.set(e.userId, e.plan);
      }
      const premiumUserIds = new Set(premiumUsers.map((u) => u.id));
      let mrr = 0;
      for (const [userId, plan] of latestPlanByUser) {
        if (!premiumUserIds.has(userId)) continue;
        if (plan === "monthly" || plan === "play_monthly") mrr += 19;
        else if (plan === "annual") mrr += 189 / 12;
      }

      // Churn: cancellations in last 30d ÷ premium users at start of period (approx).
      const cancelEvents = await db.select().from(schema.subscriptionEvents).where(eq(schema.subscriptionEvents.eventType, "cancelled"));
      const cancelledLast30d = cancelEvents.filter((e) => e.createdAt >= monthAgo).length;
      const churnRate = activePremium > 0 ? Math.round((cancelledLast30d / (activePremium + cancelledLast30d)) * 1000) / 10 : 0;

      return { totalUsers, newToday, newThisWeek, newThisMonth, activePremium, premiumToday, premiumThisWeek, mrr: Math.round(mrr * 100) / 100, foundingClaimed, foundingRemaining, cancelledLast30d, churnRate };
    },
  }),
  adminAnalyticsCharts: defineAction({
    request: z.object({ days: z.number().int().min(7).max(90).default(30) }),
    response: z.object({
      signups: z.array(z.object({ date: z.string(), count: z.number() })),
      subscriptions: z.array(z.object({ date: z.string(), count: z.number(), monthly: z.number(), annual: z.number(), lifetime: z.number(), play: z.number() })),
      cancellations: z.array(z.object({ date: z.string(), count: z.number() })),
    }),
    async handler(ctx, args) {
      await requirePlatformAdmin(ctx);
      const db = platformDb(ctx);
      const days: { date: string; count: number }[] = [];
      const now = new Date();
      for (let i = args.days - 1; i >= 0; i--) {
        const d = new Date(now.getTime() - i * 86400000);
        days.push({ date: d.toISOString().slice(0, 10), count: 0 });
      }
      const byDate = new Map(days.map((d) => [d.date, d]));

      const users = await db.select({ createdAt: schema.authUsers.createdAt }).from(schema.authUsers);
      for (const u of users) {
        const key = u.createdAt.toISOString().slice(0, 10);
        const bucket = byDate.get(key);
        if (bucket) bucket.count++;
      }
      const signups = days.map((d) => ({ ...d }));

      // Reset for subscriptions.
      for (const d of days) d.count = 0;
      const subEvents = await db.select().from(schema.subscriptionEvents).where(inArray(schema.subscriptionEvents.eventType, ["subscribed", "founding_claimed", "play_subscribed"]));
      const subsByDate = new Map<string, { count: number; monthly: number; annual: number; lifetime: number; play: number }>();
      for (const d of days) subsByDate.set(d.date, { count: 0, monthly: 0, annual: 0, lifetime: 0, play: 0 });
      for (const e of subEvents) {
        const key = e.createdAt.toISOString().slice(0, 10);
        const bucket = subsByDate.get(key);
        if (!bucket) continue;
        bucket.count++;
        if (e.plan === "monthly") bucket.monthly++;
        else if (e.plan === "annual") bucket.annual++;
        else if (e.plan === "lifetime") bucket.lifetime++;
        else if (e.plan === "play_monthly") bucket.play++;
      }
      const subscriptions = days.map((d) => ({ date: d.date, ...subsByDate.get(d.date)! }));

      for (const d of days) d.count = 0;
      const cancelEvents = await db.select({ createdAt: schema.subscriptionEvents.createdAt }).from(schema.subscriptionEvents).where(eq(schema.subscriptionEvents.eventType, "cancelled"));
      for (const e of cancelEvents) {
        const key = e.createdAt.toISOString().slice(0, 10);
        const bucket = byDate.get(key);
        if (bucket) bucket.count++;
      }
      const cancellations = days.map((d) => ({ ...d }));

      return { signups, subscriptions, cancellations };
    },
  }),
  adminCancellationStats: defineAction({
    request: z.object({}),
    response: z.object({
      byReason: z.array(z.object({ reason: z.string(), count: z.number() })),
      recent: z.array(z.object({ id: z.number(), userName: z.string(), reason: z.string(), details: z.string(), plan: z.string(), createdAt: z.string() })),
      total: z.number(),
    }),
    async handler(ctx) {
      await requirePlatformAdmin(ctx);
      const db = platformDb(ctx);
      const feedback = await db.select().from(schema.cancellationFeedback).orderBy(desc(schema.cancellationFeedback.createdAt)).limit(100);
      const byReason = new Map<string, number>();
      for (const f of feedback) byReason.set(f.reason, (byReason.get(f.reason) ?? 0) + 1);
      const userIds = [...new Set(feedback.map((f) => f.userId))];
      const users = userIds.length ? await db.select({ id: schema.authUsers.id, name: schema.authUsers.name }).from(schema.authUsers).where(inArray(schema.authUsers.id, userIds)) : [];
      const nameById = new Map(users.map((u) => [u.id, u.name]));
      return {
        byReason: [...byReason.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
        recent: feedback.slice(0, 20).map((f) => ({ id: f.id, userName: nameById.get(f.userId) ?? "Unknown", reason: f.reason, details: f.details, plan: f.plan, createdAt: f.createdAt.toISOString() })),
        total: feedback.length,
      };
    },
  }),
  adminRecentActivity: defineAction({
    request: z.object({}),
    response: z.object({
      signups: z.array(z.object({ id: z.number(), name: z.string(), email: z.string(), tier: z.string(), createdAt: z.string() })),
      events: z.array(z.object({ id: z.number(), userName: z.string(), eventType: z.string(), plan: z.string(), createdAt: z.string() })),
    }),
    async handler(ctx) {
      await requirePlatformAdmin(ctx);
      const db = platformDb(ctx);
      const recentUsers = await db.select({ id: schema.authUsers.id, name: schema.authUsers.name, email: schema.authUsers.email, tier: schema.authUsers.tier, createdAt: schema.authUsers.createdAt }).from(schema.authUsers).orderBy(desc(schema.authUsers.createdAt)).limit(15);
      const recentEvents = await db.select().from(schema.subscriptionEvents).orderBy(desc(schema.subscriptionEvents.createdAt)).limit(15);
      const userIds = [...new Set(recentEvents.map((e) => e.userId))];
      const users = userIds.length ? await db.select({ id: schema.authUsers.id, name: schema.authUsers.name }).from(schema.authUsers).where(inArray(schema.authUsers.id, userIds)) : [];
      const nameById = new Map(users.map((u) => [u.id, u.name]));
      return {
        signups: recentUsers.map((u) => ({ id: u.id, name: u.name, email: u.email, tier: u.tier, createdAt: u.createdAt.toISOString() })),
        events: recentEvents.map((e) => ({ id: e.id, userName: nameById.get(e.userId) ?? "Unknown", eventType: e.eventType, plan: e.plan, createdAt: e.createdAt.toISOString() })),
      };
    },
  }),
  adminUsersList: defineAction({
    request: z.object({ search: z.string().trim().max(120).default(""), tier: z.enum(["all", "free", "premium"]).default("all"), status: z.enum(["all", "active", "suspended", "founder"]).default("all"), page: z.number().int().min(1).default(1), pageSize: z.number().int().min(1).max(100).default(20) }),
    response: z.object({
      users: z.array(z.object({ id: z.number(), name: z.string(), email: z.string(), tier: z.string(), subscriptionStatus: z.string(), companyId: z.number(), companyName: z.string(), createdAt: z.string(), suspended: z.boolean(), isPlatformAdmin: z.boolean() })),
      total: z.number(), page: z.number(), pageSize: z.number(),
    }),
    async handler(ctx, args) {
      await requireTeamRole(ctx, "admin", "support", "moderator");
      const db = platformDb(ctx);
      const term = `%${args.search}%`;
      const conds = [];
      if (args.search) conds.push(or(like(schema.authUsers.name, term), like(schema.authUsers.email, term)));
      if (args.tier !== "all") conds.push(eq(schema.authUsers.tier, args.tier));
      if (args.status === "active") conds.push(isNull(schema.authUsers.suspendedAt));
      else if (args.status === "suspended") conds.push(sql`${schema.authUsers.suspendedAt} IS NOT NULL`);
      else if (args.status === "founder") conds.push(eq(schema.authUsers.subscriptionStatus, "founder"));
      const whereClause = conds.length ? and(...conds) : undefined;
      const all = await db.select().from(schema.authUsers).where(whereClause).orderBy(desc(schema.authUsers.createdAt));
      const total = all.length;
      const page = all.slice((args.page - 1) * args.pageSize, args.page * args.pageSize);
      const companyIds = [...new Set(page.map((row) => row.companyId))];
      const settingsRows = companyIds.length ? await db.select({ companyId: schema.settings.companyId, companyName: schema.settings.companyName }).from(schema.settings).where(inArray(schema.settings.companyId, companyIds)) : [];
      const companyNameById = new Map(settingsRows.map((row) => [row.companyId, row.companyName]));
      return {
        users: page.map((row) => ({
          id: row.id, name: row.name, email: row.email, tier: row.tier, subscriptionStatus: row.subscriptionStatus,
          companyId: row.companyId, companyName: companyNameById.get(row.companyId) || "",
          createdAt: row.createdAt.toISOString(), suspended: Boolean(row.suspendedAt), isPlatformAdmin: row.isPlatformAdmin,
        })),
        total, page: args.page, pageSize: args.pageSize,
      };
    },
  }),
  adminUserDetail: defineAction({
    request: z.object({ userId: z.number().int().positive() }),
    response: z.object({
      user: z.object({
        id: z.number(), name: z.string(), email: z.string(),
        tier: z.string(), subscriptionStatus: z.string(),
        stripeCustomerId: z.string().nullable(), stripeSubscriptionId: z.string().nullable(),
        cancelAtPeriodEnd: z.boolean(), subscriptionCurrentPeriodEnd: z.string().nullable(),
        emailVerified: z.boolean(), emailVerifiedAt: z.string().nullable(),
        marketplaceTermsAcceptedAt: z.string().nullable(), marketplaceTermsVersion: z.string().nullable(),
        createdAt: z.string(), updatedAt: z.string(),
        suspendedAt: z.string().nullable(), suspended: z.boolean(), isPlatformAdmin: z.boolean(),
        companyId: z.number(), companyName: z.string(), activeSessionCount: z.number(),
      }),
      listings: z.array(z.object({ id: z.number(), title: z.string(), moderationStatus: z.string(), flagCount: z.number(), createdAt: z.string() })),
      flagsFiled: z.object({ count: z.number(), recent: z.array(z.object({ id: z.number(), listingId: z.number(), listingTitle: z.string(), reason: z.string(), createdAt: z.string() })) }),
      sessions: z.array(z.object({ id: z.number(), userAgent: z.string().nullable(), lastSeenAt: z.string(), createdAt: z.string() })),
      audit: z.array(z.object({ id: z.number(), action: z.string(), adminName: z.string(), details: z.string(), createdAt: z.string() })),
    }),
    async handler(ctx, args) {
      await requireTeamRole(ctx, "admin", "support", "moderator");
      const db = platformDb(ctx);
      const user = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.id, args.userId)).limit(1))[0];
      if (!user) throw new Error("User not found.");
      const companyRow = (await db.select({ companyName: schema.settings.companyName }).from(schema.settings).where(eq(schema.settings.companyId, user.companyId)).limit(1))[0];
      const companyName = companyRow?.companyName || "";
      const listingRows = await db.select().from(schema.marketplaceListings).where(eq(schema.marketplaceListings.companyId, user.companyId)).orderBy(desc(schema.marketplaceListings.createdAt));
      const listingIds = listingRows.map((row) => row.id);
      const flagRows = listingIds.length
        ? await db.select({ listingId: schema.marketplaceFlags.listingId }).from(schema.marketplaceFlags).where(inArray(schema.marketplaceFlags.listingId, listingIds))
        : [];
      const flagCounts = new Map<number, number>();
      for (const row of flagRows) flagCounts.set(row.listingId, (flagCounts.get(row.listingId) ?? 0) + 1);
      const filedRecent = await db.select({ id: schema.marketplaceFlags.id, listingId: schema.marketplaceFlags.listingId, listingTitle: schema.marketplaceListings.title, reason: schema.marketplaceFlags.reason, createdAt: schema.marketplaceFlags.createdAt })
        .from(schema.marketplaceFlags)
        .innerJoin(schema.marketplaceListings, eq(schema.marketplaceFlags.listingId, schema.marketplaceListings.id))
        .where(eq(schema.marketplaceFlags.reporterUserId, user.id))
        .orderBy(desc(schema.marketplaceFlags.createdAt)).limit(10);
      const filedCount = (await db.select({ n: sql<number>`count(*)` }).from(schema.marketplaceFlags).where(eq(schema.marketplaceFlags.reporterUserId, user.id)))[0]?.n ?? 0;
      // Active sessions only; token hashes never leave the server.
      const sessionRows = await db.select({ id: schema.authSessions.id, userAgent: schema.authSessions.userAgent, lastSeenAt: schema.authSessions.lastSeenAt, createdAt: schema.authSessions.createdAt })
        .from(schema.authSessions)
        .where(and(eq(schema.authSessions.userId, user.id), isNull(schema.authSessions.revokedAt)))
        .orderBy(desc(schema.authSessions.lastSeenAt));
      const auditRows = await db.select({ id: schema.adminAuditLog.id, action: schema.adminAuditLog.action, adminName: schema.authUsers.name, details: schema.adminAuditLog.details, createdAt: schema.adminAuditLog.createdAt })
        .from(schema.adminAuditLog)
        .leftJoin(schema.authUsers, eq(schema.adminAuditLog.adminUserId, schema.authUsers.id))
        .where(and(eq(schema.adminAuditLog.targetType, "auth_user"), eq(schema.adminAuditLog.targetId, String(user.id))))
        .orderBy(desc(schema.adminAuditLog.createdAt)).limit(20);
      return {
        user: {
          id: user.id, name: user.name, email: user.email,
          tier: user.tier, subscriptionStatus: user.subscriptionStatus,
          stripeCustomerId: user.stripeCustomerId, stripeSubscriptionId: user.stripeSubscriptionId,
          cancelAtPeriodEnd: !!user.cancelAtPeriodEnd,
          subscriptionCurrentPeriodEnd: user.subscriptionCurrentPeriodEnd ? user.subscriptionCurrentPeriodEnd.toISOString() : null,
          emailVerified: !!user.emailVerifiedAt,
          emailVerifiedAt: user.emailVerifiedAt ? user.emailVerifiedAt.toISOString() : null,
          marketplaceTermsAcceptedAt: user.marketplaceTermsAcceptedAt ? user.marketplaceTermsAcceptedAt.toISOString() : null,
          marketplaceTermsVersion: user.marketplaceTermsVersion,
          createdAt: user.createdAt.toISOString(), updatedAt: user.updatedAt.toISOString(),
          suspendedAt: user.suspendedAt ? user.suspendedAt.toISOString() : null,
          suspended: !!user.suspendedAt, isPlatformAdmin: user.isPlatformAdmin,
          companyId: user.companyId, companyName, activeSessionCount: sessionRows.length,
        },
        listings: listingRows.map((row) => ({ id: row.id, title: row.title, moderationStatus: row.moderationStatus, flagCount: flagCounts.get(row.id) ?? 0, createdAt: row.createdAt.toISOString() })),
        flagsFiled: { count: filedCount, recent: filedRecent.map((row) => ({ id: row.id, listingId: row.listingId, listingTitle: row.listingTitle, reason: row.reason, createdAt: row.createdAt.toISOString() })) },
        sessions: sessionRows.map((row) => ({ id: row.id, userAgent: row.userAgent, lastSeenAt: row.lastSeenAt.toISOString(), createdAt: row.createdAt.toISOString() })),
        audit: auditRows.map((row) => ({ id: row.id, action: row.action, adminName: row.adminName ?? "System", details: row.details, createdAt: row.createdAt.toISOString() })),
      };
    },
  }),
  adminUserSetTier: defineAction({
    request: z.object({ userId: z.number().int().positive(), tier: z.enum(["free", "premium"]) }),
    response: z.object({ ok: z.literal(true), tier: z.string(), subscriptionStatus: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; tier: string; subscriptionStatus: string }> {
      const { admin } = await requirePlatformAdmin(ctx);
      const db = platformDb(ctx); const now = new Date();
      const user = (await db.select({ id: schema.authUsers.id, name: schema.authUsers.name, email: schema.authUsers.email }).from(schema.authUsers).where(eq(schema.authUsers.id, args.userId)).limit(1))[0];
      if (!user) throw new Error("User not found.");
      // Manual grant: "manual" marks it as admin-granted so it is never
      // confused with a Stripe-managed subscription. Stripe itself is untouched.
      const subscriptionStatus = args.tier === "premium" ? "manual" : "inactive";
      await db.update(schema.authUsers).set({ tier: args.tier, subscriptionStatus, cancelAtPeriodEnd: false, updatedAt: now }).where(eq(schema.authUsers.id, args.userId));
      await logAdminAction(db, admin.id, args.tier === "premium" ? "user.tier_grant_premium" : "user.tier_revoke_premium", "auth_user", String(user.id), `${user.name} <${user.email}> → ${args.tier}`);
      ctx.invalidateQueries();
      return { ok: true, tier: args.tier, subscriptionStatus };
    },
  }),
  adminUserRevokeSessions: defineAction({
    request: z.object({ userId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true), revoked: z.number() }),
    async handler(ctx, args): Promise<{ ok: true; revoked: number }> {
      const { admin } = await requireTeamRole(ctx, "admin", "support");
      const db = platformDb(ctx); const now = new Date();
      if (admin.id === args.userId) throw new Error("You cannot revoke your own sessions from here.");
      const user = (await db.select({ id: schema.authUsers.id, name: schema.authUsers.name, email: schema.authUsers.email }).from(schema.authUsers).where(eq(schema.authUsers.id, args.userId)).limit(1))[0];
      if (!user) throw new Error("User not found.");
      const active = await db.select({ id: schema.authSessions.id }).from(schema.authSessions).where(and(eq(schema.authSessions.userId, args.userId), isNull(schema.authSessions.revokedAt)));
      if (active.length) await db.update(schema.authSessions).set({ revokedAt: now }).where(and(eq(schema.authSessions.userId, args.userId), isNull(schema.authSessions.revokedAt)));
      await logAdminAction(db, admin.id, "user.sessions_revoked", "auth_user", String(user.id), `${user.name} <${user.email}> — ${active.length} session${active.length === 1 ? "" : "s"} revoked`);
      ctx.invalidateQueries();
      return { ok: true, revoked: active.length };
    },
  }),
  adminUserSuspend: defineAction({
    request: z.object({ userId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const { admin } = await requireTeamRole(ctx, "admin", "support");
      const db = platformDb(ctx); const now = new Date();
      const user = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.id, args.userId)).limit(1))[0];
      if (!user) throw new Error("User not found.");
      if (user.id === admin.id) throw new Error("You can't suspend your own account.");
      await db.update(schema.authUsers).set({ suspendedAt: now, updatedAt: now }).where(eq(schema.authUsers.id, user.id));
      // Terminate all existing sessions immediately.
      await db.update(schema.authSessions).set({ revokedAt: now }).where(and(eq(schema.authSessions.userId, user.id), isNull(schema.authSessions.revokedAt)));
      await logAdminAction(db, admin.id, "user.suspend", "auth_user", String(user.id), `${user.name} <${user.email}>`);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
  adminUserUnsuspend: defineAction({
    request: z.object({ userId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const { admin } = await requireTeamRole(ctx, "admin", "support");
      const db = platformDb(ctx); const now = new Date();
      const user = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.id, args.userId)).limit(1))[0];
      if (!user) throw new Error("User not found.");
      await db.update(schema.authUsers).set({ suspendedAt: null, updatedAt: now }).where(eq(schema.authUsers.id, user.id));
      await logAdminAction(db, admin.id, "user.unsuspend", "auth_user", String(user.id), `${user.name} <${user.email}>`);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
  adminRefundPreview: defineAction({
    request: z.object({ email: z.string().trim().email().max(200) }),
    response: z.object({
      user: z.object({ id: z.number(), name: z.string(), email: z.string(), stripeCustomerId: z.string().nullable() }).nullable(),
      charges: z.array(z.object({ id: z.string(), amount: z.number(), amountRefunded: z.number(), currency: z.string(), created: z.number(), status: z.string(), description: z.string().nullable() })),
    }),
    async handler(ctx, args) {
      await requirePlatformAdmin(ctx);
      const db = platformDb(ctx);
      const user = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.email, normalizedEmail(args.email))).limit(1))[0];
      if (!user) return { user: null, charges: [] };
      const payload = { id: user.id, name: user.name, email: user.email, stripeCustomerId: user.stripeCustomerId };
      if (!user.stripeCustomerId) return { user: payload, charges: [] };
      const result = await ctx.executePrivileged(privileged.listStripeCharges, { customerId: user.stripeCustomerId, limit: 10 });
      return { user: payload, charges: result.charges };
    },
  }),
  adminRefund: defineAction({
    request: z.object({ chargeId: z.string().trim().min(1).max(200), amountCents: z.number().int().positive().max(10_000_000).optional(), reason: z.string().trim().max(500).default("") }),
    response: z.object({ id: z.string(), amount: z.number(), currency: z.string(), status: z.string() }),
    async handler(ctx, args) {
      const { admin } = await requirePlatformAdmin(ctx);
      const db = platformDb(ctx);
      const refund = await ctx.executePrivileged(privileged.issueStripeRefund, { chargeId: args.chargeId, amountCents: args.amountCents, reason: args.reason });
      await logAdminAction(db, admin.id, "stripe.refund", "stripe_charge", args.chargeId, `Refund ${refund.id}: ${(refund.amount / 100).toFixed(2)} ${refund.currency.toUpperCase()}${args.reason ? ` — ${args.reason}` : ""}`);
      ctx.invalidateQueries();
      return refund;
    },
  }),
  adminSettingsGet: defineAction({
    request: z.object({}),
    response: z.object({
      settings: z.record(z.string(), z.string()),
      defs: z.array(z.object({ key: z.string(), type: z.enum(["boolean", "int", "text"]), labelEn: z.string(), labelEs: z.string(), min: z.number().optional(), max: z.number().optional(), maxLength: z.number().optional() })),
    }),
    async handler(ctx) {
      await requirePlatformAdmin(ctx);
      const db = platformDb(ctx);
      const rows = await db.select().from(schema.platformSettings);
      const settings: Record<string, string> = {};
      for (const row of rows) settings[row.key] = row.value;
      const defs = Object.entries(PLATFORM_SETTING_DEFS).map(([key, def]) => ({
        key, type: def.type as "boolean" | "int" | "text", labelEn: def.labelEn, labelEs: def.labelEs,
        ...(def.min !== undefined ? { min: def.min } : {}),
        ...(def.max !== undefined ? { max: def.max } : {}),
        ...(def.maxLength !== undefined ? { maxLength: def.maxLength } : {}),
      }));
      return { settings, defs };
    },
  }),
  adminSettingsSet: defineAction({
    request: z.object({ key: z.enum(Object.keys(PLATFORM_SETTING_DEFS) as [string, ...string[]]), value: z.string().trim().max(2000) }),
    response: z.object({ ok: z.literal(true), key: z.string(), value: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; key: string; value: string }> {
      const { admin } = await requirePlatformAdmin(ctx);
      const db = platformDb(ctx); const now = new Date();
      const value = normalizePlatformSetting(args.key, args.value);
      const existing = (await db.select({ key: schema.platformSettings.key }).from(schema.platformSettings).where(eq(schema.platformSettings.key, args.key)).limit(1))[0];
      if (existing) await db.update(schema.platformSettings).set({ value, updatedAt: now }).where(eq(schema.platformSettings.key, args.key));
      else await db.insert(schema.platformSettings).values({ key: args.key, value, updatedAt: now });
      await logAdminAction(db, admin.id, "settings.update", "platform_setting", args.key, `${args.key} = ${value}`);
      ctx.invalidateQueries();
      return { ok: true, key: args.key, value };
    },
  }),
  adminAuditLog: defineAction({
    request: z.object({ page: z.number().int().min(1).default(1), pageSize: z.number().int().min(1).max(100).default(25), action: z.string().trim().max(80).default(""), actorId: z.number().int().positive().nullable().default(null), since: z.string().max(30).default(""), until: z.string().max(30).default("") }),
    response: z.object({
      entries: z.array(z.object({ id: z.number(), adminUserId: z.number(), adminName: z.string(), action: z.string(), targetType: z.string(), targetId: z.string(), details: z.string(), createdAt: z.string() })),
      total: z.number(), page: z.number(), pageSize: z.number(),
    }),
    async handler(ctx, args) {
      await requirePlatformAdmin(ctx);
      const db = platformDb(ctx);
      const conditions = [];
      if (args.action) conditions.push(like(schema.adminAuditLog.action, `%${args.action.replace(/[%_]/g, "")}%`));
      if (args.actorId) conditions.push(eq(schema.adminAuditLog.adminUserId, args.actorId));
      const sinceMs = Date.parse(args.since);
      if (args.since && Number.isFinite(sinceMs)) conditions.push(gte(schema.adminAuditLog.createdAt, new Date(sinceMs)));
      const untilMs = Date.parse(args.until);
      if (args.until && Number.isFinite(untilMs)) conditions.push(lte(schema.adminAuditLog.createdAt, new Date(untilMs)));
      const where = conditions.length ? and(...conditions) : undefined;
      const total = (await db.select({ n: sql<number>`count(*)` }).from(schema.adminAuditLog).where(where))[0]?.n ?? 0;
      const page = await db.select().from(schema.adminAuditLog).where(where).orderBy(desc(schema.adminAuditLog.createdAt), desc(schema.adminAuditLog.id)).limit(args.pageSize).offset((args.page - 1) * args.pageSize);
      const adminIds = [...new Set(page.map((row) => row.adminUserId))];
      const admins = adminIds.length ? await db.select({ id: schema.authUsers.id, name: schema.authUsers.name }).from(schema.authUsers).where(inArray(schema.authUsers.id, adminIds)) : [];
      const nameById = new Map(admins.map((row) => [row.id, row.name]));
      return {
        entries: page.map((row) => ({
          id: row.id, adminUserId: row.adminUserId, adminName: nameById.get(row.adminUserId) || `User ${row.adminUserId}`,
          action: row.action, targetType: row.targetType, targetId: row.targetId, details: row.details,
          createdAt: row.createdAt.toISOString(),
        })),
        total, page: args.page, pageSize: args.pageSize,
      };
    },
  }),
  // ---------------------------------------------------------------------------
  // Platform support inbox: two-way chat between Crewkat users and Danny.
  // Reports arrive server-side here (the old in-app form wrote to the
  // device's local support_reports table, which no one ever saw). Replies are
  // plain conversation bubbles — deliberately no read receipts; the only
  // unread signal is Danny's inbox badge.
  // ---------------------------------------------------------------------------
  // Support screenshots (Danny 2026-10-18): the Settings report form uploads
  // each image through this action first (same base64 + blob-store pattern as
  // addPhoto / uploadLogo), then passes the returned keys to
  // submitPlatformSupportReport. Keys are namespaced per user so a report can
  // only ever attach its author's own uploads.
  uploadSupportScreenshot: defineAction({
    request: z.object({ filename: z.string().min(1).max(240), contentType: z.enum(["image/jpeg", "image/png", "image/webp"]), dataBase64: z.string().min(1).max(14_000_000) }),
    response: z.object({ key: z.string() }),
    async handler(ctx, args) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const user = (await db.select({ id: schema.authUsers.id }).from(schema.authUsers).where(eq(schema.authUsers.id, identity.workspaceUserId)).limit(1))[0];
      if (!user) throw new Error("Sign in to continue.");
      const safeName = args.filename.replace(/[^a-zA-Z0-9._-]/g, "-");
      const key = `support-screenshots/${user.id}/${crypto.randomUUID()}-${safeName}`;
      await ctx.blobs.put(key, Buffer.from(args.dataBase64, "base64"), { contentType: args.contentType });
      return { key };
    },
  }),
  submitPlatformSupportReport: defineAction({
    request: z.object({ kind: z.enum(["support", "problem", "question", "general", "feature"]), subject: z.string().trim().min(1).max(160), message: z.string().trim().min(1).max(5000), language: languageSchema, screenshots: z.array(z.string().min(1).max(300)).max(4).default([]) }),
    response: z.object({ id: z.number(), sentAt: z.string() }),
    async handler(ctx, args) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const user = (await db.select({ id: schema.authUsers.id, name: schema.authUsers.name, email: schema.authUsers.email }).from(schema.authUsers).where(eq(schema.authUsers.id, identity.workspaceUserId)).limit(1))[0];
      if (!user) throw new Error("Sign in to continue.");
      // Zod caps the array at 4 through the runtime; re-check here so direct
      // handler calls behave the same, and only accept keys this user
      // uploaded (their `support-screenshots/<userId>/` namespace).
      const screenshots = args.screenshots ?? [];
      if (screenshots.length > 4) throw new Error("Attach at most 4 screenshots.");
      const ownPrefix = `support-screenshots/${user.id}/`;
      if (screenshots.some((key) => typeof key !== "string" || !key.startsWith(ownPrefix))) throw new Error("Those screenshots could not be attached.");
      const now = new Date();
      const made = (await db.insert(schema.platformSupportReports).values({ userId: user.id, userName: user.name, userEmail: user.email, kind: args.kind, subject: args.subject, message: args.message, screenshotKeysJson: JSON.stringify(screenshots), language: args.language, status: "open", isUnread: true, createdAt: now, updatedAt: now }).returning({ id: schema.platformSupportReports.id }))[0];
      if (!made) throw new Error("The report could not be sent.");
      ctx.invalidateQueries();
      return { id: made.id, sentAt: now.toISOString() };
    },
  }),
  platformSupportInbox: defineAction({
    request: z.object({
      status: z.enum(["open", "resolved", "all"]).default("all"),
      priority: z.enum(["low", "normal", "high", "urgent", "all"]).default("all"),
      assignedTo: z.union([z.number().int().positive(), z.null(), z.literal("all")]).default("all"),
      search: z.string().trim().max(120).default(""),
    }),
    response: z.object({
      reports: z.array(z.object({ id: z.number(), userName: z.string(), userEmail: z.string(), kind: z.string(), subject: z.string(), message: z.string(), language: z.string(), status: z.string(), isUnread: z.boolean(), replyCount: z.number(), lastReplyAt: z.string().nullable(), createdAt: z.string(), resolvedAt: z.string().nullable(), priority: z.string(), assignedTo: z.object({ id: z.number(), name: z.string() }).nullable(), noteCount: z.number() })),
      unreadCount: z.number(),
    }),
    async handler(ctx, args) {
      await requireTeamRole(ctx, "admin", "support");
      const db = platformDb(ctx);
      // zod defaults apply through the action runtime; default again here so
      // direct .handler() calls with partial args behave the same.
      const status = args.status ?? "all";
      const priority = args.priority ?? "all";
      // NB: null is a meaningful filter here (unassigned), so only undefined
      // falls back to "all".
      const assignedTo = args.assignedTo === undefined ? "all" : args.assignedTo;
      const search = args.search ?? "";
      const conditions = [];
      if (status !== "all") conditions.push(eq(schema.platformSupportReports.status, status));
      if (priority !== "all") conditions.push(eq(schema.platformSupportReports.priority, priority));
      if (assignedTo === null) conditions.push(isNull(schema.platformSupportReports.assignedTo));
      else if (assignedTo !== "all") conditions.push(eq(schema.platformSupportReports.assignedTo, assignedTo));
      if (search) {
        // Strip LIKE wildcards so the search is a literal substring match.
        const pattern = `%${search.replace(/[%_\\]/g, "")}%`;
        conditions.push(or(
          like(schema.platformSupportReports.subject, pattern),
          like(schema.platformSupportReports.message, pattern),
          like(schema.platformSupportReports.userName, pattern),
          like(schema.platformSupportReports.userEmail, pattern),
        ));
      }
      const reports = await db.select().from(schema.platformSupportReports)
        .where(conditions.length ? and(...conditions) : undefined)
        .orderBy(desc(schema.platformSupportReports.createdAt), desc(schema.platformSupportReports.id));
      const reportIds = reports.map((r) => r.id);
      const replyRows = reportIds.length ? await db.select().from(schema.platformSupportReplies).where(inArray(schema.platformSupportReplies.reportId, reportIds)) : [];
      const countByReport = new Map<number, number>();
      const lastAtByReport = new Map<number, Date>();
      for (const reply of replyRows) {
        countByReport.set(reply.reportId, (countByReport.get(reply.reportId) ?? 0) + 1);
        const prev = lastAtByReport.get(reply.reportId);
        if (!prev || reply.createdAt > prev) lastAtByReport.set(reply.reportId, reply.createdAt);
      }
      const noteRows = reportIds.length ? await db.select({ reportId: schema.platformSupportNotes.reportId }).from(schema.platformSupportNotes).where(inArray(schema.platformSupportNotes.reportId, reportIds)) : [];
      const noteCountByReport = new Map<number, number>();
      for (const note of noteRows) noteCountByReport.set(note.reportId, (noteCountByReport.get(note.reportId) ?? 0) + 1);
      const assigneeIds = [...new Set(reports.map((r) => r.assignedTo).filter((id): id is number => id != null))];
      const assigneeRows = assigneeIds.length ? await db.select({ id: schema.authUsers.id, name: schema.authUsers.name }).from(schema.authUsers).where(inArray(schema.authUsers.id, assigneeIds)) : [];
      const assigneeNameById = new Map(assigneeRows.map((a) => [a.id, a.name]));
      return {
        reports: reports.map((r) => ({
          id: r.id, userName: r.userName, userEmail: r.userEmail, kind: r.kind, subject: r.subject, message: r.message,
          language: r.language, status: r.status, isUnread: r.isUnread,
          replyCount: countByReport.get(r.id) ?? 0, lastReplyAt: lastAtByReport.get(r.id)?.toISOString() ?? null,
          createdAt: r.createdAt.toISOString(), resolvedAt: r.resolvedAt?.toISOString() ?? null,
          priority: r.priority,
          assignedTo: r.assignedTo != null ? { id: r.assignedTo, name: assigneeNameById.get(r.assignedTo) ?? `User ${r.assignedTo}` } : null,
          noteCount: noteCountByReport.get(r.id) ?? 0,
        })),
        unreadCount: reports.filter((r) => r.isUnread).length,
      };
    },
  }),
  platformSupportThread: defineAction({
    request: z.object({ reportId: z.number().int().positive() }),
    response: z.object({
      report: z.object({ id: z.number(), userName: z.string(), userEmail: z.string(), kind: z.string(), subject: z.string(), message: z.string(), screenshots: z.array(z.object({ key: z.string(), url: z.string().nullable() })), language: z.string(), status: z.string(), isUnread: z.boolean(), createdAt: z.string(), resolvedAt: z.string().nullable(), priority: z.string(), assignedTo: z.object({ id: z.number(), name: z.string() }).nullable() }),
      replies: z.array(z.object({ id: z.number(), sender: z.string(), message: z.string(), createdAt: z.string() })),
    }),
    async handler(ctx, args) {
      await requireTeamRole(ctx, "admin", "support");
      const db = platformDb(ctx);
      const report = (await db.select().from(schema.platformSupportReports).where(eq(schema.platformSupportReports.id, args.reportId)).limit(1))[0];
      if (!report) throw new Error("Report not found.");
      const assignee = report.assignedTo != null
        ? (await db.select({ id: schema.authUsers.id, name: schema.authUsers.name }).from(schema.authUsers).where(eq(schema.authUsers.id, report.assignedTo)).limit(1))[0]
        : undefined;
      const replies = await db.select().from(schema.platformSupportReplies).where(eq(schema.platformSupportReplies.reportId, report.id)).orderBy(schema.platformSupportReplies.createdAt, schema.platformSupportReplies.id);
      return {
        report: { id: report.id, userName: report.userName, userEmail: report.userEmail, kind: report.kind, subject: report.subject, message: report.message, screenshots: await hydrateScreenshots(ctx, report.screenshotKeysJson), language: report.language, status: report.status, isUnread: report.isUnread, createdAt: report.createdAt.toISOString(), resolvedAt: report.resolvedAt?.toISOString() ?? null, priority: report.priority, assignedTo: assignee ? { id: assignee.id, name: assignee.name } : null },
        replies: replies.map((r) => ({ id: r.id, sender: r.sender, message: r.message, createdAt: r.createdAt.toISOString() })),
      };
    },
  }),
  replyToSupportReport: defineAction({
    request: z.object({ reportId: z.number().int().positive(), message: z.string().trim().min(1).max(5000) }),
    response: z.object({ id: z.number(), sender: z.string(), message: z.string(), createdAt: z.string() }),
    async handler(ctx, args) {
      const { admin } = await requireTeamRole(ctx, "admin", "support");
      const db = platformDb(ctx);
      const report = (await db.select().from(schema.platformSupportReports).where(eq(schema.platformSupportReports.id, args.reportId)).limit(1))[0];
      if (!report) throw new Error("Report not found.");
      const now = new Date();
      const made = (await db.insert(schema.platformSupportReplies).values({ reportId: report.id, sender: "admin", message: args.message, createdAt: now }).returning({ id: schema.platformSupportReplies.id }))[0];
      if (!made) throw new Error("The reply could not be sent.");
      // Danny read the thread by replying — clear the unread flag, stay open.
      await db.update(schema.platformSupportReports).set({ isUnread: false, updatedAt: now }).where(eq(schema.platformSupportReports.id, report.id));
      await logAdminAction(db, admin.id, "support.reply", "platform_support_report", String(report.id), `${report.userName} <${report.userEmail}> — ${report.subject}`);
      // Best-effort user notification — never fail the reply if push fails.
      try {
        await sendPushToUser(db, report.userId, {
          titleEn: "Crewkat support", titleEs: "Soporte de Crewkat",
          bodyEn: args.message.slice(0, 120), bodyEs: args.message.slice(0, 120),
        });
      } catch { /* push is optional; the reply is already saved */ }
      ctx.invalidateQueries();
      return { id: made.id, sender: "admin", message: args.message, createdAt: now.toISOString() };
    },
  }),
  updatePlatformSupportReport: defineAction({
    request: z.object({ id: z.number().int().positive(), status: z.enum(["open", "resolved"]), isUnread: z.boolean() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const { admin } = await requireTeamRole(ctx, "admin", "support");
      const db = platformDb(ctx);
      const now = new Date();
      const current = (await db.select().from(schema.platformSupportReports).where(eq(schema.platformSupportReports.id, args.id)).limit(1))[0];
      if (!current) throw new Error("Report not found.");
      await db.update(schema.platformSupportReports).set({ status: args.status, isUnread: args.isUnread, resolvedAt: args.status === "resolved" ? now : null, updatedAt: now }).where(eq(schema.platformSupportReports.id, args.id));
      await logAdminAction(db, admin.id, args.status === "resolved" ? "support.resolve" : "support.reopen", "platform_support_report", String(args.id), `${current.userName} <${current.userEmail}> — ${current.subject}`);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
  userSupportThreads: defineAction({
    request: z.object({}),
    response: z.object({
      threads: z.array(z.object({
        id: z.number(), kind: z.string(), subject: z.string(), message: z.string(), status: z.string(),
        replyCount: z.number(), lastReply: z.object({ sender: z.string(), message: z.string(), createdAt: z.string() }).nullable(),
        createdAt: z.string(), updatedAt: z.string(),
      })),
    }),
    async handler(ctx) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const reports = await db.select().from(schema.platformSupportReports).where(eq(schema.platformSupportReports.userId, identity.workspaceUserId)).orderBy(desc(schema.platformSupportReports.createdAt), desc(schema.platformSupportReports.id));
      const reportIds = reports.map((r) => r.id);
      const replyRows = reportIds.length ? await db.select().from(schema.platformSupportReplies).where(inArray(schema.platformSupportReplies.reportId, reportIds)) : [];
      const byReport = new Map<number, { id: number; sender: string; message: string; createdAt: Date }[]>();
      for (const reply of replyRows) {
        const list = byReport.get(reply.reportId) ?? [];
        list.push({ id: reply.id, sender: reply.sender, message: reply.message, createdAt: reply.createdAt });
        byReport.set(reply.reportId, list);
      }
      return {
        threads: reports.map((r) => {
          const replies = (byReport.get(r.id) ?? []).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
          const latest = replies[0] ?? null;
          return {
            id: r.id, kind: r.kind, subject: r.subject, message: r.message, status: r.status,
            replyCount: replies.length,
            lastReply: latest ? { sender: latest.sender, message: latest.message.slice(0, 120), createdAt: latest.createdAt.toISOString() } : null,
            createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
          };
        }),
      };
    },
  }),
  userSupportThread: defineAction({
    request: z.object({ reportId: z.number().int().positive() }),
    response: z.object({
      report: z.object({ id: z.number(), kind: z.string(), subject: z.string(), message: z.string(), screenshots: z.array(z.object({ key: z.string(), url: z.string().nullable() })), status: z.string(), createdAt: z.string() }),
      replies: z.array(z.object({ id: z.number(), sender: z.string(), message: z.string(), createdAt: z.string() })),
    }),
    async handler(ctx, args) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const report = (await db.select().from(schema.platformSupportReports).where(eq(schema.platformSupportReports.id, args.reportId)).limit(1))[0];
      // Ownership check: users can only ever see their own reports.
      if (!report || report.userId !== identity.workspaceUserId) throw new Error("Report not found.");
      const replies = await db.select().from(schema.platformSupportReplies).where(eq(schema.platformSupportReplies.reportId, report.id)).orderBy(schema.platformSupportReplies.createdAt, schema.platformSupportReplies.id);
      return {
        report: { id: report.id, kind: report.kind, subject: report.subject, message: report.message, screenshots: await hydrateScreenshots(ctx, report.screenshotKeysJson), status: report.status, createdAt: report.createdAt.toISOString() },
        replies: replies.map((r) => ({ id: r.id, sender: r.sender, message: r.message, createdAt: r.createdAt.toISOString() })),
      };
    },
  }),
  replyToOwnSupportReport: defineAction({
    request: z.object({ reportId: z.number().int().positive(), message: z.string().trim().min(1).max(5000) }),
    response: z.object({ id: z.number(), sender: z.string(), message: z.string(), createdAt: z.string() }),
    async handler(ctx, args) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const report = (await db.select().from(schema.platformSupportReports).where(eq(schema.platformSupportReports.id, args.reportId)).limit(1))[0];
      // Ownership check: users can only reply on their own reports.
      if (!report || report.userId !== identity.workspaceUserId) throw new Error("Report not found.");
      const now = new Date();
      const made = (await db.insert(schema.platformSupportReplies).values({ reportId: report.id, sender: "user", message: args.message, createdAt: now }).returning({ id: schema.platformSupportReplies.id }))[0];
      if (!made) throw new Error("The reply could not be sent.");
      // Flag it unread so Danny's inbox badge picks it up.
      await db.update(schema.platformSupportReports).set({ isUnread: true, updatedAt: now }).where(eq(schema.platformSupportReports.id, report.id));
      ctx.invalidateQueries();
      return { id: made.id, sender: "user", message: args.message, createdAt: now.toISOString() };
    },
  }),
  submitSupportReport: defineAction({ request: z.object({ kind: z.enum(["support", "problem", "question", "general", "feature"]), subject: z.string().trim().min(1).max(160), message: z.string().trim().min(1).max(5000), language: languageSchema }), response: z.object({ id: z.number(), sentAt: z.string() }), async handler(ctx, args) { const now = new Date(); const rows = await ctx.db<typeof schema>().insert(schema.supportReports).values({ ...args, status: "open", isUnread: true, createdAt: now, updatedAt: now }).returning({ id: schema.supportReports.id }); const made = rows[0]; if (!made) throw new Error("The report could not be saved."); ctx.invalidateQueries(); return { id: made.id, sentAt: now.toISOString() }; }}),

  getSettings: defineAction({ request: z.object({}), response: settingsSchema, async handler(ctx) { const rows = await ctx.db<typeof schema>().select().from(schema.settings).where(eq(schema.settings.companyId, workspaceIdentity(ctx).workspaceCompanyId)).limit(1); const row = rows[0]; if (!row) return { companyName: "", licenseNumber: "", phone: "", email: "", website: "", address: "", profileDescription: "", services: "", serviceArea: "", facebookUrl: "", instagramUrl: "", youtubeUrl: "", reviewUrl: "", paymentInstructions: "", quoteFollowUpDays: 3, offersFreeEstimates: true, socialWatermark: true, language: "en" as const, accentColor: "#1f5a4a", themeMode: "light" as const, uiAccent: "orange" as const, defaultQuoteTheme: "classic" as const, defaultDocumentFont: "Inter" as const, defaultShowTaxLine: true, defaultShowDiscountLine: true, defaultShowPaidLine: true, defaultShowPaymentTerms: true, defaultShowFooterNotes: true, defaultShowLogo: true, defaultShowCompanyInfo: true, defaultCustomizeJson: "{}", defaultFootnote: "", warrantyTerms: "", hourlyCostRate: "0", lateFeeType: "percent" as const, lateFeeValue: "0", lateFeeGraceDays: 0, costAlertPercent: 80, paymentRemindersEnabled: true, onlineSignatureEnabled: true, overdueInvoiceRemindersEnabled: true, overdueReminderDays: 3, invoiceGroupBy: "creation_date" as const, addShippingAddress: false, addJobSiteAddress: true, convertToQuote: false, notificationsEnabled: true, notifyNewMessage: true, notifyDocSigned: true, notifyInvoiceViewed: true, notifyEstimateViewed: true, notifyContractViewed: true, reviewRequestsEnabled: false, reviewRequestDelayDays: 3, weeklyProgressEnabled: false, simpleMode: true, logoUrl: null, coverUrl: null }; return { companyName: row.companyName, licenseNumber: row.licenseNumber, phone: row.phone, email: row.email, website: row.website, address: row.address, profileDescription: row.profileDescription, services: row.services ?? "", serviceArea: row.serviceArea, facebookUrl: row.facebookUrl, instagramUrl: row.instagramUrl, youtubeUrl: row.youtubeUrl, reviewUrl: row.reviewUrl, paymentInstructions: row.paymentInstructions, quoteFollowUpDays: row.quoteFollowUpDays, offersFreeEstimates: row.offersFreeEstimates, socialWatermark: row.socialWatermark, language: row.language, accentColor: row.accentColor, themeMode: row.themeMode, uiAccent: row.uiAccent, defaultQuoteTheme: row.defaultQuoteTheme, defaultDocumentFont: row.defaultDocumentFont, defaultShowTaxLine: row.defaultShowTaxLine, defaultShowDiscountLine: row.defaultShowDiscountLine, defaultShowPaidLine: row.defaultShowPaidLine, defaultShowPaymentTerms: row.defaultShowPaymentTerms, defaultShowFooterNotes: row.defaultShowFooterNotes, defaultShowLogo: row.defaultShowLogo, defaultShowCompanyInfo: row.defaultShowCompanyInfo, defaultCustomizeJson: row.defaultCustomizeJson, defaultFootnote: row.defaultFootnote, warrantyTerms: row.warrantyTerms, hourlyCostRate: row.hourlyCostRate, lateFeeType: row.lateFeeType, lateFeeValue: row.lateFeeValue, lateFeeGraceDays: row.lateFeeGraceDays, costAlertPercent: row.costAlertPercent, paymentRemindersEnabled: row.paymentRemindersEnabled, onlineSignatureEnabled: row.onlineSignatureEnabled, overdueInvoiceRemindersEnabled: row.overdueInvoiceRemindersEnabled, overdueReminderDays: row.overdueReminderDays, invoiceGroupBy: row.invoiceGroupBy, addShippingAddress: row.addShippingAddress, addJobSiteAddress: row.addJobSiteAddress, convertToQuote: row.convertToQuote, notificationsEnabled: row.notificationsEnabled, notifyNewMessage: row.notifyNewMessage, notifyDocSigned: row.notifyDocSigned, notifyInvoiceViewed: row.notifyInvoiceViewed, notifyEstimateViewed: row.notifyEstimateViewed, notifyContractViewed: row.notifyContractViewed, reviewRequestsEnabled: row.reviewRequestsEnabled, reviewRequestDelayDays: row.reviewRequestDelayDays, weeklyProgressEnabled: row.weeklyProgressEnabled, simpleMode: row.simpleMode, logoUrl: row.logoBlobKey ? await ctx.blobs.getUrl(row.logoBlobKey) : null, coverUrl: row.coverBlobKey ? await ctx.blobs.getUrl(row.coverBlobKey) : null }; }}),
  updateSettings: defineAction({ request: settingsInputSchema, response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = platformDb(ctx); const rows = await db.select({ id: schema.settings.id }).from(schema.settings).where(eq(schema.settings.companyId, workspaceIdentity(ctx).workspaceCompanyId)).limit(1); if (rows[0]) await db.update(schema.settings).set({ ...args, hourlyCostRate: normalizeMoney(args.hourlyCostRate, "0.00"), lateFeeValue: normalizeMoney(args.lateFeeValue, "0.00"), updatedAt: new Date() }).where(eq(schema.settings.companyId, workspaceIdentity(ctx).workspaceCompanyId)); else await db.insert(schema.settings).values({ ...args, hourlyCostRate: normalizeMoney(args.hourlyCostRate, "0.00"), lateFeeValue: normalizeMoney(args.lateFeeValue, "0.00"), updatedAt: new Date() }); ctx.invalidateQueries(); return { ok: true }; }}),
  updateAppearance: defineAction({ request: z.object({ themeMode: z.enum(["light", "dark", "system"]), uiAccent: z.enum(["orange", "blue", "green", "purple", "red"]) }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const companyId = workspaceIdentity(ctx).workspaceCompanyId; const db = platformDb(ctx); const rows = await db.select({ id: schema.settings.id }).from(schema.settings).where(eq(schema.settings.companyId, companyId)).limit(1); if (rows[0]) await db.update(schema.settings).set({ themeMode: args.themeMode, uiAccent: args.uiAccent, updatedAt: new Date() }).where(eq(schema.settings.companyId, companyId)); else await db.insert(schema.settings).values({ companyId, companyName: "", themeMode: args.themeMode, uiAccent: args.uiAccent, updatedAt: new Date() }); ctx.invalidateQueries(); return { ok: true }; }}),
  uploadLogo: defineAction({ request: z.object({ filename: z.string().min(1).max(240), contentType: z.enum(["image/jpeg", "image/png"]), dataBase64: z.string().min(1).max(10_000_000) }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = platformDb(ctx); const rows = await db.select().from(schema.settings).where(eq(schema.settings.companyId, workspaceIdentity(ctx).workspaceCompanyId)).limit(1); const old = rows[0]; const key = `branding/${crypto.randomUUID()}-${args.filename.replace(/[^a-zA-Z0-9._-]/g, "-")}`; await ctx.blobs.put(key, Buffer.from(args.dataBase64, "base64"), { contentType: args.contentType }); if (old) await db.update(schema.settings).set({ logoBlobKey: key, updatedAt: new Date() }).where(eq(schema.settings.companyId, workspaceIdentity(ctx).workspaceCompanyId)); else await db.insert(schema.settings).values({ companyName: "", logoBlobKey: key, updatedAt: new Date() }); if (old?.logoBlobKey) await ctx.blobs.delete(old.logoBlobKey); ctx.invalidateQueries(); return { ok: true }; }}),
  uploadCompanyCover: defineAction({ request: z.object({ filename: z.string().min(1).max(240), contentType: z.enum(["image/jpeg", "image/png"]), dataBase64: z.string().min(1).max(14_000_000) }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = platformDb(ctx); const rows = await db.select().from(schema.settings).where(eq(schema.settings.companyId, workspaceIdentity(ctx).workspaceCompanyId)).limit(1); const old = rows[0]; const key = `branding/covers/${crypto.randomUUID()}-${args.filename.replace(/[^a-zA-Z0-9._-]/g, "-")}`; await ctx.blobs.put(key, Buffer.from(args.dataBase64, "base64"), { contentType: args.contentType }); if (old) await db.update(schema.settings).set({ coverBlobKey: key, updatedAt: new Date() }).where(eq(schema.settings.companyId, workspaceIdentity(ctx).workspaceCompanyId)); else await db.insert(schema.settings).values({ companyName: "", coverBlobKey: key, updatedAt: new Date() }); if (old?.coverBlobKey) await ctx.blobs.delete(old.coverBlobKey); ctx.invalidateQueries(); return { ok: true }; }}),
  // ---------------------------------------------------------------------------
  // Pinned tools on the Home screen (per-user, auth-gated).
  // ---------------------------------------------------------------------------
  pinTool: defineAction({
    request: z.object({ toolId: z.string().trim().min(1).max(80) }),
    response: z.object({ ok: z.literal(true), toolId: z.string(), position: z.number() }),
    async handler(ctx, args): Promise<{ ok: true; toolId: string; position: number }> {
      const identity = workspaceIdentity(ctx);
      const entry = TOOL_REGISTRY[args.toolId];
      if (!entry) throw new Error("That tool cannot be pinned.");
      const db = ctx.db<typeof schema>();
      const existing = (await db.select({ position: schema.userHomePins.position }).from(schema.userHomePins).where(and(eq(schema.userHomePins.userId, identity.workspaceUserId), eq(schema.userHomePins.toolId, args.toolId))).limit(1))[0];
      if (existing) return { ok: true, toolId: args.toolId, position: existing.position };
      const maxRow = (await db.select({ maxPosition: sql<number | null>`max(${schema.userHomePins.position})` }).from(schema.userHomePins).where(eq(schema.userHomePins.userId, identity.workspaceUserId)))[0];
      const position = (maxRow?.maxPosition ?? -1) + 1;
      await db.insert(schema.userHomePins).values({ userId: identity.workspaceUserId, toolId: args.toolId, position });
      ctx.invalidateQueries();
      return { ok: true, toolId: args.toolId, position };
    },
  }),
  unpinTool: defineAction({
    request: z.object({ toolId: z.string().trim().min(1).max(80) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      await db.delete(schema.userHomePins).where(and(eq(schema.userHomePins.userId, identity.workspaceUserId), eq(schema.userHomePins.toolId, args.toolId)));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
  listPinnedTools: defineAction({
    request: z.object({}),
    response: z.object({ tools: z.array(z.object({ toolId: z.string(), position: z.number(), screen: z.string(), tab: z.string().nullable(), titleEn: z.string(), titleEs: z.string(), iconPath: z.string() })) }),
    async handler(ctx) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.userHomePins).where(eq(schema.userHomePins.userId, identity.workspaceUserId)).orderBy(schema.userHomePins.position, schema.userHomePins.id);
      const tools = [];
      for (const row of rows) {
        const entry = TOOL_REGISTRY[row.toolId];
        if (!entry) continue;
        tools.push({ toolId: row.toolId, position: row.position, screen: entry.screen, tab: entry.tab, titleEn: entry.titleEn, titleEs: entry.titleEs, iconPath: entry.iconPath });
      }
      return { tools };
    },
  }),
  // -------------------------------------------------------------------------
  // Phase 2: per-job client messaging. A thread lives on the job; the
  // contractor writes from the job workspace Messages tab, the client replies
  // from their portal link (token-scoped, no login). System rows are written
  // by the server on lifecycle events (job created/completed, estimate sent).
  // -------------------------------------------------------------------------
  listJobMessages: defineAction({ request: z.object({ jobId: z.number().int().positive() }), response: z.object({ messages: z.array(z.object({ id: z.number(), jobId: z.number(), sender: z.enum(["contractor", "client", "system"]), body: z.string(), imageUrl: z.string().nullable(), voiceUrl: z.string().nullable(), voiceDurationSeconds: z.number(), createdAt: z.string() })) }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const { job } = await requireJobCompany(ctx, db, args.jobId); const rows = await db.select().from(schema.jobMessages).where(eq(schema.jobMessages.jobId, job.id)).orderBy(schema.jobMessages.createdAt, schema.jobMessages.id); return { messages: await Promise.all(rows.map((m) => jobMessageShape(ctx, m))) }; } }),
  // Build 0.5 (item 1): viewing the job thread clears the "new client
  // message" notification so the nav badge can't get stuck after the texts
  // are read. The rows are DELETED (not just marked read) so the next client
  // message creates a fresh notification via the normal dedup path.
  markJobMessagesRead: defineAction({ request: z.object({ jobId: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const db = ctx.db<typeof schema>(); const identity = workspaceIdentity(ctx); const { job } = await requireJobCompany(ctx, db, args.jobId); await db.delete(schema.userNotifications).where(and(eq(schema.userNotifications.userId, identity.workspaceUserId), eq(schema.userNotifications.link, `job:${job.id}:messages`))); ctx.invalidateQueries(); return { ok: true }; } }),
  sendJobMessage: defineAction({ request: z.object({ jobId: z.number().int().positive(), body: z.string().trim().max(4000).default(""), imageDataBase64: z.string().max(15_000_000).default(""), imageFilename: z.string().max(240).default(""), imageContentType: z.enum(["image/jpeg", "image/png", "image/webp", "image/gif"]).default("image/jpeg"), voiceDataBase64: z.string().max(20_000_000).default(""), voiceFilename: z.string().max(240).default(""), voiceDurationSeconds: z.number().int().min(0).max(600).default(0) }), response: z.object({ id: z.number() }), async handler(ctx, args) { if (!args.body && !args.imageDataBase64 && !args.voiceDataBase64) throw new Error("Write a message or attach a photo or voice note."); const db = ctx.db<typeof schema>(); const { job } = await requireJobCompany(ctx, db, args.jobId); let imageBlobKey: string | null = null; if (args.imageDataBase64) { imageBlobKey = `job-messages/${job.id}/${crypto.randomUUID()}`; await ctx.blobs.put(imageBlobKey, Buffer.from(args.imageDataBase64, "base64"), { contentType: args.imageContentType }); } let voiceBlobKey: string | null = null; if (args.voiceDataBase64) { voiceBlobKey = `job-messages/${job.id}/${crypto.randomUUID()}.webm`; await ctx.blobs.put(voiceBlobKey, Buffer.from(args.voiceDataBase64, "base64"), { contentType: "audio/webm" }); } const made = (await db.insert(schema.jobMessages).values({ jobId: job.id, sender: "contractor", body: args.body, imageBlobKey, imageFilename: args.imageFilename, imageContentType: args.imageContentType, voiceBlobKey, voiceFilename: args.voiceFilename, voiceContentType: "audio/webm", voiceDurationSeconds: args.voiceDurationSeconds, createdAt: new Date() }).returning({ id: schema.jobMessages.id }))[0]; if (!made) { if (imageBlobKey) await ctx.blobs.delete(imageBlobKey).catch(() => {}); if (voiceBlobKey) await ctx.blobs.delete(voiceBlobKey).catch(() => {}); throw new Error("The message could not be sent."); } ctx.invalidateQueries(); return { id: made.id }; } }),
  portalListJobMessages: defineAction({ request: z.object({ token: z.string().min(8).max(200) }), response: z.object({ messages: z.array(z.object({ id: z.number(), jobId: z.number(), sender: z.enum(["contractor", "client", "system"]), body: z.string(), imageUrl: z.string().nullable(), voiceUrl: z.string().nullable(), voiceDurationSeconds: z.number(), createdAt: z.string() })) }), async handler(ctx, args) { const db = ctx.db<typeof schema>(); const access = await requirePortalAccess(ctx, args.token, { logView: false }); const rows = await db.select().from(schema.jobMessages).where(and(eq(schema.jobMessages.jobId, access.jobId), inArray(schema.jobMessages.sender, ["client", "system"]))).orderBy(schema.jobMessages.createdAt, schema.jobMessages.id); return { messages: await Promise.all(rows.map((m) => jobMessageShape(ctx, m))) }; } }),
  portalSendJobMessage: defineAction({ request: z.object({ token: z.string().min(8).max(200), body: z.string().trim().max(4000).default(""), imageDataBase64: z.string().max(15_000_000).default(""), imageFilename: z.string().max(240).default(""), imageContentType: z.enum(["image/jpeg", "image/png", "image/webp", "image/gif"]).default("image/jpeg") }), response: z.object({ id: z.number() }), async handler(ctx, args) {
    if (!args.body && !args.imageDataBase64) throw new Error("Write a message or attach a photo.");
    const db = ctx.db<typeof schema>();
    const access = await requirePortalAccess(ctx, args.token, { logView: false });
    let imageBlobKey: string | null = null;
    if (args.imageDataBase64) { imageBlobKey = `job-messages/${access.jobId}/${crypto.randomUUID()}`; await ctx.blobs.put(imageBlobKey, Buffer.from(args.imageDataBase64, "base64"), { contentType: args.imageContentType }); }
    const made = (await db.insert(schema.jobMessages).values({ jobId: access.jobId, sender: "client", body: args.body, imageBlobKey, imageFilename: args.imageFilename, imageContentType: args.imageContentType, createdAt: new Date() }).returning({ id: schema.jobMessages.id }))[0];
    if (!made) { if (imageBlobKey) await ctx.blobs.delete(imageBlobKey).catch(() => {}); throw new Error("The message could not be sent."); }
    const job = (await db.select().from(schema.jobs).where(eq(schema.jobs.id, access.jobId)).limit(1))[0];
    if (job) await notifyCompanyEvent(ctx, job.companyId, "notifyNewMessage", "message", `New client message on ${job.jobType}`, `Nuevo mensaje del cliente en ${job.jobType}`, `job:${job.id}:messages`);
    ctx.invalidateQueries(); return { id: made.id };
  } }),
  // -------------------------------------------------------------------------
  // Phase 2: Marketplace Bid Board — Interested → Estimating → Submitted →
  // Won/Lost pipeline for marketplace leads, with due dates and reminders.
  // -------------------------------------------------------------------------
  listBidBoard: defineAction({ request: z.object({}), response: z.object({ items: z.array(z.object({ id: z.number(), title: z.string(), stage: bidBoardStageSchema, dueDate: z.string(), remindAt: z.string().nullable(), notes: z.string(), listingId: z.number().nullable(), requestId: z.number().nullable(), createdAt: z.string(), updatedAt: z.string() })) }), async handler(ctx) { const identity = workspaceIdentity(ctx); const db = ctx.db<typeof schema>(); const rows = await db.select().from(schema.bidBoardItems).where(eq(schema.bidBoardItems.userId, identity.workspaceUserId)).orderBy(desc(schema.bidBoardItems.updatedAt)); return { items: rows.map((r) => ({ id: r.id, title: r.title, stage: r.stage, dueDate: r.dueDate, remindAt: r.remindAt ? r.remindAt.toISOString() : null, notes: r.notes, listingId: r.listingId, requestId: r.requestId, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString() })) }; } }),
  saveBidBoardItem: defineAction({ request: z.object({ id: z.number().int().positive().nullable().default(null), title: z.string().trim().min(1).max(200), listingId: z.number().int().positive().nullable().default(null), requestId: z.number().int().positive().nullable().default(null), stage: bidBoardStageSchema.default("interested"), dueDate: z.string().trim().max(10).default(""), remindAt: z.string().datetime().nullable().default(null), notes: z.string().trim().max(3000).default("") }), response: z.object({ id: z.number() }), async handler(ctx, args) { const identity = workspaceIdentity(ctx); const db = ctx.db<typeof schema>(); const now = new Date(); if (args.id) { const existing = (await db.select().from(schema.bidBoardItems).where(eq(schema.bidBoardItems.id, args.id)).limit(1))[0]; if (!existing || existing.userId !== identity.workspaceUserId) throw new Error("Bid not found."); await db.update(schema.bidBoardItems).set({ title: args.title, listingId: args.listingId, requestId: args.requestId, stage: args.stage, dueDate: args.dueDate, remindAt: args.remindAt ? new Date(args.remindAt) : null, notes: args.notes, updatedAt: now }).where(eq(schema.bidBoardItems.id, args.id)); ctx.invalidateQueries(); return { id: args.id }; } const made = (await db.insert(schema.bidBoardItems).values({ companyId: identity.workspaceCompanyId, userId: identity.workspaceUserId, title: args.title, listingId: args.listingId, requestId: args.requestId, stage: args.stage, dueDate: args.dueDate, remindAt: args.remindAt ? new Date(args.remindAt) : null, notes: args.notes, createdAt: now, updatedAt: now }).returning({ id: schema.bidBoardItems.id }))[0]; if (!made) throw new Error("The bid could not be saved."); ctx.invalidateQueries(); return { id: made.id }; } }),
  moveBidBoardItem: defineAction({ request: z.object({ id: z.number().int().positive(), stage: bidBoardStageSchema }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const identity = workspaceIdentity(ctx); const db = ctx.db<typeof schema>(); const existing = (await db.select().from(schema.bidBoardItems).where(eq(schema.bidBoardItems.id, args.id)).limit(1))[0]; if (!existing || existing.userId !== identity.workspaceUserId) throw new Error("Bid not found."); await db.update(schema.bidBoardItems).set({ stage: args.stage, updatedAt: new Date() }).where(eq(schema.bidBoardItems.id, args.id)); ctx.invalidateQueries(); return { ok: true }; } }),
  deleteBidBoardItem: defineAction({ request: z.object({ id: z.number().int().positive() }), response: z.object({ ok: z.literal(true) }), async handler(ctx, args): Promise<{ ok: true }> { const identity = workspaceIdentity(ctx); const db = ctx.db<typeof schema>(); const existing = (await db.select().from(schema.bidBoardItems).where(eq(schema.bidBoardItems.id, args.id)).limit(1))[0]; if (!existing || existing.userId !== identity.workspaceUserId) throw new Error("Bid not found."); await db.delete(schema.bidBoardItems).where(eq(schema.bidBoardItems.id, args.id)); ctx.invalidateQueries(); return { ok: true }; } }),
  // -------------------------------------------------------------------------
  // Crane Run weekly leaderboard (0073 daily; weekly since 0077, Danny
  // 2026-10-14): global top-5 per America/New_York calendar week (Mon–Sun),
  // opt-in (default private). A player's weekly score is their best daily
  // row that week. Company name when the account has one, else the user's
  // name. Scores are client-reported (honor system), so the cap is enforced
  // in the handler as well as the zod schema. Last week's #1 opted-in
  // player is snapshotted as champion (weekly_game_champions) and gets
  // this week as a free brand spotlight (Crane Run card + Marketplace
  // "Featured Pro" card).
  // -------------------------------------------------------------------------
  craneRunSetOptIn: defineAction({
    request: z.object({ optIn: z.boolean() }),
    response: z.object({ ok: z.literal(true), optIn: z.boolean() }),
    async handler(ctx, args): Promise<{ ok: true; optIn: boolean }> {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      await db.update(schema.authUsers).set({ leaderboardOptIn: args.optIn, updatedAt: new Date() }).where(eq(schema.authUsers.id, identity.workspaceUserId));
      if (!args.optIn) {
        // Opting out removes the player from this week's board entirely.
        await db.delete(schema.dailyGameScores).where(and(eq(schema.dailyGameScores.userId, identity.workspaceUserId), inArray(schema.dailyGameScores.scoreDate, weekDates(currentWeekStart()))));
      }
      return { ok: true, optIn: args.optIn };
    },
  }),
  craneRunSubmitScore: defineAction({
    request: z.object({ score: z.number().int().min(0).max(999999) }),
    response: z.object({ ok: z.boolean(), stored: z.boolean(), hint: z.string() }),
    async handler(ctx, args) {
      const identity = workspaceIdentity(ctx);
      const score = Math.floor(args.score);
      if (!Number.isFinite(score) || score < 0 || score > 999999) throw new Error("Invalid score.");
      const db = ctx.db<typeof schema>();
      const user = (await db.select().from(schema.authUsers).where(eq(schema.authUsers.id, identity.workspaceUserId)).limit(1))[0];
      if (!user) throw new Error("Sign in to continue.");
      if (!user.leaderboardOptIn) return { ok: false, stored: false, hint: "opt-in" };
      if (score <= 0) return { ok: true, stored: false, hint: "no-score" };
      const company = (await db.select({ companyName: schema.settings.companyName }).from(schema.settings).where(eq(schema.settings.companyId, user.companyId)).limit(1))[0];
      const displayName = ((company?.companyName ?? "").trim() || user.name.trim() || "Player").slice(0, 80);
      const today = etDateString(new Date());
      const existing = (await db.select().from(schema.dailyGameScores).where(and(eq(schema.dailyGameScores.userId, user.id), eq(schema.dailyGameScores.scoreDate, today))).limit(1))[0];
      if (!existing) {
        await db.insert(schema.dailyGameScores).values({ userId: user.id, displayName, score, scoreDate: today, createdAt: new Date() });
      } else if (score > existing.score) {
        await db.update(schema.dailyGameScores).set({ score, displayName }).where(eq(schema.dailyGameScores.id, existing.id));
      }
      return { ok: true, stored: true, hint: "" };
    },
  }),
  craneRunGetLeaderboard: defineAction({
    request: z.object({}),
    response: z.object({
      optIn: z.boolean(),
      myBest: z.number().nullable(),
      entries: z.array(z.object({ rank: z.number(), displayName: z.string(), score: z.number(), isMe: z.boolean() })),
      champion: craneChampionSchema,
    }),
    async handler(ctx) {
      const identity = workspaceIdentity(ctx);
      const db = ctx.db<typeof schema>();
      const dates = weekDates(currentWeekStart());
      const user = (await db.select({ leaderboardOptIn: schema.authUsers.leaderboardOptIn }).from(schema.authUsers).where(eq(schema.authUsers.id, identity.workspaceUserId)).limit(1))[0];
      const bests = await craneWeeklyBests(db, dates);
      const myRows = await db.select({ score: schema.dailyGameScores.score }).from(schema.dailyGameScores).where(and(eq(schema.dailyGameScores.userId, identity.workspaceUserId), inArray(schema.dailyGameScores.scoreDate, dates)));
      const champion = await craneLastWeekChampion(db);
      return {
        optIn: user?.leaderboardOptIn ?? false,
        myBest: myRows.length ? Math.max(...myRows.map((r) => r.score)) : null,
        entries: bests.slice(0, 5).map((r, i) => ({ rank: i + 1, displayName: r.displayName, score: r.score, isMe: r.userId === identity.workspaceUserId })),
        champion,
      };
    },
  }),
  craneRunGetChampion: defineAction({
    request: z.object({}),
    response: z.object({ champion: craneChampionSchema }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      return { champion: await craneLastWeekChampion(db) };
    },
  }),
  recordLoopLanding: defineAction({
    request: z.object({ surface: loopSurfaceSchema }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db.insert(schema.growthLoopEvents).values({ surface: args.surface });
      return { ok: true };
    },
  }),
} satisfies ActionsModule;

export const PUBLIC_ACTIONS = new Set([
  "getAuthBootstrap", "signUp", "verifyEmail", "resendVerification", "login", "refreshSession", "logout", "getAuthSession", "requestPasswordReset", "resetPassword", "handleStripeWebhook", "handleConnectWebhook",
  // Tier 2: crew sign-in (company code + PIN) IS a login — public like
  // "login", with its own per-company failure lockout in the handler.
  "crewLogin",
  // Google Sign-In must be public: getGoogleClientId drives the login-screen
  // button (no session exists yet), and googleSignIn IS the login.
  "getGoogleClientId", "googleSignIn",
  // Growth loop: landing-page click beacon — public, no session exists yet.
  "recordLoopLanding",
  "getPortalData", "getPortalPhotoDownload", "portalUpdateSelection", "portalSignChangeOrder", "getPortalChangeOrderPdf", "saveQuoteOptionSelection", "resolveDocumentLink", "getDocumentLinkPdf", "getDocumentLinkPdfPages", "validateDocumentLinkPdf", "submitDocumentSignature", "getDocumentLinkSignedPdf", "emailDocumentLinkSignedCopy", "submitEstimateRequest", "submitLeadForm", "handleQuickBooksCallback", "portalListJobMessages", "portalSendJobMessage",
  // Wave 2 Item 6: Pay Now starts from the public portal / invoice
  // links — the link token is the only credential, exactly like the
  // other portal actions above.
  "createPortalInvoicePayment", "createDocumentInvoicePayment",
  // Work summaries (0094): the public summary page resolves its
  // document_links token exactly like resolveDocumentLink.
  "resolveWorkSummaryLink",
  "getFeatureFlags",
  // Admin panel Phase 2 (Settings): maintenance status, branding, and the
  // public policy version are read by any client; verifyTotpLogin completes
  // a password login for platform-team 2FA (the pending proof is the only
  // credential, verified against the pending session row server-side).
  "getMaintenanceStatus", "getPlatformBranding", "getPolicyVersion", "verifyTotpLogin",
]);

const PREMIUM_ACTIONS = new Set([
  // Home briefing fix (2026-10-12): getAutomationCenter + logAutomationSend are
  // NOT premium-gated. TodayScreen (Home) is a core free surface — its
  // appointments/reminders/glance data comes from getAutomationCenter, and
  // the wrapper's "Premium required" throw made every free account's Home
  // show "Couldn't load activity". The Pro Automations workspace actions
  // below stay gated.
  // Send-link ruling (2026-10-12): createDocumentLink + revokeDocumentLink +
  // getDocumentLinkInfo are NOT premium-gated. Sending an estimate/invoice
  // by link or email is part
  // of the free document experience — free creation is already capped by the
  // free-tier allowance (assertInvoiceLimit at creation), so any document
  // that exists is within allowance and must stay sendable, and revoke is
  // the safety valve for a link sent in error. The JOB PORTAL link actions
  // (createPortalLink, revokePortalLink, listPortalLinks, rotatePortalLink,
  // getPortalAdminSummary) stay premium-gated as decided for Portal v2.
  "updateQuoteAutomationStatus", "updateSelectionLeadTime", "renewQuote", "getGrowthToolkit", "savePriceBookItem", "deletePriceBookItem", "saveQuoteTemplate", "deleteQuoteTemplate", "saveMileageTrip", "deleteMileageTrip", "saveBusinessExpense", "deleteBusinessExpense", "listSubcontractors", "saveSubcontractor", "deleteSubcontractor", "saveShareImage", "deleteShareImage", "listShareImages", "getWeatherOutlook", "getExpansionSuite", "saveWarranty", "saveSupplier", "saveMaintenancePlan", "completeMaintenancePlan", "saveSlideshowVideo", "getTaxExport", "getDocumentParameters", "getAdminConsole", "updateSupportReport", "addAppUser", "updateAppUser", "deleteAppUser", "updateAdminParameters", "createPortalLink", "revokePortalLink", "getPortalLinkInfo", "rotatePortalLink", "deleteDocument", "updateJobSiteLocation", "suggestJobsByLocation", "updateQuoteVersion", "createQuoteVersion", "sendQuoteVersion", "acceptQuoteVersion", "getQuoteVersions", "getFieldIntelligence", "saveSupplierQuote", "createPurchaseOrder", "updatePurchaseOrderStatus", "receivePurchaseOrder", "saveEquipment", "setEquipmentCheckout", "completeEquipmentMaintenance", "deleteFieldTestRecord", "exportBackup", "restoreBackup", "verifyBackupRoundTrip"
]);

function protectActions<T extends ActionsModule>(actions: T): T {
  const entries = Object.entries(actions).map(([name, action]) => {
    if (PUBLIC_ACTIONS.has(name)) return [name, action] as const;
    const original = action.handler as (ctx: Ctx, args: unknown) => Promise<unknown>;
    const protectedAction: ActionDefinition = {
      ...action,
      request: action.request.and(authEnvelopeSchema),
      handler: async (ctx: Ctx, args: unknown) => {
        const envelope = authEnvelopeSchema.parse(args);
        const user = await requireSession(ctx, envelope._sessionToken);
        // Track 1c: company team roles, enforced HERE — the single choke
        // point every non-public action passes through — against the
        // explicit map in server/src/permissions.ts. Runs before the
        // premium gate so a role denial is never masked as an upsell.
        const role = productRoleOf(user.role);
        assertRoleCan(role, name);
        // Tier 2: the member's per-person access switches sit directly
        // under the role check — switch-gated action families are
        // refused here, and switch-shaped payloads are stripped on the
        // way out (applyAccessShaping). The user's row is re-read by
        // requireSession on every call, so an admin's switch flip takes
        // effect on the member's very next action.
        const access = effectiveAccess(role, parseAccessOverrides(user.accessOverrides));
        assertAccessAllowed(access, name);
        if (PREMIUM_ACTIONS.has(name) && user.tier !== "premium") throw new Error("Premium required. Upgrade to unlock this Pro tool.");
        // Office billing enforcement (0097, Item 5): behind the
        // OFFICE_BILLING_ENABLED flag (default OFF — the helper returns
        // immediately, zero behavior change). Only calls carrying the
        // Office surface tag can ever be blocked, and only mutations
        // for a company whose Office subscription has lapsed; reads,
        // the phone app, and Premium are never affected. See
        // officeBilling.ts for the seam + lapsed definition.
        if (envelope._surface === "office") {
          await assertOfficeBillingAllows(ctx.db<typeof schema>(), user.companyId, name);
        }
        const result = await original(withWorkspace(ctx, user), args);
        return applyAccessShaping(ctx.db<typeof schema>(), user, access, name, result);
      },
    };
    return [name, protectedAction] as const;
  });
  return Object.fromEntries(entries) as T;
}

export const Actions = protectActions(BaseActions);
