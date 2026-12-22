import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { api } from "../api";
import { useTerms } from "../components/useTerms";
import type { Job, JobPhoto, PhotoStage, ProductionStage } from "../types";
import { PHOTO_STAGE_LABELS, PRODUCTION_STAGES, PRODUCTION_STAGE_LABELS } from "../types";
import { cleanError, downloadUrl, fileToBase64, formatDate, formatDateTime, formatMoney, invoiceStatusLabel, parseMoney, quoteStatusLabel, todayIso } from "../utils";
import type { DocSelection } from "./Documents";
import { PortalLinkPanel } from "../components/LinkPanel";
import { WorkSummaryPanel } from "../components/WorkSummaryPanel";
import { JobLoadsPanel } from "../components/JobLoadsPanel";
import { DailyLogsPanel, ProgressPanel, PunchListPanel, ScansPanel } from "../components/JobOpsPanels";
import { MilestonesPanel, PermitsPanel, SelectionsPanel } from "../components/JobNewPanels";
import { PurchasingPanel } from "./Registers";
import { ProductionBoard } from "./ProductionBoard";
import { TimelineFeed } from "./Timeline";

/** Wave 1 budget-vs-actual: contract (incl. signed COs) against
 *  invoiced/paid and the job's logged costs. Margin shows only when
 *  costs exist — otherwise an honest "no costs logged yet". When the
 *  member's seeMoney switch is off the server blanks every value and
 *  this renders the hidden note instead. */
function JobBudgetBlock({ budget }: { budget: import("../types").JobBudget }) {
  if (budget.contract === "" && budget.invoiced === "" && budget.costs === "") {
    return <p className="muted">Money totals are hidden by your access settings.</p>;
  }
  return (
    <>
      <div className="mini-stats">
        <div><span>Contract</span><strong>{formatMoney(budget.contract)}</strong></div>
        <div><span>Invoiced</span><strong>{formatMoney(budget.invoiced)}</strong></div>
        <div><span>Paid</span><strong>{formatMoney(budget.paid)}</strong></div>
        <div><span>Costs</span><strong>{formatMoney(budget.costs)}</strong></div>
      </div>
      {budget.hasCosts && budget.marginPercent !== null ? (
        <p className={`margin-line${budget.lowMargin ? " is-low" : ""}`}>
          Margin {budget.marginPercent.toFixed(1)}%
          {budget.lowMargin ? " — under the 15% flag line. Check this job's costs." : ""}
        </p>
      ) : (
        <p className="muted small">Margin — · no costs logged yet. Add receipts, time, or expenses and the margin appears here.</p>
      )}
      {budget.hasCosts ? (
        <dl className="detail-list compact">
          <div><dt>Materials</dt><dd>{formatMoney(budget.materials)}</dd></div>
          <div><dt>Labor</dt><dd>{formatMoney(budget.labor)}</dd></div>
          <div><dt>Expenses</dt><dd>{formatMoney(budget.expenses)}</dd></div>
          <div><dt>Subcontractors</dt><dd>{formatMoney(budget.subcontractors)}</dd></div>
        </dl>
      ) : null}
    </>
  );
}

export function JobsView({
  selectedJobId,
  onSelectJob,
  onOpenDocument,
  canDelete,
}: {
  selectedJobId: number | null;
  onSelectJob: (id: number | null) => void;
  onOpenDocument: (sel: DocSelection) => void;
  /** Deletes are Admin-only (Danny 2026-10-24); the server enforces, this only hides the buttons. */
  canDelete: boolean;
}) {
  const [search, setSearch] = useState("");
  const [debounced, setDebounced] = useState("");
  const [mode, setMode] = useState<"list" | "board">("list");
  const [creating, setCreating] = useState(false);
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "completed">("all");
  const searchTimer = useRef<number | undefined>(undefined);

  const jobsQuery = useQuery({
    queryKey: ["jobs", debounced],
    queryFn: () => api.listJobs({ search: debounced }),
  });
  const invoicesQuery = useQuery({ queryKey: ["invoices"], queryFn: () => api.listInvoices({}) });
  const quotesQuery = useQuery({ queryKey: ["quotes"], queryFn: () => api.listQuotes({}) });
  const boardQuery = useQuery({ queryKey: ["production-board"], queryFn: () => api.getProductionBoard({}) });
  // The list's money columns resolve the way every other surface does.
  // The raw job-row fields read "—"/$0 for any job whose contract lives
  // in a signed contract document or whose balance lives in its
  // invoices (crawl A4): Contract comes from the board's resolved
  // contract (contract summary incl. signed change orders), Balance
  // from the job's invoice balances — the stored amountDue stays the
  // fallback for jobs with no invoices yet (a converted quote carries
  // its total there until it is invoiced).
  const contractByJob = useMemo(() => {
    const map = new Map<number, number>();
    for (const bj of boardQuery.data?.jobs ?? []) map.set(bj.id, parseMoney(bj.contractSum));
    return map;
  }, [boardQuery.data]);
  const balanceByJob = useMemo(() => {
    const map = new Map<number, number>();
    for (const inv of invoicesQuery.data?.invoices ?? []) {
      if (inv.jobId != null) map.set(inv.jobId, (map.get(inv.jobId) ?? 0) + parseMoney(inv.balanceRemaining));
    }
    return map;
  }, [invoicesQuery.data]);
  // Round 2 fallback: a job whose board contract resolves to nothing
  // (no contract documents, nothing typed into the stored field) can
  // still carry its contract value in its own linked documents — the
  // newest accepted quote wins (its accepted-options total when the
  // client accepted options), else the sum of its linked invoices.
  // Every field used here rides the production listQuotes/listInvoices
  // response schemas (accepted, superseded, total, optionSelection.
  // accepted.totalWithOptions, jobId all survive the zod shaping).
  const docContractByJob = useMemo(() => {
    const map = new Map<number, number>();
    for (const inv of invoicesQuery.data?.invoices ?? []) {
      if (inv.jobId != null) map.set(inv.jobId, (map.get(inv.jobId) ?? 0) + parseMoney(inv.total));
    }
    const accepted = (quotesQuery.data?.quotes ?? [])
      .filter((q) => q.jobId != null && q.accepted && !q.superseded)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
    for (const q of accepted) {
      const total = q.optionSelection.accepted ? parseMoney(q.optionSelection.accepted.totalWithOptions) : parseMoney(q.total);
      if (total > 0) map.set(q.jobId!, total);
    }
    return map;
  }, [invoicesQuery.data, quotesQuery.data]);
  const contractFor = (j: Job) => {
    const board = contractByJob.get(j.id);
    if (board != null && board > 0) return board;
    const stored = parseMoney(j.contractSum);
    if (stored > 0) return stored;
    return docContractByJob.get(j.id) ?? stored;
  };
  const balanceFor = (j: Job) => (balanceByJob.has(j.id) ? balanceByJob.get(j.id)! : parseMoney(j.amountDue));
  const jobs = useMemo(() => jobsQuery.data?.jobs ?? [], [jobsQuery.data]);
  const filtered = useMemo(
    () => jobs.filter((j) => statusFilter === "all" || (statusFilter === "completed" ? !!j.completedAt : !j.completedAt)),
    [jobs, statusFilter],
  );
  const selected = jobs.find((j) => j.id === selectedJobId) ?? null;

  return (
    <div className="view">
      <div className="view-head">
        <div>
          <h1>Jobs</h1>
          <p className="view-sub">{`${jobs.length} jobs · ${jobs.filter((j) => !j.completedAt).length} active.`}</p>
        </div>
        <div className="head-controls">
          <button type="button" className="btn btn-primary" onClick={() => setCreating(true)}>+ New job</button>
          <div className="segmented" role="group" aria-label="Jobs view mode">
            <button type="button" className={mode === "list" ? "active" : ""} onClick={() => setMode("list")}>List</button>
            <button type="button" className={mode === "board" ? "active" : ""} onClick={() => setMode("board")}>Production Board</button>
          </div>
          {mode === "list" ? (
          <div className="segmented" role="group" aria-label="Status filter">
            {(["all", "active", "completed"] as const).map((s) => (
              <button key={s} type="button" className={statusFilter === s ? "active" : ""} onClick={() => setStatusFilter(s)}>
                {s === "all" ? "All" : s === "active" ? "Active" : "Completed"}
              </button>
            ))}
          </div>
          ) : null}
          {mode === "list" ? (
          <div className="search-box">
            <input
              value={search}
              placeholder="Search client, type, address…"
              onChange={(e) => {
                setSearch(e.target.value);
                window.clearTimeout(searchTimer.current);
                searchTimer.current = window.setTimeout(() => setDebounced(e.target.value), 250);
              }}
            />
          </div>
          ) : null}
        </div>
      </div>

      {creating ? (
        <NewJobModal
          onClose={() => setCreating(false)}
          onCreated={(id) => { setCreating(false); setMode("list"); onSelectJob(id); }}
        />
      ) : null}

      {mode === "board" ? (
        <ProductionBoard onOpenJob={(id) => { onSelectJob(id); setMode("list"); }} />
      ) : (
      <div className={selected ? "split-layout jobs-split" : ""}>
        <section className="panel table-panel">
          {jobsQuery.isLoading ? <div className="view-loading">Loading jobs…</div> : null}
          {jobsQuery.isError ? (
            <div className="empty-state">
              <div className="empty-icon">◍</div>
              <p>Couldn't load jobs.</p>
              <button type="button" className="btn btn-primary" onClick={() => void jobsQuery.refetch()}>Try again</button>
            </div>
          ) : null}
          {!jobsQuery.isLoading && !jobsQuery.isError && filtered.length === 0 ? (
            <div className="empty-state">
              <div className="empty-icon">🛠</div>
              <p>{debounced || statusFilter !== "all" ? "No jobs match this filter." : "No jobs yet — convert a lead from the Pipeline to create the first one."}</p>
            </div>
          ) : null}
          {filtered.length > 0 ? (
            <table className="data-table">
              <thead>
                <tr>
                  <th>Client</th>
                  <th>Type</th>
                  <th>Address</th>
                  <th>Date</th>
                  <th className="num">Contract sum</th>
                  <th className="num">Balance</th>
                  <th>Stage</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((j) => (
                  <tr key={j.id} className={j.id === selectedJobId ? "selected" : ""} onClick={() => onSelectJob(j.id)}>
                    <td>{j.clientName || "—"}</td>
                    <td>{j.jobType || "—"}</td>
                    <td className="cell-address">{j.jobAddress || "—"}</td>
                    <td>{formatDate(j.jobDate)}</td>
                    <td className="num">{contractFor(j) > 0 ? formatMoney(contractFor(j)) : "—"}</td>
                    <td className="num">{balanceFor(j) > 0 ? <span className="overdue">{formatMoney(balanceFor(j))}</span> : formatMoney(0)}</td>
                    <td><span className={`stage-pill stage-${j.productionStage}`}>{PRODUCTION_STAGE_LABELS[j.productionStage]}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
        </section>

        {selected ? <JobDetail jobId={selected.id} onClose={() => onSelectJob(null)} onOpenDocument={onOpenDocument} canDelete={canDelete} /> : null}
      </div>
      )}
    </div>
  );
}

function JobDetail({ jobId, onClose, onOpenDocument, canDelete }: { jobId: number; onClose: () => void; onOpenDocument: (sel: DocSelection) => void; canDelete: boolean }) {
  const terms = useTerms();
  const queryClient = useQueryClient();
  const detailQuery = useQuery({
    queryKey: ["job", jobId],
    queryFn: () => api.getJob({ id: jobId }),
  });
  const quotesQuery = useQuery({ queryKey: ["quotes"], queryFn: () => api.listQuotes({}) });
  const invoicesQuery = useQuery({ queryKey: ["invoices"], queryFn: () => api.listInvoices({}) });
  const budgetQuery = useQuery({ queryKey: ["job-budget", jobId], queryFn: () => api.getJobBudget({ jobId }) });
  const timelineQuery = useQuery({ queryKey: ["job-timeline", jobId], queryFn: () => api.getJobTimeline({ jobId }) });
  const [stageNote, setStageNote] = useState("");
  const stageMutation = useMutation({
    mutationFn: (stage: ProductionStage) => api.setJobProductionStage({ jobId, stage }),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ["job", jobId] });
      void queryClient.invalidateQueries({ queryKey: ["job-budget", jobId] });
      void queryClient.invalidateQueries({ queryKey: ["job-timeline", jobId] });
      void queryClient.invalidateQueries({ queryKey: ["jobs"] });
      void queryClient.invalidateQueries({ queryKey: ["production-board"] });
      void queryClient.invalidateQueries({ queryKey: ["follow-up-queue"] });
      setStageNote(
        result.reviewFollowUp === "emailed" ? "Review request emailed to the client."
        : result.reviewFollowUp === "queued" ? "Marked complete — a review-request follow-up was added to the queue."
        : result.reviewFollowUp === "already" ? "A review request already went out for this job."
        : "",
      );
    },
    onError: (err) => setStageNote(cleanError(err)),
  });
  // Manual review request (Danny 2026-11-01): one-click send for a
  // completed job, sharing the automation's exactly-once record; Resend
  // is the explicit override. State comes back on getJob as
  // reviewRequestedAt (the shared automation_logs record).
  const [reviewNote, setReviewNote] = useState("");
  const reviewMutation = useMutation({
    mutationFn: (resend: boolean) => api.sendReviewRequest({ jobId, resend }),
    onSuccess: (result) => {
      setReviewNote(result.emailed ? "Review request emailed to the client." : "A review request already went out for this job.");
      void queryClient.invalidateQueries({ queryKey: ["job", jobId] });
      void queryClient.invalidateQueries({ queryKey: ["job-timeline", jobId] });
      void queryClient.invalidateQueries({ queryKey: ["production-board"] });
    },
    onError: (err) => setReviewNote(cleanError(err)),
  });
  // Contact editing (Danny 2026-11-01): phone / email / job site
  // address edit in place. The save updates the job's snapshot AND the
  // linked client (server-side updateJobClientInfo: phone/email update
  // on the client; the address is appended to the client's saved
  // addresses, never replacing one).
  const [editingContact, setEditingContact] = useState(false);
  const [contactPhone, setContactPhone] = useState("");
  const [contactEmail, setContactEmail] = useState("");
  const [contactAddress, setContactAddress] = useState("");
  const [contactNote, setContactNote] = useState("");
  const contactMutation = useMutation({
    mutationFn: () => api.updateJobClientInfo({ jobId, clientPhone: contactPhone.trim(), clientEmail: contactEmail.trim(), jobAddress: contactAddress.trim() }),
    onSuccess: (result) => {
      setEditingContact(false);
      setContactNote(result.clientSynced ? "Saved — the client record in Clients was updated too." : "Saved to this job (it has no linked client record).");
      void queryClient.invalidateQueries({ queryKey: ["job", jobId] });
      void queryClient.invalidateQueries({ queryKey: ["jobs"] });
      void queryClient.invalidateQueries({ queryKey: ["clients"] });
      void queryClient.invalidateQueries({ queryKey: ["client"] });
    },
    onError: (err) => setContactNote(cleanError(err)),
  });
  const startContactEdit = () => {
    const current = detailQuery.data?.job;
    if (!current) return;
    setContactPhone(current.clientPhone);
    setContactEmail(current.clientEmail);
    setContactAddress(current.jobAddress);
    setContactNote("");
    setEditingContact(true);
  };
  const data = detailQuery.data;
  const job: Job | null = data?.job ?? null;
  const jobQuotes = (quotesQuery.data?.quotes ?? []).filter((q) => q.jobId === jobId);
  const jobInvoices = (invoicesQuery.data?.invoices ?? []).filter((i) => i.jobId === jobId);
  // Same fallback chain as the Jobs list (round 2): when neither the
  // contract summary nor the stored field carries a value, the job's
  // own linked documents do — newest accepted quote, else its invoices.
  const jobDocContract = (() => {
    const accepted = jobQuotes
      .filter((q) => q.accepted && !q.superseded)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
    const latest = accepted[accepted.length - 1];
    if (latest) return latest.optionSelection.accepted ? latest.optionSelection.accepted.totalWithOptions : latest.total;
    if (jobInvoices.length > 0) return String(jobInvoices.reduce((s, inv) => s + parseMoney(inv.total), 0));
    return "";
  })();
  const contractSumDisplay = data?.contractSummary && parseMoney(data.contractSummary.revisedTotal) > 0
    ? data.contractSummary.revisedTotal
    : parseMoney(job?.contractSum ?? "") > 0 ? (job?.contractSum ?? "") : jobDocContract;

  return (
    <aside className="panel detail-panel job-detail-panel">
      <div className="drawer-head">
        <div>
          <h2>{job ? (job.jobType || "Job") : "Job"}</h2>
          <span className="drawer-sub">{job ? `${job.clientName} · ${PRODUCTION_STAGE_LABELS[job.productionStage] ?? job.productionStage}` : ""}</span>
        </div>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">✕</button>
      </div>

      {detailQuery.isLoading ? <p className="muted">Loading job…</p> : null}
      {detailQuery.isError ? <p className="inline-error">Couldn't load this job's detail.</p> : null}
      {data && !job ? <p className="muted">This job no longer exists.</p> : null}

      {job ? (
        <>
          <dl className="detail-list facts-grid">
            <div><dt>Client</dt><dd>{job.clientName || "—"}</dd></div>
            <div><dt>Phone</dt><dd>{editingContact ? <input className="contact-input" type="tel" value={contactPhone} onChange={(e) => setContactPhone(e.target.value)} placeholder="Add a phone number" aria-label="Client phone" /> : (job.clientPhone || "—")}</dd></div>
            <div><dt>Email</dt><dd>{editingContact ? <input className="contact-input" type="email" value={contactEmail} onChange={(e) => setContactEmail(e.target.value)} placeholder="Add an email" aria-label="Client email" /> : (job.clientEmail || "—")}</dd></div>
            <div><dt>Address</dt><dd>{editingContact ? <input className="contact-input" value={contactAddress} onChange={(e) => setContactAddress(e.target.value)} placeholder="Job site address" aria-label="Job site address" /> : (job.jobAddress || "—")}</dd></div>
            <div><dt>Job date</dt><dd>{formatDate(job.jobDate)}</dd></div>
            {job.appointmentAt ? <div><dt>Appointment</dt><dd>{formatDate(job.appointmentAt)}</dd></div> : null}
            {job.dueDate ? <div><dt>Due date</dt><dd>{formatDate(job.dueDate)}</dd></div> : null}
            {job.completedAt ? <div><dt>Completed</dt><dd>{formatDate(job.completedAt)}</dd></div> : null}
            {job.notes ? <div className="wide"><dt>Notes</dt><dd>{job.notes}</dd></div> : null}
            {job.paymentNotes ? <div className="wide"><dt>Payment notes</dt><dd>{job.paymentNotes}</dd></div> : null}
          </dl>

          <div className="contact-edit-bar">
            {editingContact ? (
              <>
                <button type="button" className="btn btn-primary btn-small" disabled={contactMutation.isPending} onClick={() => contactMutation.mutate()}>
                  {contactMutation.isPending ? "Saving…" : "Save contact info"}
                </button>
                <button type="button" className="btn btn-ghost btn-small" disabled={contactMutation.isPending} onClick={() => setEditingContact(false)}>Cancel</button>
                <span className="muted small">
                  {job.clientId
                    ? "Saving also updates the client in Clients — a new address is added to their saved addresses, never replacing one."
                    : "This job isn't linked to a client record, so the edit saves to the job only."}
                </span>
              </>
            ) : (
              <button type="button" className="btn btn-ghost btn-small" onClick={startContactEdit}>✎ Edit phone, email &amp; address</button>
            )}
          </div>
          {contactNote ? <p className="feed-meta block contact-note">{contactNote}</p> : null}

          <section className="drawer-section">
            <h3>Production stage</h3>
            <select
              className="stage-select"
              value={job.productionStage}
              disabled={stageMutation.isPending}
              onChange={(e) => { setStageNote(""); stageMutation.mutate(e.target.value as ProductionStage); }}
              aria-label="Production stage"
            >
              {PRODUCTION_STAGES.map((s) => <option key={s} value={s}>{PRODUCTION_STAGE_LABELS[s]}</option>)}
            </select>
            {stageNote ? <p className="feed-meta block">{stageNote}</p> : null}
            <p className="muted small">Moving to Complete asks for a review (email if enabled, otherwise a queue task).</p>
          </section>

          <PortalLinkPanel jobId={job.id} />

          <WorkSummaryPanel jobId={job.id} />

          {job.completedAt ? (
            <section className="drawer-section">
              <h3>Review request</h3>
              {data?.reviewRequestedAt ? (
                <>
                  <p className="feed-meta block">★ Review requested · {formatDate(data.reviewRequestedAt)}</p>
                  <button type="button" className="btn btn-ghost btn-small" disabled={reviewMutation.isPending} onClick={() => reviewMutation.mutate(true)}>
                    {reviewMutation.isPending ? "Sending…" : "Resend review request"}
                  </button>
                </>
              ) : job.clientEmail ? (
                <button type="button" className="btn btn-primary btn-small" disabled={reviewMutation.isPending} onClick={() => reviewMutation.mutate(false)}>
                  {reviewMutation.isPending ? "Sending…" : "Send review request"}
                </button>
              ) : (
                <p className="muted small">Add the client's email above (Edit phone, email &amp; address) to send a review request.</p>
              )}
              {reviewNote ? <p className="feed-meta block">{reviewNote}</p> : null}
            </section>
          ) : null}

          <section className="drawer-section">
            <h3>Amounts</h3>
            <div className="mini-stats">
              <div><span>Contract sum</span><strong>{formatMoney(contractSumDisplay)}</strong></div>
              <div><span>Balance</span><strong>{formatMoney(jobInvoices.length > 0 ? jobInvoices.reduce((s, inv) => s + parseMoney(inv.balanceRemaining), 0) : job.amountDue)}</strong></div>
              <div><span>Deposit</span><strong>{formatMoney(job.depositAmount)}</strong></div>
              <div><span>Photos</span><strong>{job.photoCount}</strong></div>
            </div>
            {data?.contractSummary ? (
              <dl className="detail-list compact">
                <div><dt>Base amount</dt><dd>{formatMoney(data.contractSummary.baseAmount)}</dd></div>
                <div><dt>Signed change orders</dt><dd>{formatMoney(data.contractSummary.signedChangeOrdersTotal)}</dd></div>
                <div><dt>Revised total</dt><dd>{formatMoney(data.contractSummary.revisedTotal)}</dd></div>
                {parseMoney(data.contractSummary.pendingChangeOrdersTotal) > 0 ? (
                  <div><dt>Pending change orders</dt><dd>{formatMoney(data.contractSummary.pendingChangeOrdersTotal)}</dd></div>
                ) : null}
              </dl>
            ) : null}
          </section>

          <JobPhotosSection jobId={job.id} photos={data?.photos ?? []} canDelete={canDelete} />

          <section className="drawer-section">
            <h3>Documents</h3>
            {(data?.documents.length ?? 0) + jobQuotes.length + jobInvoices.length === 0 ? (
              <p className="muted">No documents on this job yet — create one from the Documents section.</p>
            ) : (
              <ul className="link-list">
                {(data?.documents ?? []).map((doc) => (
                  <li key={`doc-${doc.id}`}>
                    <button type="button" onClick={() => onOpenDocument({ kind: doc.kind, id: doc.id })}>
                      <span>{doc.displayTitle || doc.title}</span>
                      <span className="feed-meta">
                        {doc.kind === "change_order" ? "Change order" : "Contract"} · {doc.clientSignedAt ? `Signed ${formatDate(doc.clientSignedAt)}` : "Awaiting client"} · {formatMoney(doc.amount)}
                      </span>
                    </button>
                  </li>
                ))}
                {jobInvoices.map((inv) => (
                  <li key={`inv-${inv.id}`}>
                    <button type="button" onClick={() => onOpenDocument({ kind: "invoice", id: inv.id })}>
                      <span>{inv.invoiceNumber}</span>
                      <span className="feed-meta">Invoice · {invoiceStatusLabel(inv)} · {formatMoney(inv.total)}</span>
                    </button>
                  </li>
                ))}
                {jobQuotes.map((q) => (
                  <li key={`quote-${q.id}`}>
                    <button type="button" onClick={() => onOpenDocument({ kind: "quote", id: q.id })}>
                      <span>{terms.Singular} #{q.id}{q.jobType ? ` — ${q.jobType}` : ""}</span>
                      <span className="feed-meta">{terms.Singular} · {quoteStatusLabel(q)} · {formatMoney(q.total)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="drawer-section">
            <h3>Budget vs actual</h3>
            {budgetQuery.isLoading ? <p className="muted">Loading budget…</p> : null}
            {budgetQuery.data ? <JobBudgetBlock budget={budgetQuery.data.budget} /> : null}
            {budgetQuery.isError ? <p className="muted">Budget isn't available right now.</p> : null}
          </section>

          <JobLoadsPanel jobId={job.id} />

          <PurchasingPanel />

          <section className="drawer-section">
            <h3>Timeline</h3>
            <TimelineFeed events={timelineQuery.data?.events ?? []} isLoading={timelineQuery.isLoading} />
          </section>

          <PunchListPanel jobId={job.id} canDelete={canDelete} />

          <DailyLogsPanel jobId={job.id} />

          <ProgressPanel jobId={job.id} canDelete={canDelete} />

          <ScansPanel jobId={job.id} />

          <SelectionsPanel jobId={job.id} />

          <MilestonesPanel jobId={job.id} />

          <PermitsPanel jobId={job.id} />

          {canDelete ? <JobDeleteZone jobId={job.id} jobLabel={`${job.clientName} · ${job.jobType}`} onDeleted={onClose} /> : null}

          <section className="drawer-section">
            <h3>Linked records</h3>

            <div className="mini-stats">
              <div><span>Documents</span><strong>{(data?.documents.length ?? 0) + jobQuotes.length + jobInvoices.length}</strong></div>
              <div><span>Files</span><strong>{data?.jobFiles.length ?? 0}</strong></div>
              <div><span>Receipts</span><strong>{data?.receipts.length ?? 0}</strong></div>
              <div><span>Time entries</span><strong>{data?.timeEntries.length ?? 0}</strong></div>
            </div>
          </section>
        </>
      ) : null}
    </aside>
  );
}

/* ------------------------------ job photos (Track 1b) ------------------------------ */

interface SoloPhoto {
  url: string;
  caption: string;
  stage: string;
  filename: string;
}

const PHOTO_CONTENT_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"] as const;

function JobPhotosSection({ jobId, photos, canDelete }: { jobId: number; photos: JobPhoto[]; canDelete: boolean }) {
  const queryClient = useQueryClient();
  const [stageFilter, setStageFilter] = useState<"all" | PhotoStage>("all");
  const [galleryIndex, setGalleryIndex] = useState<number | null>(null);
  const [soloPhoto, setSoloPhoto] = useState<SoloPhoto | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [upStage, setUpStage] = useState<PhotoStage>("during");
  const [upCaption, setUpCaption] = useState("");
  const [error, setError] = useState("");
  const [beforeId, setBeforeId] = useState<number | null>(null);
  const [afterId, setAfterId] = useState<number | null>(null);
  const [pairLabel, setPairLabel] = useState("");

  const pairsQuery = useQuery({
    queryKey: ["photo-pairs", jobId],
    queryFn: () => api.listPhotoPairs({ jobId }),
  });
  const pairs = pairsQuery.data?.pairs ?? [];

  const filtered = stageFilter === "all" ? photos : photos.filter((p) => p.stage === stageFilter);
  const befores = photos.filter((p) => p.stage === "before");
  const afters = photos.filter((p) => p.stage === "after");

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["job", jobId] });
    void queryClient.invalidateQueries({ queryKey: ["jobs"] });
    void queryClient.invalidateQueries({ queryKey: ["photo-pairs", jobId] });
  };

  const uploadMutation = useMutation({
    mutationFn: async () => {
      if (!file) throw new Error("Choose a photo first.");
      if (!(PHOTO_CONTENT_TYPES as readonly string[]).includes(file.type)) {
        throw new Error("Use a JPG, PNG, WebP or GIF photo.");
      }
      if (file.size > 20_000_000) throw new Error("That photo is too large — pick one under 20 MB.");
      const dataBase64 = await fileToBase64(file);
      return api.addPhoto({
        jobId,
        stage: upStage,
        caption: upCaption.trim(),
        filename: file.name,
        contentType: file.type as (typeof PHOTO_CONTENT_TYPES)[number],
        capturedAt: new Date(file.lastModified || Date.now()).toISOString(),
        dataBase64,
        annotatedFromId: null,
      });
    },
    onSuccess: () => { setFile(null); setUpCaption(""); setError(""); invalidate(); },
    onError: (e) => setError(cleanError(e)),
  });
  const pairMutation = useMutation({
    mutationFn: () => api.createPhotoPair({ jobId, beforePhotoId: beforeId!, afterPhotoId: afterId!, label: pairLabel.trim() }),
    onSuccess: () => { setPairLabel(""); setError(""); invalidate(); },
    onError: (e) => setError(cleanError(e)),
  });
  const unpairMutation = useMutation({
    mutationFn: (pairId: number) => api.deletePhotoPair({ id: pairId }),
    onSuccess: invalidate,
    onError: (e) => setError(cleanError(e)),
  });

  const galleryPhoto = galleryIndex != null ? filtered[galleryIndex] ?? null : null;

  return (
    <section className="drawer-section">
      <h3>Photos ({photos.length})</h3>
      {photos.length === 0 ? (
        <p className="muted">No photos on this job yet — add the first one below.</p>
      ) : (
        <>
          <div className="segmented photo-filter" role="group" aria-label="Photo stage filter">
            {(["all", "before", "during", "after"] as const).map((s) => (
              <button key={s} type="button" className={stageFilter === s ? "active" : ""} onClick={() => setStageFilter(s)}>
                {s === "all" ? `All (${photos.length})` : `${PHOTO_STAGE_LABELS[s]} (${photos.filter((p) => p.stage === s).length})`}
              </button>
            ))}
          </div>
          {filtered.length === 0 ? <p className="muted">No {stageFilter} photos yet.</p> : (
            <div className="photo-grid">
              {filtered.map((p, i) => (
                <button key={p.id} type="button" className="photo-thumb" onClick={() => setGalleryIndex(i)}>
                  <img src={p.url} alt={p.caption || PHOTO_STAGE_LABELS[p.stage]} loading="lazy" />
                  <span className="photo-thumb-meta">
                    <span className={`chip stage-${p.stage}`}>{PHOTO_STAGE_LABELS[p.stage]}</span>
                    {p.caption ? <span className="photo-thumb-caption">{p.caption}</span> : null}
                  </span>
                </button>
              ))}
            </div>
          )}
        </>
      )}

      {pairs.length > 0 ? (
        <div className="pair-list">
          <h4 className="pair-title">Before / After pairs</h4>
          {pairs.map((pair) => (
            <div key={pair.id} className="pair-card">
              <div className="pair-images">
                <button type="button" onClick={() => setSoloPhoto({ url: pair.before.url, caption: pair.before.caption, stage: "Before", filename: "" })}>
                  <img src={pair.before.url} alt={pair.before.caption || "Before"} loading="lazy" />
                  <span>Before</span>
                </button>
                <button type="button" onClick={() => setSoloPhoto({ url: pair.after.url, caption: pair.after.caption, stage: "After", filename: "" })}>
                  <img src={pair.after.url} alt={pair.after.caption || "After"} loading="lazy" />
                  <span>After</span>
                </button>
              </div>
              <div className="pair-meta">
                <span>{pair.label || "Before / After"}</span>
                {canDelete ? (
                  <button type="button" className="link-btn" disabled={unpairMutation.isPending} onClick={() => unpairMutation.mutate(pair.id)}>Unpair</button>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      ) : null}
      {befores.length > 0 && afters.length > 0 ? (
        <div className="pair-create">
          <select value={beforeId ?? ""} onChange={(e) => setBeforeId(e.target.value ? Number(e.target.value) : null)} aria-label="Before photo">
            <option value="">Before photo…</option>
            {befores.map((p) => <option key={p.id} value={p.id}>{p.caption || p.filename}</option>)}
          </select>
          <select value={afterId ?? ""} onChange={(e) => setAfterId(e.target.value ? Number(e.target.value) : null)} aria-label="After photo">
            <option value="">After photo…</option>
            {afters.map((p) => <option key={p.id} value={p.id}>{p.caption || p.filename}</option>)}
          </select>
          <input value={pairLabel} onChange={(e) => setPairLabel(e.target.value)} placeholder="Label (optional)" aria-label="Pair label" />
          <button
            type="button"
            className="btn btn-ghost btn-small"
            disabled={!beforeId || !afterId || beforeId === afterId || pairMutation.isPending}
            onClick={() => pairMutation.mutate()}
          >
            {pairMutation.isPending ? "Pairing…" : "Create pair"}
          </button>
        </div>
      ) : null}

      <div className="photo-upload">
        <label className="field">
          <span>Add a photo from this computer</span>
          <input
            type="file"
            accept="image/jpeg,image/png,image/webp,image/gif"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
        </label>
        <div className="photo-upload-row">
          <select value={upStage} onChange={(e) => setUpStage(e.target.value as PhotoStage)} aria-label="Photo stage">
            {(["before", "during", "after"] as const).map((s) => <option key={s} value={s}>{PHOTO_STAGE_LABELS[s]}</option>)}
          </select>
          <input value={upCaption} onChange={(e) => setUpCaption(e.target.value)} placeholder="Caption (optional)" aria-label="Photo caption" />
          <button type="button" className="btn btn-primary btn-small" disabled={!file || uploadMutation.isPending} onClick={() => { setError(""); uploadMutation.mutate(); }}>
            {uploadMutation.isPending ? "Uploading…" : "Upload"}
          </button>
        </div>
      </div>
      {error ? <p className="inline-error">{error}</p> : null}

      {galleryPhoto ? (
        <PhotoLightbox
          photo={{ url: galleryPhoto.url, caption: galleryPhoto.caption, stage: PHOTO_STAGE_LABELS[galleryPhoto.stage], filename: galleryPhoto.filename }}
          meta={`${galleryPhoto.filename} · ${formatDateTime(galleryPhoto.capturedAt)}`}
          onClose={() => setGalleryIndex(null)}
          onPrev={galleryIndex! > 0 ? () => setGalleryIndex(galleryIndex! - 1) : undefined}
          onNext={galleryIndex! < filtered.length - 1 ? () => setGalleryIndex(galleryIndex! + 1) : undefined}
        />
      ) : null}
      {soloPhoto ? (
        <PhotoLightbox photo={soloPhoto} onClose={() => setSoloPhoto(null)} />
      ) : null}
    </section>
  );
}

function PhotoLightbox({
  photo,
  meta,
  onClose,
  onPrev,
  onNext,
}: {
  photo: SoloPhoto;
  meta?: string;
  onClose: () => void;
  onPrev?: () => void;
  onNext?: () => void;
}) {
  return (
    <div className="modal-backdrop lightbox-backdrop" role="presentation" onClick={onClose}>
      <div className="lightbox" role="dialog" aria-modal="true" aria-label={photo.caption || "Job photo"} onClick={(e) => e.stopPropagation()}>
        <div className="lightbox-head">
          <div>
            <strong>{photo.caption || photo.stage}</strong>
            {meta ? <span className="feed-meta block">{meta}</span> : null}
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">✕</button>
        </div>
        <img className="lightbox-img" src={photo.url} alt={photo.caption || photo.stage} />
        <div className="lightbox-actions">
          {onPrev ? <button type="button" className="btn btn-ghost btn-small" onClick={onPrev}>‹ Prev</button> : null}
          {onNext ? <button type="button" className="btn btn-ghost btn-small" onClick={onNext}>Next ›</button> : null}
          <span className="appt-actions-spacer" />
          <button type="button" className="btn btn-primary btn-small" onClick={() => downloadUrl(photo.url, photo.filename || "crewkat-photo")}>
            Download
          </button>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------ new job (parity item 3) ------------------------------ */

/**
 * Job creation from the desktop — the same createJob action the phone's
 * New Job screen uses (it links or creates the client record server-side,
 * exactly like the phone). Before this, jobs could only enter Office via
 * lead conversion or the phone.
 */
function NewJobModal({ onClose, onCreated }: { onClose: () => void; onCreated: (id: number) => void }) {
  const queryClient = useQueryClient();
  const clientsQuery = useQuery({ queryKey: ["clients", ""], queryFn: () => api.listClients({ search: "" }) });
  const clients = clientsQuery.data?.clients ?? [];
  const [clientId, setClientId] = useState<number | null>(null);
  const [clientName, setClientName] = useState("");
  const [clientPhone, setClientPhone] = useState("");
  const [clientEmail, setClientEmail] = useState("");
  const [jobAddress, setJobAddress] = useState("");
  const [jobType, setJobType] = useState("");
  const [jobDate, setJobDate] = useState(todayIso());
  const [dueDate, setDueDate] = useState("");
  const [amountDue, setAmountDue] = useState("");
  const [depositAmount, setDepositAmount] = useState("");
  const [notes, setNotes] = useState("");
  const [paymentNotes, setPaymentNotes] = useState("");
  const [error, setError] = useState("");

  const pickClient = (id: number | null) => {
    setClientId(id);
    const c = clients.find((x) => x.id === id);
    if (c) {
      setClientName(c.name);
      setClientPhone(c.phone);
      setClientEmail(c.email);
      if (!jobAddress) setJobAddress(c.address);
    }
  };

  const createMutation = useMutation({
    mutationFn: () => api.createJob({
      clientId,
      clientName: clientName.trim(),
      clientPhone: clientPhone.trim(),
      clientEmail: clientEmail.trim(),
      jobAddress: jobAddress.trim(),
      jobType: jobType.trim(),
      notes: notes.trim(),
      jobDate,
      appointmentAt: "",
      amountDue: amountDue.trim(),
      dueDate,
      depositAmount: depositAmount.trim(),
      paymentNotes: paymentNotes.trim(),
    }),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ["jobs"] });
      void queryClient.invalidateQueries({ queryKey: ["clients"] });
      void queryClient.invalidateQueries({ queryKey: ["production-board"] });
      onCreated(res.id);
    },
    onError: (e) => setError(cleanError(e)),
  });

  const canSubmit = clientName.trim() !== "" && jobAddress.trim() !== "" && jobType.trim() !== "" && /^\d{4}-\d{2}-\d{2}$/.test(jobDate);

  return (
    <div className="modal-backdrop" role="presentation" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-label="New job" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>New job</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">✕</button>
        </div>
        <div className="form-grid">
          <label className="field span2">
            <span>Client (existing — or type a new name below)</span>
            <select value={clientId ?? ""} onChange={(e) => pickClient(e.target.value ? Number(e.target.value) : null)}>
              <option value="">— New client —</option>
              {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </label>
          <label className="field">
            <span>Client name *</span>
            <input value={clientName} onChange={(e) => setClientName(e.target.value)} placeholder="Client name" />
          </label>
          <label className="field">
            <span>Job type *</span>
            <input value={jobType} onChange={(e) => setJobType(e.target.value)} placeholder="Kitchen remodel" />
          </label>
          <label className="field">
            <span>Phone</span>
            <input type="tel" value={clientPhone} onChange={(e) => setClientPhone(e.target.value)} />
          </label>
          <label className="field">
            <span>Email</span>
            <input type="email" value={clientEmail} onChange={(e) => setClientEmail(e.target.value)} />
          </label>
          <label className="field span2">
            <span>Job address *</span>
            <input value={jobAddress} onChange={(e) => setJobAddress(e.target.value)} placeholder="Street, city, ZIP" />
          </label>
          <label className="field">
            <span>Job date *</span>
            <input type="date" value={jobDate} onChange={(e) => setJobDate(e.target.value)} />
          </label>
          <label className="field">
            <span>Due date</span>
            <input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
          </label>
          <label className="field">
            <span>Amount due</span>
            <input inputMode="decimal" value={amountDue} onChange={(e) => setAmountDue(e.target.value)} placeholder="0.00" />
          </label>
          <label className="field">
            <span>Deposit</span>
            <input inputMode="decimal" value={depositAmount} onChange={(e) => setDepositAmount(e.target.value)} placeholder="0.00" />
          </label>
          <label className="field span2">
            <span>Notes</span>
            <textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} />
          </label>
          <label className="field span2">
            <span>Payment notes</span>
            <input value={paymentNotes} onChange={(e) => setPaymentNotes(e.target.value)} />
          </label>
        </div>
        {error ? <p className="inline-error">{error}</p> : null}
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <button type="button" className="btn btn-primary" disabled={!canSubmit || createMutation.isPending} onClick={() => createMutation.mutate()}>
            {createMutation.isPending ? "Creating…" : "Create job"}
          </button>
        </div>
      </div>
    </div>
  );
}

/* Job delete (audit A.24): phone parity — preview counts first, then an
   explicit undo-warning confirmation. deleteJob/getJobDeletePreview exist server-side. */
function JobDeleteZone({ jobId, jobLabel, onDeleted }: { jobId: number; jobLabel: string; onDeleted: () => void }) {
  const qc = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const preview = useQuery({ queryKey: ["job-delete-preview", jobId], queryFn: () => api.getJobDeletePreview({ jobId }), enabled: confirming, retry: false });
  const del = useMutation({ mutationFn: () => api.deleteJob({ jobId }), onSuccess: () => { void qc.invalidateQueries({ queryKey: ["jobs"] }); onDeleted(); } });
  return (
    <section className="drawer-section">
      <h3>Delete job</h3>
      {!confirming ? (
        <div className="danger-zone"><button type="button" className="btn btn-danger-ghost btn-small" onClick={() => setConfirming(true)}>Delete this job…</button></div>
      ) : (
        <>
          <p className="muted">Deleting <strong>{jobLabel}</strong> permanently removes {preview.data ? `${preview.data.documents} documents (${preview.data.signedDocuments} signed), ${preview.data.photos} photos, ${preview.data.files} files` : "its documents, photos and files"} and unlinks {preview.data ? `${preview.data.invoices} invoices and ${preview.data.estimates} estimates` : "its invoices and estimates"}. This can't be undone.</p>
          {del.isError ? <p className="inline-error">{cleanError(del.error)}</p> : null}
          <div className="drawer-actions">
            <button type="button" className="btn btn-ghost btn-small" onClick={() => setConfirming(false)}>Keep job</button>
            <button type="button" className="btn btn-primary btn-small" disabled={del.isPending} onClick={() => del.mutate()}>Delete permanently</button>
          </div>
        </>
      )}
    </section>
  );
}
