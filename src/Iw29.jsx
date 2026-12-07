import React, { useEffect, useRef, useState } from "react";
import { counts, requestIw29 } from "./iw29-client.js";

const wita = new Intl.DateTimeFormat("id-ID", {
  timeZone: "Asia/Makassar", dateStyle: "medium", timeStyle: "short"
});
const decimal = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 6 });
const sapDate = (date) => date ? date.split("-").reverse().join("/") : "—";
const liters = (value) => value == null ? "—" : decimal.format(value) + " L";

const labels = {
  BBM: "Semua kandidat BBM", SIAP: "Siap", TINJAU: "Tinjau", OTHER: "Tanpa indikasi BBM"
};
const statusIcons = {
  SIAP: "m3.5 8 3 3 6-6",
  TINJAU: "M8 4v4m0 3h.01",
  OTHER: "M5 8h6"
};

function useRows(session, query, revision) {
  const [response, setResponse] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const key = revision + ":" + attempt + ":" + query;
  useEffect(() => {
    let current = true;
    requestIw29(session, "?" + query).then((data) => {
      if (current) setResponse({ key, session, data });
    }).catch((cause) => {
      if (current) setResponse({ key, session, error: cause.message });
    });
    return () => { current = false; };
  }, [session, query, key]);

  const current = response?.key === key && response.session === session ? response : null;
  return { data: current?.data, error: current?.error, retry: () => setAttempt((old) => old + 1) };
}

function CandidateStatus({ row }) {
  const status = row.indication ? row.status : "OTHER";
  const tone = status === "SIAP" ? "positive" : status === "TINJAU" ? "warning" : "neutral";
  return <span className={"object-status " + tone}>
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="8" cy="8" r="6.5" />
      <path d={statusIcons[status] ?? statusIcons.OTHER} />
    </svg>
    {labels[status] ?? status}
  </span>;
}

function LoadState({ result, loading }) {
  if (result.error) return <div className="load-state">
    <p className="error" role="alert">{result.error}</p>
    <button type="button" className="secondary" onClick={result.retry}>Coba lagi</button>
  </div>;
  if (result.data) return null;
  return <div className="load-state">
    <p role="status">{loading}</p>
    <div className="loading-lines" aria-hidden="true"><span /><span /><span /></div>
  </div>;
}

function Pagination({ page, setPage, more, label }) {
  if (page === 0 && !more) return null;
  return <nav className="paging" aria-label={label}>
    <button type="button" className="secondary" disabled={page === 0} onClick={() => setPage(page - 1)}>Sebelumnya</button>
    <span aria-live="polite">Halaman {page + 1}</span>
    <button type="button" className="secondary" disabled={!more} onClick={() => setPage(page + 1)}>Berikutnya</button>
  </nav>;
}

function ImportsTable({ rows }) {
  return <div className="scroll table-scroll imports-scroll" tabIndex={0} role="region" aria-label="Tabel riwayat impor">
    <table>
      <caption className="sr-only">Riwayat impor IW29</caption>
      <thead><tr><th scope="col">File / waktu impor WITA</th>{Object.values(counts).map((label) =>
        <th scope="col" className="numeric" key={label}>{label}</th>)}</tr></thead>
      <tbody>{rows.map((row) => <tr key={row.id}>
        <td><strong>{row.file_name}</strong><small>{wita.format(new Date(row.imported_at))}</small></td>
        {Object.keys(counts).map((key) => <td className="numeric" key={key}>{row.counts[key]}</td>)}
      </tr>)}</tbody>
    </table>
  </div>;
}

function CandidatesTable({ rows, selected, openDetail, onRealize }) {
  return <div className="scroll table-scroll candidate-scroll">
    <table className="candidate-table">
      <caption className="sr-only">Kandidat SAP</caption>
      <thead><tr>
        <th scope="col">Notifikasi / order</th>
        <th scope="col" className="detail-column">Tanggal SAP</th>
        <th scope="col" className="detail-column">Jenis BBM</th>
        <th scope="col" className="detail-column numeric">Liter</th>
        <th scope="col">Status kandidat</th>
        <th scope="col" className="detail-column">Deskripsi SAP</th>
        <th scope="col" className="detail-column">Ekspor WITA</th>
        {onRealize && <th scope="col">Aksi</th>}
      </tr></thead>
      <tbody>{rows.map((row) => {
        const active = row.snapshot_key === selected?.snapshot_key;
        return <tr key={row.snapshot_key} className={active ? "selected-row" : undefined}>
          <td><button type="button" className="text-button notification-link" aria-expanded={active}
            aria-controls={active ? "notification-detail" : undefined}
            onClick={(event) => openDetail(row, event.currentTarget)}>{row.notif || "Lihat detail"}</button>
            <small>{row.data.order || "—"}</small></td>
          <td className="detail-column date-cell">{sapDate(row.data.day)}</td>
          <td className="detail-column">{row.data.fuel || "—"}</td>
          <td className="detail-column numeric">{liters(row.data.liters)}</td>
          <td><CandidateStatus row={row} />{row.data.userStatus && <small>{row.data.userStatus}</small>}</td>
          <td className="detail-column description-cell"><span>{row.data.description || "—"}</span></td>
          <td className="detail-column date-cell">{wita.format(new Date(row.exported_at))}</td>
          {onRealize && <td>{row.indication && row.valid_notif &&
            <button className="text-button realize-action" type="button"
              aria-label={"Catat realisasi untuk " + row.notif} onClick={() => onRealize(row)}>Catat realisasi</button>}</td>}
        </tr>;
      })}</tbody>
    </table>
  </div>;
}

function RevisionHistory({ session, notification, revision }) {
  const [page, setPage] = useState(0);
  const query = new URLSearchParams({ view: "history", notif: notification, page }).toString();
  const result = useRows(session, query, revision);
  return <section className="revisions" aria-labelledby="revisions-title">
    <h3 id="revisions-title">Riwayat revisi</h3>
    <LoadState result={result} loading="Memuat riwayat revisi…" />
    {result.data && (result.data.rows.length ? <ol className="revision-list">
      {result.data.rows.map((row) => <li key={row.snapshot_key}>
        <div className="revision-heading">
          <strong>{wita.format(new Date(row.exported_at))} WITA</strong>
          <CandidateStatus row={row} />
        </div>
        <dl className="revision-fields">
          <div><dt>Order</dt><dd>{row.data.order || "—"}</dd></div>
          <div><dt>Tanggal SAP</dt><dd>{sapDate(row.data.day)}</dd></div>
          <div><dt>Jenis BBM</dt><dd>{row.data.fuel || "—"}</dd></div>
          <div><dt>Liter</dt><dd>{liters(row.data.liters)}</dd></div>
          <div><dt>Status SAP</dt><dd>{row.data.userStatus || "—"}</dd></div>
          {row.data.sortField && <div><dt>Sort field</dt><dd>{row.data.sortField}</dd></div>}
        </dl>
        {row.data.description && <p>{row.data.description}</p>}
        {row.reason && <p>{row.reason}</p>}
      </li>)}
    </ol> : <p className="empty">Belum ada revisi untuk notifikasi ini.</p>)}
    {result.data && <Pagination page={page} setPage={setPage} more={result.data.more} label="Halaman riwayat revisi" />}
  </section>;
}

function NotificationDetail({ row, session, revision, onClose, onRealize }) {
  const heading = useRef(null);
  useEffect(() => { heading.current.focus(); }, []);
  const { data } = row;
  return <section className="panel notification-detail" id="notification-detail" aria-labelledby="notification-title"
    onKeyDown={(event) => { if (event.key === "Escape") onClose(); }}>
    <div className="detail-header">
      <button type="button" className="secondary back-button" onClick={onClose}>
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="m9.5 4-4 4 4 4" /></svg>
        Kembali ke kandidat
      </button>
      <h2 ref={heading} tabIndex={-1} id="notification-title">{row.notif ? "Notifikasi " + row.notif : "Detail kandidat"}</h2>
      <CandidateStatus row={row} />
    </div>
    <dl className="notification-fields">
      <div><dt>Nomor order</dt><dd>{data.order || "—"}</dd></div>
      <div><dt>Status SAP</dt><dd>{data.userStatus || "—"}</dd></div>
      <div><dt>Tanggal SAP</dt><dd>{sapDate(data.day)}</dd></div>
      <div><dt>Jenis BBM / liter</dt><dd>{data.fuel || "—"} · {liters(data.liters)}</dd></div>
      <div><dt>Waktu ekspor (WITA)</dt><dd>{wita.format(new Date(row.exported_at))}</dd></div>
      {data.sortField && <div><dt>Sort field</dt><dd>{data.sortField}</dd></div>}
      <div className="full-field"><dt>Deskripsi SAP</dt><dd>{data.description || "—"}</dd></div>
      {row.reason && <div className="full-field"><dt>Alasan peninjauan</dt><dd>{row.reason}</dd></div>}
    </dl>
    {onRealize && row.indication && row.valid_notif &&
      <button type="button" className="primary detail-action" onClick={() => onRealize(row)}>Catat realisasi</button>}
    {row.valid_notif && <RevisionHistory session={session} notification={row.notif} revision={revision} />}
  </section>;
}

export default function Iw29({ session, revision, onRole, onRealize, hidden }) {
  const [view, setView] = useState("candidates");
  const [status, setStatus] = useState("BBM");
  const [search, setSearch] = useState("");
  const [notif, setNotif] = useState("");
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState(null);
  const trigger = useRef(null);
  const restoreFocus = useRef(false);
  const report = useRef(null);

  const query = new URLSearchParams({ view, status, page, notif }).toString();
  const result = useRows(session, query, revision);
  const returnedRole = result.data?.role;
  useEffect(() => { if (returnedRole) onRole(returnedRole); }, [returnedRole, onRole]);
  useEffect(() => {
    if (!selected && restoreFocus.current) {
      restoreFocus.current = false;
      const target = trigger.current?.isConnected ? trigger.current : report.current;
      target.focus();
    }
  }, [selected]);

  function changePage(next) {
    setSelected(null);
    setPage(next);
  }

  return <section className={"iw29-workspace" + (selected ? " has-detail" : "")} hidden={hidden}>
    <div className="page-heading iw29-heading"><h1>IW29</h1></div>
    <div className="iw29-content">
      <section ref={report} tabIndex={-1} className="panel iw29-report" aria-label="Laporan IW29">
        <nav className="report-tabs" aria-label="Tampilan IW29">
          {[["candidates", "Kandidat SAP"], ["imports", "Riwayat impor"]].map(([key, label]) =>
            <button key={key} type="button" aria-pressed={view === key} onClick={() => {
              if (view !== key) { setView(key); changePage(0); }
            }}>{label}</button>)}
        </nav>
        {view === "candidates" && <form className="filters iw29-filters" onSubmit={(event) => {
          event.preventDefault();
          setNotif(search);
          changePage(0);
        }}>
          <label>Status<select value={status} onChange={(event) => { setStatus(event.target.value); changePage(0); }}>
            {Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          <label>Nomor notifikasi<input value={search} onChange={(event) => setSearch(event.target.value)}
            inputMode="numeric" pattern="[0-9]*" maxLength={20} placeholder="Awalan nomor" /></label>
          <button className="secondary" type="submit">Cari</button>
          {(status !== "BBM" || search || notif) && <button type="button" className="reset-button" onClick={() => {
            setStatus("BBM"); setSearch(""); setNotif(""); changePage(0);
          }}>Reset filter</button>}
        </form>}
        <LoadState result={result} loading="Memuat data IW29…" />
        {result.data && (result.data.rows.length === 0 ? <p className="empty">
          {view === "imports" ? "Belum ada file IW29 yang diimpor." :
            status !== "BBM" || notif ? "Tidak ada kandidat yang cocok. Ubah status atau awalan nomor notifikasi." :
            "Belum ada kandidat BBM dari hasil impor IW29."}
        </p> : view === "imports" ? <ImportsTable rows={result.data.rows} /> :
          <CandidatesTable rows={result.data.rows} selected={selected} onRealize={onRealize}
            openDetail={(row, button) => { trigger.current = button; setSelected(row); }} />)}
        {result.data && <Pagination page={page} setPage={changePage} more={result.data.more} label="Halaman laporan IW29" />}
      </section>
      {selected && <NotificationDetail key={selected.snapshot_key} row={selected} session={session} revision={revision}
        onRealize={onRealize} onClose={() => { restoreFocus.current = true; setSelected(null); }} />}
    </div>
  </section>;
}
