import React, { useEffect, useRef, useState } from "react";
import { FioriIcon, MessageStrip, ObjectStatus } from "./FioriUI.jsx";

const entityLabels = { imports: "Batch IW29", trips: "Trip Odometer" };
const tripStatuses = {
  WAITING: "Menunggu", ACTIVE: "Berjalan", REVIEW: "Perlu tinjau",
  VERIFIED: "Terverifikasi", CANCELLED: "Dibatalkan"
};
const importMetrics = {
  versions: "Versi baris IW29", notifications: "Notifikasi unik",
  currentCandidates: "Kandidat yang tampil", exportJobs: "Job ekspor terkait"
};
const linkedMetrics = {
  requests: "Permintaan BBM", trips: "Trip", openTrips: "Trip belum selesai",
  photos: "File foto tercatat", pendingPhotos: "Unggah foto belum selesai",
  tripEvents: "Riwayat tindakan trip", realizations: "Realisasi Supabase", sheetRows: "Baris salinan Sheets"
};
const number = new Intl.NumberFormat("id-ID");
const day = new Intl.DateTimeFormat("id-ID", { dateStyle: "medium", timeZone: "Asia/Makassar" });
const displayDate = (value) => value ? day.format(new Date(value + "T00:00:00+08:00")) : "—";

export async function requestAdminData(token, params, signal) {
  const url = "/api/admin-data" + (params ? "?" + new URLSearchParams(params) : "");
  const response = await fetch(url, {
    headers: { Authorization: "Bearer " + token }, cache: "no-store", signal
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error ?? "Inventaris belum dapat dimuat.");
  return payload;
}

function Impact({ kind, report }) {
  const { target, counts, realizations } = report;
  const hasRelatedData = counts.requests || counts.trips > (kind === "trips" ? 1 : 0)
    || counts.realizations || counts.sheetRows || counts.openTrips || counts.pendingPhotos;
  const metrics = kind === "imports" ? { ...importMetrics, ...linkedMetrics } : linkedMetrics;
  return <>
    <div className="admin-impact-target">
      <strong>{target.label}{target.plate && " · " + target.plate}</strong>
      <span>{displayDate(target.day)}{target.status && " · " + tripStatuses[target.status]}</span>
      <code>{target.id}</code>
    </div>
    {hasRelatedData ? <MessageStrip tone="critical" title="Periksa data terkait">
      <p>Tinjau permintaan, transaksi, dan perjalanan terkait sebelum menentukan data yang bisa dibersihkan.</p>
    </MessageStrip> : <MessageStrip title="Konfirmasi asal data">
      <p>Cocokkan ID ini dengan catatan pengujian untuk memastikan bahwa data berasal dari demo.</p>
    </MessageStrip>}
    <dl className="admin-impact-metrics">
      {Object.entries(metrics).map(([key, label]) => <div key={key}>
        <dt>{label}</dt><dd>{number.format(counts[key])}</dd>
      </div>)}
    </dl>
    <p className="page-subtitle">Jumlah foto berasal dari catatan unggah. Antrean yang masih di perangkat perlu diperiksa di PWA.</p>
    {realizations.length > 0 && <div className="scroll admin-data-table" tabIndex={0} aria-label="Realisasi terkait">
      <table>
        <caption>{counts.realizations > realizations.length ? "10 realisasi terkait terbaru" : "Realisasi terkait"}</caption>
        <thead><tr><th>Tanggal</th><th>Notifikasi</th><th>Order</th><th>Status</th></tr></thead>
        <tbody>{realizations.map((row) => <tr key={row.notif}>
          <td>{displayDate(row.day)}</td><td>{row.notif}</td><td>{row.sap_order || "—"}</td>
          <td>{row.status.replaceAll("_", " ")}</td>
        </tr>)}</tbody>
      </table>
    </div>}
  </>;
}

export default function AdminData({ session }) {
  const [kind, setKind] = useState("imports");
  const [filters, setFilters] = useState({ from: "", to: "" });
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState("");
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState(null);
  const heading = useRef(null);
  const focusHeading = useRef(false);
  const token = session.access_token;
  const query = new URLSearchParams(selected ? { kind, id: selected } : { kind, ...filters, page }).toString();
  const current = result?.query === query ? result : null;

  useEffect(() => {
    const controller = new AbortController();
    requestAdminData(token, query, controller.signal).then(
      data => { if (!controller.signal.aborted) setResult({ query, data }); },
      error => { if (!controller.signal.aborted) setResult({ query, error: error.message }); }
    );
    return () => controller.abort();
  }, [query, token, retry]);

  useEffect(() => {
    if (focusHeading.current) heading.current?.focus();
    focusHeading.current = false;
  }, [selected]);

  function select(id) {
    focusHeading.current = true;
    setResult(null);
    setSelected(id);
  }

  function search(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setResult(null);
    setKind(form.get("kind"));
    setFilters({ from: form.get("from"), to: form.get("to") });
    setPage(0);
    setRetry(value => value + 1);
  }

  return <section aria-labelledby="admin-data-title">
    <div className="fiori-page-header">
      <div className="page-width fiori-header-top">
        <div><h1 id="admin-data-title">Administrasi</h1>
          <p className="page-subtitle">Inventaris data IW29 dan Odometer · Akses baca-saja</p>
        </div>
      </div>
    </div>
    <div className="page-width workspace-body">
      {!selected && <form className="panel admin-data-filters" onSubmit={search}>
        <label>Jenis data<select name="kind" defaultValue={kind}>
          {Object.entries(entityLabels).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
        </select></label>
        <label>Dari tanggal<input name="from" type="date" defaultValue={filters.from} /></label>
        <label>Sampai tanggal<input name="to" type="date" defaultValue={filters.to} /></label>
        <button className="primary"><FioriIcon name="search" /> Tampilkan</button>
      </form>}
      <section className="panel admin-data-panel" aria-busy={!current}>
        <div className="fiori-header-actions">
          {selected && <button className="secondary" type="button" onClick={() => select("")}>
            <FioriIcon name="back" /> Kembali ke daftar
          </button>}
          <h2 ref={heading} tabIndex={-1}>{selected ? "Lihat dampak" : entityLabels[kind]}</h2>
        </div>
        {!current && <p role="status">Memuat…</p>}
        {current?.error && <MessageStrip tone="negative" actions={<button type="button" className="secondary" onClick={() => {
          setResult(null);
          setRetry(value => value + 1);
        }}>Coba lagi</button>}>{current.error}</MessageStrip>}
        {current?.data && (selected
          ? <Impact kind={kind} report={current.data} />
          : <>
            {current.data.rows.length === 0 ? <p>Tidak ada data untuk filter ini.</p> :
              <div className="scroll admin-data-table" tabIndex={0} aria-label={entityLabels[kind]}>
                <table>
                  <thead><tr>
                    <th>{kind === "imports" ? "File ekspor" : "Pengemudi"}</th>
                    <th>{kind === "imports" ? "Tanggal pilihan SAP" : "Tanggal trip (WITA)"}</th>
                    {kind === "trips" && <><th>Kendaraan</th><th>Status</th></>}
                    <th>Tindakan</th>
                  </tr></thead>
                  <tbody>{current.data.rows.map(row => <tr key={row.id}>
                    <td>{row.label}</td><td className="nowrap-cell">{displayDate(row.day)}</td>
                    {kind === "trips" && <><td className="nowrap-cell">{row.plate}</td>
                      <td><ObjectStatus tone={row.status === "VERIFIED" ? "positive" : "neutral"}>
                        {tripStatuses[row.status]}
                      </ObjectStatus></td></>}
                    <td><button className="secondary nowrap-cell" type="button"
                      onClick={() => select(row.id)} aria-label={"Lihat dampak " + row.label}>
                      Lihat dampak
                    </button></td>
                  </tr>)}</tbody>
                </table>
              </div>}
            {(page > 0 || current.data.more) && <div className="fiori-header-actions">
              <button className="secondary" type="button" disabled={page === 0} onClick={() => setPage(page - 1)}>Sebelumnya</button>
              <span>Halaman {page + 1}</span>
              <button className="secondary" type="button" disabled={!current.data.more} onClick={() => setPage(page + 1)}>Berikutnya</button>
            </div>}
          </>)}
      </section>
    </div>
  </section>;
}
