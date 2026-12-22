import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { api } from "../api";
import type { LeadStage, OfficeDashboardData, StageBucket } from "../types";
import { LEAD_STAGES, STAGE_LABELS } from "../types";
import { asRecordArray, formatDate, formatMoney, parseMoney, pickNumber, pickString } from "../utils";

const STAGE_COLORS: Record<LeadStage, string> = {
  new: "#3d7ab8",
  contacted: "#12395C",
  quoted: "#e8a33d",
  won: "#2e9e6b",
  lost: "#b0533d",
};

/** Normalize whatever shape leadsByStage arrives in (array of buckets or a
 *  stage→count/value record) into StageBucket rows for all five stages. */
function normalizeStages(raw: unknown): StageBucket[] {
  const byStage = new Map<LeadStage, StageBucket>(LEAD_STAGES.map((s) => [s, { stage: s, count: 0, value: 0 }]));
  if (Array.isArray(raw)) {
    for (const item of asRecordArray(raw)) {
      const stage = pickString(item, ["stage", "key", "name"]) as LeadStage;
      const bucket = byStage.get(stage);
      if (!bucket) continue;
      bucket.count = pickNumber(item, ["count", "leads", "total"]);
      bucket.value = parseMoney(pickString(item, ["value", "estimatedValue", "totalValue", "sum"]) || pickNumber(item, ["value", "estimatedValue", "totalValue", "sum"]));
    }
  } else if (raw && typeof raw === "object") {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      const bucket = byStage.get(key as LeadStage);
      if (!bucket) continue;
      if (typeof value === "number") bucket.count = value;
      else if (value && typeof value === "object") {
        const rec = value as Record<string, unknown>;
        bucket.count = pickNumber(rec, ["count", "leads"]);
        bucket.value = pickNumber(rec, ["value", "estimatedValue", "totalValue"]);
      }
    }
  }
  return LEAD_STAGES.map((s) => byStage.get(s) ?? { stage: s, count: 0, value: 0 });
}

function normalizeDashboard(raw: unknown): OfficeDashboardData {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" ? v : parseMoney(v as string));
  return {
    pipelineValue: num(r.pipelineValue),
    openLeads: num(r.openLeads),
    leadsByStage: normalizeStages(r.leadsByStage),
    activeJobs: num(r.activeJobs),
    invoicedMonth: num(r.invoicedMonth),
    collectedMonth: num(r.collectedMonth),
    outstanding: num(r.outstanding),
    draftInvoiceTotal: num(r.draftInvoiceTotal),
    draftInvoiceCount: num(r.draftInvoiceCount),
    overdueInvoices: asRecordArray(r.overdueInvoices),
    followUps: asRecordArray(r.followUps),
    recentActivity: asRecordArray(r.recentActivity),
  };
}

function Kpi({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="kpi-card">
      <span className="kpi-label">{label}</span>
      <span className="kpi-value">{value}</span>
      {sub ? <span className="kpi-sub">{sub}</span> : null}
    </div>
  );
}

export function DashboardView({ onGoPipeline, onGoFollowUps, onGoMoney }: { onGoPipeline: () => void; onGoFollowUps?: () => void; onGoMoney: () => void }) {
  const queryClient = useQueryClient();
  const [followUpError, setFollowUpError] = useState("");
  const dashQuery = useQuery({
    queryKey: ["office-dashboard"],
    queryFn: async () => normalizeDashboard(await api.getOfficeDashboard({})),
  });
  // Wave 1: the follow-up queue is the real work list (manual items +
  // automation tasks across leads/jobs/invoices). Surface its counts
  // here; the note-reminders list below is the phone dashboard's own.
  const queueQuery = useQuery({
    queryKey: ["follow-up-queue", false],
    queryFn: () => api.getFollowUpQueue({ includeDone: false }),
  });
  // leadsByStage arrives as counts only, so stage dollar values for the
  // pipeline chart are summed from the lead list itself.
  const leadsQuery = useQuery({ queryKey: ["leads"], queryFn: () => api.listLeads({}) });
  const profitQuery = useQuery({ queryKey: ["profitability"], queryFn: () => api.getProfitabilityOverview({}), retry: false });
  // Money overview (Danny 2026-11-09): the Money page's own numbers,
  // summarized here — the full page opens on click. Definitions mirror
  // Money.tsx exactly (Batch 2 numbers integrity) so the two never disagree.
  const invoicesQuery = useQuery({ queryKey: ["invoices"], queryFn: () => api.listInvoices({}) });
  const quotesQuery = useQuery({ queryKey: ["quotes"], queryFn: () => api.listQuotes({}) });
  const toggleMutation = useMutation({
    mutationFn: (args: { id: number; completed: boolean }) => api.toggleInternalNote(args),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ["office-dashboard"] }); },
    onError: () => setFollowUpError("Couldn't update that follow-up — it may not be a toggleable reminder."),
  });

  if (dashQuery.isLoading) return <div className="view-loading">Loading dashboard…</div>;
  if (dashQuery.isError || !dashQuery.data) {
    return (
      <div className="empty-state">
        <div className="empty-icon">◍</div>
        <p>Couldn't load the dashboard.</p>
        <button type="button" className="btn btn-primary" onClick={() => void dashQuery.refetch()}>Try again</button>
      </div>
    );
  }
  const d = dashQuery.data;
  // The queue (Wave 1) is the source of truth for what's due: its items
  // drive this card whenever anything is overdue or due today. The
  // note-reminder list from getOfficeDashboard is a separate, older list
  // and must not mask queue work with a "nothing due" state.
  const todayKey = new Date().toISOString().slice(0, 10);
  const dueQueueItems = (queueQuery.data?.items ?? [])
    .filter((item) => item.status === "open" && (item.overdue || item.dueDate === todayKey))
    .sort((x, y) => (x.overdue === y.overdue ? x.dueDate.localeCompare(y.dueDate) : x.overdue ? -1 : 1));
  const stageBuckets = d.leadsByStage.map((b) => {
    if (b.value > 0) return b;
    const value = (leadsQuery.data?.leads ?? [])
      .filter((l) => l.stage === b.stage)
      .reduce((sum, l) => sum + parseMoney(l.estimatedValue), 0);
    return { ...b, value };
  });
  const pipelineChart = stageBuckets.map((b) => ({ stage: STAGE_LABELS[b.stage], value: b.value, count: b.count, fill: STAGE_COLORS[b.stage] }));
  const cashChart = [{ name: "This month", Invoiced: d.invoicedMonth, Collected: d.collectedMonth }];
  const moneyInvoices = invoicesQuery.data?.invoices ?? [];
  const moneyToReceive = moneyInvoices.filter((i) => (i.status === "sent" || i.status === "overdue") && parseMoney(i.balanceRemaining) > 0).reduce((sum, i) => sum + parseMoney(i.balanceRemaining), 0);
  const moneyYear = String(new Date().getFullYear());
  const moneyCollectedYtd = moneyInvoices.filter((i) => i.issueDate.slice(0, 4) === moneyYear).reduce((sum, i) => sum + parseMoney(i.paidApplied ?? i.paidToDate), 0);
  const moneyOpenQuotes = (quotesQuery.data?.quotes ?? []).filter((q) => q.sentAt !== "" && !q.accepted && q.automationStatus === "awaiting" && q.convertedToInvoiceId == null && !q.superseded);
  const moneyOpenQuotesTotal = moneyOpenQuotes.reduce((sum, q) => sum + parseMoney(q.total), 0);

  return (
    <div className="view">
      <div className="view-head">
        <div>
          <h1>Dashboard</h1>
          <p className="view-sub">The whole business at a glance.</p>
        </div>
      </div>

      <div className="kpi-row">
        <Kpi label="Pipeline value" value={formatMoney(d.pipelineValue)} />
        <Kpi label="Open leads" value={String(d.openLeads)} sub="Not yet won or lost" />
        <Kpi label="Active jobs" value={String(d.activeJobs)} />
        <Kpi label="Invoiced this month" value={formatMoney(d.invoicedMonth)} />
        <Kpi label="Collected this month" value={formatMoney(d.collectedMonth)} />
        <Kpi label="Outstanding" value={formatMoney(d.outstanding)} sub="Sent invoices only" />
        <Kpi label="Draft invoices" value={formatMoney(d.draftInvoiceTotal ?? 0)} sub={`${d.draftInvoiceCount ?? 0} not sent`} />
      </div>

      <div className="chart-grid">
        <section className="panel">
          <div className="panel-head">
            <h2>Pipeline by stage</h2>
            <button type="button" className="link-btn" onClick={onGoPipeline}>Open pipeline →</button>
          </div>
          {stageBuckets.every((b) => b.value === 0 && b.count === 0) ? (
            <div className="empty-state small">
              <div className="empty-icon">▤</div>
              <p>No leads yet — the pipeline chart will fill in as leads come in.</p>
            </div>
          ) : (
            <ResponsiveContainer width="100%" height={240}>
              <BarChart data={pipelineChart} margin={{ top: 8, right: 12, bottom: 0, left: 8 }}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e6ebf0" />
                <XAxis dataKey="stage" tick={{ fontSize: 12, fill: "#5b6b7a" }} axisLine={false} tickLine={false} />
                <YAxis tickFormatter={(v: number) => formatMoney(v)} tick={{ fontSize: 11, fill: "#5b6b7a" }} axisLine={false} tickLine={false} width={86} />
                <Tooltip formatter={(v: unknown) => [formatMoney(v as number), "Estimated value"]} cursor={{ fill: "rgba(10,34,57,0.04)" }} />
                <Bar dataKey="value" radius={[6, 6, 0, 0]} maxBarSize={56}>
                  {pipelineChart.map((entry) => <Cell key={entry.stage} fill={entry.fill} />)}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          )}
        </section>

        <section className="panel">
          <div className="panel-head">
            <h2>Invoiced vs collected</h2>
            <button type="button" className="link-btn" onClick={onGoMoney}>Open money →</button>
          </div>
          {d.invoicedMonth === 0 && d.collectedMonth === 0 ? (
            <div className="empty-state small">
              <div className="empty-icon">$</div>
              <p>Nothing invoiced yet this month.</p>
            </div>
          ) : (
            <ResponsiveContainer width="100%" height={240}>
              <BarChart data={cashChart} margin={{ top: 8, right: 12, bottom: 0, left: 8 }}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e6ebf0" />
                <XAxis dataKey="name" tick={{ fontSize: 12, fill: "#5b6b7a" }} axisLine={false} tickLine={false} />
                <YAxis tickFormatter={(v: number) => formatMoney(v)} tick={{ fontSize: 11, fill: "#5b6b7a" }} axisLine={false} tickLine={false} width={86} />
                <Tooltip formatter={(v: unknown) => formatMoney(v as number)} cursor={{ fill: "rgba(10,34,57,0.04)" }} />
                <Bar dataKey="Invoiced" fill="#2f5fb3" radius={[6, 6, 0, 0]} maxBarSize={56} />
                <Bar dataKey="Collected" fill="#1e7a46" radius={[6, 6, 0, 0]} maxBarSize={56} />
              </BarChart>
            </ResponsiveContainer>
          )}
        </section>
      </div>

      <section className="panel money-overview">
        <div className="panel-head">
          <h2>Money</h2>
          <button type="button" className="link-btn" onClick={onGoMoney}>Open money →</button>
        </div>
        <div className="money-stats">
          <div className="money-stat">
            <span>To receive</span>
            <strong>{formatMoney(moneyToReceive)}</strong>
            <small>Open invoice balance</small>
          </div>
          <div className="money-stat">
            <span>Collected this year</span>
            <strong>{formatMoney(moneyCollectedYtd)}</strong>
            <small>Applied to invoices</small>
          </div>
          <div className="money-stat">
            <span>Open estimates</span>
            <strong>{formatMoney(moneyOpenQuotesTotal)}</strong>
            <small>{moneyOpenQuotes.length} awaiting a decision</small>
          </div>
        </div>
      </section>

      {(profitQuery.data?.costAlerts.length ?? 0) > 0 ? (
        <section className="panel" style={{ marginBottom: 16 }}>
          <div className="panel-head"><h2>⚠ Cost alerts — jobs at {profitQuery.data!.costAlertPercent}%+ of contract</h2></div>
          <ul className="feed-list">
            {profitQuery.data!.costAlerts.map((j) => (
              <li key={j.jobId} className="feed-item"><div className="feed-main"><span className="feed-title">{j.title} — {j.clientName}</span>
              <span className="feed-meta">Contract {formatMoney(j.contractTotal)} · costs {formatMoney(j.costsTotal)} · margin {formatMoney(j.margin)} ({j.marginPercent.toFixed(1)}%)</span></div>
              <span className="status-pill overdue">Cost alert</span></li>
            ))}
          </ul>
        </section>
      ) : null}

      <div className="panel-grid">
        <section className="panel">
          <div className="panel-head">
            <h2>Follow-ups due</h2>
            {onGoFollowUps ? <button type="button" className="link-btn" onClick={onGoFollowUps}>Open the queue →</button> : null}
          </div>
          {queueQuery.data ? (
            <p className="feed-meta queue-summary">
              Queue: {queueQuery.data.openCount} open · {queueQuery.data.overdueCount} overdue · {queueQuery.data.dueTodayCount} due today — automation tasks land here too.
            </p>
          ) : null}
          {followUpError ? <p className="inline-error">{followUpError}</p> : null}
          {dueQueueItems.length > 0 ? (
            <ul className="feed-list">
              {dueQueueItems.slice(0, 5).map((item) => (
                <li
                  key={item.id}
                  className="feed-item clickable"
                  onClick={onGoFollowUps}
                  title="Open the follow-up queue"
                >
                  <div className="feed-main">
                    <span className="feed-title">{item.title}</span>
                    <span className="feed-meta">
                      {[item.clientName || item.leadName || item.jobLabel || item.invoiceNumber, item.body].filter(Boolean).join(" · ") || "Follow-up"}
                    </span>
                  </div>
                  <span className={`status-pill${item.overdue ? " overdue" : ""}`}>{item.overdue ? "Overdue" : "Due today"}</span>
                </li>
              ))}
              {dueQueueItems.length > 5 ? (
                <li className="feed-item">
                  <div className="feed-main">
                    <span className="feed-meta">+ {dueQueueItems.length - 5} more due — open the queue to work them.</span>
                  </div>
                </li>
              ) : null}
            </ul>
          ) : null}
          {d.followUps.length === 0 && dueQueueItems.length === 0 ? (
            <div className="empty-state small">
              <div className="empty-icon">✓</div>
              <p>Nothing due — every follow-up is handled.</p>
            </div>
          ) : d.followUps.length === 0 ? null : (
            <ul className="feed-list">
              {d.followUps.map((row, i) => {
                const id = pickNumber(row, ["id"]);
                const completed = row.completed === true;
                const title = pickString(row, ["note", "title", "body", "label"]) || "Follow-up";
                const who = pickString(row, ["clientName", "leadName", "name", "contactName"]);
                const when = pickString(row, ["reminderDate", "dueDate", "date"]);
                return (
                  <li key={id || i} className={`feed-item${completed ? " is-done" : ""}`}>
                    <label className="follow-check">
                      <input
                        type="checkbox"
                        checked={completed}
                        disabled={!id || toggleMutation.isPending}
                        onChange={(e) => { setFollowUpError(""); toggleMutation.mutate({ id, completed: e.target.checked }); }}
                      />
                    </label>
                    <div className="feed-main">
                      <span className="feed-title">{title}</span>
                      <span className="feed-meta">{[who, when ? formatDate(when) : ""].filter(Boolean).join(" · ") || "—"}</span>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="panel">
          <div className="panel-head"><h2>Recent activity</h2></div>
          {d.recentActivity.length === 0 ? (
            <div className="empty-state small">
              <div className="empty-icon">↻</div>
              <p>No recent activity yet.</p>
            </div>
          ) : (
            <ul className="feed-list">
              {d.recentActivity.slice(0, 10).map((row, i) => {
                const text = pickString(row, ["body", "text", "description", "title", "summary"]) || "Activity";
                const kind = pickString(row, ["kind", "type"]);
                const who = pickString(row, ["leadName", "clientName", "name"]);
                const when = pickString(row, ["createdAt", "at", "date"]);
                return (
                  <li key={pickNumber(row, ["id"]) || i} className="feed-item">
                    <div className="feed-main">
                      <span className="feed-title">{text}</span>
                      <span className="feed-meta">{[who, kind, when ? formatDate(when) : ""].filter(Boolean).join(" · ") || "—"}</span>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="panel">
          <div className="panel-head"><h2>Overdue invoices</h2></div>
          {d.overdueInvoices.length === 0 ? (
            <div className="empty-state small">
              <div className="empty-icon">✓</div>
              <p>No overdue invoices — collections are clean.</p>
            </div>
          ) : (
            <ul className="feed-list">
              {d.overdueInvoices.map((row, i) => {
                const who = pickString(row, ["clientName", "name", "client"]) || "Client";
                const number = pickString(row, ["invoiceNumber", "number", "label"]);
                const amount = pickNumber(row, ["balance", "amountDue", "total", "amount"]);
                const due = pickString(row, ["dueDate", "due"]);
                const days = pickNumber(row, ["daysOverdue"]);
                return (
                  <li key={pickNumber(row, ["id"]) || i} className="feed-item">
                    <div className="feed-main">
                      <span className="feed-title">{who}{number ? ` · ${number}` : ""}</span>
                      <span className="feed-meta">{[due ? `Due ${formatDate(due)}` : "", days ? `${days}d overdue` : ""].filter(Boolean).join(" · ") || "Overdue"}</span>
                    </div>
                    <span className="feed-amount overdue">{formatMoney(amount)}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
