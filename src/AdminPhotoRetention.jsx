import React, { useEffect, useState } from "react";
import { MessageStrip, ObjectStatus } from "./FioriUI.jsx";

const pageSize = 25;
const day = new Intl.DateTimeFormat("id-ID", { timeZone: "Asia/Makassar", dateStyle: "medium" });
const numbers = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 2 });
const statuses = {
  eligible: "Kandidat pembersihan", backup: "Dilindungi · cadangan reset", hold: "Dilindungi · audit",
  bbm: "Dilindungi · terkait BBM", in_use: "Dilindungi · trip berjalan atau ditinjau",
  upload: "Dilindungi · unggahan belum selesai", ai: "Dilindungi · pembacaan AI",
  recent: "Dalam masa retensi", other_source: "Dilindungi · sumber lain",
  no_verification: "Dilindungi · waktu verifikasi belum tercatat",
  no_size: "Dilindungi · ukuran belum diketahui", versioned: "Dilindungi · objek berversi",
  other_status: "Dilindungi · status trip", unlinked: "Perlu rekonsiliasi",
  missing: "Bukti tercatat, file tidak ditemukan"
};
const tripStates = {
  WAITING: "Menunggu", ACTIVE: "Berjalan", REVIEW: "Perlu tinjau",
  VERIFIED: "Terverifikasi", CANCELLED: "Dibatalkan"
};

function byteCount(value) {
  if (value == null) return "—";
  const units = ["B", "KB", "MB", "GB"];
  let amount = Number(value);
  let index = 0;
  while (amount >= 1000 && index < units.length - 1) {
    amount /= 1000;
    index++;
  }
  return numbers.format(amount) + " " + units[index];
}

function HoldForm({ row, request, onDone, onCancel }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const action = row.manual_hold ? "Lepas penahanan" : "Tahan untuk audit";
  async function submit(event) {
    event.preventDefault();
    const reason = new FormData(event.currentTarget).get("reason");
    setSaving(true);
    setError("");
    try {
      await request(null, undefined, { action: "hold", tripId: row.trip_id, active: !row.manual_hold, reason });
      onDone();
    } catch (failure) {
      setError(failure.message);
    } finally {
      setSaving(false);
    }
  }
  return <form className="panel admin-data-panel" onSubmit={submit}>
    <h3>{action}</h3>
    <p>Trip {row.trip_id}. Penahanan berlaku untuk seluruh foto trip ini.</p>
    {error && <MessageStrip tone="negative">{error}</MessageStrip>}
    <label>Alasan<textarea name="reason" required maxLength={250} rows={2} disabled={saving} /></label>
    <div className="fiori-header-actions">
      <button className="primary" disabled={saving} type="submit">{action}</button>
      <button className="secondary" type="button" disabled={saving} onClick={onCancel}>Batal</button>
    </div>
  </form>;
}

export default function AdminPhotoRetention({ request }) {
  const [days, setDays] = useState("90");
  const [filter, setFilter] = useState("all");
  const [page, setPage] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [report, setReport] = useState(null);
  const [error, setError] = useState("");
  const [pendingHold, setPendingHold] = useState(null);
  const [runningProbe, setRunningProbe] = useState(false);
  const [probe, setProbe] = useState(null);

  useEffect(() => {
    const controller = new AbortController();
    request({ days, filter, page }, controller.signal).then(result => {
      if (!controller.signal.aborted) setReport(result);
    }, failure => {
      if (!controller.signal.aborted) setError(failure.message);
    });
    return () => controller.abort();
  }, [days, filter, page, refresh, request]);

  function update(action) {
    setReport(null);
    setError("");
    setPendingHold(null);
    action();
  }

  async function testProbe() {
    setRunningProbe(true);
    setProbe(null);
    setError("");
    try {
      setProbe(await request(null, undefined, { action: "probe" }));
      update(() => setRefresh(value => value + 1));
    } catch (failure) {
      setError(failure.message);
    } finally {
      setRunningProbe(false);
    }
  }

  return <section className="panel admin-data-panel" aria-labelledby="odo-retention-title">
    <h2 id="odo-retention-title">Foto Odometer</h2>
    <MessageStrip title="Simulasi retensi">
      Hasil pemeriksaan menampilkan kandidat dan bukti yang masih perlu disimpan. Gunakan penahanan untuk bukti audit.
    </MessageStrip>
    <div className="fiori-header-actions">
      <button className="secondary" type="button" disabled={runningProbe || Boolean(pendingHold)} onClick={testProbe}>
        {runningProbe ? "Menguji file sintetis…" : "Uji pembersihan file sintetis"}
      </button>
    </div>
    {probe && <MessageStrip tone="positive">
      {probe.files} file sintetis terverifikasi sudah dibersihkan ({byteCount(probe.bytes)}). ID uji {probe.probeId}.
    </MessageStrip>}
    <div className="admin-data-filters">
      <label>Masa simpan trip terverifikasi<select value={days} onChange={event => update(() => {
        setDays(event.target.value); setPage(0);
      })}>
        {[30, 90, 180, 365].map(value => <option key={value} value={value}>{value} hari</option>)}
      </select></label>
      <label>Tampilkan<select value={filter} onChange={event => update(() => {
        setFilter(event.target.value); setPage(0);
      })}>
        <option value="all">Semua file</option><option value="eligible">Kandidat</option>
        <option value="protected">Ditahan atau belum memenuhi retensi</option>
        <option value="unlinked">Perlu rekonsiliasi</option><option value="missing">Bukti hilang</option>
      </select></label>
      <button type="button" className="primary" onClick={() => update(() => setRefresh(value => value + 1))}>
        Simulasikan
      </button>
    </div>
    {error && <MessageStrip tone="negative">{error}</MessageStrip>}
    {!report && !error && <p role="status">Memeriksa metadata foto…</p>}
    {report && <>
      <dl className="admin-impact-metrics">
        <div><dt>Objek aktif</dt><dd>{numbers.format(report.objects)}</dd></div>
        <div><dt>Ukuran bucket foto aktif</dt><dd>{byteCount(report.bytes)}</dd></div>
        <div><dt>Unggahan dalam 7 hari</dt><dd>{byteCount(report.recentBytes)}</dd></div>
        <div><dt>Kandidat pembersihan</dt><dd>{numbers.format(report.candidates)}</dd></div>
        <div><dt>Estimasi ruang dibebaskan</dt><dd>{byteCount(report.candidateBytes)}</dd></div>
      </dl>
      {pendingHold && <HoldForm key={pendingHold.trip_id} row={pendingHold} request={request}
        onCancel={() => setPendingHold(null)}
        onDone={() => update(() => setRefresh(value => value + 1))} />}
      {report.rows.length === 0 ? <p>Tidak ada foto untuk filter ini.</p>
        : <div className="scroll admin-data-table" tabIndex={0} aria-label="Inventaris foto odometer">
          <table>
            <thead><tr><th>File atau trip</th><th>Unggah</th><th>Ukuran</th><th>Status retensi</th><th>Tindakan</th></tr></thead>
            <tbody>{report.rows.map(row => <tr key={row.name}>
              <td>
                {row.trip_id ? <><strong>{row.stage === "start" ? "Foto awal" : "Foto akhir"}{row.name.endsWith("-panel.png") ? " · panel" : ""}</strong>
                  <br /><small>{row.trip_id} · {tripStates[row.trip_status] ?? "—"}</small></>
                  : <code>{row.name}</code>}
              </td>
              <td>{row.created_at ? day.format(new Date(row.created_at)) : "—"}</td>
              <td>{byteCount(row.bytes)}</td>
              <td><ObjectStatus tone={row.state === "eligible" ? "positive" : row.state === "missing" ? "critical" : undefined}>
                {statuses[row.state]}
              </ObjectStatus>{row.hold_reason && <p>{row.hold_reason}</p>}</td>
              <td>{row.trip_id && <button type="button" className="secondary" onClick={() => setPendingHold(row)}>
                {row.manual_hold ? "Lepas penahanan" : "Tahan untuk audit"}
              </button>}</td>
            </tr>)}</tbody>
          </table>
        </div>}
      <div className="fiori-header-actions">
        <span>{numbers.format(report.total)} entri</span>
        <button className="secondary" type="button" disabled={page === 0}
          onClick={() => update(() => setPage(page - 1))}>Sebelumnya</button>
        <button className="secondary" type="button" disabled={report.total <= (page + 1) * pageSize}
          onClick={() => update(() => setPage(page + 1))}>Berikutnya</button>
      </div>
    </>}
  </section>;
}
