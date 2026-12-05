import React, { useEffect, useRef, useState } from "react";

const dateWita = new Intl.DateTimeFormat("id-ID", { timeZone: "Asia/Makassar", dateStyle: "short", timeStyle: "short" });
const label = {
  WAITING: "Menunggu PC SAP", RUNNING: "Ekspor IW29 berjalan", AWAITING_SAP_DECISION: "Menunggu keputusan sesi SAP",
  XLSX_READY: "XLSX dibuat, menunggu impor", COMPLETED: "Impor selesai", CANCELLED: "Dibatalkan",
  FAILED: "Gagal", CHECK_REQUIRED: "Perlu diperiksa", EXPIRED: "Permintaan kedaluwarsa"
};
const details = {
  sap_failed: "Periksa log Pendamping dan sesi SAP.",
  invalid_xlsx: "Periksa isi XLSX lokal dan varian IW29.",
  interrupted: "Periksa hasil di PC sebelum menutup pekerjaan. XLSX yang sudah ada dapat dikirim ulang.",
  review_closed: "Ditutup oleh reviewer setelah pemeriksaan.",
  device_revoked: "Akses Pendamping dicabut saat pekerjaan masih aktif."
};
const active = new Set(["WAITING", "RUNNING", "AWAITING_SAP_DECISION", "XLSX_READY", "CHECK_REQUIRED"]);
const seen = (stamp) => stamp ? dateWita.format(new Date(stamp)) + " WITA" : "belum terhubung";
const online = (stamp) => Boolean(stamp && Date.now() - Date.parse(stamp) < 60000);

async function ask(session, input) {
  const headers = { Authorization: "Bearer " + session.access_token };
  if (input) headers["Content-Type"] = "application/json";
  const response = await fetch("/api/pendamping", { headers, method: input ? "POST" : "GET",
    body: input ? JSON.stringify(input) : undefined });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error ?? "Antrean Pendamping belum tersedia.");
  return result;
}

export default function Companion({ session, onImport }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [pollError, setPollError] = useState("");
  const [deviceId, setDevice] = useState("");
  const [date, setDate] = useState("");
  const [busy, setBusy] = useState(false);
  const [provision, setProvision] = useState(null);
  const [refresh, setRefresh] = useState(0);
  const requestId = useRef(null);
  const lastReceipt = useRef(null);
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
  const receipt = data?.jobs.find((job) => job.receipt_id)?.receipt_id;
  useEffect(() => {
    if (receipt && lastReceipt.current !== receipt) {
      if (lastReceipt.current !== null) onImport();
      lastReceipt.current = receipt;
    } else if (data && lastReceipt.current === null) lastReceipt.current = "";
  }, [data, receipt, onImport]);

  const devices = data?.devices ?? [];
  const selected = devices.find((pc) => pc.id === deviceId) ?? devices[0];
  const blockingJob = data?.jobs.find((job) => active.has(job.status) && !(
    job.status === "WAITING" && Date.now() - Date.parse(job.created_at) >= 1800000
  ));
  const pcLabel = (id) => devices.find((pc) => pc.id === id)?.label ?? "Pendamping yang dicabut";

  async function act(input, onSuccess) {
    setBusy(true);
    setError("");
    try {
      const answer = await ask(session, input);
      onSuccess?.(answer);
      setRefresh((n) => n + 1);
      return true;
    } catch (cause) {
      setError(cause.message);
      setRefresh((n) => n + 1);
      return false;
    } finally { setBusy(false); }
  }

  async function enqueue(event) {
    event.preventDefault();
    const selection = selected.id + ":" + date;
    if (requestId.current?.selection !== selection) {
      requestId.current = { value: crypto.randomUUID(), selection };
    }
    if (await act({ action: "enqueue", deviceId: selected.id, date, requestId: requestId.current.value })) {
      requestId.current = null;
    }
  }

  return <section className="panel companion" aria-labelledby="companion-title">
    <h2 id="companion-title">Ekspor dari SAP</h2>
    {pollError && <p className="error" role="alert">{pollError}</p>}
    {selected && <form onSubmit={enqueue}>
      <label>Pendamping<select value={selected.id} onChange={(event) => setDevice(event.target.value)}>
        {devices.map((pc) => <option key={pc.id} value={pc.id}>{pc.label} · {online(pc.last_seen_at) ? "online" : "offline"}</option>)}
      </select></label>
      <label>Tanggal awal (WITA)<input value={date} onChange={(event) => setDate(event.target.value)} type="date" /></label>
      <button className="primary" disabled={busy || Boolean(blockingJob) || Boolean(pollError)}>Minta ekspor</button>
      {!date && <small>Kosong berarti hari ini WITA.</small>}
    </form>}
    {selected && <p>PC terakhir terlihat {seen(selected.last_seen_at)}.</p>}
    {!selected && data && <p>Daftarkan Pendamping Windows untuk menerima permintaan ekspor.</p>}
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
      {provision && <div className="companion-key">
        <label>Kunci untuk {provision.device.label}<input value={provision.token} readOnly onFocus={(event) => event.target.select()} /></label>
        <p>Masukkan kunci ini di PC pada <code>PENDAMPING-WEB.cmd --setup</code>. Kunci ini ditampilkan sekali.</p>
        <button className="secondary" onClick={() => setProvision(null)}>Tutup kunci</button>
      </div>}
      {devices.map((pc) => <div key={pc.id} className="companion-row"><span>{pc.label} · {seen(pc.last_seen_at)}</span>
        <button className="secondary" disabled={busy} onClick={() => {
          if (window.confirm("Cabut akses " + pc.label + "? Pekerjaan aktif harus diperiksa.")) {
            act({ action: "revoke", deviceId: pc.id }, () => {
              if (provision?.device.id === pc.id) setProvision(null);
            });
          }
        }}>Cabut akses</button></div>)}
    </details>
    {error && <p className="error" role="alert">{error}</p>}
    {data?.jobs.length > 0 && <ul className="companion-jobs">
      {data.jobs.map((job) => {
        const waitingExpired = job.status === "WAITING" && Date.now() - Date.parse(job.created_at) >= 1800000;
        const canDecide = job.mine && job.status === "AWAITING_SAP_DECISION" && !job.decision
          && Date.parse(job.decision_expires_at) > Date.now();
        const stale = ["RUNNING", "AWAITING_SAP_DECISION", "XLSX_READY"].includes(job.status) && !online(job.last_seen_at);
        return <li key={job.id}>
          <strong>{label[waitingExpired ? "EXPIRED" : job.status]}</strong>
          <small>{pcLabel(job.device_id)} · IW29 sejak {job.selected_on} · {seen(job.updated_at)}</small>
          {job.file_name && <small>{job.file_name}</small>}
          {job.receipt_id && <small>Tanda terima {job.receipt_id}</small>}
          {stale && <small>PC belum mengirim heartbeat. Periksa sesi Windows bila status tertahan.</small>}
          {job.error_code && <small>{details[job.error_code]}</small>}
          {canDecide && <div className="companion-decision">
            <p>SAP mendeteksi sesi ganda. Mengakhiri sesi lama bisa menghilangkan pekerjaan yang belum disimpan.</p>
            <button className="secondary" disabled={busy} onClick={() => act({
              action: "decide", jobId: job.id, decisionId: job.decision_id, decision: "cancel"
            })}>Batalkan ekspor</button>
            <button className="secondary" disabled={busy} onClick={() => {
              if (window.confirm("Akhiri sesi SAP lama? Pastikan pekerjaan pada sesi itu sudah disimpan.")) {
                act({ action: "decide", jobId: job.id, decisionId: job.decision_id, decision: "terminate" });
              }
            }}>Akhiri sesi lama</button>
          </div>}
          {job.mine && job.status === "WAITING" && !waitingExpired &&
            <button className="secondary" disabled={busy} onClick={() => act({ action: "cancel", jobId: job.id })}>Batalkan permintaan</button>}
          {job.mine && job.status === "CHECK_REQUIRED" &&
            <button className="secondary" disabled={busy} onClick={() => {
              if (window.confirm("Pastikan proses SAP di PC sudah berhenti dan XLSX telah diperiksa. Tutup pekerjaan ini?")) {
                act({ action: "close", jobId: job.id });
              }
            }}>Tutup setelah pemeriksaan</button>}
        </li>;
      })}
    </ul>}
  </section>;
}
