import React, { useCallback, useEffect, useRef, useState } from "react";
import { FioriIcon, MessageBox, MessageStrip, ObjectStatus } from "./FioriUI.jsx";
import AdminFuelRates from "./AdminFuelRates.jsx";
import AdminReimport from "./AdminReimport.jsx";
import AdminMasterData from "./AdminMasterData.jsx";
import AdminPhotoRetention from "./AdminPhotoRetention.jsx";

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
const time = new Intl.DateTimeFormat("id-ID", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Makassar" });
const displayDate = (value) => value ? day.format(new Date(value + "T00:00:00+08:00")) : "—";

export async function requestAdminData(token, params, signal, data) {
  const url = "/api/admin-data" + (params ? "?" + new URLSearchParams(params) : "");
  const response = await fetch(url, {
    headers: { Authorization: "Bearer " + token, ...(data && { "Content-Type": "application/json" }) },
    cache: "no-store", signal, ...(data && { method: "POST", body: JSON.stringify(data) })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(payload.error ?? "Permintaan Administrasi belum dapat dikonfirmasi."),
    { status: response.status });
  return payload;
}

function Impact({ kind, report, onArchive }) {
  const { target, counts, realizations } = report;
  const linkedBbm = counts.requests || counts.realizations || counts.sheetRows;
  const activeTrip = kind === "trips" && (["WAITING", "ACTIVE"].includes(target.status) || counts.pendingPhotos > 0);
  const metrics = kind === "imports" ? { ...importMetrics, ...linkedMetrics } : linkedMetrics;
  return <>
    <div className="admin-impact-target">
      <strong>{target.label}{target.plate && " · " + target.plate}</strong>
      <span>{displayDate(target.day)}{target.status && " · " + tripStatuses[target.status]}</span>
      <code>{target.id}</code>
    </div>
    {linkedBbm || activeTrip ? <MessageStrip tone="critical" title="Arsip diblokir">
      <p>{linkedBbm
        ? "Data terkait permintaan BBM, realisasi Supabase, atau riwayat penyaluran di Sheets."
        : "Tuntaskan trip dan unggahan foto sebelum mengarsipkan."}</p>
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
    {!linkedBbm && !activeTrip && <div className="fiori-header-actions">
      <button className="secondary" type="button" onClick={() => onArchive(target)}>Arsipkan data demo</button>
    </div>}
  </>;
}

function ArchiveList({ rows, kind, onRestore }) {
  return <div className="scroll admin-data-table" tabIndex={0} aria-label="Riwayat arsip">
    <table>
      <thead><tr><th>Data</th><th>Diarsipkan (WITA)</th><th>Alasan</th><th>Status</th><th>Tindakan</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.archiveId}>
        <td><strong>{row.label}{row.plate && " · " + row.plate}</strong><br />
          <small>{displayDate(row.day)} · {kind === "imports"
            ? number.format(row.counts.versions) + " versi IW29" : number.format(row.counts.photos) + " file foto"}</small>
        </td>
        <td className="nowrap-cell">{time.format(new Date(row.archivedAt))}</td>
        <td>{row.archiveReason}{row.restoreReason && <p>Pemulihan — {row.restoreReason}</p>}</td>
        <td>{row.restoredAt ? <><ObjectStatus tone="positive">Dipulihkan</ObjectStatus>
          <div><small>{time.format(new Date(row.restoredAt))} WITA</small></div></>
          : <ObjectStatus>Diarsipkan</ObjectStatus>}</td>
        <td>{!row.restoredAt && <button type="button" className="secondary"
          aria-label={"Pulihkan " + row.label} onClick={() => onRestore(row)}>Pulihkan</button>}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}

export default function AdminData({ session, onChange, onOpenExport }) {
  const [kind, setKind] = useState("imports");
  const [filters, setFilters] = useState({ from: "", to: "" });
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState("");
  const [view, setView] = useState("active");
  const [pending, setPending] = useState(null);
  const [reason, setReason] = useState("");
  const [confirmedDemo, setConfirmedDemo] = useState(false);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState(null);
  const heading = useRef(null);
  const focusHeading = useRef(false);
  const token = session.access_token;
  const requestRates = useCallback((signal, body) =>
    requestAdminData(token, body ? null : { kind: "fuelRates" }, signal, body), [token]);
  const requestPhotos = useCallback((params, signal, body) =>
    requestAdminData(token, { kind: "photos", ...params }, signal, body), [token]);
  const archiveView = view === "archive";
  const query = new URLSearchParams(selected ? { kind, id: selected }
    : { kind, ...filters, page, ...(archiveView && { view: "archive" }) }).toString();
  const current = result?.query === query ? result : null;

  useEffect(() => {
    if (["reimport", "fuelRates", "master", "photos"].includes(view)) return;
    const controller = new AbortController();
    requestAdminData(token, query, controller.signal).then(
      data => { if (!controller.signal.aborted) setResult({ query, data }); },
      error => { if (!controller.signal.aborted) setResult({ query, error: error.message }); }
    );
    return () => controller.abort();
  }, [query, token, retry, view]);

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

  function changeView(next) {
    if (next === view && !selected) return;
    setView(next);
    setPage(0);
    select("");
  }

  function startChange(action, row) {
    setReason("");
    setConfirmedDemo(false);
    setActionError("");
    setPending(action === "archive"
      ? { action, kind, id: row.id, label: row.label, requestId: crypto.randomUUID() }
      : { action, id: row.archiveId, label: row.label });
  }

  async function submitChange() {
    if (!pending || saving) return;
    const { label, ...request } = pending;
    setSaving(true);
    setActionError("");
    try {
      const saved = await requestAdminData(token, null, undefined, { ...request, reason, demo: confirmedDemo });
      setNotice(pending.action === "restore" || saved.restored
        ? label + " sudah dipulihkan." : label + " dipindahkan ke Arsip.");
      setPending(null);
      changeView("archive");
      setResult(null);
      setRetry(value => value + 1);
      onChange();
    } catch (error) {
      setActionError(error.message);
    } finally {
      setSaving(false);
    }
  }

  const archiving = pending?.action === "archive";

  return <section aria-labelledby="admin-data-title">
    <div className="fiori-page-header">
      <div className="page-width fiori-header-top">
        <div><h1 id="admin-data-title">Administrasi</h1>
          <p className="page-subtitle">Pengelolaan data IW29, BBM, dan Odometer</p>
        </div>
      </div>
      <nav className="page-width report-tabs page-header-tabs" aria-label="Tampilan Administrasi">
        <button type="button" aria-pressed={view === "active"} onClick={() => changeView("active")}>Data aktif</button>
        <button type="button" aria-pressed={archiveView} onClick={() => changeView("archive")}>Arsip</button>
        <button type="button" aria-pressed={view === "reimport"} onClick={() => changeView("reimport")}>Impor ulang</button>
        <button type="button" aria-pressed={view === "fuelRates"} onClick={() => changeView("fuelRates")}>Tarif BBM</button>
        <button type="button" aria-pressed={view === "master"} onClick={() => changeView("master")}>Master Data</button>
        <button type="button" aria-pressed={view === "photos"} onClick={() => changeView("photos")}>Foto Odometer</button>
      </nav>
    </div>
    <div className="page-width workspace-body">
      {view === "fuelRates" ? <AdminFuelRates request={requestRates} onChange={onChange} />
        : view === "master" ? <AdminMasterData token={token} onChange={onChange} />
        : view === "photos" ? <AdminPhotoRetention request={requestPhotos} />
        : view === "reimport" ? <AdminReimport onOpenExport={onOpenExport} /> : <>
      {notice && <MessageStrip tone="positive">{notice}</MessageStrip>}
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
          <h2 ref={heading} tabIndex={-1}>{selected ? "Lihat dampak" : archiveView ? "Arsip " + entityLabels[kind] : entityLabels[kind]}</h2>
        </div>
        {!current && <p role="status">Memuat…</p>}
        {current?.error && <MessageStrip tone="negative" actions={<button type="button" className="secondary" onClick={() => {
          setResult(null);
          setRetry(value => value + 1);
        }}>Coba lagi</button>}>{current.error}</MessageStrip>}
        {current?.data && (selected
          ? <Impact kind={kind} report={current.data} onArchive={row => startChange("archive", row)} />
          : <>
            {current.data.rows.length === 0 ? <p>Tidak ada data untuk filter ini.</p> :
              archiveView ? <ArchiveList kind={kind} rows={current.data.rows} onRestore={row => startChange("restore", row)} />
                : <div className="scroll admin-data-table" tabIndex={0} aria-label={entityLabels[kind]}>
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
      </>}
    </div>
    <MessageBox open={Boolean(pending)} busy={saving} tone={archiving ? "critical" : "info"}
      title={archiving ? "Arsipkan data demo" : "Pulihkan data"}
      message={archiving
        ? "Pindahkan " + pending?.label + " dari data aktif ke Arsip. File bukti tersedia untuk pemulihan."
        : "Kembalikan " + pending?.label + " ke data aktif."}
      confirmLabel={archiving ? "Arsipkan" : "Pulihkan"}
      confirmDisabled={!reason.trim() || (archiving && !confirmedDemo)}
      onCancel={() => setPending(null)} onConfirm={submitChange}>
      <div className="admin-data-confirm">
        <label>{archiving ? "Alasan pengarsipan" : "Alasan pemulihan"}
          <textarea value={reason} maxLength={250} onChange={event => setReason(event.target.value)} disabled={saving} />
        </label>
        {archiving && <label className="admin-data-checkbox">
          <input type="checkbox" checked={confirmedDemo} onChange={event => setConfirmedDemo(event.target.checked)} disabled={saving} />
          Saya sudah mencocokkan data ini dengan catatan demo.
        </label>}
        {actionError && <MessageStrip tone="negative">{actionError}</MessageStrip>}
      </div>
    </MessageBox>
  </section>;
}
