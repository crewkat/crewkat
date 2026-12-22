import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const clients = sqliteTable("clients", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  phone: text("phone").notNull().default(""),
  email: text("email").notNull().default(""),
  address: text("address").notNull().default(""),
  // 0081: saved-address list as a JSON array of { label, address, primary }.
  // `address` above stays the primary entry's mirror for legacy readers.
  addressesJson: text("addresses_json").notNull().default("[]"),
  notes: text("notes").notNull().default(""),
  referredByClientId: integer("referred_by_client_id"),
  tags: text("tags").notNull().default("[]"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const jobs = sqliteTable("jobs", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  clientId: integer("client_id").references(() => clients.id, { onDelete: "set null" }),
  clientName: text("client_name").notNull(),
  clientPhone: text("client_phone").notNull().default(""),
  clientEmail: text("client_email").notNull().default(""),
  jobAddress: text("job_address").notNull(),
  jobType: text("job_type").notNull(),
  notes: text("notes").notNull().default(""),
  jobDate: text("job_date").notNull(),
  appointmentAt: text("appointment_at").notNull().default(""),
  amountDue: text("amount_due").notNull().default(""),
  // 0086: the job's explicit original contract sum — the base the
  // change-order price chain builds on. Kept separate from amountDue,
  // which carries balance-due meaning (payment reminders quote it as
  // the balance owed). Set by the contractor from the job screen or
  // the change-order composer; wins the CO chain base resolution.
  contractSum: text("contract_sum").notNull().default(""),
  dueDate: text("due_date").notNull().default(""),
  depositAmount: text("deposit_amount").notNull().default(""),
  paymentNotes: text("payment_notes").notNull().default(""),
  galleryPick: integer("gallery_pick", { mode: "boolean" }).notNull().default(false),
  maintenancePlanId: integer("maintenance_plan_id"),
  maintenanceDueDate: text("maintenance_due_date"),
  latitude: text("latitude"),
  longitude: text("longitude"),
  requiredPhotoStages: text("required_photo_stages").notNull().default("before,during,after"),
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
  completionOverrideNote: text("completion_override_note").notNull().default(""),
  // Wave 1 (Office Production Board): the job's production stage —
  // scheduled → in_progress → punch_list → complete → paid_in_full.
  // Kept in sync with completedAt by setJobProductionStage (complete and
  // paid_in_full mean completedAt is set). Migration 0090 backfills:
  // completed jobs land on "complete", everything else "scheduled".
  productionStage: text("production_stage", { enum: ["scheduled", "in_progress", "punch_list", "complete", "paid_in_full"] }).notNull().default("scheduled"),
  // Authoritative sample marker. Sample jobs never count toward the free
  // tier's active-job ceiling (the "[SAMPLE]" name prefix is display-only).
  isSample: integer("is_sample", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  uniqueIndex("jobs_maintenance_cycle_unique").on(table.maintenancePlanId, table.maintenanceDueDate),
]);

export const photos = sqliteTable("photos", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
  stage: text("stage", { enum: ["before", "during", "after"] }).notNull(),
  caption: text("caption").notNull().default(""),
  blobKey: text("blob_key").notNull(),
  filename: text("filename").notNull(),
  contentType: text("content_type").notNull(),
  galleryPick: integer("gallery_pick", { mode: "boolean" }).notNull().default(false),
  annotatedFromId: integer("annotated_from_id"),
  excludeFromSocial: integer("exclude_from_social", { mode: "boolean" }).notNull().default(false),
  // 0105 (F-11): dedicated client-portal visibility, mirroring
  // jobFiles.sharedWithClient. Column default true preserves the portal
  // behavior of photos that existed before the flag; addPhoto opts new
  // uploads OUT (writes false) until the contractor shares them.
  sharedWithClient: integer("shared_with_client", { mode: "boolean" }).notNull().default(true),
  capturedAt: integer("captured_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// Photo Proof Pack (0080): a persistent Before/After pairing of two photos
// of the same job, shown as a swipe-slider in the job and in the client
// portal. The pair owns no blob — it points at two photo rows; deleting a
// pair never touches the photos, and deleting a photo removes its pairs.
export const photoPairs = sqliteTable("photo_pairs", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
  beforePhotoId: integer("before_photo_id").notNull(),
  afterPhotoId: integer("after_photo_id").notNull(),
  label: text("label").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const documents = sqliteTable("documents", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
  kind: text("kind", { enum: ["contract", "change_order"] }).notNull(),
  title: text("title").notNull(),
  bodyText: text("body_text").notNull().default(""),
  originalBlobKey: text("original_blob_key"),
  originalFilename: text("original_filename").notNull().default(""),
  description: text("description").notNull().default(""),
  amount: text("amount").notNull().default(""),
  signerName: text("signer_name").notNull(),
  signatureBlobKey: text("signature_blob_key").notNull(),
  clientSignerName: text("client_signer_name").notNull().default(""),
  clientSignatureBlobKey: text("client_signature_blob_key"),
  clientSignedAt: integer("client_signed_at", { mode: "timestamp_ms" }),
  clientSignedPdfBlobKey: text("client_signed_pdf_blob_key"),
  clientSignatureHash: text("client_signature_hash").notNull().default(""),
  clientSignedUserAgent: text("client_signed_user_agent").notNull().default(""),
  // Signature placement (0078): JSON { clientSignature?, clientDate?,
  // contractorSignature?, contractorDate? } of { page, xPct, yPct, wPct,
  // hPct } boxes on the uploaded original PDF.
  signatureFieldsJson: text("signature_fields_json").notNull().default("{}"),
  // Fill-in fields (0082): JSON array of placed text / initials / checkbox
  // field definitions, and the signer's values keyed by field id.
  fillFieldsJson: text("fill_fields_json").notNull().default("[]"),
  fillValuesJson: text("fill_values_json").notNull().default("{}"),
  // Round 2 UX (0102): 'draft' = saved from the composer's Save draft
  // action before any signature exists; signing flips it to 'signed'.
  // Every pre-0102 row defaults to 'signed' (they all went through
  // sign-and-save).
  status: text("status", { enum: ["draft", "signed"] }).notNull().default("signed"),
  signedAt: integer("signed_at", { mode: "timestamp_ms" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// Portal shared files (0083): view-only files uploaded to a job for the
// client to see in the client portal (scope sheets, plans, permits).
// Deliberately NOT the documents table — these are never signed and
// carry no placement/fill fields; shared_with_client is the only
// visibility switch, and the portal reads shared rows only.
export const jobFiles = sqliteTable("job_files", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
  title: text("title").notNull().default(""),
  filename: text("filename").notNull().default(""),
  blobKey: text("blob_key").notNull(),
  contentType: text("content_type").notNull().default("application/pdf"),
  sizeBytes: integer("size_bytes").notNull().default(0),
  sharedWithClient: integer("shared_with_client", { mode: "boolean" }).notNull().default(true),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const quotes = sqliteTable("quotes", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  clientId: integer("client_id").references(() => clients.id, { onDelete: "set null" }),
  clientName: text("client_name").notNull(),
  clientPhone: text("client_phone").notNull().default(""),
  clientEmail: text("client_email").notNull().default(""),
  jobAddress: text("job_address").notNull().default(""),
  shippingAddress: text("shipping_address").notNull().default(""),
  jobType: text("job_type").notNull().default(""),
  lineItemsJson: text("line_items_json").notNull(),
  // Per-estimate materials buy list (0075): JSON array of
  // { name, qty, unit, checked } — the crew's supply-house checklist.
  materialsJson: text("materials_json").notNull().default("[]"),
  // Client option selections (0076): JSON object
  // { selected: string[] (ids of optional line items the client ticked),
  //   accepted: null | { items, optionsTotal, totalWithOptions, acceptedAt } }.
  // The accepted snapshot freezes the options (at the prices shown) when the
  // estimate is accepted, so conversion bills exactly what the client picked.
  optionSelectionJson: text("option_selection_json").notNull().default("{}"),
  subtotal: text("subtotal").notNull().default("0"),
  discountType: text("discount_type", { enum: ["percent", "fixed"] }).notNull().default("percent"),
  discountValue: text("discount_value").notNull().default("0"),
  taxType: text("tax_type", { enum: ["percent", "fixed"] }).notNull().default("percent"),
  taxValue: text("tax_value").notNull().default("0"),
  total: text("total").notNull(),
  footnote: text("footnote").notNull().default(""),
  expiryDate: text("expiry_date").notNull().default(""),
  sentAt: text("sent_at").notNull().default(""),
  automationStatus: text("automation_status", { enum: ["awaiting", "won", "lost"] }).notNull().default("awaiting"),
  lostReason: text("lost_reason", { enum: ["price", "timing", "competitor", "no_response", "other"] }),
  lostNote: text("lost_note").notNull().default(""),
  theme: text("theme", { enum: ["classic", "modern", "bold", "minimal"] }).notNull().default("classic"),
  font: text("font", { enum: ["Inter", "helvetica", "times", "courier", "palatino"] }).notNull().default("Inter"),
  accentColor: text("accent_color").notNull().default("#1f5a4a"),
  showTaxLine: integer("show_tax_line", { mode: "boolean" }).notNull().default(true),
  showDiscountLine: integer("show_discount_line", { mode: "boolean" }).notNull().default(true),
  showPaidLine: integer("show_paid_line", { mode: "boolean" }).notNull().default(true),
  showPaymentTerms: integer("show_payment_terms", { mode: "boolean" }).notNull().default(true),
  showFooterNotes: integer("show_footer_notes", { mode: "boolean" }).notNull().default(true),
  showLogo: integer("show_logo", { mode: "boolean" }).notNull().default(true),
  showCompanyInfo: integer("show_company_info", { mode: "boolean" }).notNull().default(true),
  customizeJson: text("customize_json").notNull().default("{}"),
  // Build 0.6: attachments display mode (images per PDF page: 1, 2, or 4).
  imagesPerPage: integer("images_per_page").notNull().default(1),
  // Deposit carried over from the estimate on conversion.
  depositType: text("deposit_type", { enum: ["none", "percent", "fixed"] }).notNull().default("none"),
  depositValue: text("deposit_value").notNull().default("0"),
  jobId: integer("job_id").references(() => jobs.id, { onDelete: "set null" }),
  seriesId: integer("series_id"),
  parentQuoteId: integer("parent_quote_id"),
  versionNumber: integer("version_number").notNull().default(1),
  superseded: integer("superseded", { mode: "boolean" }).notNull().default(false),
  estimateNudgeSentAt: integer("estimate_nudge_sent_at", { mode: "timestamp_ms" }),
  accepted: integer("accepted", { mode: "boolean" }).notNull().default(false),
  convertedToInvoiceId: integer("converted_to_invoice_id"), // FK to invoices.id in SQL migration (plain here to avoid a quotes<->invoices circular type inference)
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const invoices = sqliteTable("invoices", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  invoiceNumber: text("invoice_number").notNull().default(""),
  quoteId: integer("quote_id").references(() => quotes.id, { onDelete: "set null" }),
  jobId: integer("job_id").references(() => jobs.id, { onDelete: "set null" }),
  clientId: integer("client_id").references(() => clients.id, { onDelete: "set null" }),
  clientName: text("client_name").notNull(),
  clientPhone: text("client_phone").notNull().default(""),
  clientEmail: text("client_email").notNull().default(""),
  jobAddress: text("job_address").notNull().default(""),
  shippingAddress: text("shipping_address").notNull().default(""),
  jobType: text("job_type").notNull().default(""),
  lineItemsJson: text("line_items_json").notNull(),
  subtotal: text("subtotal").notNull().default("0"),
  discountType: text("discount_type", { enum: ["percent", "fixed"] }).notNull().default("percent"),
  discountValue: text("discount_value").notNull().default("0"),
  taxType: text("tax_type", { enum: ["percent", "fixed"] }).notNull().default("percent"),
  taxValue: text("tax_value").notNull().default("0"),
  total: text("total").notNull(),
  footnote: text("footnote").notNull().default(""),
  issueDate: text("issue_date").notNull().default(""),
  dueDate: text("due_date").notNull().default(""),
  status: text("status", { enum: ["draft", "sent", "paid", "overdue"] }).notNull().default("draft"),
  recurringFrequency: text("recurring_frequency", { enum: ["none", "daily", "weekly", "monthly", "quarterly"] }).notNull().default("none"),
  nextDueDate: text("next_due_date").notNull().default(""),
  seriesId: integer("series_id"),
  parentInvoiceId: integer("parent_invoice_id"),
  recurringEndDate: text("recurring_end_date").notNull().default(""),
  recurringCancelled: integer("recurring_cancelled", { mode: "boolean" }).notNull().default(false),
  theme: text("theme", { enum: ["classic", "modern", "bold", "minimal"] }).notNull().default("classic"),
  font: text("font", { enum: ["Inter", "helvetica", "times", "courier", "palatino"] }).notNull().default("Inter"),
  accentColor: text("accent_color").notNull().default("#1f5a4a"),
  showTaxLine: integer("show_tax_line", { mode: "boolean" }).notNull().default(true),
  showDiscountLine: integer("show_discount_line", { mode: "boolean" }).notNull().default(true),
  showPaidLine: integer("show_paid_line", { mode: "boolean" }).notNull().default(true),
  showPaymentTerms: integer("show_payment_terms", { mode: "boolean" }).notNull().default(true),
  showFooterNotes: integer("show_footer_notes", { mode: "boolean" }).notNull().default(true),
  showLogo: integer("show_logo", { mode: "boolean" }).notNull().default(true),
  showCompanyInfo: integer("show_company_info", { mode: "boolean" }).notNull().default(true),
  customizeJson: text("customize_json").notNull().default("{}"),
  // Build 0.6: attachments display mode (images per PDF page: 1, 2, or 4).
  imagesPerPage: integer("images_per_page").notNull().default(1),
  // Deposit carried over from the estimate on conversion.
  depositType: text("deposit_type", { enum: ["none", "percent", "fixed"] }).notNull().default("none"),
  depositValue: text("deposit_value").notNull().default("0"),
  // Card payment controls (0100, Danny 2026-11-05): per-invoice Pay Now
  // switch (default ON — existing invoices keep Pay Now) + passing the
  // Stripe card fee to the client. cardFeeCents is the computed fee,
  // baked into `total` by the action layer on every create/update.
  cardPaymentsEnabled: integer("card_payments_enabled", { mode: "boolean" }).notNull().default(true),
  cardFeeEnabled: integer("card_fee_enabled", { mode: "boolean" }).notNull().default(false),
  cardFeeCents: integer("card_fee_cents").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// Build 0.6: images + PDF attachments on estimates/quotes and invoices.
// Appended to the generated PDF after the main document pages.
export const documentAttachments = sqliteTable("document_attachments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  companyId: integer("company_id").notNull().default(1),
  docType: text("doc_type", { enum: ["quote", "invoice"] }).notNull(),
  docId: integer("doc_id").notNull(),
  kind: text("kind", { enum: ["image", "pdf"] }).notNull(),
  blobKey: text("blob_key").notNull(),
  fileName: text("file_name").notNull().default(""),
  contentType: text("content_type").notNull().default(""),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("document_attachments_doc_idx").on(table.docType, table.docId),
  index("document_attachments_company_idx").on(table.companyId),
]);

export const financialDocumentSignatures = sqliteTable("financial_document_signatures", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  documentKind: text("document_kind", { enum: ["invoice", "quote"] }).notNull(),
  documentId: integer("document_id").notNull(),
  signerName: text("signer_name").notNull(),
  signatureBlobKey: text("signature_blob_key").notNull(),
  signedAt: integer("signed_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  uniqueIndex("financial_document_signature_unique").on(table.documentKind, table.documentId),
]);

export const punchItems = sqliteTable("punch_items", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
  text: text("text").notNull(),
  completed: integer("completed", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const punchSignoffs = sqliteTable("punch_signoffs", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
  customerName: text("customer_name").notNull(),
  customerSignatureBlobKey: text("customer_signature_blob_key").notNull(),
  contractorName: text("contractor_name").notNull(),
  contractorSignatureBlobKey: text("contractor_signature_blob_key").notNull(),
  signedAt: integer("signed_at", { mode: "timestamp_ms" }).notNull(),
});

export const progressUpdates = sqliteTable("progress_updates", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
  dayNumber: integer("day_number").notNull(),
  note: text("note").notNull().default(""),
  photoIdsJson: text("photo_ids_json").notNull().default("[]"),
  status: text("status", { enum: ["draft", "sent"] }).notNull().default("sent"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const settings = sqliteTable("settings", {
  // F-41 (migration 0107): one settings row per company, enforced by
  // the settings_company_id_unique index — first-save is an upsert on
  // company_id (see updateSettings).
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey(),
  companyName: text("company_name").notNull(),
  licenseNumber: text("license_number").notNull().default(""),
  phone: text("phone").notNull().default(""),
  email: text("email").notNull().default(""),
  website: text("website").notNull().default(""),
  address: text("address").notNull().default(""),
  profileDescription: text("profile_description").notNull().default(""),
  // Round 2 UX (0102): dedicated Services line for the company profile —
  // services used to live only as free text inside the description.
  services: text("services").notNull().default(""),
  serviceArea: text("service_area").notNull().default(""),
  facebookUrl: text("facebook_url").notNull().default(""),
  instagramUrl: text("instagram_url").notNull().default(""),
  youtubeUrl: text("youtube_url").notNull().default(""),
  reviewUrl: text("review_url").notNull().default(""),
  paymentInstructions: text("payment_instructions").notNull().default(""),
  quoteFollowUpDays: integer("quote_follow_up_days").notNull().default(3),
  offersFreeEstimates: integer("offers_free_estimates", { mode: "boolean" }).notNull().default(true),
  socialWatermark: integer("social_watermark", { mode: "boolean" }).notNull().default(true),
  language: text("language", { enum: ["en", "es"] }).notNull().default("en"),
  accentColor: text("accent_color").notNull().default("#1f5a4a"),
  // App appearance follows the account, not the device (0055): the installed
  // app, the web app, and any other device always render the same theme.
  // Default is light (Danny, 2026-10-14: better first impression); users can
  // switch to dark or system in Settings at any time. Existing rows keep
  // whatever they already stored.
  themeMode: text("theme_mode", { enum: ["light", "dark", "system"] }).notNull().default("light"),
  uiAccent: text("ui_accent", { enum: ["orange", "blue", "green", "purple", "red"] }).notNull().default("orange"),
  defaultQuoteTheme: text("default_quote_theme", { enum: ["classic", "modern", "bold", "minimal"] }).notNull().default("classic"),
  defaultDocumentFont: text("default_document_font", { enum: ["Inter", "helvetica", "times", "courier", "palatino"] }).notNull().default("Inter"),
  defaultShowTaxLine: integer("default_show_tax_line", { mode: "boolean" }).notNull().default(true),
  defaultShowDiscountLine: integer("default_show_discount_line", { mode: "boolean" }).notNull().default(true),
  defaultShowPaidLine: integer("default_show_paid_line", { mode: "boolean" }).notNull().default(true),
  defaultShowPaymentTerms: integer("default_show_payment_terms", { mode: "boolean" }).notNull().default(true),
  defaultShowFooterNotes: integer("default_show_footer_notes", { mode: "boolean" }).notNull().default(true),
  defaultShowLogo: integer("default_show_logo", { mode: "boolean" }).notNull().default(true),
  defaultShowCompanyInfo: integer("default_show_company_info", { mode: "boolean" }).notNull().default(true),
  defaultCustomizeJson: text("default_customize_json").notNull().default("{}"),
  defaultFootnote: text("default_footnote").notNull().default(""),
  warrantyTerms: text("warranty_terms").notNull().default(""),
  hourlyCostRate: text("hourly_cost_rate").notNull().default("0"),
  lateFeeType: text("late_fee_type", { enum: ["flat", "percent"] }).notNull().default("percent"),
  lateFeeValue: text("late_fee_value").notNull().default("0"),
  lateFeeGraceDays: integer("late_fee_grace_days").notNull().default(0),
  costAlertPercent: integer("cost_alert_percent").notNull().default(80),
  paymentRemindersEnabled: integer("payment_reminders_enabled", { mode: "boolean" }).notNull().default(true),
  onlineSignatureEnabled: integer("online_signature_enabled", { mode: "boolean" }).notNull().default(true),
  overdueInvoiceRemindersEnabled: integer("overdue_invoice_reminders_enabled", { mode: "boolean" }).notNull().default(true),
  overdueReminderDays: integer("overdue_reminder_days").notNull().default(3),
  invoiceGroupBy: text("invoice_group_by", { enum: ["creation_date", "due_date", "client"] }).notNull().default("creation_date"),
  addShippingAddress: integer("add_shipping_address", { mode: "boolean" }).notNull().default(false),
  addJobSiteAddress: integer("add_job_site_address", { mode: "boolean" }).notNull().default(true),
  convertToQuote: integer("convert_to_quote", { mode: "boolean" }).notNull().default(false),
  notificationsEnabled: integer("notifications_enabled", { mode: "boolean" }).notNull().default(true),  notifyNewMessage: integer("notify_new_message", { mode: "boolean" }).notNull().default(true),
  notifyDocSigned: integer("notify_doc_signed", { mode: "boolean" }).notNull().default(true),
  notifyInvoiceViewed: integer("notify_invoice_viewed", { mode: "boolean" }).notNull().default(true),
  notifyEstimateViewed: integer("notify_estimate_viewed", { mode: "boolean" }).notNull().default(true),
  notifyContractViewed: integer("notify_contract_viewed", { mode: "boolean" }).notNull().default(true),
  // Round 2 UX (Danny 2026-12-16): both client-email automations default
  // OFF for new accounts — a brand-new user should never email clients
  // before choosing to. Existing rows keep their saved values.
  reviewRequestsEnabled: integer("review_requests_enabled", { mode: "boolean" }).notNull().default(false),
  reviewRequestDelayDays: integer("review_request_delay_days").notNull().default(3),
  weeklyProgressEnabled: integer("weekly_progress_enabled", { mode: "boolean" }).notNull().default(false),
  simpleMode: integer("simple_mode", { mode: "boolean" }).notNull().default(true),
  logoBlobKey: text("logo_blob_key"),
  coverBlobKey: text("cover_blob_key"),
  // Saved contractor signature (0079): drawn once in Settings, applied
  // via tap-to-sign. PNG blob, same storage pattern as the logo.
  signatureBlobKey: text("signature_blob_key"),
  listingBonus: integer("listing_bonus").notNull().default(0),
  // Build 0.6 item 22: phone must be verified before listing on Marketplace.
  // TODO: wire to a real SMS provider (e.g. Twilio) — currently self-attested.
  marketplacePhoneVerified: integer("marketplace_phone_verified", { mode: "boolean" }).notNull().default(false),
  // Wave 2 (0093): Stripe Connect (Pay Now). The connected account id +
  // cached capability state; refreshed from Stripe on demand. Null
  // account = not connected; the Office shows the setup state.
  stripeConnectAccountId: text("stripe_connect_account_id"),
  stripeConnectStatus: text("stripe_connect_status", { enum: ["not_connected", "onboarding", "connected"] }).notNull().default("not_connected"),
  stripeChargesEnabled: integer("stripe_charges_enabled", { mode: "boolean" }).notNull().default(false),
  stripePayoutsEnabled: integer("stripe_payouts_enabled", { mode: "boolean" }).notNull().default(false),
  // Wave 2 (0093): public lead-capture form code (crewkat.com/lead/<code>).
  leadFormCode: text("lead_form_code"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  // F-41: mirrors the 0107 unique index (settings_lead_form_code_idx
  // from 0093 stays a separate partial-purpose index).
  uniqueIndex("settings_company_id_unique").on(table.companyId),
]);

export const timeEntries = sqliteTable("time_entries", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
  crewMember: text("crew_member").notNull().default(""),
  startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
  endedAt: integer("ended_at", { mode: "timestamp_ms" }),
  clockInLatitude: text("clock_in_latitude"),
  clockInLongitude: text("clock_in_longitude"),
  clockOutLatitude: text("clock_out_latitude"),
  clockOutLongitude: text("clock_out_longitude"),
  note: text("note").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const receipts = sqliteTable("receipts", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
  vendor: text("vendor").notNull().default(""),
  amount: text("amount").notNull().default("0"),
  purchaseDate: text("purchase_date").notNull().default(""),
  supplierId: integer("supplier_id"),
  note: text("note").notNull().default(""),
  blobKey: text("blob_key").notNull(),
  filename: text("filename").notNull(),
  contentType: text("content_type").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const crewTasks = sqliteTable("crew_tasks", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
  text: text("text").notNull(),
  completed: integer("completed", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const voiceNotes = sqliteTable("voice_notes", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
  title: text("title").notNull().default(""),
  blobKey: text("blob_key").notNull(),
  filename: text("filename").notNull(),
  contentType: text("content_type").notNull(),
  durationSeconds: integer("duration_seconds").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const payments = sqliteTable("payments", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  invoiceId: integer("invoice_id").notNull().references(() => invoices.id, { onDelete: "cascade" }),
  amount: text("amount").notNull(),
  paymentDate: text("payment_date").notNull(),
  method: text("method").notNull().default(""),
  note: text("note").notNull().default(""),
  // 0108: set only on the "__paid_toggle__" auto-payment — the invoice
  // status as it was immediately before toggleInvoicePaid marked the
  // invoice paid, so un-marking can restore it exactly (a draft that was
  // marked paid returns to draft). Null on every real payment and on
  // toggle rows written before this column existed (restore falls back
  // to deriving the status from the remaining payments).
  priorStatus: text("prior_status"),
  // Wave 2 (0093): set only for online (Stripe Connect) payments; the
  // unique index makes webhook payment recording idempotent.
  stripePaymentIntentId: text("stripe_payment_intent_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  uniqueIndex("payments_stripe_pi_idx").on(table.stripePaymentIntentId),
]);

// Wave 2 (0093): one row per "Pay now" checkout attempt against an
// invoice (portal link or the app's shared invoice link). The webhook
// flips pending -> paid when it records the payment; failed/expired
// attempts stay visible in Office so the office can follow up.
export const invoicePaymentAttempts = sqliteTable("invoice_payment_attempts", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  invoiceId: integer("invoice_id").notNull().references(() => invoices.id, { onDelete: "cascade" }),
  stripeSessionId: text("stripe_session_id").notNull(),
  stripePaymentIntentId: text("stripe_payment_intent_id"),
  amount: text("amount").notNull(),
  method: text("method").notNull().default(""),
  status: text("status", { enum: ["pending", "paid", "failed", "expired", "refunded"] }).notNull().default("pending"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  uniqueIndex("invoice_payment_attempts_session_idx").on(table.stripeSessionId),
  index("invoice_payment_attempts_invoice_idx").on(table.invoiceId),
]);

// Wave 2 (0093): QuickBooks Online connection (one per company).
// Tokens are server-side only — no action returns them.
export const quickbooksConnections = sqliteTable("quickbooks_connections", {
  companyId: integer("company_id").notNull(),
  id: integer("id").primaryKey({ autoIncrement: true }),
  realmId: text("realm_id").notNull().default(""),
  accessToken: text("access_token").notNull().default(""),
  refreshToken: text("refresh_token").notNull().default(""),
  accessTokenExpiresAt: integer("access_token_expires_at", { mode: "timestamp_ms" }),
  status: text("status", { enum: ["not_connected", "connected"] }).notNull().default("not_connected"),
  companyName: text("company_name").notNull().default(""),
  defaultItemId: text("default_item_id").notNull().default(""),
  stateToken: text("state_token").notNull().default(""),
  lastSyncAt: integer("last_sync_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  uniqueIndex("quickbooks_connections_company_idx").on(table.companyId),
]);

// Wave 2 (0093): per-record QuickBooks sync state for the Sync Status
// centre. crewkatUpdatedAt / qbUpdatedAt snapshot both sides' clocks at
// the last successful sync — the conflict rule compares against them.
export const qbSyncRecords = sqliteTable("qb_sync_records", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  entityType: text("entity_type", { enum: ["customer", "invoice", "payment"] }).notNull(),
  entityId: integer("entity_id").notNull(),
  qbId: text("qb_id"),
  status: text("status", { enum: ["synced", "pending", "error", "conflict"] }).notNull().default("pending"),
  error: text("error").notNull().default(""),
  lastSyncedAt: integer("last_synced_at", { mode: "timestamp_ms" }),
  crewkatUpdatedAt: integer("crewkat_updated_at", { mode: "timestamp_ms" }).notNull(),
  qbUpdatedAt: integer("qb_updated_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  uniqueIndex("qb_sync_records_entity_idx").on(table.companyId, table.entityType, table.entityId),
]);

// Wave 2 (0093): posted reviews captured in the Reputation inbox. The
// request side stays in automation_logs (kind "review"); a request is
// "posted" when a review here matches its job. source "google" is
// reserved for the future Business Profile feed — today every row is
// recorded manually ("record a posted review").
export const clientReviews = sqliteTable("client_reviews", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: integer("job_id").references(() => jobs.id, { onDelete: "set null" }),
  clientId: integer("client_id").references(() => clients.id, { onDelete: "set null" }),
  clientName: text("client_name").notNull().default(""),
  rating: integer("rating").notNull(),
  text: text("text").notNull().default(""),
  reviewDate: text("review_date").notNull().default(""),
  source: text("source", { enum: ["manual", "google"] }).notNull().default("manual"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("client_reviews_job_idx").on(table.jobId),
]);

// Work summaries (0094, SimplySub steals Item 1): a stored, client-ready
// snapshot of a job's daily logs, notes and photos over a date range.
// contentJson is FROZEN at creation — later edits to the source logs or
// photos never change what a shared summary shows. Sharing reuses the
// document_links family (document_kind = "work_summary", document_id =
// this row's id): token hash, short code, expiry and revocation all live
// there, exactly like invoice/quote/contract links. The snapshot's
// "loads" section is filled from job_loads (0095) by getJobLoadsInRange
// in server/src/workSummaries.ts.
export const workSummaries = sqliteTable("work_summaries", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
  rangeStart: text("range_start").notNull(),
  rangeEnd: text("range_end").notNull(),
  preset: text("preset", { enum: ["today", "this_week", "custom"] }).notNull().default("custom"),
  contentJson: text("content_json").notNull().default("{}"),
  createdByUserId: integer("created_by_user_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("work_summaries_job_idx").on(table.jobId),
  index("work_summaries_company_idx").on(table.companyId),
]);

// AI features (0098, first AI hookup): per-company monthly AI usage
// counter. One row per (company_id, month) — month is a "YYYY-MM" UTC
// key; count increments ONLY on a successful AI generation (the
// Promotions AI writer and the work-summary polish in actions.ts share
// this counter). The cap (AI_MONTHLY_CAP, default 200) is enforced in
// the action layer before the provider is ever called.
export const aiUsage = sqliteTable("ai_usage", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  month: text("month").notNull(),
  count: integer("count").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  uniqueIndex("ai_usage_company_month_idx").on(table.companyId, table.month),
]);

// Job loads / dump-run log (0095, SimplySub steals Item 2): one row per
// hauling run logged against a job. COST INTEGRATION: a load with a cost
// owns exactly one business_expenses row (expenseId, category "hauling",
// job_id = this job), created / updated / deleted in lockstep with the
// load by the load actions in actions.ts — so the load's cost flows
// through the existing job-costing path (jobCosts in wave1.ts,
// getJobOperations, exports) with no silo totals. cost NULL (or "0.00")
// is a proof-only record and expenseId stays NULL. The photo is a blob
// key on the row (photos/selections pattern). Attestation is the
// lightweight "logged by" form: loggedByUserId + loggedByName snapshot,
// the attested flag and attestedAt — the punch-signoff drawn-signature
// flow is a job-completion ceremony and is not reused per load.
export const jobLoads = sqliteTable("job_loads", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
  expenseId: integer("expense_id").references(() => businessExpenses.id, { onDelete: "set null" }),
  loadDate: text("load_date").notNull(),
  kind: text("kind", { enum: ["debris_haul", "concrete", "dirt", "delivery", "other"] }).notNull().default("debris_haul"),
  quantity: text("quantity").notNull().default("1"),
  unit: text("unit", { enum: ["loads", "yards", "tons"] }).notNull().default("loads"),
  cost: text("cost"),
  vendor: text("vendor").notNull().default(""),
  notes: text("notes").notNull().default(""),
  photoBlobKey: text("photo_blob_key"),
  photoFilename: text("photo_filename").notNull().default(""),
  photoContentType: text("photo_content_type").notNull().default(""),
  loggedByUserId: integer("logged_by_user_id"),
  loggedByName: text("logged_by_name").notNull().default(""),
  attested: integer("attested", { mode: "boolean" }).notNull().default(false),
  attestedAt: integer("attested_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("job_loads_job_idx").on(table.jobId),
  index("job_loads_company_idx").on(table.companyId),
  index("job_loads_date_idx").on(table.loadDate),
]);

// Safety sessions (0096, SimplySub steals Item 3 — OFFICE ONLY): one row
// per toolbox talk actually run. A library talk's slug is stored AND its
// title + bullets are snapshotted (talkTitle / talkPointsJson) at run
// time, so editing the content library later never rewrites a signed
// attendance record. Custom talks carry talkSlug = NULL plus the typed
// title/body. The presenter is a team member (auth_users id, nullable
// only so a deleted login never blocks the record; presenterName is the
// snapshot shown on the PDF). The presenter's drawn signature follows
// the punch-signoff storage convention: a PNG blob key, bytes in blob
// storage. Job-linked sessions are job-owned: deleting the job deletes
// its sessions + attendee rows (explicit cascade in deleteJob, matching
// the schema FK below).
export const safetySessions = sqliteTable("safety_sessions", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: integer("job_id").references(() => jobs.id, { onDelete: "cascade" }),
  sessionDate: text("session_date").notNull(),
  talkSlug: text("talk_slug"),
  talkTitle: text("talk_title").notNull(),
  talkPointsJson: text("talk_points_json").notNull().default("[]"),
  customBody: text("custom_body").notNull().default(""),
  presenterUserId: integer("presenter_user_id"),
  presenterName: text("presenter_name").notNull().default(""),
  signatureBlobKey: text("signature_blob_key"),
  createdByUserId: integer("created_by_user_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("safety_sessions_company_idx").on(table.companyId),
  index("safety_sessions_job_idx").on(table.jobId),
  index("safety_sessions_date_idx").on(table.sessionDate),
]);

export const safetySessionAttendees = sqliteTable("safety_session_attendees", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: integer("session_id").notNull().references(() => safetySessions.id, { onDelete: "cascade" }),
  userId: integer("user_id"),
  attendeeName: text("attendee_name").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("safety_session_attendees_session_idx").on(table.sessionId),
  index("safety_session_attendees_user_idx").on(table.userId),
]);

// Member credentials (0096): licenses/cards held by a PERSON on the team
// (auth_users id) — contractor license, OSHA 10/30, CPR/First Aid, EPA
// RRP, driver's license, or a custom kind (customLabel carries its name).
// Distinct from the legacy `credentials` table (business/subcontractor
// paperwork). expiresOn "" = no expiry on file (dashboard bucket
// "no_expiry", never counted as OK). The optional file/photo attachment
// follows the job-loads blob pattern (key + filename + content type).
export const memberCredentials = sqliteTable("member_credentials", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull(),
  memberName: text("member_name").notNull().default(""),
  type: text("type", { enum: ["contractor_license", "osha_10", "osha_30", "cpr_first_aid", "epa_rrp", "drivers_license", "custom"] }).notNull().default("custom"),
  customLabel: text("custom_label").notNull().default(""),
  number: text("number").notNull().default(""),
  expiresOn: text("expires_on").notNull().default(""),
  attachmentBlobKey: text("attachment_blob_key"),
  attachmentFilename: text("attachment_filename").notNull().default(""),
  attachmentContentType: text("attachment_content_type").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("member_credentials_company_idx").on(table.companyId),
  index("member_credentials_user_idx").on(table.userId),
  index("member_credentials_expiry_idx").on(table.expiresOn),
]);

export const completionCertificates = sqliteTable("completion_certificates", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
  completionDate: text("completion_date").notNull(),
  warrantyTerms: text("warranty_terms").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const appointments = sqliteTable("appointments", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: integer("job_id").references(() => jobs.id, { onDelete: "set null" }),
  clientId: integer("client_id").references(() => clients.id, { onDelete: "set null" }),
  clientName: text("client_name").notNull(),
  clientPhone: text("client_phone").notNull().default(""),
  startsAt: text("starts_at").notNull(),
  notes: text("notes").notNull().default(""),
  exteriorWork: integer("exterior_work", { mode: "boolean" }).notNull().default(false),
  status: text("status", { enum: ["scheduled", "confirmed", "on_my_way", "arrived", "completed", "cancelled"] }).notNull().default("scheduled"),
  crewMember: text("crew_member").notNull().default(""),
  etaMinutes: integer("eta_minutes"),
  shareTokenHash: text("share_token_hash").unique(),
  shareTokenHint: text("share_token_hint").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const leads = sqliteTable("leads", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  phone: text("phone").notNull().default(""),
  source: text("source").notNull().default(""),
  email: text("email").notNull().default(""),
  address: text("address").notNull().default(""),
  serviceType: text("service_type").notNull().default(""),
  preferredContactTime: text("preferred_contact_time").notNull().default(""),
  notes: text("notes").notNull().default(""),
  stage: text("stage", { enum: ["new", "contacted", "quoted", "won", "lost"] }).notNull().default("new"),
  // 0087 (Office CRM): estimated pipeline value for the lead, money-as-text
  // like the rest of the codebase ("0" = not yet estimated).
  estimatedValue: text("estimated_value").notNull().default("0"),
  clientId: integer("client_id").references(() => clients.id, { onDelete: "set null" }),
  quoteId: integer("quote_id").references(() => quotes.id, { onDelete: "set null" }),
  projectSize: text("project_size", { enum: ["small", "medium", "large"] }).notNull().default("medium"),
  engagement: text("engagement", { enum: ["slow", "normal", "fast"] }).notNull().default("normal"),
  score: integer("score").notNull().default(50),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// 0087 (Office CRM): per-lead activity timeline — notes, calls, emails,
// texts logged by the office, plus stage moves and system events written by
// the lead actions themselves. Deleting a lead cascades its timeline away.
export const leadActivities = sqliteTable("lead_activities", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  leadId: integer("lead_id").notNull().references(() => leads.id, { onDelete: "cascade" }),
  kind: text("kind", { enum: ["note", "call", "email", "text", "stage", "system"] }).notNull().default("note"),
  body: text("body").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("lead_activities_lead_idx").on(table.leadId),
]);

export const selections = sqliteTable("selections", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
  category: text("category").notNull(),
  item: text("item").notNull(),
  vendor: text("vendor").notNull().default(""),
  photoBlobKey: text("photo_blob_key"),
  photoFilename: text("photo_filename").notNull().default(""),
  photoContentType: text("photo_content_type").notNull().default(""),
  approvalStatus: text("approval_status", { enum: ["pending", "approved", "rejected"] }).notNull().default("pending"),
  leadTimeDays: integer("lead_time_days").notNull().default(0),
  estimatedCost: text("estimated_cost").notNull().default("0"),
  actualCost: text("actual_cost").notNull().default("0"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const dailyLogs = sqliteTable("daily_logs", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
  logDate: text("log_date").notNull(),
  crew: text("crew").notNull().default(""),
  hours: text("hours").notNull().default("0"),
  photoIdsJson: text("photo_ids_json").notNull().default("[]"),
  notes: text("notes").notNull().default(""),
  blockers: text("blockers").notNull().default(""),
  clientSummary: text("client_summary").notNull().default(""),
  sharedWithClient: integer("shared_with_client", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const internalNotes = sqliteTable("internal_notes", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: integer("job_id").references(() => jobs.id, { onDelete: "cascade" }),
  clientId: integer("client_id").references(() => clients.id, { onDelete: "cascade" }),
  note: text("note").notNull(),
  reminderDate: text("reminder_date").notNull().default(""),
  completed: integer("completed", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// Wave 1 (Office): the follow-up queue — one work list across leads,
// jobs, clients and invoices. Manual items are created from the queue
// UI; automation items are created by the Wave 1 recipes with a
// sourceKey that dedupes them (partial unique index below: at most one
// row per company + sourceKey). internal_notes stays the phone
// dashboard's note+reminder store; anything that needs an assignee, a
// snooze, a lead link, or an automation source lives here instead.
export const followUps = sqliteTable("follow_ups", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull().default(""),
  body: text("body").notNull().default(""),
  dueDate: text("due_date").notNull().default(""),
  status: text("status", { enum: ["open", "done"] }).notNull().default("open"),
  source: text("source", { enum: ["manual", "automation"] }).notNull().default("manual"),
  sourceKey: text("source_key").notNull().default(""),
  recipe: text("recipe").notNull().default(""),
  assigneeUserId: integer("assignee_user_id"),
  leadId: integer("lead_id").references(() => leads.id, { onDelete: "cascade" }),
  jobId: integer("job_id").references(() => jobs.id, { onDelete: "cascade" }),
  clientId: integer("client_id").references(() => clients.id, { onDelete: "cascade" }),
  invoiceId: integer("invoice_id").references(() => invoices.id, { onDelete: "cascade" }),
  createdByUserId: integer("created_by_user_id"),
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("follow_ups_company_status_idx").on(table.companyId, table.status, table.dueDate),
  index("follow_ups_job_idx").on(table.jobId),
  index("follow_ups_lead_idx").on(table.leadId),
]);

// Wave 1 (Office): recorded job events for things no other table
// captures — production-stage moves and automation firings. The
// unified timeline (getJobTimeline/getClientTimeline) reads this table
// alongside documents, invoices, payments, logs and photos; those
// sources stay the source of truth for their own events.
export const jobEvents = sqliteTable("job_events", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
  kind: text("kind", { enum: ["stage", "automation", "note"] }).notNull().default("stage"),
  title: text("title").notNull().default(""),
  body: text("body").notNull().default(""),
  createdByUserId: integer("created_by_user_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("job_events_job_idx").on(table.jobId, table.createdAt),
]);

// Wave 1 (Office): per-company on/off switches for the five built-in
// automation recipes. One row per company; a missing row means every
// recipe is ON (the recipes create tasks, never send anything, so
// default-on is safe). JSON map of recipe key -> enabled.
export const officeAutomationSettings = sqliteTable("office_automation_settings", {
  companyId: integer("company_id").primaryKey(),
  recipesJson: text("recipes_json").notNull().default("{}"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const paymentMilestones = sqliteTable("payment_milestones", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
  invoiceId: integer("invoice_id").references(() => invoices.id, { onDelete: "set null" }),
  label: text("label").notNull(),
  amount: text("amount").notNull().default("0"),
  percentage: text("percentage").notNull().default(""),
  dueDate: text("due_date").notNull().default(""),
  status: text("status", { enum: ["pending", "paid"] }).notNull().default("pending"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const automationLogs = sqliteTable("automation_logs", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", { enum: ["quote_chase", "payment", "review", "reengagement", "quote_expiry", "crew", "weekly_progress"] }).notNull(),
  entityId: integer("entity_id").notNull(),
  stage: text("stage").notNull().default(""),
  channel: text("channel", { enum: ["sms", "email"] }).notNull().default("sms"),
  sentAt: integer("sent_at", { mode: "timestamp_ms" }).notNull(),
});

export const supportReports = sqliteTable("support_reports", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", { enum: ["support", "problem", "question", "general", "feature"] }).notNull(),
  subject: text("subject").notNull(),
  message: text("message").notNull(),
  language: text("language", { enum: ["en", "es"] }).notNull().default("en"),
  status: text("status", { enum: ["open", "resolved"] }).notNull().default("open"),
  isUnread: integer("is_unread", { mode: "boolean" }).notNull().default(true),
  resolvedAt: integer("resolved_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const priceBookItems = sqliteTable("price_book_items", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }), name: text("name").notNull(), description: text("description").notNull().default(""), unitPrice: text("unit_price").notNull().default("0"), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()), updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});
export const quoteTemplates = sqliteTable("quote_templates", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }), name: text("name").notNull(), lineItemsJson: text("line_items_json").notNull(), isStarter: integer("is_starter", { mode: "boolean" }).notNull().default(false), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()), updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});
export const mileageTrips = sqliteTable("mileage_trips", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }), tripDate: text("trip_date").notNull(), fromLocation: text("from_location").notNull().default(""), toLocation: text("to_location").notNull().default(""), miles: text("miles").notNull().default("0"), jobId: integer("job_id").references(() => jobs.id, { onDelete: "set null" }), purpose: text("purpose").notNull().default(""), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});
export const businessExpenses = sqliteTable("business_expenses", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }), expenseDate: text("expense_date").notNull(), vendor: text("vendor").notNull().default(""), amount: text("amount").notNull().default("0"), category: text("category").notNull().default("other"), jobId: integer("job_id").references(() => jobs.id, { onDelete: "set null" }), supplierId: integer("supplier_id"), note: text("note").notNull().default(""), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});
export const subcontractors = sqliteTable("subcontractors", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }), jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }), name: text("name").notNull(), trade: text("trade").notNull().default(""), phone: text("phone").notNull().default(""), agreedAmount: text("agreed_amount").notNull().default("0"), paidToDate: text("paid_to_date").notNull().default("0"), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()), updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});
// Permit & inspection tracker (0109, Office build round 2026-12-21):
// one permit row per filing on a job, with its inspections nested under
// it. Dates are YYYY-MM-DD text keys like the rest of the schema.
export const jobPermits = sqliteTable("job_permits", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }), jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }), permitNumber: text("permit_number").notNull().default(""), jurisdiction: text("jurisdiction").notNull().default(""), kind: text("kind").notNull().default(""), status: text("status", { enum: ["applied", "issued", "expired", "closed"] }).notNull().default("applied"), appliedDate: text("applied_date").notNull().default(""), issuedDate: text("issued_date").notNull().default(""), expiryDate: text("expiry_date").notNull().default(""), notes: text("notes").notNull().default(""), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()), updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});
export const jobInspections = sqliteTable("job_inspections", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }), permitId: integer("permit_id").notNull().references(() => jobPermits.id, { onDelete: "cascade" }), jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }), name: text("name").notNull().default(""), status: text("status", { enum: ["scheduled", "passed", "failed", "cancelled"] }).notNull().default("scheduled"), scheduledDate: text("scheduled_date").notNull().default(""), completedDate: text("completed_date").notNull().default(""), notes: text("notes").notNull().default(""), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()), updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});
export const shareImages = sqliteTable("share_images", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }), jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }), beforePhotoId: integer("before_photo_id").notNull(), afterPhotoId: integer("after_photo_id").notNull(), branded: integer("branded", { mode: "boolean" }).notNull().default(true), blobKey: text("blob_key").notNull(), filename: text("filename").notNull(), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const warranties = sqliteTable("warranties", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }), jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }), clientId: integer("client_id").references(() => clients.id, { onDelete: "set null" }), terms: text("terms").notNull().default(""), startDate: text("start_date").notNull(), durationMonths: integer("duration_months").notNull().default(12), expiryDate: text("expiry_date").notNull(), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()), updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});
export const slideshowVideos = sqliteTable("slideshow_videos", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }), jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }), caption: text("caption").notNull().default(""), branded: integer("branded", { mode: "boolean" }).notNull().default(true), blobKey: text("blob_key").notNull(), filename: text("filename").notNull(), contentType: text("content_type").notNull(), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});
export const scannedDocuments = sqliteTable("scanned_documents", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }), jobId: integer("job_id").references(() => jobs.id, { onDelete: "cascade" }), expenseId: integer("expense_id").references(() => businessExpenses.id, { onDelete: "set null" }), title: text("title").notNull(), kind: text("kind", { enum: ["receipt", "contract", "other"] }).notNull().default("receipt"), blobKey: text("blob_key").notNull(), filename: text("filename").notNull(), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});
export const suppliers = sqliteTable("suppliers", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }), name: text("name").notNull(), category: text("category").notNull().default(""), phone: text("phone").notNull().default(""), email: text("email").notNull().default(""), notes: text("notes").notNull().default(""), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()), updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});
export const maintenancePlans = sqliteTable("maintenance_plans", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }), clientId: integer("client_id").references(() => clients.id, { onDelete: "set null" }), clientName: text("client_name").notNull(), clientPhone: text("client_phone").notNull().default(""), title: text("title").notNull(), tasks: text("tasks").notNull().default(""), startDate: text("start_date").notNull(), intervalMonths: integer("interval_months").notNull().default(12), nextDueDate: text("next_due_date").notNull(), lastJobId: integer("last_job_id").references(() => jobs.id, { onDelete: "set null" }), active: integer("active", { mode: "boolean" }).notNull().default(true), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()), updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const appUsers = sqliteTable("app_users", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  role: text("role", { enum: ["owner", "crew"] }).notNull().default("crew"),
  isCurrent: integer("is_current", { mode: "boolean" }).notNull().default(false),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const adminParameters = sqliteTable("admin_parameters", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey(),
  paymentDay1: integer("payment_day_1").notNull().default(3),
  paymentDay2: integer("payment_day_2").notNull().default(14),
  paymentDay3: integer("payment_day_3").notNull().default(30),
  reviewDelayDays: integer("review_delay_days").notNull().default(1),
  reengagementMonth1: integer("reengagement_month_1").notNull().default(6),
  reengagementMonth2: integer("reengagement_month_2").notNull().default(12),
  quoteExpiryWarningDays: integer("quote_expiry_warning_days").notNull().default(3),
  materialLeadTimeDays: integer("material_lead_time_days").notNull().default(14),
  defaultTaxRate: text("default_tax_rate").notNull().default("0"),
  hourlyLaborCost: text("hourly_labor_cost").notNull().default("0"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const portalTokens = sqliteTable("portal_tokens", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
  tokenHint: text("token_hint").notNull(),
  shortCode: text("short_code").unique(),
  revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
  viewCount: integer("view_count").notNull().default(0),
  firstViewedAt: integer("first_viewed_at", { mode: "timestamp_ms" }),
  lastViewedAt: integer("last_viewed_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const portalLinkEvents = sqliteTable("portal_link_events", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  linkId: integer("link_id").notNull().references(() => portalTokens.id, { onDelete: "cascade" }),
  eventType: text("event_type", { enum: ["view", "approve_selection", "reject_selection", "sign"] }).notNull(),
  userAgent: text("user_agent").notNull().default(""),
  occurredAt: integer("occurred_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const rateLimitEvents = sqliteTable("rate_limit_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  scope: text("scope").notNull(),
  key: text("key").notNull(),
  occurredAt: integer("occurred_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const documentLinks = sqliteTable("document_links", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  // 0094: "work_summary" joins the family — document_id points at a
  // work_summaries row; the token machinery is identical.
  documentKind: text("document_kind", { enum: ["invoice", "quote", "contract", "change_order", "work_summary"] }).notNull(),
  documentId: integer("document_id").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  tokenHint: text("token_hint").notNull(),
  // Build 0.5 (items 2+3): short public alias for /d/:code links.
  shortCode: text("short_code").unique(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
  viewCount: integer("view_count").notNull().default(0),
  firstViewedAt: integer("first_viewed_at", { mode: "timestamp_ms" }),
  lastViewedAt: integer("last_viewed_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const documentLinkEvents = sqliteTable("document_link_events", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  linkId: integer("link_id").notNull().references(() => documentLinks.id, { onDelete: "cascade" }),
  eventType: text("event_type", { enum: ["view", "sign"] }).notNull(),
  userAgent: text("user_agent").notNull().default(""),
  occurredAt: integer("occurred_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// F-21 (migration 0107): "email me a copy" of a signed document is
// restricted to ONE send per email address per link — this table is
// the record (unique on link + normalized address). Without it the
// public action was a small-scale mail relay off the platform domain.
export const docLinkEmailSends = sqliteTable("doc_link_email_sends", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  linkId: integer("link_id").notNull().references(() => documentLinks.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  sentAt: integer("sent_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  uniqueIndex("doc_link_email_sends_link_email_unique").on(table.linkId, table.email),
]);

// Growth loop (0091): one row per client-link landing click — the
// /paperwork funnel records which surface (estimate, invoice, etc.)
// brought a visitor to the signup landing page.
export const growthLoopEvents = sqliteTable("growth_loop_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  surface: text("surface").notNull(),
  occurredAt: integer("occurred_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const materialCostItems = sqliteTable("material_cost_items", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  nameEn: text("name_en").notNull(),
  nameEs: text("name_es").notNull(),
  unitEn: text("unit_en").notNull(),
  unitEs: text("unit_es").notNull(),
  price: text("price").notNull().default("0.00"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const supplierQuotes = sqliteTable("supplier_quotes", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }), supplierId: integer("supplier_id").notNull().references(() => suppliers.id, { onDelete: "cascade" }), jobId: integer("job_id").references(() => jobs.id, { onDelete: "set null" }), title: text("title").notNull(), lineItemsJson: text("line_items_json").notNull(), total: text("total").notNull().default("0.00"), selected: integer("selected", { mode: "boolean" }).notNull().default(false), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});
export const purchaseOrders = sqliteTable("purchase_orders", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }), supplierId: integer("supplier_id").notNull().references(() => suppliers.id, { onDelete: "restrict" }), jobId: integer("job_id").references(() => jobs.id, { onDelete: "set null" }), supplierQuoteId: integer("supplier_quote_id").references(() => supplierQuotes.id, { onDelete: "set null" }), number: text("number").notNull(), status: text("status", { enum: ["draft", "sent", "partially_received", "received", "cancelled"] }).notNull().default("draft"), lineItemsJson: text("line_items_json").notNull(), total: text("total").notNull().default("0.00"), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()), updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});
export const equipment = sqliteTable("equipment", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }), name: text("name").notNull(), category: text("category").notNull().default(""), purchaseDate: text("purchase_date").notNull().default(""), cost: text("cost").notNull().default("0.00"), serialNumber: text("serial_number").notNull().default(""), assignedTo: text("assigned_to").notNull().default("shop"), photoBlobKey: text("photo_blob_key"), maintenanceTask: text("maintenance_task").notNull().default(""), maintenanceEveryDays: integer("maintenance_every_days").notNull().default(90), nextMaintenanceDate: text("next_maintenance_date").notNull().default(""), checkedOutAt: integer("checked_out_at", { mode: "timestamp_ms" }), returnedAt: integer("returned_at", { mode: "timestamp_ms" }), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()), updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});
export const safetyTalks = sqliteTable("safety_talks", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }), jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }), topicKey: text("topic_key").notNull(), talkDate: text("talk_date").notNull(), checklistJson: text("checklist_json").notNull().default("[]"), acknowledgementsJson: text("acknowledgements_json").notNull().default("[]"), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});
export const incidents = sqliteTable("incidents", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }), jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }), incidentDate: text("incident_date").notNull(), description: text("description").notNull(), severity: text("severity", { enum: ["near_miss", "minor", "serious"] }).notNull(), correctiveAction: text("corrective_action").notNull().default(""), photoBlobKey: text("photo_blob_key"), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});
export const credentials = sqliteTable("credentials", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }), ownerType: text("owner_type", { enum: ["business", "subcontractor"] }).notNull(), subcontractorId: integer("subcontractor_id").references(() => subcontractors.id, { onDelete: "cascade" }), kind: text("kind").notNull(), identifier: text("identifier").notNull().default(""), expiresOn: text("expires_on").notNull(), renewedAt: integer("renewed_at", { mode: "timestamp_ms" }), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()), updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});
export const crewPayRates = sqliteTable("crew_pay_rates", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }), crewMember: text("crew_member").notNull().unique(), hourlyRate: text("hourly_rate").notNull().default("0.00"), updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});
export const completionOverrides = sqliteTable("completion_overrides", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }), jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }), missingStages: text("missing_stages").notNull(), note: text("note").notNull(), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const marketplaceListings = sqliteTable("marketplace_listings", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  category: text("category", { enum: ["kitchens", "bathrooms", "plumbing", "electrical", "hvac", "roofing", "tile_flooring", "painting", "concrete", "landscaping", "handyman", "equipment", "materials", "other"] }).notNull(),
  intent: text("intent", { enum: ["need", "offer"] }).notNull().default("offer"),
  neededBy: text("needed_by").notNull().default(""),
  employmentType: text("employment_type", { enum: ["full_time", "part_time", "temporary"] }).notNull().default("full_time"),
  payUnit: text("pay_unit", { enum: ["hourly", "salary"] }).notNull().default("hourly"),
  priceKind: text("price_kind", { enum: ["amount", "free", "contact"] }).notNull().default("contact"),
  price: text("price").notNull().default(""),
  originalPrice: text("original_price").notNull().default(""),
  description: text("description").notNull().default(""),
  serviceArea: text("service_area").notNull(),
  zipCode: text("zip_code").notNull().default(""),
  companyName: text("company_name").notNull(),
  companyPhone: text("company_phone").notNull().default(""),
  bookable: integer("bookable", { mode: "boolean" }).notNull().default(false),
  dailyRate: text("daily_rate").notNull().default(""),
  promoted: integer("promoted", { mode: "boolean" }).notNull().default(false),
  featuredUntil: integer("featured_until", { mode: "timestamp_ms" }),
  moderationStatus: text("moderation_status").notNull().default("active"),
  moderationReason: text("moderation_reason").notNull().default(""),
  flagCount: integer("flag_count").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const marketplaceListingPhotos = sqliteTable("marketplace_listing_photos", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  listingId: integer("listing_id").notNull().references(() => marketplaceListings.id, { onDelete: "cascade" }),
  blobKey: text("blob_key").notNull(),
  filename: text("filename").notNull(),
  contentType: text("content_type").notNull(),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const marketplaceFlags = sqliteTable("marketplace_flags", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  listingId: integer("listing_id").notNull().references(() => marketplaceListings.id, { onDelete: "cascade" }),
  reporterCompanyId: integer("reporter_company_id").notNull().default(1),
  reporterUserId: integer("reporter_user_id").notNull(),
  reason: text("reason", { enum: ["spam", "explicit", "illegal", "scam", "misleading", "other"] }).notNull().default("other"),
  details: text("details").notNull().default(""),
  status: text("status", { enum: ["open", "reviewed_ok", "reviewed_removed"] }).notNull().default("open"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const marketplaceMessages = sqliteTable("marketplace_messages", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  listingId: integer("listing_id").notNull().references(() => marketplaceListings.id, { onDelete: "cascade" }),
  conversationId: integer("conversation_id").references(() => marketplaceConversations.id, { onDelete: "cascade" }),
  body: text("body").notNull().default(""),
  imageBlobKey: text("image_blob_key"),
  imageFilename: text("image_filename").notNull().default(""),
  imageContentType: text("image_content_type").notNull().default(""),
  sender: text("sender", { enum: ["me", "other"] }).notNull().default("me"),
  senderCompanyId: integer("sender_company_id"),
  readAt: integer("read_at", { mode: "timestamp_ms" }),
  // Admin panel Phase 1: moderation hide flag (hidden messages are filtered
  // from conversation reads; the row is kept for the audit trail).
  hidden: integer("hidden", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// One private thread per (listing, inquirer company). No company_id column on
// purpose: conversations are cross-company by design, so the workspace db
// proxy leaves this table unscoped and every action enforces participation
// in code. Read state is per-participant and never exposed to the other side.
export const marketplaceConversations = sqliteTable("marketplace_conversations", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  listingId: integer("listing_id").notNull().references(() => marketplaceListings.id, { onDelete: "cascade" }),
  ownerCompanyId: integer("owner_company_id").notNull(),
  inquirerCompanyId: integer("inquirer_company_id").notNull(),
  inquirerReadAt: integer("inquirer_read_at", { mode: "timestamp_ms" }),
  ownerReadAt: integer("owner_read_at", { mode: "timestamp_ms" }),
  lastMessageAt: integer("last_message_at", { mode: "timestamp_ms" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const marketplaceBookingRequests = sqliteTable("marketplace_booking_requests", {  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  listingId: integer("listing_id").notNull().references(() => marketplaceListings.id, { onDelete: "cascade" }),
  startDate: text("start_date").notNull(),
  endDate: text("end_date").notNull(),
  note: text("note").notNull().default(""),
  status: text("status", { enum: ["requested", "confirmed", "declined"] }).notNull().default("requested"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// Tier 2 (0089): one row per company (id = the company_id used across
// auth_users and every company-scoped table). Companies were implicit
// until now; this table carries the two company-level facts Tier 2
// needs:
// - crewCode: the short shared code crew members type (with their
//   personal PIN) on the crew sign-in. Unique across companies,
//   generated lazily by the action layer on first Team use.
// - tier: the packaging flag — "app" (Tier 1, single-user: no staff /
//   crew logins, no Team, no override switches) vs "office" (Tier 2).
//   EVERY existing company defaults to "office" so no current account
//   is ever locked out of team features; the flag exists so pricing
//   can attach later. No Stripe objects hang off it.
// Rows are created lazily (ensureCompanyRow) for companies that predate
// the table, and at signUp for new ones.
export const companies = sqliteTable("companies", {
  id: integer("id").primaryKey(),
  crewCode: text("crew_code").unique(),
  tier: text("tier", { enum: ["app", "office"] }).notNull().default("office"),
  // Office subscription billing (0097, SimplySub steals Item 5): the
  // per-company Crewkat Office plan state, maintained by the
  // subscriptions-account Stripe webhook (see server/src/officeBilling.ts).
  // officePlanState: "none" (never subscribed), "founding" (active on the
  // $39 founding price), "active", "past_due", "canceled".
  // officeFoundingGrantedAt doubles as the founding counter source:
  // grants used = COUNT(companies WHERE office_founding_granted_at IS
  // NOT NULL), capped at 100 (see officeBilling.ts).
  officePlanState: text("office_plan_state", { enum: ["none", "founding", "active", "past_due", "canceled"] }).notNull().default("none"),
  officeFoundingGrantedAt: integer("office_founding_granted_at", { mode: "timestamp_ms" }),
  officeStripeCustomerId: text("office_stripe_customer_id"),
  officeStripeSubscriptionId: text("office_stripe_subscription_id"),
  officeCurrentPeriodEnd: integer("office_current_period_end", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const authUsers = sqliteTable("auth_users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  passwordSalt: text("password_salt").notNull(),
  passwordIterations: integer("password_iterations").notNull().default(210000),
  emailVerifiedAt: integer("email_verified_at", { mode: "timestamp_ms" }),
  companyId: integer("company_id").notNull().default(1),
  // Track 1c (0088): team roles. "owner" is the account that signed up
  // (every pre-1c row); staff logins created by a company admin carry
  // "admin" | "office" | "field". Owner and admin are the same product
  // role (Admin) — see server/src/permissions.ts.
  role: text("role", { enum: ["owner", "admin", "office", "field"] }).notNull().default("owner"),
  // Track 1c (0088): company-admin deactivation of a staff login. When
  // set, requireSession rejects the user. Distinct from suspendedAt,
  // which is a platform-level suspension.
  deactivatedAt: integer("deactivated_at", { mode: "timestamp_ms" }),
  // Tier 2 (0089): how this login authenticates. "email" is the classic
  // email + password login (every pre-Tier-2 row). "crew_pin" is a crew
  // login created by the company admin in the Office Team section: NO
  // email, NO password — the member signs in with the company's crew
  // code + their personal PIN (crewLogin action). Crew rows carry a
  // synthetic non-deliverable address in `email` only because the
  // column is NOT NULL UNIQUE; it is never shown or mailed.
  credentialType: text("credential_type", { enum: ["email", "crew_pin"] }).notNull().default("email"),
  // Tier 2 (0089): the crew PIN credential, PBKDF2-hashed with the same
  // KDF as passwords (derivePassword + AUTH_PASSWORD_ITERATIONS). The
  // plaintext PIN exists only in the createCrewLogin / resetCrewPin
  // response, shown once to the admin who hands it to the member.
  pinHash: text("pin_hash"),
  pinSalt: text("pin_salt"),
  // Tier 2 (0089): per-member access overrides (JSON object, subset of
  // the five switches in server/src/permissions.ts — seeMoney,
  // seeClientContact, sendDocuments, seeAllJobs, recordPayments).
  // NULL / missing key = inherit the role preset. Consulted inside
  // protectActions alongside the role map; settable only by an Admin
  // via setMemberAccess.
  accessOverrides: text("access_overrides"),
  tier: text("tier", { enum: ["free", "premium"] }).notNull().default("free"),
  stripeCustomerId: text("stripe_customer_id"),
  stripeSubscriptionId: text("stripe_subscription_id"),
  // Phase 4: Google Play Billing (TWA). Set when premium was granted via a
  // verified Play purchase; null for Stripe/manual/founder premium.
  playPurchaseToken: text("play_purchase_token"),
  playOrderId: text("play_order_id"),
  // Play lifetime (0104): the founding-member one-time product. Separate
  // columns from the subscription token above — a lifetime token is
  // verified through purchases.products.get (never the subscriptions API)
  // and grants premium permanently; subscription refresh checks it first
  // and never downgrades a verified lifetime owner.
  playLifetimePurchaseToken: text("play_lifetime_purchase_token"),
  playLifetimeOrderId: text("play_lifetime_order_id"),
  subscriptionStatus: text("subscription_status").notNull().default("inactive"),
  subscriptionCurrentPeriodEnd: integer("subscription_current_period_end", { mode: "timestamp_ms" }),
  cancelAtPeriodEnd: integer("cancel_at_period_end", { mode: "boolean" }).notNull().default(false),
  dataClaimedAt: integer("data_claimed_at", { mode: "timestamp_ms" }),
  isPlatformAdmin: integer("is_platform_admin", { mode: "boolean" }).notNull().default(false),
  suspendedAt: integer("suspended_at", { mode: "timestamp_ms" }),
  marketplaceTermsAcceptedAt: integer("marketplace_terms_accepted_at", { mode: "timestamp_ms" }),
  marketplaceTermsVersion: text("marketplace_terms_version"),
  // Terms of Service acceptance (0103): NULL on every account created
  // before versioning shipped — those users get the in-app "terms
  // updated" notice until they accept. New signups are stamped with the
  // current version at creation (see terms-of-service.ts).
  termsAcceptedAt: integer("terms_accepted_at", { mode: "timestamp_ms" }),
  termsVersion: text("terms_version"),
  referralCode: text("referral_code"),
  signupSource: text("signup_source"),
  // Crane Run leaderboard (0073; weekly since 0077): per-user opt-in, default private.
  // Only opted-in users appear on the public daily top-5 board.
  leaderboardOptIn: integer("leaderboard_opt_in", { mode: "boolean" }).notNull().default(false),
  // Google Sign-In subject ("sub" claim). Set when the user signs in with
  // Google; null for password-only accounts.
  googleSub: text("google_sub"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  // Google Sign-In: nullable unique — one Google account links to one user;
  // SQLite permits multiple NULLs in a unique index, so password-only users
  // (google_sub IS NULL) are unaffected.
  uniqueIndex("auth_users_google_sub_unique").on(table.googleSub),
]);

// Phase 4: Google Play Billing — one row per verified Play purchase. The
// purchase_token unique index makes verification idempotent: re-verifying the
// same token never creates a second row or a second grant.
export const playBillingPurchases = sqliteTable("play_billing_purchases", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull().references(() => authUsers.id, { onDelete: "cascade" }),
  purchaseToken: text("purchase_token").notNull(),
  orderId: text("order_id"),
  sku: text("sku").notNull(),
  verifiedAt: integer("verified_at", { mode: "timestamp_ms" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// Chunk D: referral loop — one row per successful referred signup.
export const referralEvents = sqliteTable("referral_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  referrerUserId: integer("referrer_user_id").notNull().references(() => authUsers.id, { onDelete: "cascade" }),
  referredUserId: integer("referred_user_id").notNull().unique().references(() => authUsers.id, { onDelete: "cascade" }),
  rewarded: integer("rewarded", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// Build 4: marketplace paid bump — one-time Stripe purchase for 7-day featured placement.
export const listingBumpPurchases = sqliteTable("listing_bump_purchases", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  companyId: integer("company_id").notNull().default(1),
  listingId: integer("listing_id").notNull().references(() => marketplaceListings.id, { onDelete: "cascade" }),
  stripeSessionId: text("stripe_session_id").notNull().default(""),
  purchasedAt: integer("purchased_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
});

// Build 0.6 item 22: marketplace contact unlock monetization (hybrid model).
// - First 3 unlocks free per company (lifetime).
// - Pro ($19/mo) includes 10 unlocks per calendar month.
// - Credit packs (5/$9, 15/$19) are one-time Stripe purchases that never expire.
// Unlocks are per (company, listing) — idempotent, never double-charged.
export const marketplaceUnlocks = sqliteTable("marketplace_unlocks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  companyId: integer("company_id").notNull().default(1),
  unlockedByUserId: integer("unlocked_by_user_id").notNull(),
  listingId: integer("listing_id").notNull().references(() => marketplaceListings.id, { onDelete: "cascade" }),
  unlockedAt: integer("unlocked_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  source: text("source", { enum: ["free", "pro_quota", "credit"] }).notNull(),
}, (table) => [
  index("marketplace_unlocks_company_idx").on(table.companyId),
  uniqueIndex("marketplace_unlocks_company_listing_unique").on(table.companyId, table.listingId),
]);

export const marketplaceCredits = sqliteTable("marketplace_credits", {
  companyId: integer("company_id").primaryKey(),
  balance: integer("balance").notNull().default(0),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const marketplaceCreditPurchases = sqliteTable("marketplace_credit_purchases", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  companyId: integer("company_id").notNull().default(1),
  stripeSessionId: text("stripe_session_id").notNull().default(""),
  packSize: integer("pack_size").notNull(),
  amountCents: integer("amount_cents").notNull(),
  status: text("status").notNull().default("completed"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  uniqueIndex("marketplace_credit_purchases_session_unique").on(table.stripeSessionId),
]);

// Monthly Pro unlock quota, tracked per company on calendar-month cycles.
export const marketplaceProQuota = sqliteTable("marketplace_pro_quota", {
  companyId: integer("company_id").primaryKey(),
  usedThisCycle: integer("used_this_cycle").notNull().default(0),
  cycleStart: integer("cycle_start", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// Phase 1: first-run activation checklist — one row per auth user; the steps
// themselves are computed live from real data (clients, quotes, invoices,
// payments), so only dismissal/completion state is persisted.
export const onboardingChecklist = sqliteTable("onboarding_checklist", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  companyId: integer("company_id").notNull().default(1),
  userId: integer("user_id").notNull().references(() => authUsers.id, { onDelete: "cascade" }),
  dismissedAt: integer("dismissed_at", { mode: "timestamp_ms" }),
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  uniqueIndex("onboarding_checklist_user_unique").on(table.userId),
]);

// Chunk D: marketplace saved-search alerts (per user).
export const marketplaceAlerts = sqliteTable("marketplace_alerts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull().references(() => authUsers.id, { onDelete: "cascade" }),
  keyword: text("keyword").notNull(),
  category: text("category"),
  serviceArea: text("service_area"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// Chunk D: in-app notifications (alert matches, etc.).
export const userNotifications = sqliteTable("user_notifications", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull().references(() => authUsers.id, { onDelete: "cascade" }),
  kind: text("kind").notNull().default("alert_match"),
  titleEn: text("title_en").notNull().default(""),
  titleEs: text("title_es").notNull().default(""),
  link: text("link").notNull().default(""),
  isRead: integer("is_read", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// Chunk D: web push subscriptions (VAPID).
export const pushSubscriptions = sqliteTable("push_subscriptions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull().references(() => authUsers.id, { onDelete: "cascade" }),
  endpoint: text("endpoint").notNull().unique(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const authSessions = sqliteTable("auth_sessions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull().references(() => authUsers.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
  // 'legacy' = pre-cookie 30-day sliding body token (dual-mode transition).
  // 'proof' = 15-minute in-memory session proof. 'refresh' = HttpOnly cookie token.
  tokenType: text("token_type", { enum: ["legacy", "proof", "refresh"] }).notNull().default("legacy"),
  familyId: text("family_id"),
  replacedBy: text("replaced_by"),
  absoluteExpiresAt: integer("absolute_expires_at", { mode: "timestamp_ms" }),
  userAgent: text("user_agent").notNull().default(""),
  ipHash: text("ip_hash").notNull().default(""),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }).notNull(),
  revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  // Admin panel Phase 1: set when this session was minted via impersonation
  // (adminImpersonateStart). Points at the admin who opened the session.
  impersonatedBy: integer("impersonated_by").references(() => authUsers.id, { onDelete: "set null" }),
  // Admin panel Phase 2: proof session issued pending TOTP verification.
  totpPending: integer("totp_pending", { mode: "boolean" }).notNull().default(false),
});

export const authTokens = sqliteTable("auth_tokens", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull().references(() => authUsers.id, { onDelete: "cascade" }),
  purpose: text("purpose", { enum: ["verify_email", "reset_password"] }).notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  consumedAt: integer("consumed_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const authLoginAttempts = sqliteTable("auth_login_attempts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  email: text("email").notNull(),
  attemptedAt: integer("attempted_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// Account deletion (2026-10-07): email-based 2-step confirmation. A 6-digit
// code is emailed; the user enters it to authorize deletion.
export const accountDeletionCodes = sqliteTable("account_deletion_codes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull().references(() => authUsers.id),
  codeHash: text("code_hash").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  consumedAt: integer("consumed_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("account_deletion_codes_user_idx").on(table.userId),
]);

export const stripeWebhookEvents = sqliteTable("stripe_webhook_events", {
  id: text("id").primaryKey(),
  type: text("type").notNull(),
  processedAt: integer("processed_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const backupRuns = sqliteTable("backup_runs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", { enum: ["daily-db", "weekly-full", "manual", "monthly-verify"] }).notNull(),
  status: text("status", { enum: ["running", "ok", "failed"] }).notNull(),
  startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  dbBytes: integer("db_bytes"),
  blobBytes: integer("blob_bytes"),
  totalBytes: integer("total_bytes"),
  filePath: text("file_path"),
  offsiteSent: integer("offsite_sent", { mode: "boolean" }).notNull().default(false),
  integrityOk: integer("integrity_ok", { mode: "boolean" }),
  error: text("error"),
  notes: text("notes"),
}, (table) => [
  index("idx_backup_runs_started").on(table.startedAt),
]);

export const platformSettings = sqliteTable("platform_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const adminAuditLog = sqliteTable("admin_audit_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  adminUserId: integer("admin_user_id").notNull(),
  action: text("action").notNull(),
  targetType: text("target_type").notNull().default(""),
  targetId: text("target_id").notNull().default(""),
  details: text("details").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const userHomePins = sqliteTable("user_home_pins", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull().references(() => authUsers.id, { onDelete: "cascade" }),
  toolId: text("tool_id").notNull(),
  position: integer("position").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  uniqueIndex("user_home_pins_user_tool_unique").on(table.userId, table.toolId),
  index("user_home_pins_user_idx").on(table.userId, table.position),
]);

export const recurringInvoiceSchedules = sqliteTable("recurring_invoice_schedules", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  invoiceId: integer("invoice_id").notNull().references(() => invoices.id, { onDelete: "cascade" }),
  frequency: text("frequency", { enum: ["weekly", "monthly"] }).notNull(),
  nextRunDate: text("next_run_date").notNull(),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  lastGeneratedInvoiceId: integer("last_generated_invoice_id").references(() => invoices.id, { onDelete: "set null" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("recurring_invoice_schedules_due_idx").on(table.active, table.nextRunDate),
]);


export const jobMessages = sqliteTable("job_messages", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
  sender: text("sender", { enum: ["contractor", "client", "system"] }).notNull().default("contractor"),
  body: text("body").notNull().default(""),
  imageBlobKey: text("image_blob_key"),
  imageFilename: text("image_filename").notNull().default(""),
  imageContentType: text("image_content_type").notNull().default(""),
  voiceBlobKey: text("voice_blob_key"),
  voiceFilename: text("voice_filename").notNull().default(""),
  voiceContentType: text("voice_content_type").notNull().default(""),
  voiceDurationSeconds: integer("voice_duration_seconds").notNull().default(0),
  readAt: integer("read_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("job_messages_job_idx").on(table.jobId),
]);

export const bidBoardItems = sqliteTable("bid_board_items", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull(),
  listingId: integer("listing_id").references(() => marketplaceListings.id, { onDelete: "set null" }),
  requestId: integer("request_id").references(() => marketplaceListings.id, { onDelete: "set null" }),
  title: text("title").notNull(),
  stage: text("stage", { enum: ["interested", "estimating", "submitted", "won", "lost"] }).notNull().default("interested"),
  dueDate: text("due_date").notNull().default(""),
  remindAt: integer("remind_at", { mode: "timestamp_ms" }),
  notes: text("notes").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("bid_board_items_user_idx").on(table.userId),
]);

// Mission Control analytics: subscription lifecycle events. One row per
// meaningful billing transition, written by the Stripe webhook handler and
// Play Billing verification. Powers the platform admin analytics dashboard.
export const subscriptionEvents = sqliteTable("subscription_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull().references(() => authUsers.id, { onDelete: "cascade" }),
  eventType: text("event_type", { enum: ["subscribed", "cancelled", "expired", "renewed", "founding_claimed", "play_subscribed", "charge_refunded", "refund_reversal", "founding_cap_reached"] }).notNull(),
  plan: text("plan", { enum: ["monthly", "annual", "lifetime", "play_monthly"] }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("subscription_events_user_idx").on(table.userId),
  index("subscription_events_created_idx").on(table.createdAt),
  index("subscription_events_type_idx").on(table.eventType),
]);

// Exit survey: why a customer left Premium. Shown once as a gentle prompt
// after a subscription ends; feeds the churn breakdown in Mission Control.
export const cancellationFeedback = sqliteTable("cancellation_feedback", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull().references(() => authUsers.id, { onDelete: "cascade" }),
  reason: text("reason", { enum: ["too_expensive", "not_using_enough", "missing_features", "switched_tool", "business_closed", "temporary_break", "other"] }).notNull(),
  details: text("details").notNull().default(""),
  plan: text("plan", { enum: ["monthly", "annual", "lifetime", "play_monthly"] }).notNull().default("monthly"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("cancellation_feedback_user_idx").on(table.userId),
  index("cancellation_feedback_created_idx").on(table.createdAt),
]);

// Build 0.6: exit feedback when an app user (team member) is deleted.
// Shown in Admin -> Users so the owner sees why people left.
export const appUserExitFeedback = sqliteTable("app_user_exit_feedback", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  companyId: integer("company_id").notNull().default(1),
  userName: text("user_name").notNull(),
  role: text("role", { enum: ["owner", "crew"] }).notNull(),
  reason: text("reason", { enum: ["too_expensive", "not_using_enough", "missing_features", "switched_tool", "business_closed", "temporary_break", "other"] }).notNull(),
  details: text("details").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("app_user_exit_feedback_company_idx").on(table.companyId),
  index("app_user_exit_feedback_created_idx").on(table.createdAt),
]);

// Platform support inbox: reports sent from Settings -> Customer support land
// here server-side so Danny sees them in the platform admin console. The local
// per-device `supportReports` table above stays for the contractor's own crew
// support flow and is untouched by this feature.
export const platformSupportReports = sqliteTable("platform_support_reports", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull().references(() => authUsers.id, { onDelete: "cascade" }),
  userName: text("user_name").notNull(),
  userEmail: text("user_email").notNull(),
  kind: text("kind", { enum: ["support", "problem", "question", "general", "feature"] }).notNull(),
  subject: text("subject").notNull(),
  message: text("message").notNull(),
  // Screenshot blob keys the user attached from Settings -> Send a report
  // (JSON array of blob-store keys, max 4, migration 0084). Keys only — the
  // bytes live in blob storage under `support-screenshots/<userId>/`.
  screenshotKeysJson: text("screenshot_keys").notNull().default("[]"),
  language: text("language", { enum: ["en", "es"] }).notNull().default("en"),
  status: text("status", { enum: ["open", "resolved"] }).notNull().default("open"),
  isUnread: integer("is_unread", { mode: "boolean" }).notNull().default(true),
  resolvedAt: integer("resolved_at", { mode: "timestamp_ms" }),
  // Admin panel Phase 2: ticket priority + assignment.
  priority: text("priority", { enum: ["low", "normal", "high", "urgent"] }).notNull().default("normal"),
  assignedTo: integer("assigned_to").references(() => authUsers.id, { onDelete: "set null" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("platform_support_reports_user_idx").on(table.userId),
  index("platform_support_reports_created_idx").on(table.createdAt),
  index("platform_support_reports_status_idx").on(table.status),
  index("platform_support_reports_priority_idx").on(table.priority),
  index("platform_support_reports_assigned_idx").on(table.assignedTo),
]);

// Admin panel Phase 2: team-only internal notes on a support ticket. Never
// shown to the user.
export const platformSupportNotes = sqliteTable("platform_support_notes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  reportId: integer("report_id").notNull().references(() => platformSupportReports.id, { onDelete: "cascade" }),
  authorId: integer("author_id").notNull().references(() => authUsers.id, { onDelete: "cascade" }),
  note: text("note").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("platform_support_notes_report_idx").on(table.reportId),
]);

// Admin panel Phase 2: terms/privacy version history. Latest row per kind is
// the current published version.
export const platformPolicyVersions = sqliteTable("platform_policy_versions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", { enum: ["terms", "privacy"] }).notNull(),
  version: text("version").notNull(),
  url: text("url").notNull().default(""),
  effectiveAt: integer("effective_at", { mode: "timestamp_ms" }),
  publishedBy: integer("published_by").references(() => authUsers.id, { onDelete: "set null" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("platform_policy_versions_kind_idx").on(table.kind),
]);

// Admin panel Phase 2: TOTP 2FA secrets for platform team logins.
export const adminTotpSecrets = sqliteTable("admin_totp_secrets", {
  userId: integer("user_id").primaryKey().notNull().references(() => authUsers.id, { onDelete: "cascade" }),
  secret: text("secret").notNull(),
  verified: integer("verified", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  verifiedAt: integer("verified_at", { mode: "timestamp_ms" }),
  // F-39 (security audit 2026-12-19, migration 0106): the highest TOTP
  // time-step already consumed at login — a code whose step is <= this
  // is a replay and is rejected. NULL = no code consumed yet.
  lastUsedStep: integer("last_used_step"),
  // F-39: single-use recovery codes, stored as a JSON array of SHA-256
  // hashes (plaintext is shown once, at enrollment). NULL = none issued.
  recoveryCodeHashes: text("recovery_code_hashes"),
});

// Two-way replies on a support report. `sender` is who wrote it; there are
// deliberately no read receipts — only Danny's unread badge on the inbox.
export const platformSupportReplies = sqliteTable("platform_support_replies", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  reportId: integer("report_id").notNull().references(() => platformSupportReports.id, { onDelete: "cascade" }),
  sender: text("sender", { enum: ["user", "admin"] }).notNull(),
  message: text("message").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("platform_support_replies_report_idx").on(table.reportId),
  index("platform_support_replies_created_idx").on(table.createdAt),
]);

// Platform admin suite (2026-10-07): broadcast pushes, business verification,
// feature flags, and abuse controls. All writes happen through admin-gated
// actions in platform-admin.ts; reads of flags are public via getFeatureFlags.

// Broadcast push history: one row per admin-composed broadcast.
export const broadcastLog = sqliteTable("broadcast_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  body: text("body").notNull(),
  segment: text("segment", { enum: ["all", "pro", "free"] }).notNull(),
  sentCount: integer("sent_count").notNull().default(0),
  createdBy: integer("created_by").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("broadcast_log_created_idx").on(table.createdAt),
]);

// Business verification: one row per company (workspace). License numbers
// come from the per-company `settings` row; status is admin-reviewed.
export const businessVerifications = sqliteTable("business_verifications", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  companyId: integer("company_id").notNull().unique(),
  licenseNumber: text("license_number").notNull().default(""),
  status: text("status", { enum: ["pending", "verified", "rejected"] }).notNull().default("pending"),
  note: text("note").notNull().default(""),
  reviewedBy: integer("reviewed_by"),
  reviewedAt: integer("reviewed_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// Feature flags: the canonical store for platform-wide switches. Public
// clients read the safe subset via getFeatureFlags; only admins can toggle.
export const featureFlags = sqliteTable("feature_flags", {
  key: text("key").primaryKey(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  description: text("description").notNull().default(""),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// Abuse controls: per-user send caps (overrides of the platform defaults).
export const sendCaps = sqliteTable("send_caps", {
  userId: integer("user_id").primaryKey(),
  maxSmsPerDay: integer("max_sms_per_day").notNull(),
  maxPushPerDay: integer("max_push_per_day").notNull(),
  // F-21 (migration 0107): email joins the send-cap system.
  maxEmailPerDay: integer("max_email_per_day").notNull().default(2000),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// Accounts auto- or manually blocked from sending (SMS log + push).
export const blockedSenders = sqliteTable("blocked_senders", {
  userId: integer("user_id").primaryKey(),
  reason: text("reason").notNull().default(""),
  blockedBy: integer("blocked_by"),
  blockedAt: integer("blocked_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// Send accounting: per-user, per-channel, per day/hour counters.
export const sendUsage = sqliteTable("send_usage", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull(),
  channel: text("channel", { enum: ["sms", "push", "email"] }).notNull(),
  period: text("period", { enum: ["day", "hour"] }).notNull(),
  periodStart: integer("period_start", { mode: "timestamp_ms" }).notNull(),
  count: integer("count").notNull().default(0),
}, (table) => [
  uniqueIndex("send_usage_user_channel_period_start_unique").on(table.userId, table.channel, table.period, table.periodStart),
  index("send_usage_user_idx").on(table.userId, table.channel),
]);

// ---------------------------------------------------------------------------
// Admin panel Phase 1 (2026-10-09): team roles, impersonation marker,
// keyword auto-mod rules, user/message reports, promo-code log.
// ---------------------------------------------------------------------------

// Team roles for the admin panel. A platform admin (auth_users.is_platform_admin)
// is implicitly role "admin"; everyone else needs a row here.
export const adminTeamRoles = sqliteTable("admin_team_roles", {
  userId: integer("user_id").primaryKey().references(() => authUsers.id, { onDelete: "cascade" }),
  role: text("role", { enum: ["admin", "support", "moderator"] }).notNull(),
  grantedBy: integer("granted_by").references(() => authUsers.id, { onDelete: "set null" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// Reports filed against users or marketplace messages. (Listing flags live in
// marketplace_flags.) Status transitions are decided in the moderation queue.
export const userReports = sqliteTable("user_reports", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  targetType: text("target_type", { enum: ["user", "message"] }).notNull(),
  targetId: integer("target_id").notNull(),
  reporterUserId: integer("reporter_user_id").references(() => authUsers.id, { onDelete: "set null" }),
  reason: text("reason", { enum: ["spam", "explicit", "illegal", "scam", "misleading", "other"] }).notNull().default("other"),
  details: text("details").notNull().default(""),
  status: text("status", { enum: ["open", "reviewed_ok", "reviewed_actioned"] }).notNull().default("open"),
  decidedBy: integer("decided_by").references(() => authUsers.id, { onDelete: "set null" }),
  decidedAt: integer("decided_at", { mode: "timestamp_ms" }),
  decisionNote: text("decision_note").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("user_reports_status_idx").on(table.status, table.createdAt),
  index("user_reports_target_idx").on(table.targetType, table.targetId),
]);

// Keyword auto-moderation rules, evaluated on marketplace listing create/update.
// action "hold" -> moderation_status='held' (hidden until reviewed);
// "flag" -> bumps flag_count so the threshold review path picks it up.
export const moderationKeywordRules = sqliteTable("moderation_keyword_rules", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  pattern: text("pattern").notNull(),
  action: text("action", { enum: ["flag", "hold"] }).notNull().default("flag"),
  note: text("note").notNull().default(""),
  createdBy: integer("created_by").references(() => authUsers.id, { onDelete: "set null" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// Local log of Stripe coupons created from the admin panel (Stripe is source
// of truth; this exists for the admin UI + audit trail).
export const promoCodeLog = sqliteTable("promo_code_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  stripeCouponId: text("stripe_coupon_id").notNull().unique(),
  code: text("code").notNull().default(""),
  percentOff: integer("percent_off"),
  amountOffCents: integer("amount_off_cents"),
  duration: text("duration").notNull().default("once"),
  createdBy: integer("created_by").references(() => authUsers.id, { onDelete: "set null" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// Crane Run leaderboard scores (0073; weekly since 0077, Danny 2026-10-14):
// one best score per user per day, keyed by ET calendar date. The board
// aggregates the current America/New_York week (Mon–Sun) from these rows,
// so it resets weekly with no cron. display_name is resolved at submit
// time (company name when the account has one, else the user's name).
export const dailyGameScores = sqliteTable("daily_game_scores", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull().references(() => authUsers.id, { onDelete: "cascade" }),
  displayName: text("display_name").notNull().default(""),
  score: integer("score").notNull().default(0),
  scoreDate: text("score_date").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  uniqueIndex("daily_game_scores_user_date_unique").on(table.userId, table.scoreDate),
  index("daily_game_scores_date_score_idx").on(table.scoreDate, table.score),
]);

// Crane Run weekly champions (0077, Danny 2026-10-14): when a week ends,
// its #1 opted-in player is snapshotted once (lazily, on first read of the
// new week). The champion's prize is the following week as a free brand
// spotlight: a champion card on the Crane Run screen and a "Featured Pro"
// card in the Marketplace. business_name is the name resolved at snapshot
// time (company name when the account has one, else the user's name) and
// is stored as text so the spotlight survives later renames/deletion.
export const weeklyGameChampions = sqliteTable("weekly_game_champions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  weekStart: text("week_start").notNull(),
  userId: integer("user_id").references(() => authUsers.id, { onDelete: "set null" }),
  businessName: text("business_name").notNull().default(""),
  score: integer("score").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  uniqueIndex("weekly_game_champions_week_unique").on(table.weekStart),
]);

// Promotions (0092, Danny 2026-11-01): Office email campaigns. A campaign
// is composed (template composer or custom creative), targeted at one of
// three recipient modes (individual picks / the never-closed estimate
// segment / all contacts with an email), then sent once via Resend. Sent
// campaigns are locked; "duplicate" copies one into a fresh draft.
export const campaigns = sqliteTable("campaigns", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  type: text("type", { enum: ["promotion", "blog"] }).notNull().default("promotion"),
  status: text("status", { enum: ["draft", "sending", "sent"] }).notNull().default("draft"),
  subject: text("subject").notNull().default(""),
  prompt: text("prompt").notNull().default(""),
  headline: text("headline").notNull().default(""),
  bodyText: text("body_text").notNull().default(""),
  ctaLabel: text("cta_label").notNull().default(""),
  ctaUrl: text("cta_url").notNull().default(""),
  imageBlobKey: text("image_blob_key"),
  customHtml: text("custom_html").notNull().default(""),
  recipientMode: text("recipient_mode", { enum: ["individual", "never_closed", "all"] }).notNull().default("all"),
  recipientClientIdsJson: text("recipient_client_ids_json").notNull().default("[]"),
  recipientCount: integer("recipient_count").notNull().default(0),
  sentCount: integer("sent_count").notNull().default(0),
  failedCount: integer("failed_count").notNull().default(0),
  sentAt: integer("sent_at", { mode: "timestamp_ms" }),
  createdByUserId: integer("created_by_user_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("campaigns_company_idx").on(table.companyId),
]);

// One row per attempted recipient of a campaign send. The per-recipient
// unsubscribe token powers the public /u/:token endpoint; a click lands
// the address in email_suppressions and excludes it from every future
// promotional send in all segment modes.
export const campaignRecipients = sqliteTable("campaign_recipients", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  campaignId: integer("campaign_id").notNull().references(() => campaigns.id, { onDelete: "cascade" }),
  clientId: integer("client_id").references(() => clients.id, { onDelete: "set null" }),
  clientName: text("client_name").notNull().default(""),
  email: text("email").notNull(),
  status: text("status", { enum: ["sent", "failed"] }).notNull().default("sent"),
  error: text("error").notNull().default(""),
  unsubscribeToken: text("unsubscribe_token").notNull(),
  sentAt: integer("sent_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  uniqueIndex("campaign_recipients_token_idx").on(table.unsubscribeToken),
  index("campaign_recipients_campaign_idx").on(table.campaignId),
]);

export const emailSuppressions = sqliteTable("email_suppressions", {
  companyId: integer("company_id").notNull().default(1),
  id: integer("id").primaryKey({ autoIncrement: true }),
  email: text("email").notNull(),
  clientId: integer("client_id").references(() => clients.id, { onDelete: "set null" }),
  source: text("source", { enum: ["unsubscribe"] }).notNull().default("unsubscribe"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  uniqueIndex("email_suppressions_company_email_idx").on(table.companyId, table.email),
]);
