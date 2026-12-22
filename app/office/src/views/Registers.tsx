import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { api } from "../api";
import { cleanError, downloadText, formatDate, formatMoney, parseMoney, todayIso } from "../utils";
import { PRODUCTION_STAGE_LABELS } from "../types";

const period = () => { const t = todayIso(); const end = new Date(); end.setDate(end.getDate() + 30); return { today: t, periodStart: t, periodEnd: end.toLocaleDateString("en-CA") }; };

/* ---------- Feature 5: Price Book manager ---------- */
export function PriceBookView() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["growth-toolkit"], queryFn: () => api.getGrowthToolkit({}) });
  const [form, setForm] = useState({ id: null as number | null, name: "", description: "", unitPrice: "" });
  const [error, setError] = useState("");
  const save = useMutation({ mutationFn: () => api.savePriceBookItem({ id: form.id, name: form.name, description: form.description, unitPrice: form.unitPrice || "0" }),
    onSuccess: () => { setForm({ id: null, name: "", description: "", unitPrice: "" }); void qc.invalidateQueries({ queryKey: ["growth-toolkit"] }); }, onError: (e) => setError(cleanError(e)) });
  const del = useMutation({ mutationFn: (id: number) => api.deletePriceBookItem({ id }), onSuccess: () => void qc.invalidateQueries({ queryKey: ["growth-toolkit"] }) });
  const rows = q.data?.priceBook ?? [];
  return (
    <div className="view">
      <div className="view-head"><div><h1>Price Book</h1><p className="view-sub">Your repeat line items, priced once — pick them straight into any estimate or invoice.</p></div></div>
      <div className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-head"><h2>{form.id ? "Edit item" : "Add item"}</h2></div>
        {error ? <p className="inline-error">{error}</p> : null}
        <div className="form-grid">
          <label className="field"><span>Name</span><input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
          <label className="field"><span>Unit price</span><input value={form.unitPrice} inputMode="decimal" onChange={(e) => setForm({ ...form, unitPrice: e.target.value })} /></label>
          <label className="field span2"><span>Description</span><input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
        </div>
        <div className="modal-actions">
          {form.id ? <button type="button" className="btn btn-ghost" onClick={() => setForm({ id: null, name: "", description: "", unitPrice: "" })}>Cancel edit</button> : null}
          <button type="button" className="btn btn-primary" disabled={!form.name.trim() || save.isPending} onClick={() => save.mutate()}>Save item</button>
        </div>
      </div>
      <div className="panel table-panel">
        {q.isLoading ? <div className="view-loading">Loading…</div> : rows.length === 0 ? <div className="empty-state small"><p>No price book items yet.</p></div> : (
          <table className="data-table"><thead><tr><th>Name</th><th>Description</th><th className="num">Unit price</th><th></th></tr></thead>
          <tbody>{rows.map((r) => (<tr key={r.id}><td className="doc-title-cell">{r.name}</td><td>{r.description}</td><td className="num">{formatMoney(r.unitPrice)}</td>
            <td className="num"><button type="button" className="link-btn" onClick={() => setForm({ id: r.id, name: r.name, description: r.description, unitPrice: String(r.unitPrice) })}>Edit</button>{" "}
            <button type="button" className="link-btn" onClick={() => { if (window.confirm("Delete this price book item?")) del.mutate(r.id); }}>Delete</button></td></tr>))}</tbody></table>
        )}
      </div>
    </div>
  );
}

/* ---------- Feature 7: Subcontractor hub ---------- */
export function SubsView() {
  const [year, setYear] = useState(new Date().getFullYear());
  const q = useQuery({ queryKey: ["sub-hub"], queryFn: () => api.getSubcontractorHub({}), retry: false });
  const subs = q.data?.subs ?? [];
  const exp = useMutation({ mutationFn: () => api.exportSubcontractor1099({ year }), onSuccess: (r) => downloadText(r.csv, r.filename) });
  return (
    <div className="view">
      <div className="view-head"><div><h1>Subcontractors</h1><p className="view-sub">Agreed, paid and balance across every job — plus credential expiries and 1099 totals.</p></div>
        <div className="head-controls"><label className="field"><span>1099 year</span><input type="number" value={year} onChange={(e) => setYear(Number(e.target.value))} style={{ width: 100 }} /></label>
        <button type="button" className="btn btn-primary" disabled={exp.isPending} onClick={() => exp.mutate()}>Export 1099 CSV</button></div></div>
      {exp.isError ? <p className="inline-error">{cleanError(exp.error)}</p> : null}
      <div className="panel table-panel">
        {q.isLoading ? <div className="view-loading">Loading…</div> : q.isError ? <div className="empty-state small"><p>Subcontractor hub isn't available yet — it arrives with the server update.</p></div> : subs.length === 0 ? <div className="empty-state small"><p>No subcontractors yet. Subs are added on each job.</p></div> : (
          <table className="data-table"><thead><tr><th>Sub</th><th>Trade</th><th className="num">Agreed</th><th className="num">Paid</th><th className="num">Balance</th><th>Credentials</th><th className="num">Paid {year}</th></tr></thead>
          <tbody>{subs.map((s) => (<tr key={s.id}><td className="doc-title-cell">{s.name}</td><td>{s.trade}</td><td className="num">{formatMoney(s.agreedTotal)}</td><td className="num">{formatMoney(s.paidTotal)}</td><td className="num">{formatMoney(s.balance)}</td>
            <td>{s.credentials.length === 0 ? <span className="muted">—</span> : s.credentials.map((c) => (<span key={c.id} className={`status-pill${c.daysRemaining !== null && c.daysRemaining <= 30 ? " overdue" : ""}`} style={{ marginRight: 4 }}>{c.label}: {c.daysRemaining === null ? formatDate(c.expiresAt) : c.daysRemaining < 0 ? `expired ${formatDate(c.expiresAt)}` : `${c.daysRemaining}d left`}</span>))}</td>
            <td className="num">{formatMoney(s.paidByYear[String(year)] ?? 0)}</td></tr>))}</tbody></table>
        )}
      </div>
    </div>
  );
}

/* ---------- Feature 13: Equipment register ---------- */
export function EquipmentView() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["field-intel"], queryFn: () => api.getFieldIntelligence(period()) });
  const [form, setForm] = useState({ name: "", category: "", serialNumber: "", assignedTo: "", cost: "", maintenanceTask: "", maintenanceEveryDays: 180, nextMaintenanceDate: "" });
  const [error, setError] = useState("");
  const save = useMutation({ mutationFn: () => api.saveEquipment({ name: form.name, category: form.category, purchaseDate: "", cost: form.cost, serialNumber: form.serialNumber, assignedTo: form.assignedTo, maintenanceTask: form.maintenanceTask, maintenanceEveryDays: form.maintenanceEveryDays, nextMaintenanceDate: form.nextMaintenanceDate, photoFilename: "", photoContentType: "", photoDataBase64: "" }),
    onSuccess: () => { setForm({ name: "", category: "", serialNumber: "", assignedTo: "", cost: "", maintenanceTask: "", maintenanceEveryDays: 180, nextMaintenanceDate: "" }); void qc.invalidateQueries({ queryKey: ["field-intel"] }); }, onError: (e) => setError(cleanError(e)) });
  const checkout = useMutation({ mutationFn: (v: { id: number; assignedTo: string; returned: boolean }) => api.setEquipmentCheckout(v), onSuccess: () => void qc.invalidateQueries({ queryKey: ["field-intel"] }) });
  const maint = useMutation({ mutationFn: (id: number) => api.completeEquipmentMaintenance({ id }), onSuccess: () => void qc.invalidateQueries({ queryKey: ["field-intel"] }) });
  const rows = q.data?.equipment ?? [];
  return (
    <div className="view">
      <div className="view-head"><div><h1>Equipment</h1><p className="view-sub">Tools and equipment — who's got what, and what's due for maintenance.</p></div></div>
      <div className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-head"><h2>Add equipment</h2></div>
        {error ? <p className="inline-error">{error}</p> : null}
        <div className="form-grid">
          <label className="field"><span>Name</span><input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
          <label className="field"><span>Category</span><input value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })} /></label>
          <label className="field"><span>Serial number</span><input value={form.serialNumber} onChange={(e) => setForm({ ...form, serialNumber: e.target.value })} /></label>
          <label className="field"><span>Cost</span><input value={form.cost} inputMode="decimal" onChange={(e) => setForm({ ...form, cost: e.target.value })} /></label>
          <label className="field"><span>Assigned to</span><input value={form.assignedTo} onChange={(e) => setForm({ ...form, assignedTo: e.target.value })} /></label>
          <label className="field"><span>Next maintenance</span><input type="date" value={form.nextMaintenanceDate} onChange={(e) => setForm({ ...form, nextMaintenanceDate: e.target.value })} /></label>
          <label className="field"><span>Maintenance task</span><input value={form.maintenanceTask} onChange={(e) => setForm({ ...form, maintenanceTask: e.target.value })} /></label>
          <label className="field"><span>Repeat every (days)</span><input type="number" min={1} value={form.maintenanceEveryDays} onChange={(e) => setForm({ ...form, maintenanceEveryDays: Number(e.target.value) })} /></label>
        </div>
        <div className="modal-actions"><button type="button" className="btn btn-primary" disabled={!form.name.trim() || save.isPending} onClick={() => save.mutate()}>Save equipment</button></div>
      </div>
      <div className="panel table-panel">
        {q.isLoading ? <div className="view-loading">Loading…</div> : rows.length === 0 ? <div className="empty-state small"><p>No equipment registered yet.</p></div> : (
          <table className="data-table"><thead><tr><th>Equipment</th><th>Serial</th><th className="num">Cost</th><th>Assigned to</th><th>State</th><th>Maintenance</th><th></th></tr></thead>
          <tbody>{rows.map((r) => (<tr key={r.id}><td className="doc-title-cell">{r.name}<span className="feed-meta block">{r.category}</span></td><td>{r.serialNumber || "—"}</td><td className="num">{formatMoney(r.cost)}</td><td>{r.assignedTo || "—"}</td>
            <td>{r.checkedOutAt && !r.returnedAt ? <span className="status-pill sent">Checked out</span> : <span className="status-pill done">In shop</span>}</td>
            <td>{r.maintenanceDue ? <span className="status-pill overdue">Due {formatDate(r.nextMaintenanceDate)}</span> : <span className="muted">{formatDate(r.nextMaintenanceDate)}</span>}</td>
            <td className="num">{r.checkedOutAt && !r.returnedAt ? <button type="button" className="link-btn" onClick={() => checkout.mutate({ id: r.id, assignedTo: r.assignedTo || "Shop", returned: true })}>Check in</button> : <button type="button" className="link-btn" onClick={() => { const who = window.prompt("Check out to whom?", r.assignedTo || ""); if (who) checkout.mutate({ id: r.id, assignedTo: who, returned: false }); }}>Check out</button>}{" "}
            {r.maintenanceDue ? <button type="button" className="link-btn" onClick={() => maint.mutate(r.id)}>Done</button> : null}</td></tr>))}</tbody></table>
        )}
      </div>
    </div>
  );
}

/* ---------- Feature 6: Warranties & maintenance plans register ---------- */
export function WarrantiesView() {
  const q = useQuery({ queryKey: ["expansion"], queryFn: () => api.getExpansionSuite({ today: todayIso() }) });
  const warranties = q.data?.warranties ?? [];
  const plans = q.data?.plans ?? [];
  return (
    <div className="view">
      <div className="view-head"><div><h1>Warranties &amp; plans</h1><p className="view-sub">Warranties, completion records and maintenance plans — what's active, expiring, or due.</p></div></div>
      <div className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-head"><h2>Warranties</h2></div>
        {q.isLoading ? <div className="view-loading">Loading…</div> : warranties.length === 0 ? <div className="empty-state small"><p>No warranties recorded yet. Warranties are added from a job in the phone app or here once saved.</p></div> : (
          <ul className="feed-list">{warranties.map((w) => (<li key={w.id} className="feed-item"><div className="feed-main"><span className="feed-title">{w.jobLabel} — {w.clientName}</span><span className="feed-meta">{w.terms || "Warranty"} · {w.durationMonths} months · expires {formatDate(w.expiryDate)}</span></div>
          <span className={`status-pill ${w.status === "active" ? "done" : w.status === "expiring" ? "viewed" : "overdue"}`}>{w.status}</span></li>))}</ul>
        )}
      </div>
      <div className="panel">
        <div className="panel-head"><h2>Maintenance plans</h2></div>
        {q.isLoading ? <div className="view-loading">Loading…</div> : plans.length === 0 ? <div className="empty-state small"><p>No maintenance plans yet.</p></div> : (
          <ul className="feed-list">{plans.map((pl) => (<li key={pl.id} className="feed-item"><div className="feed-main"><span className="feed-title">{pl.title} — {pl.clientName}</span><span className="feed-meta">Every {pl.intervalMonths} months · next due {formatDate(pl.nextDueDate)}{pl.active ? "" : " · paused"}</span></div>
          <span className={`status-pill ${pl.nextDueDate <= todayIso() ? "overdue" : "sent"}`}>{pl.nextDueDate <= todayIso() ? "Due" : "Scheduled"}</span></li>))}</ul>
        )}
      </div>
    </div>
  );
}

/* ---------- Feature 15: Multi-week production calendar ---------- */
export function ProductionCalendarView({ onOpenJob }: { onOpenJob: (id: number) => void }) {
  const [weeks, setWeeks] = useState(6);
  const board = useQuery({ queryKey: ["production-board"], queryFn: () => api.getProductionBoard({}) });
  const appts = useQuery({ queryKey: ["appointments-all"], queryFn: () => api.listAppointments({}) });
  const days = useMemo(() => {
    const start = new Date(); start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
    return Array.from({ length: weeks * 7 }, (_, i) => { const d = new Date(start); d.setDate(d.getDate() + i); return d.toLocaleDateString("en-CA"); });
  }, [weeks]);
  const jobs = board.data?.jobs ?? [];
  const appointments = appts.data?.appointments ?? [];
  return (
    <div className="view">
      <div className="view-head"><div><h1>Production calendar</h1><p className="view-sub">Jobs by stage with their dates, plus appointments — {weeks} weeks out.</p></div>
        <div className="segmented">{[4, 6, 8].map((w) => <button key={w} type="button" className={weeks === w ? "active" : ""} onClick={() => setWeeks(w)}>{w} weeks</button>)}</div></div>
      <div className="panel calendar-panel">
        <div className="cal-weekdays">{["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => <span key={d}>{d}</span>)}</div>
        <div className="cal-grid">
          {days.map((day) => (
            <div key={day} className={`cal-cell${day === todayIso() ? " today" : ""}`} style={{ minHeight: 84 }}>
              <span className="cal-daynum">{formatDate(day)}</span>
              {jobs.filter((j) => j.jobDate === day).map((j) => <button key={j.id} type="button" className="cal-chip job" onClick={() => onOpenJob(j.id)}>{j.clientName} · {PRODUCTION_STAGE_LABELS[j.productionStage]}</button>)}
              {appointments.filter((a) => a.startsAt.slice(0, 10) === day).map((a) => <span key={a.id} className={`cal-chip appt status-${a.status}`}>{a.clientName}</span>)}
            </div>
          ))}
        </div>
        {board.isLoading || appts.isLoading ? <div className="view-loading">Loading…</div> : null}
      </div>
    </div>
  );
}

/* ---------- Feature 3: Purchasing (supplier quotes + POs) ---------- */
export function PurchasingPanel() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["field-intel"], queryFn: () => api.getFieldIntelligence(period()) });
  const [error, setError] = useState("");
  const po = useMutation({ mutationFn: (quoteId: number) => api.createPurchaseOrder({ supplierQuoteId: quoteId }), onSuccess: () => void qc.invalidateQueries({ queryKey: ["field-intel"] }), onError: (e) => setError(cleanError(e)) });
  const status = useMutation({ mutationFn: (v: { id: number; status: "draft" | "sent" | "cancelled" }) => api.updatePurchaseOrderStatus(v), onSuccess: () => void qc.invalidateQueries({ queryKey: ["field-intel"] }) });
  const receive = useMutation({ mutationFn: (v: { id: number; received: number[] }) => api.receivePurchaseOrder(v), onSuccess: () => void qc.invalidateQueries({ queryKey: ["field-intel"] }), onError: (e) => setError(cleanError(e)) });
  const quotes = q.data?.supplierQuotes ?? [];
  const orders = q.data?.purchaseOrders ?? [];
  const groups = useMemo(() => { const m = new Map<string, typeof quotes>(); for (const qt of quotes) { const k = qt.jobId ? `job-${qt.jobId}` : qt.title; const arr = m.get(k) ?? []; arr.push(qt); m.set(k, arr); } return [...m.entries()]; }, [quotes]);
  return (
    <div className="panel" style={{ marginTop: 16 }}>
      <div className="panel-head"><h2>Purchasing — supplier quotes &amp; purchase orders</h2></div>
      {error ? <p className="inline-error">{error}</p> : null}
      {q.isLoading ? <div className="view-loading">Loading…</div> : null}
      {groups.length === 0 && !q.isLoading ? <div className="empty-state small"><p>No supplier quotes yet. Quotes captured in the field show up here for side-by-side comparison.</p></div> : groups.map(([key, arr]) => (
        <div key={key} style={{ marginBottom: 14 }}>
          <h3 className="day-section-title">{arr[0]?.title || "Quotes"}</h3>
          <table className="data-table"><thead><tr><th>Supplier</th><th className="num">Total</th><th>State</th><th></th></tr></thead>
          <tbody>{[...arr].sort((a, b) => parseMoney(a.total) - parseMoney(b.total)).map((qt) => (<tr key={qt.id} className={qt.selected ? "selected" : ""}><td className="doc-title-cell">{qt.supplierName}</td><td className="num">{formatMoney(qt.total)}</td>
            <td>{qt.selected ? <span className="status-pill done">Selected</span> : <span className="muted">—</span>}</td>
            <td className="num">{!qt.selected ? <button type="button" className="btn btn-primary btn-small" disabled={po.isPending} onClick={() => po.mutate(qt.id)}>Select &amp; create PO</button> : null}</td></tr>))}</tbody></table>
        </div>
      ))}
      {orders.length > 0 ? (<>
        <h3 className="day-section-title">Purchase orders</h3>
        <ul className="feed-list">{orders.map((o) => (<li key={o.id} className="feed-item"><div className="feed-main"><span className="feed-title">{o.number} — {o.supplierName}</span><span className="feed-meta">{o.jobLabel ?? "No job"} · {o.status.replace(/_/g, " ")} · {o.lineItems.map((li) => `${li.description} ${li.receivedQty}/${li.qty}`).join(", ")}</span></div>
          <span className="feed-amount">{formatMoney(o.total)}</span>
          {o.status === "draft" ? <button type="button" className="link-btn" onClick={() => status.mutate({ id: o.id, status: "sent" })}>Mark sent</button> : null}
          {o.status === "sent" || o.status === "partially_received" ? <button type="button" className="link-btn" onClick={() => receive.mutate({ id: o.id, received: o.lineItems.map((li) => li.qty) })}>Receive all</button> : null}
        </li>))}</ul>
      </>) : null}
    </div>
  );
}
