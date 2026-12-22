import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api";
import { cleanError, formatDate, formatMoney, todayIso } from "../utils";

/** Dec 21 panels: Selections (F1), Draw schedule (F2), Permits (F10). */

function useInv(jobId: number) {
  const qc = useQueryClient();
  return () => { void qc.invalidateQueries({ queryKey: ["job-operations", jobId] }); void qc.invalidateQueries({ queryKey: ["job-permits", jobId] }); void qc.invalidateQueries({ queryKey: ["job", jobId] }); };
}

export function SelectionsPanel({ jobId }: { jobId: number }) {
  const inv = useInv(jobId);
  const q = useQuery({ queryKey: ["job-operations", jobId], queryFn: () => api.getJobOperations({ jobId }) });
  const [form, setForm] = useState({ category: "", item: "", vendor: "", leadTimeDays: 0, estimatedCost: "", actualCost: "" });
  const [error, setError] = useState("");
  const save = useMutation({ mutationFn: () => api.saveSelection({ id: null, jobId, category: form.category, item: form.item, vendor: form.vendor, approvalStatus: "pending", leadTimeDays: form.leadTimeDays, estimatedCost: form.estimatedCost || "0", actualCost: form.actualCost || "0", photoFilename: "", photoContentType: "", photoDataBase64: "" }),
    onSuccess: () => { setForm({ category: "", item: "", vendor: "", leadTimeDays: 0, estimatedCost: "", actualCost: "" }); inv(); }, onError: (e) => setError(cleanError(e)) });
  const status = useMutation({ mutationFn: (v: { id: number; approvalStatus: "pending" | "approved" | "rejected" }) => api.updateSelectionStatus(v), onSuccess: inv });
  const lead = useMutation({ mutationFn: (v: { id: number; leadTimeDays: number }) => api.updateSelectionLeadTime(v), onSuccess: inv });
  const rows = q.data?.selections ?? [];
  return (
    <section className="drawer-section">
      <h3>Selections ({rows.length})</h3>
      {error ? <p className="inline-error">{error}</p> : null}
      {rows.length === 0 ? <p className="muted">No selections yet — tile, cabinets, fixtures and their lead times live here.</p> : (
        <ul className="feed-list">{rows.map((r) => (
          <li key={r.id} className="feed-item"><div className="feed-main">
            <span className="feed-title">{r.category}: {r.item}</span>
            <span className="feed-meta">{r.vendor || "No vendor"} · lead {r.leadTimeDays}d · est {formatMoney(r.estimatedCost)} · actual {formatMoney(r.actualCost)}</span>
            {r.photoUrl ? <a href={r.photoUrl} target="_blank" rel="noreferrer">Photo</a> : null}
          </div>
          <select value={r.approvalStatus} onChange={(e) => status.mutate({ id: r.id, approvalStatus: e.target.value as "pending" | "approved" | "rejected" })} aria-label="Approval status">
            <option value="pending">Pending</option><option value="approved">Approved</option><option value="rejected">Rejected</option>
          </select>
          <input type="number" min={0} value={r.leadTimeDays} style={{ width: 64 }} aria-label="Lead time days" onChange={(e) => lead.mutate({ id: r.id, leadTimeDays: Number(e.target.value) })} />
          </li>))}
        </ul>
      )}
      <div className="form-grid" style={{ marginTop: 10 }}>
        <label className="field"><span>Category</span><input value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })} placeholder="Tile" /></label>
        <label className="field"><span>Item</span><input value={form.item} onChange={(e) => setForm({ ...form, item: e.target.value })} /></label>
        <label className="field"><span>Vendor</span><input value={form.vendor} onChange={(e) => setForm({ ...form, vendor: e.target.value })} /></label>
        <label className="field"><span>Lead time (days)</span><input type="number" min={0} value={form.leadTimeDays} onChange={(e) => setForm({ ...form, leadTimeDays: Number(e.target.value) })} /></label>
        <label className="field"><span>Est. cost</span><input value={form.estimatedCost} inputMode="decimal" onChange={(e) => setForm({ ...form, estimatedCost: e.target.value })} /></label>
        <label className="field"><span>Actual cost</span><input value={form.actualCost} inputMode="decimal" onChange={(e) => setForm({ ...form, actualCost: e.target.value })} /></label>
      </div>
      <div className="modal-actions"><button type="button" className="btn btn-primary btn-small" disabled={!form.category.trim() || !form.item.trim() || save.isPending} onClick={() => save.mutate()}>Add selection</button></div>
    </section>
  );
}

export function MilestonesPanel({ jobId }: { jobId: number }) {
  const inv = useInv(jobId);
  const q = useQuery({ queryKey: ["job-operations", jobId], queryFn: () => api.getJobOperations({ jobId }) });
  const [form, setForm] = useState({ label: "", amount: "", percentage: "", dueDate: "" });
  const [error, setError] = useState("");
  const save = useMutation({ mutationFn: () => api.saveMilestone({ jobId, label: form.label, amount: form.amount || "0", percentage: form.percentage, dueDate: form.dueDate }),
    onSuccess: () => { setForm({ label: "", amount: "", percentage: "", dueDate: "" }); inv(); }, onError: (e) => setError(cleanError(e)) });
  const invoice = useMutation({ mutationFn: (id: number) => api.invoiceMilestone({ id, today: todayIso() }), onSuccess: inv, onError: (e) => setError(cleanError(e)) });
  const rows = q.data?.milestones ?? [];
  return (
    <section className="drawer-section">
      <h3>Draw schedule ({rows.length})</h3>
      {error ? <p className="inline-error">{error}</p> : null}
      {rows.length === 0 ? <p className="muted">No payment milestones yet — deposit, rough-in, completion and final draws go here.</p> : (
        <ul className="feed-list">{rows.map((r) => (
          <li key={r.id} className="feed-item"><div className="feed-main">
            <span className="feed-title">{r.label}</span>
            <span className="feed-meta">{r.percentage ? `${r.percentage}% · ` : ""}{r.dueDate ? `due ${formatDate(r.dueDate)} · ` : ""}{r.status}{r.invoiceNumber ? ` · ${r.invoiceNumber} (${r.invoiceStatus})` : ""}</span>
          </div><span className="feed-amount">{formatMoney(r.amount)}</span>
          {!r.invoiceId ? <button type="button" className="btn btn-primary btn-small" disabled={invoice.isPending} onClick={() => invoice.mutate(r.id)}>Invoice this milestone</button> : null}
          </li>))}
        </ul>
      )}
      <div className="form-grid" style={{ marginTop: 10 }}>
        <label className="field"><span>Label</span><input value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} placeholder="Deposit" /></label>
        <label className="field"><span>Amount</span><input value={form.amount} inputMode="decimal" onChange={(e) => setForm({ ...form, amount: e.target.value })} /></label>
        <label className="field"><span>Percent</span><input value={form.percentage} inputMode="decimal" onChange={(e) => setForm({ ...form, percentage: e.target.value })} /></label>
        <label className="field"><span>Due date</span><input type="date" value={form.dueDate} onChange={(e) => setForm({ ...form, dueDate: e.target.value })} /></label>
      </div>
      <div className="modal-actions"><button type="button" className="btn btn-primary btn-small" disabled={!form.label.trim() || save.isPending} onClick={() => save.mutate()}>Add milestone</button></div>
    </section>
  );
}

export function PermitsPanel({ jobId }: { jobId: number }) {
  const inv = useInv(jobId);
  const q = useQuery({ queryKey: ["job-permits", jobId], queryFn: () => api.listJobPermits({ jobId }), retry: false });
  const [form, setForm] = useState({ permitNumber: "", jurisdiction: "", kind: "", status: "applied", appliedDate: "", issuedDate: "", expiryDate: "", notes: "" });
  const [insp, setInsp] = useState({ permitId: 0, name: "", status: "scheduled", scheduledDate: "", completedDate: "", notes: "" });
  const [error, setError] = useState("");
  const save = useMutation({ mutationFn: () => api.saveJobPermit({ id: null, jobId, ...form }), onSuccess: () => { setForm({ permitNumber: "", jurisdiction: "", kind: "", status: "applied", appliedDate: "", issuedDate: "", expiryDate: "", notes: "" }); inv(); }, onError: (e) => setError(cleanError(e)) });
  const del = useMutation({ mutationFn: (id: number) => api.deleteJobPermit({ id }), onSuccess: inv });
  const saveInsp = useMutation({ mutationFn: () => api.saveJobInspection({ id: null, ...insp }), onSuccess: inv, onError: (e) => setError(cleanError(e)) });
  const delInsp = useMutation({ mutationFn: (id: number) => api.deleteJobInspection({ id }), onSuccess: inv });
  const permits = q.data?.permits ?? [];
  return (
    <section className="drawer-section">
      <h3>Permits &amp; inspections ({permits.length})</h3>
      {error ? <p className="inline-error">{error}</p> : null}
      {q.isError ? <p className="muted">Permit tracking arrives with the server update.</p> : null}
      {permits.map((pm) => (
        <div key={pm.id} style={{ marginBottom: 12 }}>
          <div className="feed-item"><div className="feed-main">
            <span className="feed-title">{pm.permitNumber || "Permit"} — {pm.jurisdiction}</span>
            <span className="feed-meta">{pm.kind} · applied {formatDate(pm.appliedDate)} · issued {formatDate(pm.issuedDate)} · expires {formatDate(pm.expiryDate)}{pm.notes ? ` · ${pm.notes}` : ""}</span>
          </div><span className={`status-pill ${pm.status === "issued" ? "done" : pm.status === "expired" ? "overdue" : "sent"}`}>{pm.status}</span>
          <button type="button" className="link-btn" onClick={() => { if (window.confirm("Delete this permit and its inspections?")) del.mutate(pm.id); }}>Delete</button></div>
          <ul className="feed-list">{pm.inspections.map((i) => (
            <li key={i.id} className="feed-item"><div className="feed-main"><span className="feed-title">{i.name}</span><span className="feed-meta">{i.status} · scheduled {formatDate(i.scheduledDate)} · completed {formatDate(i.completedDate)}</span></div>
            <button type="button" className="link-btn" onClick={() => delInsp.mutate(i.id)}>Delete</button></li>))}
          </ul>
        </div>
      ))}
      <div className="form-grid" style={{ marginTop: 10 }}>
        <label className="field"><span>Permit #</span><input value={form.permitNumber} onChange={(e) => setForm({ ...form, permitNumber: e.target.value })} /></label>
        <label className="field"><span>Jurisdiction</span><input value={form.jurisdiction} onChange={(e) => setForm({ ...form, jurisdiction: e.target.value })} /></label>
        <label className="field"><span>Kind</span><input value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })} placeholder="Building" /></label>
        <label className="field"><span>Status</span><select value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })}><option value="applied">Applied</option><option value="issued">Issued</option><option value="expired">Expired</option><option value="closed">Closed</option></select></label>
        <label className="field"><span>Applied</span><input type="date" value={form.appliedDate} onChange={(e) => setForm({ ...form, appliedDate: e.target.value })} /></label>
        <label className="field"><span>Issued</span><input type="date" value={form.issuedDate} onChange={(e) => setForm({ ...form, issuedDate: e.target.value })} /></label>
        <label className="field"><span>Expires</span><input type="date" value={form.expiryDate} onChange={(e) => setForm({ ...form, expiryDate: e.target.value })} /></label>
        <label className="field"><span>Notes</span><input value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} /></label>
      </div>
      <div className="modal-actions"><button type="button" className="btn btn-primary btn-small" disabled={save.isPending} onClick={() => save.mutate()}>Add permit</button></div>
      {permits.length > 0 ? (<>
        <div className="form-grid" style={{ marginTop: 10 }}>
          <label className="field"><span>Inspection for</span><select value={insp.permitId} onChange={(e) => setInsp({ ...insp, permitId: Number(e.target.value) })}><option value={0}>Pick a permit…</option>{permits.map((pm) => <option key={pm.id} value={pm.id}>{pm.permitNumber || pm.jurisdiction}</option>)}</select></label>
          <label className="field"><span>Name</span><input value={insp.name} onChange={(e) => setInsp({ ...insp, name: e.target.value })} placeholder="Rough-in" /></label>
          <label className="field"><span>Status</span><select value={insp.status} onChange={(e) => setInsp({ ...insp, status: e.target.value })}><option value="scheduled">Scheduled</option><option value="passed">Passed</option><option value="failed">Failed</option><option value="cancelled">Cancelled</option></select></label>
          <label className="field"><span>Scheduled</span><input type="date" value={insp.scheduledDate} onChange={(e) => setInsp({ ...insp, scheduledDate: e.target.value })} /></label>
          <label className="field"><span>Completed</span><input type="date" value={insp.completedDate} onChange={(e) => setInsp({ ...insp, completedDate: e.target.value })} /></label>
          <label className="field"><span>Notes</span><input value={insp.notes} onChange={(e) => setInsp({ ...insp, notes: e.target.value })} /></label>
        </div>
        <div className="modal-actions"><button type="button" className="btn btn-ghost btn-small" disabled={!insp.permitId || !insp.name.trim() || saveInsp.isPending} onClick={() => saveInsp.mutate()}>Add inspection</button></div>
      </>) : null}
    </section>
  );
}
