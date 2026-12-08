import React, { useEffect, useRef, useState } from "react";
import { counts, requestIw29 } from "./iw29-client.js";
import BbmOperation from "./BbmOperation.jsx";
import CandidatePipeline, { PipelineStages } from "./CandidatePipeline.jsx";
import { FioriIcon, MessageStrip, ObjectStatus } from "./FioriUI.jsx";

const wita = new Intl.DateTimeFormat("id-ID", {
  timeZone: "Asia/Makassar", dateStyle: "medium", timeStyle: "short"
});
const decimal = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 6 });
const sapDate = (date) => date ? date.split("-").reverse().join("/") : "—";
const liters = (value) => value == null ? "—" : decimal.format(value) + " L";

const labels = {
  ALL: "Semua notifikasi", BBM: "Semua kandidat BBM", SIAP: "Siap", SELESAI: "Selesai", TINJAU: "Tinjau", OTHER: "Tanpa indikasi BBM"
};

function useRows(session, query, revision, retain = false) {
  const [response, setResponse] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const key = revision + ":" + attempt + ":" + query;
  useEffect(() => {
    let current = true;
    requestIw29(session, "?" + query).then((data) => {
      if (current) setResponse({ key, query, session, data });
    }).catch((cause) => {
      if (current) setResponse({ key, query, session, error: cause.message, status: cause.status });
    });
    return () => { current = false; };
  }, [session, query, key]);

  const current = response?.key === key && response.session === session ? response : null;
  const previous = retain && response?.query === query && response.session === session ? response.data : undefined;
  return { data: current ? current.data : previous, error: current?.error, status: current?.status, loading: !current,
    retry: () => setAttempt((old) => old + 1) };
}

function CandidateStatus({ row }) {
  const status = row.sap_completed ? "SELESAI" : row.sap_review ? "TINJAU" : row.indication ? row.status : "OTHER";
  const tone = ["SIAP", "SELESAI"].includes(status) ? "positive" : status === "TINJAU" ? "critical" : "neutral";
  return <><ObjectStatus tone={tone}>{labels[status] ?? status}</ObjectStatus>
    {row.sap_completed && row.sap_review && <small>Tinjau data SAP</small>}</>;
}

function canProcess(row) {
  return row.valid_notif && (!row.sap_completed || row.request_type !== "BBM_ONLY" || Boolean(row.sap_review));
}

function LoadState({ result, loading }) {
  if (result.error) return <div className="load-state">
    <MessageStrip tone="negative" role="alert" actions={
      <button type="button" className="secondary" onClick={result.retry}>Coba lagi</button>
    }>{result.error}</MessageStrip>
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
    <span className="paging-label" aria-live="polite">Halaman {page + 1}</span>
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
        {Object.keys(counts).map((key) => <td className="numeric" key={key}>{row.counts[key] ?? "—"}</td>)}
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
          <td className="mono-cell">
            <button type="button" className="text-button notification-link" aria-expanded={active}
              aria-controls={active ? "notification-detail" : undefined}
              onClick={(event) => openDetail(row, event.currentTarget)}>{row.notif || "Lihat detail"}</button>
            <small className="mono-sub">{row.data.order || "—"}</small>
          </td>
          <td className="detail-column date-cell">{sapDate(row.data.day)}</td>
          <td className="detail-column">{row.data.fuel || "—"}</td>
          <td className="detail-column numeric">{liters(row.data.liters)}</td>
          <td><CandidateStatus row={row} />{row.data.systemStatus && <small>{row.data.systemStatus}</small>}</td>
          <td className="detail-column description-cell"><span>{row.data.description || "—"}</span></td>
          <td className="detail-column date-cell">{wita.format(new Date(row.exported_at))}</td>
          {onRealize && <td className="action-cell">{canProcess(row) &&
            <button className="secondary compact-action realize-action" type="button"
              aria-label={"Proses notifikasi " + row.notif}
              onClick={(event) => onRealize(row, event.currentTarget)}>Proses notifikasi</button>}</td>}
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
          <div><dt>Order</dt><dd className="mono-inline">{row.data.order || "—"}</dd></div>
          <div><dt>Tanggal SAP</dt><dd>{sapDate(row.data.day)}</dd></div>
          <div><dt>Jenis BBM</dt><dd>{row.data.fuel || "—"}</dd></div>
          <div><dt>Liter</dt><dd>{liters(row.data.liters)}</dd></div>
          <div><dt>Status SAP</dt><dd>{row.data.systemStatus || "—"}</dd></div>
          {row.data.sortField && <div><dt>Sort field</dt><dd>{row.data.sortField}</dd></div>}
        </dl>
        {row.data.description && <p>{row.data.description}</p>}
        {row.reason && <p className="revision-reason">{row.reason}</p>}
      </li>)}
    </ol> : <p className="empty">Belum ada revisi untuk notifikasi ini.</p>)}
    {result.data && <Pagination page={page} setPage={setPage} more={result.data.more} label="Halaman riwayat revisi" />}
  </section>;
}

function NotificationDetail({ row, session, revision, onClose, onRealize, onComplete }) {
  const heading = useRef(null);
  useEffect(() => { heading.current?.focus(); }, []);
  const { data } = row;
  return <section className="panel notification-detail" id="notification-detail" aria-labelledby="notification-title"
    onKeyDown={(event) => { if (event.key === "Escape") onClose(); }}>
    <div className="detail-header">
      <div className="detail-topbar">
        <button type="button" className="ghost-btn back-button" onClick={onClose}>
          <FioriIcon name="back" size={16} />
          <span>Kembali ke kandidat</span>
        </button>
        <button type="button" className="ghost-icon-btn" aria-label="Tutup panel detail" onClick={onClose}>
          <FioriIcon name="close" size={16} />
        </button>
      </div>
      <div className="detail-title-row">
        <h2 ref={heading} tabIndex={-1} id="notification-title">{row.notif ? "Notifikasi " + row.notif : "Detail kandidat"}</h2>
        <CandidateStatus row={row} />
      </div>
      {(onRealize || onComplete) && canProcess(row) && <div className="detail-actions">
        {onRealize && <button type="button" className="primary detail-action"
          onClick={(event) => onRealize(row, event.currentTarget)}>Proses notifikasi</button>}
        {onComplete && !row.sap_completed && <button type="button" className="secondary detail-action"
          onClick={(event) => onComplete(row, event.currentTarget)}>Lengkapi SAP</button>}
      </div>}
    </div>
    <dl className="notification-fields">
      <div><dt>Nomor order</dt><dd className="mono-inline">{data.order || "—"}</dd></div>
      <div><dt>Status SAP</dt><dd>{data.systemStatus || "—"}</dd></div>
      <div><dt>Tanggal SAP</dt><dd>{sapDate(data.day)}</dd></div>
      <div><dt>Jenis BBM / liter</dt><dd>{data.fuel || "—"} · {liters(data.liters)}</dd></div>
      <div><dt>Waktu ekspor (WITA)</dt><dd>{wita.format(new Date(row.exported_at))}</dd></div>
      {data.sortField && <div><dt>Sort field</dt><dd>{data.sortField}</dd></div>}
      <div className="full-field"><dt>Deskripsi SAP</dt><dd>{data.description || "—"}</dd></div>
    </dl>
    {row.reason && <MessageStrip tone="critical" title="Alasan peninjauan" className="detail-reason-strip">
      <p>{row.reason}</p>
    </MessageStrip>}
    {row.valid_notif && <RevisionHistory session={session} notification={row.notif} revision={revision} />}
  </section>;
}

export default function Iw29({ session, revision, onRole, hidden, allowOdoRedirect = true }) {
  const link = new URLSearchParams(location.search);
  const linkedNotif = link.get("notif") ?? "";
  const initialNotif = /^\d{6,20}$/.test(linkedNotif) ? linkedNotif : "";
  const [view, setView] = useState("candidates");
  const [layout, setLayout] = useState(initialNotif ? "list" : "pipeline");
  const [stage, setStage] = useState("ALL");
  const [access, setAccess] = useState(null);
  const [status, setStatus] = useState(initialNotif ? "ALL" : "BBM");
  const [search, setSearch] = useState(initialNotif);
  const [notif, setNotif] = useState(initialNotif);
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState(null);
  const [operation, setOperation] = useState(null);
  const [linkError, setLinkError] = useState("");
  const [redirectingOdo, setRedirectingOdo] = useState(false);
  const trigger = useRef(null);
  const restoreFocus = useRef(false);
  const report = useRef(null);
  const changed = useRef(false);
  const refreshedOpener = useRef(null);

  const pipeline = view === "candidates" && access?.workflowAdmin && layout === "pipeline";
  const query = new URLSearchParams({ view: pipeline ? "pipeline" : view, status, page, notif,
    ...(pipeline && { stage }) }).toString();
  const result = useRows(session, query, revision, Boolean(pipeline));
  const returnedRole = result.data?.role ?? access?.role;
  const returnedAdmin = result.data?.workflowAdmin ?? access?.workflowAdmin;
  useEffect(() => {
    if (!allowOdoRedirect || result.status !== 403 || returnedRole) return;
    let active = true;
    setRedirectingOdo(true);
    fetch("/api/odometer", {
      method: "POST",
      cache: "no-store",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + session.access_token },
      body: JSON.stringify({ action: "state", input: {} })
    }).then((res) => {
      if (!active) return;
      if (res.ok) {
        location.replace("/odometer/");
      } else {
        setRedirectingOdo(false);
      }
    }).catch(() => {
      if (active) setRedirectingOdo(false);
    });
    return () => { active = false; };
  }, [allowOdoRedirect, result.status, returnedRole, session.access_token]);
  useEffect(() => {
    if (result.data?.role) {
      const { role, workflowAdmin } = result.data;
      setAccess({ role, workflowAdmin });
      onRole(role, workflowAdmin);
    }
  }, [result.data, onRole]);
  useEffect(() => {
    if (result.loading || !refreshedOpener.current) return;
    if (!refreshedOpener.current.isConnected && document.activeElement === document.body) {
      report.current?.focus({ preventScroll: true });
    }
    refreshedOpener.current = null;
  }, [result.loading]);
  useEffect(() => {
    if (!initialNotif || link.get("aksi") !== "proses") return;
    let active = true;
    requestIw29(session, "?view=candidate&notif=" + encodeURIComponent(initialNotif)).then((payload) => {
      if (!active) return;
      if (payload.workflowAdmin) setOperation({ kind: "candidate", row: payload.row });
      else setSelected(payload.row);
    }).catch(error => { if (active) setLinkError(error.message); });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (!selected && restoreFocus.current) {
      restoreFocus.current = false;
      const target = trigger.current?.isConnected ? trigger.current : report.current;
      target?.focus();
    }
  }, [selected]);

  function changePage(next) {
    setSelected(null);
    setPage(next);
  }
  const openRequest = returnedAdmin ? (row, opener) => setOperation({ kind: "candidate", row, opener }) : undefined;
  const openCompletion = returnedRole === "reviewer" && !returnedAdmin ?
    (row, opener) => setOperation({ kind: "complete", row, opener }) : undefined;
  const openDetail = (row, opener) => { trigger.current = opener; setSelected(row); };

  return <section className={"iw29-workspace" + (selected ? " has-detail" : "")} hidden={hidden}>
    <div className="fiori-page-header iw29-heading">
      <div className="page-width">
        <div className="fiori-header-top">
          <div>
            <h1>IW29</h1>
            <p className="page-subtitle">Monitoring notifikasi SAP, penugasan pool, dan penyaluran BBM.</p>
          </div>
          {view === "candidates" && returnedRole && <div className="fiori-header-actions">
            {returnedAdmin && <div className="segmented-control" role="group" aria-label="Tampilan kandidat">
              {[["pipeline", "Pipeline"], ["list", "Daftar SAP"]].map(([key, label]) =>
                <button type="button" key={key} aria-pressed={layout === key} onClick={() => {
                  if (layout !== key) { setLayout(key); changePage(0); }
                }}>{label}</button>)}
            </div>}
            <button type="button" className="primary"
              onClick={(event) => setOperation({ kind: "manual", opener: event.currentTarget })}>
              <FioriIcon name="plus" size={16} />
              <span>Input penyaluran manual</span>
            </button>
          </div>}
        </div>
        <nav className="report-tabs page-header-tabs" aria-label="Tampilan IW29">
          {[["candidates", "Kandidat SAP"], ["imports", "Riwayat impor"]].map(([key, label]) =>
            <button key={key} type="button" aria-pressed={view === key} onClick={() => {
              if (view !== key) { setView(key); changePage(0); }
            }}>{label}</button>)}
        </nav>
      </div>
    </div>

    <div className="page-width workspace-body">
      {pipeline && <PipelineStages stage={stage} counts={result.data?.counts} loading={result.loading}
        compact={Boolean(selected)}
        onChange={value => {
          if (value !== stage) { setStage(value); changePage(0); }
        }} onRefresh={result.retry} />}

      <div className="iw29-content">
        <section ref={report} tabIndex={-1} className="panel iw29-report" aria-label="Laporan IW29">
          {view === "candidates" && <form className="filters iw29-filters" onSubmit={(event) => {
            event.preventDefault();
            if (pipeline && status === "BBM" && search) setStatus("ALL");
            setNotif(search);
            changePage(0);
          }}>
            <label className="filter-scope">{pipeline ? "Cakupan SAP" : "Status"}
              <select value={status} onChange={(event) => { setStatus(event.target.value); changePage(0); }}>
                {Object.entries(labels).map(([value, label]) => <option key={value} value={value}>
                  {pipeline && value === "BBM" ? "Kandidat BBM dan tercatat" : label}
                </option>)}
              </select>
            </label>
            <label className="filter-search">Nomor notifikasi
              <input value={search} onChange={(event) => setSearch(event.target.value)}
                inputMode="numeric" pattern="[0-9]*" maxLength={20} placeholder="Awalan nomor" />
            </label>
            <div className="filter-actions">
              <button className="secondary" type="submit">
                <FioriIcon name="search" size={15} />
                <span>Cari</span>
              </button>
              {(status !== "BBM" || search || notif) && <button type="button" className="reset-button" onClick={() => {
                setStatus("BBM"); setSearch(""); setNotif(""); changePage(0);
              }}>Reset filter</button>}
            </div>
          </form>}
          {redirectingOdo ? <div className="load-state">
            <p role="status">Mengalihkan ke PWA Odometer…</p>
            <div className="loading-lines" aria-hidden="true"><span /><span /></div>
          </div> : <LoadState result={result} loading="Memuat data IW29…" />}
          {linkError && <div className="load-state"><MessageStrip tone="negative" role="alert">{linkError}</MessageStrip></div>}
          {result.data && (result.data.rows.length === 0 ? <p className="empty">
            {view === "imports" ? "Belum ada file IW29 yang diimpor." : pipeline ? "Tidak ada notifikasi pada tahap dan cakupan ini." :
              status !== "BBM" || notif ? "Tidak ada kandidat yang cocok. Ubah status atau awalan nomor notifikasi." :
              "Belum ada kandidat BBM dari hasil impor IW29."}
          </p> : view === "imports" ? <ImportsTable rows={result.data.rows} /> : pipeline ?
            <CandidatePipeline rows={result.data.rows} selected={selected} onRealize={openRequest} openDetail={openDetail} /> :
            <CandidatesTable rows={result.data.rows} selected={selected} onRealize={openRequest}
              openDetail={openDetail} />)}
          {result.data && <Pagination page={page} setPage={changePage} more={result.data.more} label="Halaman laporan IW29" />}
        </section>
        {selected && <NotificationDetail key={selected.snapshot_key} row={selected} session={session} revision={revision}
          onRealize={selected.fuel_status === "SHEETS" && selected.request_type !== "POOL" && !selected.sap_review ? undefined : openRequest} onComplete={openCompletion}
          onClose={() => { restoreFocus.current = true; setSelected(null); }} />}
      </div>
    </div>
    {operation && <BbmOperation session={session} operation={operation} opener={operation.opener}
      onChanged={() => { changed.current = true; }}
      onClose={() => {
        setOperation(null);
        if (changed.current && pipeline) {
          refreshedOpener.current = operation.opener;
          result.retry();
        }
        changed.current = false;
        if (!operation.opener?.isConnected) requestAnimationFrame(() => report.current?.focus({ preventScroll: true }));
      }} />}
  </section>;
}
