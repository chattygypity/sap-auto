import React, { useEffect, useRef, useState } from "react";
import JobReceipt from "./ExportReceipt.jsx";
import { FioriIcon, MessageBox, MessageStrip, ObjectStatus } from "./FioriUI.jsx";
import { ACTIVE_EXPORT_STATUSES, CLAIMED_EXPORT_STATUSES, EXPORT_STALL_MS } from "../shared/iw29-export-status.js";

const dateWita = new Intl.DateTimeFormat("id-ID", { timeZone: "Asia/Makassar", dateStyle: "short", timeStyle: "short" });
const calendarWita = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Makassar", year: "numeric", month: "2-digit", day: "2-digit" });
const labels = {
  WAITING: ["Menunggu PC SAP", "neutral"],
  RUNNING: ["Ekspor sedang berjalan", "info"],
  AWAITING_SAP_DECISION: ["Menunggu keputusan sesi SAP", "critical"],
  XLSX_READY: ["XLSX dibuat · menunggu impor", "info"],
  COMPLETED: ["Impor selesai", "positive"],
  CANCELLED: ["Dibatalkan", "neutral"],
  FAILED: ["Ekspor gagal", "negative"],
  CHECK_REQUIRED: ["Perlu diperiksa", "critical"],
  EXPIRED: ["Permintaan kedaluwarsa", "neutral"]
};
const problem = {
  sap_failed: "Periksa log Pendamping dan sesi SAP sebelum mencoba lagi.",
  invalid_xlsx: "Periksa kolom pada XLSX lokal dan varian IW29 sebelum mencoba lagi.",
  review_closed: "Reviewer telah menutup pekerjaan setelah pemeriksaan.",
  device_revoked: "Akses Pendamping dicabut saat pekerjaan masih aktif."
};
const seen = (stamp) => stamp ? dateWita.format(new Date(stamp)) + " WITA" : "belum terhubung";
const online = (stamp, now) => Boolean(stamp && now - Date.parse(stamp) < 60000);
const statusOf = (job, now) => job.status === "WAITING" && now - Date.parse(job.created_at) >= 1800000 ? "EXPIRED" : job.status;

function nextStep(job, status, now) {
  if (status === "AWAITING_SAP_DECISION") {
    if (job.decision) return "Keputusan terkirim. Tunggu Pendamping melanjutkan proses.";
    if (Date.parse(job.decision_expires_at) <= now) return "Waktu keputusan sesi SAP sudah habis. Periksa kondisi SAP di PC dan tunggu pembaruan status.";
    return job.mine ? "Pilih tindakan sebelum " + seen(job.decision_expires_at) + "." : "Keputusan tersedia bagi reviewer yang meminta ekspor.";
  }
  if (status === "FAILED" && problem[job.error_code]) return problem[job.error_code];
  return {
    WAITING: "Pastikan Pendamping Windows berjalan. Permintaan berlaku 30 menit sejak dibuat.",
    RUNNING: "Biarkan SAP dan Pendamping berjalan sampai XLSX selesai dibuat.",
    XLSX_READY: "Biarkan Pendamping terhubung hingga impor selesai dan tanda terima tersedia.",
    CHECK_REQUIRED: "Periksa sesi SAP dan file XLSX di PC sebelum menutup pekerjaan.",
    EXPIRED: "Pastikan PC terhubung sebelum membuat permintaan baru.",
    FAILED: "Periksa log Pendamping dan kondisi SAP sebelum mencoba lagi."
  }[status];
}

function JobRow({ job, pc, now, busy, act, requestConfirm, session }) {
  const status = statusOf(job, now);
  const [label, tone] = labels[status] ?? [status, "neutral"];
  const canDecide = job.mine && status === "AWAITING_SAP_DECISION" && !job.decision
    && Date.parse(job.decision_expires_at) > now;
  const stalled = CLAIMED_EXPORT_STATUSES.includes(status)
    && ![job.last_seen_at, job.updated_at, pc?.last_seen_at].some((stamp) => (
      stamp && now - Date.parse(stamp) < EXPORT_STALL_MS
    ));
  const canCancel = status === "WAITING" || status === "CHECK_REQUIRED" || stalled;
  const pcLabel = pc?.label ?? "Pendamping yang dicabut";
  const instruction = nextStep(job, status, now);
  return <li className="export-job">
    <div className="export-job-status">
      <ObjectStatus tone={tone}>{label}</ObjectStatus>
      <strong>{pcLabel}</strong>
      <small>IW29 {job.end_on ? "" : "sejak "}{job.selected_on.split("-").reverse().join("/")}
        {job.end_on && " s.d. " + job.end_on.split("-").reverse().join("/")}</small>
      <small>Diperbarui {seen(job.updated_at)}</small>
    </div>
    <div className="export-job-content">
      {job.file_name && <p className="export-filename">{job.file_name}</p>}
      {instruction && <p>{instruction}</p>}
      {stalled && <MessageStrip tone="critical" className="export-strip">
        Koneksi Pendamping tertahan. Buka Pendamping di PC dan periksa apakah sesi SAP masih berjalan.
      </MessageStrip>}
      {job.error_code === "device_revoked" && status !== "FAILED" && <p>{problem.device_revoked}</p>}
      {status === "CHECK_REQUIRED" && job.error_code !== "device_revoked" && <p>Jika XLSX asli tersedia, buka PowerShell di folder Pendamping dan jalankan <code>.\PENDAMPING-WEB.cmd --recover &lt;file XLSX&gt;</code>.</p>}
      {canDecide && <MessageStrip tone="critical" title="Sesi SAP ganda" className="export-strip" actions={
        <div className="export-actions">
          <button type="button" className="secondary" disabled={busy} onClick={() => act({
            action: "decide", jobId: job.id, decisionId: job.decision_id, decision: "cancel"
          })}>Batalkan ekspor</button>
          <button type="button" className="secondary danger-action" disabled={busy} onClick={() => {
            requestConfirm({
              tone: "negative",
              title: "Akhiri sesi SAP lama?",
              message: "Mengakhiri sesi lama dapat menghilangkan pekerjaan yang belum disimpan di PC " + (pc?.label ?? "Pendamping") + ". Pastikan semua transaksi sudah disimpan sebelum melanjutkan.",
              confirmLabel: "Akhiri sesi lama",
              destructive: true,
              onConfirm: () => act({ action: "decide", jobId: job.id, decisionId: job.decision_id, decision: "terminate" })
            });
          }}>Akhiri sesi lama</button>
        </div>
      }>
        <p>Mengakhiri sesi lama bisa menghilangkan pekerjaan yang belum disimpan.</p>
      </MessageStrip>}
      {canCancel && <button type="button" className="secondary danger-action" disabled={busy} onClick={() => {
        requestConfirm({
          tone: "negative",
          title: "Batalkan antrean ekspor?",
          message: status === "WAITING"
            ? `Permintaan ekspor pada ${pcLabel} akan dibatalkan dan tetap tercatat di riwayat.`
            : `Pastikan proses ekspor di ${pcLabel} sudah berhenti. Hasil XLSX yang sudah dibuat tetap tersedia.`,
          confirmLabel: "Batalkan antrean",
          destructive: true,
          onConfirm: () => act({ action: "cancel", jobId: job.id, status })
        });
      }}>Batalkan antrean</button>}
      {job.receipt_id && <JobReceipt key={job.receipt_id} session={session} id={job.receipt_id} />}
    </div>
  </li>;
}

async function ask(session, input) {
  const headers = { Authorization: "Bearer " + session.access_token };
  if (input) headers["Content-Type"] = "application/json";
  const response = await fetch("/api/pendamping", { headers, method: input ? "POST" : "GET",
    body: input ? JSON.stringify(input) : undefined });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error ?? "Antrean Pendamping belum tersedia.");
  return result;
}

export default function Companion({ session, onImport, children }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [pollError, setPollError] = useState("");
  const [deviceId, setDevice] = useState("");
  const [date, setDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [busy, setBusy] = useState(false);
  const [provision, setProvision] = useState(null);
  const [refresh, setRefresh] = useState(0);
  const [confirmState, setConfirmState] = useState(null);
  const requestId = useRef(null);
  const inFlight = useRef(false);
  const lastReceipts = useRef(null);

  useEffect(() => {
    let current = true;
    let pending = false;
    async function load() {
      if (pending) return;
      pending = true;
      try {
        const result = await ask(session);
        if (current) { setData(result); setPollError(""); }
      } catch (cause) {
        if (current) setPollError(cause.message);
      } finally { pending = false; }
    }
    load();
    const interval = setInterval(load, 8000);
    return () => { current = false; clearInterval(interval); };
  }, [session, refresh]);

  useEffect(() => {
    if (!data) return;
    const receipts = data.jobs.map((job) => job.receipt_id).filter(Boolean);
    if (lastReceipts.current && receipts.some((id) => !lastReceipts.current.has(id))) onImport();
    lastReceipts.current = new Set(receipts);
  }, [data, onImport]);

  const now = Date.now();
  const devices = data?.devices ?? [];
  const jobs = data?.jobs ?? [];
  const selected = devices.find((pc) => pc.id === deviceId) ?? devices[0];
  const connected = online(selected?.last_seen_at, now);
  const today = calendarWita.format(new Date(now));
  const needsWorkerUpdate = Boolean(endDate && selected && !selected.supports_end_date);
  const blockingJob = jobs.find((job) => ACTIVE_EXPORT_STATUSES.includes(statusOf(job, now)));

  async function act(input, onSuccess) {
    if (inFlight.current) return false;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      const answer = await ask(session, input);
      if (answer.job) setData((old) => {
        if (!old) return old;
        const known = old.jobs.some((job) => job.id === answer.job.id);
        const jobs = known ? old.jobs.map((job) => job.id === answer.job.id ? answer.job : job) :
          [answer.job, ...old.jobs].slice(0, 10);
        return { ...old, jobs };
      });
      onSuccess?.(answer);
      return true;
    } catch (cause) {
      setError(cause.message);
      return false;
    } finally {
      setRefresh((n) => n + 1);
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function enqueue(event) {
    event.preventDefault();
    if (!selected || blockingJob || pollError || inFlight.current || needsWorkerUpdate) return;
    const selection = [selected.id, date, endDate].join(":");
    if (requestId.current?.selection !== selection) requestId.current = { value: crypto.randomUUID(), selection };
    if (await act({ action: "enqueue", deviceId: selected.id, date, endDate, requestId: requestId.current.value })) requestId.current = null;
  }

  return <>
    <div className="export-options">
      <section className="panel export-request" aria-labelledby="companion-title">
        <h2 id="companion-title">Permintaan ekspor IW29</h2>
        {!data && !pollError && <div className="load-state">
          <p role="status">Memuat Pendamping…</p>
          <div className="loading-lines" aria-hidden="true"><span /><span /></div>
        </div>}
        {selected && <form onSubmit={enqueue}>
          <label>PC Pendamping<select value={selected.id} onChange={(event) => setDevice(event.target.value)}>
            {devices.map((pc) => <option key={pc.id} value={pc.id}>{pc.label} · {online(pc.last_seen_at, now) ? "Online" : "Offline"}</option>)}
          </select></label>
          <label>Tanggal awal (WITA)<input value={date} onChange={(event) => setDate(event.target.value)}
            type="date" min="2000-01-01" max={today} aria-describedby="export-date-help" /></label>
          <label>Tanggal akhir (WITA)<input value={endDate} onChange={(event) => setEndDate(event.target.value)}
            type="date" min={date || today} max="9999-12-31" aria-describedby="export-date-help" /></label>
          <button className="primary" disabled={busy || Boolean(blockingJob) || Boolean(pollError) || needsWorkerUpdate}>Minta ekspor</button>
          <small id="export-date-help">Tanggal awal kosong memakai hari ini. Tanggal akhir boleh dikosongkan.</small>
          {needsWorkerUpdate && <small role="status">Perbarui dan jalankan ulang Pendamping di PC ini untuk memakai tanggal akhir.</small>}
        </form>}
        {selected && <MessageStrip tone={connected ? "positive" : "critical"} title={connected ? "PC online" : "PC offline"} className="export-strip">
          <p>{selected.last_seen_at ? "Terakhir terhubung " + seen(selected.last_seen_at) + "." : "Belum pernah terhubung."}</p>
          {!connected && <p>Jalankan Pendamping Windows di PC pilihan agar permintaan dapat diambil dalam 30 menit.</p>}
        </MessageStrip>}
        {!selected && data && <p>Daftarkan PC di bagian Kelola Pendamping untuk meminta ekspor.</p>}
        {blockingJob && <p className="export-blocked">Masih ada pekerjaan aktif. <a href="#export-queue-title">Periksa antrean ekspor</a>.</p>}
        <details className="companion-devices fiori-accordion">
          <summary>Kelola Pendamping</summary>
          <form onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            act({ action: "register", label: new FormData(form).get("label") }, (result) => {
              setProvision(result);
              setDevice(result.device.id);
              form.reset();
            });
          }}>
            <label>Nama PC<input name="label" maxLength={60} placeholder="Contoh: PC-SAP-01" required /></label>
            <button className="secondary" disabled={busy || Boolean(pollError)}>Buat kunci Pendamping</button>
          </form>
          {provision && <MessageStrip tone="info" title={"Kunci untuk " + provision.device.label} className="export-strip" actions={
            <button type="button" className="secondary" onClick={() => setProvision(null)}>Tutup kunci</button>
          }>
            <input className="token-readonly mono-inline" value={provision.token} readOnly aria-label={"Kunci untuk " + provision.device.label}
              onFocus={(event) => event.target.select()} />
            <p>Kunci ditampilkan sekali. Di PC Pendamping, buka PowerShell di folder hasil ekstrak dan jalankan <code>.\PENDAMPING-WEB.cmd --setup</code>.</p>
          </MessageStrip>}
          {devices.map((pc) => <div key={pc.id} className="companion-row">
            <div>
              <strong>{pc.label}</strong>
              <small>{seen(pc.last_seen_at)}</small>
            </div>
            <button type="button" className="secondary danger-action" disabled={busy || Boolean(pollError)} onClick={() => {
              setConfirmState({
                tone: "negative",
                title: "Cabut akses " + pc.label + "?",
                message: "Kunci Pendamping pada PC ini akan dinonaktifkan segera dan pekerjaan aktif harus diperiksa.",
                confirmLabel: "Cabut akses",
                destructive: true,
                onConfirm: () => act({ action: "revoke", deviceId: pc.id }, () => {
                  if (provision?.device.id === pc.id) setProvision(null);
                })
              });
            }}>Cabut akses</button>
          </div>)}
        </details>
      </section>
      {children}
    </div>
    <section className="panel export-queue" aria-labelledby="export-queue-title">
      <div className="export-queue-heading">
        <h2 id="export-queue-title" tabIndex={-1}>Antrean ekspor</h2>
        <button type="button" className="secondary" disabled={busy} onClick={() => setRefresh((n) => n + 1)}>
          <FioriIcon name="refresh" size={15} />
          <span>Muat ulang antrean</span>
        </button>
      </div>
      {pollError && <div className="queue-feedback"><MessageStrip tone="negative" role="alert">Antrean belum bisa diperbarui. {pollError} Muat ulang sebelum mengambil keputusan.</MessageStrip></div>}
      {error && <div className="queue-feedback"><MessageStrip tone="negative" role="alert">{error}</MessageStrip></div>}
      {busy && <p className="queue-status" role="status">Mengirim perubahan antrean…</p>}
      {data && jobs.length === 0 && <p className="empty">Belum ada permintaan ekspor IW29.</p>}
      {!data && !pollError && <div className="load-state">
        <p role="status">Memuat antrean ekspor…</p>
        <div className="loading-lines" aria-hidden="true"><span /><span /></div>
      </div>}
      {jobs.length > 0 && <ul className="export-jobs">
        {jobs.map((job) => <JobRow key={job.id} job={job} pc={devices.find((pc) => pc.id === job.device_id)}
          now={now} session={session} busy={busy || Boolean(pollError)} act={act} requestConfirm={setConfirmState} />)}
      </ul>}
    </section>
    <MessageBox
      open={Boolean(confirmState)}
      tone={confirmState?.tone}
      title={confirmState?.title ?? ""}
      message={confirmState?.message ?? ""}
      confirmLabel={confirmState?.confirmLabel}
      destructive={confirmState?.destructive}
      busy={busy}
      onCancel={() => setConfirmState(null)}
      onConfirm={async () => {
        const fn = confirmState?.onConfirm;
        setConfirmState(null);
        if (fn) await fn();
      }}
    />
  </>;
}
