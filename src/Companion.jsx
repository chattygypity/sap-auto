import React, { useEffect, useRef, useState } from "react";
import JobReceipt from "./ExportReceipt.jsx";

const dateWita = new Intl.DateTimeFormat("id-ID", { timeZone: "Asia/Makassar", dateStyle: "short", timeStyle: "short" });
const calendarWita = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Makassar", year: "numeric", month: "2-digit", day: "2-digit" });
const labels = {
  WAITING: ["Menunggu PC SAP", "neutral"],
  RUNNING: ["Ekspor sedang berjalan", "info"],
  AWAITING_SAP_DECISION: ["Menunggu keputusan sesi SAP", "warning"],
  XLSX_READY: ["XLSX dibuat · menunggu impor", "info"],
  COMPLETED: ["Impor selesai", "positive"],
  CANCELLED: ["Dibatalkan", "neutral"],
  FAILED: ["Ekspor gagal", "danger"],
  CHECK_REQUIRED: ["Perlu diperiksa", "warning"],
  EXPIRED: ["Permintaan kedaluwarsa", "neutral"]
};
const problem = {
  sap_failed: "Periksa log Pendamping dan sesi SAP sebelum mencoba lagi.",
  invalid_xlsx: "Periksa kolom pada XLSX lokal dan varian IW29 sebelum mencoba lagi.",
  review_closed: "Reviewer telah menutup pekerjaan setelah pemeriksaan.",
  device_revoked: "Akses Pendamping dicabut saat pekerjaan masih aktif."
};
const active = new Set(["WAITING", "RUNNING", "AWAITING_SAP_DECISION", "XLSX_READY", "CHECK_REQUIRED"]);
const heartbeatRequired = new Set(["RUNNING", "AWAITING_SAP_DECISION", "XLSX_READY"]);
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

function JobRow({ job, pc, now, busy, act, session }) {
  const status = statusOf(job, now);
  const [label, tone] = labels[status] ?? [status, "neutral"];
  const canDecide = job.mine && status === "AWAITING_SAP_DECISION" && !job.decision
    && Date.parse(job.decision_expires_at) > now;
  const stalled = heartbeatRequired.has(status) && !online(job.last_seen_at, now);
  const instruction = nextStep(job, status, now);
  return <li className="export-job">
    <div className="export-job-status">
      <span className={"export-status " + tone} aria-live="polite">{label}</span>
      <strong>{pc?.label ?? "Pendamping yang dicabut"}</strong>
      <small>IW29 sejak {job.selected_on.split("-").reverse().join("/")}</small>
      <small>Diperbarui {seen(job.updated_at)}</small>
    </div>
    <div className="export-job-content">
      {job.file_name && <p className="export-filename">{job.file_name}</p>}
      {instruction && <p>{instruction}</p>}
      {stalled && <p className="export-stalled">Koneksi Pendamping tertahan. Buka Pendamping di PC dan periksa apakah sesi SAP masih berjalan.</p>}
      {job.error_code === "device_revoked" && status !== "FAILED" && <p>{problem.device_revoked}</p>}
      {status === "CHECK_REQUIRED" && job.error_code !== "device_revoked" && <p>Jika XLSX asli tersedia, buka PowerShell di folder Pendamping dan jalankan <code>.\PENDAMPING-WEB.cmd --recover &lt;file XLSX&gt;</code>.</p>}
      {canDecide && <div className="export-notice warning">
        <strong>Sesi SAP ganda</strong>
        <p>Mengakhiri sesi lama bisa menghilangkan pekerjaan yang belum disimpan.</p>
        <div className="export-actions">
          <button type="button" className="secondary" disabled={busy} onClick={() => act({
            action: "decide", jobId: job.id, decisionId: job.decision_id, decision: "cancel"
          })}>Batalkan ekspor</button>
          <button type="button" className="secondary danger-action" disabled={busy} onClick={() => {
            if (window.confirm("Akhiri sesi SAP lama? Pastikan pekerjaan di sesi itu sudah disimpan.")) {
              act({ action: "decide", jobId: job.id, decisionId: job.decision_id, decision: "terminate" });
            }
          }}>Akhiri sesi lama</button>
        </div>
      </div>}
      {job.mine && status === "WAITING" && <button type="button" className="secondary" disabled={busy}
        onClick={() => act({ action: "cancel", jobId: job.id })}>Batalkan permintaan</button>}
      {job.mine && status === "CHECK_REQUIRED" && <button type="button" className="secondary" disabled={busy} onClick={() => {
        if (window.confirm("Pastikan proses SAP di PC sudah berhenti dan XLSX telah diperiksa. Tutup pekerjaan ini?")) {
          act({ action: "close", jobId: job.id });
        }
      }}>Tutup setelah pemeriksaan</button>}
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
  const [busy, setBusy] = useState(false);
  const [provision, setProvision] = useState(null);
  const [refresh, setRefresh] = useState(0);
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
  const blockingJob = jobs.find((job) => active.has(statusOf(job, now)));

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
    if (!selected || blockingJob || pollError || inFlight.current) return;
    const selection = selected.id + ":" + date;
    if (requestId.current?.selection !== selection) requestId.current = { value: crypto.randomUUID(), selection };
    if (await act({ action: "enqueue", deviceId: selected.id, date, requestId: requestId.current.value })) requestId.current = null;
  }

  return <>
    <div className="export-options">
      <section className="panel export-request" aria-labelledby="companion-title">
        <h2 id="companion-title">Permintaan ekspor IW29</h2>
        {!data && !pollError && <p role="status">Memuat Pendamping…</p>}
        {selected && <form onSubmit={enqueue}>
          <label>PC Pendamping<select value={selected.id} onChange={(event) => setDevice(event.target.value)}>
            {devices.map((pc) => <option key={pc.id} value={pc.id}>{pc.label} · {online(pc.last_seen_at, now) ? "Online" : "Offline"}</option>)}
          </select></label>
          <label>Tanggal awal (WITA)<input value={date} onChange={(event) => setDate(event.target.value)}
            type="date" min="2000-01-01" max={calendarWita.format(new Date(now))} aria-describedby="export-date-help" /></label>
          <button className="primary" disabled={busy || Boolean(blockingJob) || Boolean(pollError)}>Minta ekspor</button>
          <small id="export-date-help">Tanggal kosong memakai hari ini (WITA).</small>
        </form>}
        {selected && <div className={"export-notice" + (connected ? "" : " warning")}>
          <strong>PC {connected ? "online" : "offline"}</strong>
          <p>{selected.last_seen_at ? "Terakhir terhubung " + seen(selected.last_seen_at) + "." : "Belum pernah terhubung."}</p>
          {!connected && <p>Jalankan Pendamping Windows di PC pilihan agar permintaan dapat diambil dalam 30 menit.</p>}
        </div>}
        {!selected && data && <p>Daftarkan PC di bagian Kelola Pendamping untuk meminta ekspor.</p>}
        {blockingJob && <p className="export-blocked">Masih ada pekerjaan aktif. <a href="#export-queue-title">Periksa antrean ekspor</a>.</p>}
        <details className="companion-devices">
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
            <label>Nama PC<input name="label" maxLength={60} required /></label>
            <button className="secondary" disabled={busy || Boolean(pollError)}>Buat kunci Pendamping</button>
          </form>
          {provision && <div className="export-notice">
            <label>Kunci untuk {provision.device.label}<input value={provision.token} readOnly onFocus={(event) => event.target.select()} /></label>
            <p>Kunci ditampilkan sekali. Di PC Pendamping, buka PowerShell di folder hasil ekstrak dan jalankan <code>.\PENDAMPING-WEB.cmd --setup</code>.</p>
            <button type="button" className="secondary" onClick={() => setProvision(null)}>Tutup kunci</button>
          </div>}
          {devices.map((pc) => <div key={pc.id} className="companion-row">
            <span>{pc.label} · {seen(pc.last_seen_at)}</span>
            <button type="button" className="secondary" disabled={busy || Boolean(pollError)} onClick={() => {
              if (window.confirm("Cabut akses " + pc.label + "? Pekerjaan aktif harus diperiksa.")) {
                act({ action: "revoke", deviceId: pc.id }, () => {
                  if (provision?.device.id === pc.id) setProvision(null);
                });
              }
            }}>Cabut akses</button>
          </div>)}
        </details>
      </section>
      {children}
    </div>
    <section className="panel export-queue" aria-labelledby="export-queue-title">
      <div className="export-queue-heading">
        <h2 id="export-queue-title" tabIndex={-1}>Antrean ekspor</h2>
        <button type="button" className="secondary" disabled={busy} onClick={() => setRefresh((n) => n + 1)}>Muat ulang antrean</button>
      </div>
      {pollError && <p className="error" role="alert">Antrean belum bisa diperbarui. {pollError} Muat ulang sebelum mengambil keputusan.</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {busy && <p role="status">Mengirim perubahan antrean…</p>}
      {data && jobs.length === 0 && <p className="empty">Belum ada permintaan ekspor IW29.</p>}
      {!data && !pollError && <p role="status">Memuat antrean ekspor…</p>}
      {jobs.length > 0 && <ul className="export-jobs">
        {jobs.map((job) => <JobRow key={job.id} job={job} pc={devices.find((pc) => pc.id === job.device_id)}
          now={now} session={session} busy={busy || Boolean(pollError)} act={act} />)}
      </ul>}
    </section>
  </>;
}
