import React, { useEffect, useState } from "react";
import { MessageStrip, ObjectStatus } from "./FioriUI.jsx";
import { filterMasterRows, masterActions, masterDomains, masterKinds } from "../shared/master-data.js";

const initialFilters = { kind: "vehicles", domain: "", state: "active", search: "" };
const time = new Intl.DateTimeFormat("id-ID", { timeZone: "Asia/Makassar", dateStyle: "medium", timeStyle: "short" });
const pageSize = 25;

async function requestMaster(token, query, body, signal) {
  const params = new URLSearchParams({ kind: "master", ...query });
  const response = await fetch("/api/admin-data?" + params, {
    method: body ? "POST" : "GET", signal, cache: "no-store",
    headers: { Authorization: "Bearer " + token, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  if (query?.export && response.ok) return response.blob();
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error ?? "Permintaan master belum terkonfirmasi.");
  return result;
}

function saveDownload(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const link = Object.assign(document.createElement("a"), { href: url, download: fileName });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function excelUpload(file) {
  if (!file || !file.name.toLowerCase().endsWith(".xlsx") || file.size > 2 * 1024 * 1024)
    return Promise.reject(new Error("Pilih file .xlsx maksimal 2 MiB."));
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(",", 2)[1]);
    reader.onerror = () => reject(new Error("File tidak dapat dibaca."));
    reader.readAsDataURL(file);
  });
}

function downloadErrors(result) {
  const quote = (value) => {
    const text = String(value ?? "");
    return '"' + (/^[=+@\-\t\r]/.test(text) ? "'" : "") + text.replaceAll('"', '""') + '"';
  };
  const cells = [["Sheet", "Baris", "Kode", "Masalah"], ...result.rows.filter(row => row.status === "error")
    .map(row => [masterKinds[row.kind] ?? "", row.row, row.code, row.message])];
  const body = cells.map(row => row.map(quote).join(",")).join("\r\n");
  saveDownload(new Blob(["\uFEFF", body], { type: "text/csv;charset=utf-8" }), "Kesalahan-Impor-Master.csv");
}

function WorkbookPanel({ token, onApplied }) {
  const [file, setFile] = useState(null);
  const [mode, setMode] = useState("upsert");
  const [prepared, setPrepared] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [onlyErrors, setOnlyErrors] = useState(false);

  async function run(apply) {
    setBusy(true);
    setError("");
    try {
      const body = apply ? prepared : { workbook: await excelUpload(file), requestId: crypto.randomUUID(), mode };
      const payload = await requestMaster(token, null, { ...body, action: apply ? "masterApply" : "masterPreview" });
      setPrepared(body);
      setResult(payload);
      if (payload.applied) onApplied();
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }
  function reset() {
    setPrepared(null);
    setResult(null);
    setError("");
    setOnlyErrors(false);
  }

  return <section className="panel admin-data-panel" aria-labelledby="master-excel-title">
    <h2 id="master-excel-title">Impor Excel</h2>
    <div className="admin-data-filters">
      <label>File XLSX<input type="file" accept=".xlsx" disabled={busy}
        onChange={event => { setFile(event.target.files[0]); reset(); }} /></label>
      <label>Mode<select value={mode} disabled={busy}
        onChange={event => { setMode(event.target.value); reset(); }}>
        <option value="upsert">Tambah dan perbarui</option><option value="add">Tambah saja</option>
      </select></label>
      <button type="button" className="primary" disabled={busy || !file} onClick={() => run(false)}>Periksa file</button>
    </div>
    {error && <MessageStrip tone="negative">{error}</MessageStrip>}
    {result && <>
      <div className="fiori-header-actions" role="status">
        {Object.entries(result.counts).map(([action, count]) => <ObjectStatus key={action}
          tone={action === "error" && count ? "negative" : undefined}>{masterActions[action]} {count}</ObjectStatus>)}
        {result.applied && <ObjectStatus tone="positive">Tersimpan</ObjectStatus>}
      </div>
      <div className="fiori-header-actions">
        {result.errors > 0 && <>
          <button className="secondary" type="button" onClick={() => downloadErrors(result)}>Unduh kesalahan</button>
          <label><input type="checkbox" checked={onlyErrors} onChange={event => setOnlyErrors(event.target.checked)} /> Tampilkan kesalahan saja</label>
        </>}
        {!result.applied && <button type="button" className="primary" disabled={busy || result.errors > 0}
          onClick={() => run(true)}>Terapkan impor</button>}
      </div>
      <div className="scroll admin-data-table" tabIndex={0} aria-label="Hasil pemeriksaan Excel">
        <table><thead><tr><th>Sheet</th><th>Baris</th><th>Kode</th><th>Hasil</th><th>Sebelum</th><th>Sesudah</th></tr></thead>
          <tbody>{result.rows.filter(row => !onlyErrors || row.status === "error").map(row => <tr
            key={[row.kind, row.row, row.position, row.message].join("/")}>
            <td>{masterKinds[row.kind] ?? "Dependensi"}</td><td>{row.row ?? "—"}</td><td>{row.code}</td>
            <td>{row.message ?? masterActions[row.status]}</td><td>{describeRecord(row.before)}</td><td>{describeRecord(row.after)}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </>}
  </section>;
}

function describeRecord(record) {
  if (!record) return "—";
  return [record.name, record.detail, record.parent_code && "Induk " + record.parent_code,
    record.active ? "Aktif" : "Diarsipkan"].filter(Boolean).join(" · ");
}

function MasterEditor({ editor, rows, busy, onSubmit, onClose }) {
  const { action, kind, record } = editor;
  const [domain, setDomain] = useState(record?.domain ?? editor.domain);
  const parentKind = kind === "units" ? "departments" : kind === "departments" ? null : "units";
  const parents = rows.filter(row => row.kind === parentKind && row.domain === domain
    && (row.active || row.id === record?.parent_id));
  const editing = action === "add" || action === "edit";
  const children = record ? rows.filter(row => row.parent_id === record.id && row.active).length : 0;

  function submit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    onSubmit({ action, kind, domain, id: record?.id, revision: record?.revision,
      code: form.get("code") ?? record?.code, name: form.get("name"), detail: form.get("detail"),
      parentCode: form.get("parentCode") });
  }
  return <form className="panel admin-data-panel" onSubmit={submit}>
    <h3>{masterActions[action]} {masterKinds[kind]}</h3>
    {editing ? <div className="admin-data-filters">
      <label>Cakupan<select value={domain} disabled={Boolean(record)} onChange={event => setDomain(event.target.value)}>
        {masterDomains(kind).map(item => <option key={item}>{item}</option>)}
      </select></label>
      <label>Kode<input name="code" readOnly={Boolean(record)} maxLength={60} required defaultValue={record?.code} /></label>
      <label>{kind === "vehicles" ? "Pelat" : "Nama"}<input name="name" maxLength={160} required defaultValue={record?.name} /></label>
      {kind === "vehicles" && <label>Jenis kendaraan<input name="detail" maxLength={160} defaultValue={record?.detail} /></label>}
      {parentKind && <label>{masterKinds[parentKind]}<select key={domain} name="parentCode"
        required={kind === "units" || kind === "costCenters"} defaultValue={record?.parent_code ?? ""}>
        <option value="">Pilih {masterKinds[parentKind]}</option>
        {parents.map(parent => <option key={parent.id} value={parent.code}>{parent.name} · {parent.code}</option>)}
      </select></label>}
    </div> : <p>{record.name} · {record.code}{children ? " · " + children + " data turunan aktif" : ""}</p>}
    <div className="fiori-header-actions">
      <button type="submit" className="primary" disabled={busy}>{editing ? "Simpan" : masterActions[action]}</button>
      <button type="button" className="secondary" onClick={onClose} disabled={busy}>Batal</button>
    </div>
  </form>;
}

export default function AdminMasterData({ token, onChange }) {
  const [data, setData] = useState(null);
  const [filters, setFilters] = useState(initialFilters);
  const [page, setPage] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [editor, setEditor] = useState(null);
  const [panel, setPanel] = useState("list");
  const [history, setHistory] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    requestMaster(token, null, null, controller.signal).then(setData,
      failure => { if (!controller.signal.aborted) setError(failure.message); });
    return () => controller.abort();
  }, [token, refresh]);

  function changeFilter(field, value) {
    setPage(0);
    setFilters(current => ({ ...current, [field]: value, ...(field === "kind" ? { domain: "" } : {}) }));
  }
  function changed() {
    setRefresh(value => value + 1);
    onChange?.();
  }
  function start(action, record) {
    setError("");
    setEditor({ action, record, kind: filters.kind, requestId: crypto.randomUUID(),
      domain: filters.domain || masterDomains(filters.kind)[0] });
  }
  async function perform(task) {
    setBusy(true);
    setError("");
    setNotice("");
    try { await task(); } catch (failure) { setError(failure.message); } finally { setBusy(false); }
  }
  function exportExcel(type) {
    return perform(async () => {
      const { kind, ...options } = filters;
      const blob = await requestMaster(token, { ...options, entity: kind, export: type });
      saveDownload(blob, type === "template" ? "Templat-Master-Data.xlsx" : "Master-Data-SAP-Auto.xlsx");
    });
  }

  const rows = data ? filterMasterRows(data.rows, filters) : [];
  const lastPage = Math.max(0, Math.ceil(rows.length / pageSize) - 1);
  const currentPage = Math.min(page, lastPage);

  return <>
    {error && <MessageStrip tone="negative">{error}</MessageStrip>}
    {notice && <MessageStrip tone="positive">{notice}</MessageStrip>}
    {!data && <section className="panel admin-data-panel">
      {error ? <button type="button" className="secondary" onClick={() => {
        setError(""); setRefresh(value => value + 1);
      }}>Coba lagi</button> : <p role="status">Memuat master data…</p>}
    </section>}
    {data && !data.initialized && <section className="panel admin-data-panel">
      <h2>Siapkan master dari sumber pilot</h2>
      <p>Gunakan kendaraan, driver, dan organisasi BBM dari snapshot aktif. Pemetaan cost center memakai sumber IW29.</p>
      <button className="primary" type="button" disabled={busy} onClick={() => perform(async () => {
        await requestMaster(token, null, { action: "masterInitialize" });
        changed();
      })}>Siapkan master</button>
    </section>}
    {data?.initialized && <>
      {!data.operational && <MessageStrip title="Master pilot">
        Perubahan disimpan di master pilot. Operasi IW29, BBM, dan Odometer masih memakai katalog yang berlaku.
      </MessageStrip>}
      <nav className="report-tabs" aria-label="Tampilan Master Data">
        {[["list", "Daftar master"], ["excel", "Impor Excel"], ["history", "Riwayat perubahan"]].map(([value, label]) =>
          <button type="button" key={value} disabled={busy || Boolean(editor)} aria-pressed={panel === value}
            onClick={() => { setPanel(value); setHistory(null); setError(""); }}>{label}</button>)}
      </nav>
      {panel === "list" && <section className="panel admin-data-panel">
        <h2>Daftar master</h2>
        <div className="admin-data-filters">
          <label>Jenis<select value={filters.kind} disabled={Boolean(editor)} onChange={e => changeFilter("kind", e.target.value)}>
            {Object.entries(masterKinds).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
          </select></label>
          <label>Cakupan<select value={filters.domain} onChange={e => changeFilter("domain", e.target.value)}>
            <option value="">Semua</option>{masterDomains(filters.kind).map(item => <option key={item}>{item}</option>)}
          </select></label>
          <label>Status<select value={filters.state} onChange={e => changeFilter("state", e.target.value)}>
            <option value="">Semua</option><option value="active">Aktif</option><option value="archived">Diarsipkan</option>
          </select></label>
          <label>Cari<input type="search" value={filters.search} onChange={e => changeFilter("search", e.target.value)} /></label>
        </div>
        <div className="fiori-header-actions">
          <button className="primary" type="button" disabled={busy || Boolean(editor)} onClick={() => start("add")}>Tambah</button>
          <button className="secondary" type="button" disabled={busy} onClick={() => exportExcel("filtered")}>Ekspor hasil filter</button>
          <button className="secondary" type="button" disabled={busy} onClick={() => exportExcel("all")}>Ekspor semua</button>
          <button className="secondary" type="button" disabled={busy} onClick={() => exportExcel("template")}>Unduh templat</button>
        </div>
        {editor && <MasterEditor key={editor.requestId} editor={editor} rows={data.rows} busy={busy}
          onClose={() => setEditor(null)} onSubmit={input => perform(async () => {
            const result = await requestMaster(token, null, { action: "masterChange", input, requestId: editor.requestId });
            if (!result.applied) throw new Error(result.rows.find(row => row.status === "error")?.message ?? "Perubahan ditolak.");
            setEditor(null);
            setNotice(result.counts.same ? "Data sudah sesuai." : "Perubahan master tersimpan.");
            changed();
          })} />}
        <div className="scroll admin-data-table" tabIndex={0} aria-label="Daftar entri master">
          <table><thead><tr><th>Kode</th><th>Nama / Pelat</th><th>Cakupan</th><th>Induk</th><th>Status</th><th>Tindakan</th></tr></thead>
            <tbody>{rows.slice(currentPage * pageSize, (currentPage + 1) * pageSize).map(row => <tr key={row.id}>
              <td>{row.code}</td><td>{row.name}{row.detail && <><br /><small>{row.detail}</small></>}</td>
              <td>{row.domain}</td><td>{row.parent_name ?? "—"}</td><td>{row.active ? "Aktif" : "Diarsipkan"}</td>
              <td><div className="fiori-header-actions">
                <button className="secondary" type="button" disabled={busy || Boolean(editor)} onClick={() => start("edit", row)}>Edit</button>
                <button className="secondary" type="button" disabled={busy || Boolean(editor)}
                  onClick={() => start(row.active ? "archive" : "restore", row)}>{row.active ? "Arsipkan" : "Pulihkan"}</button>
                {!row.active && !row.inherited && <button className="secondary" type="button" disabled={busy || Boolean(editor)}
                  onClick={() => start("delete", row)}>Hapus</button>}
                <button className="secondary" type="button" disabled={busy || Boolean(editor)} onClick={() => perform(async () => {
                  setHistory({ label: row.name, rows: await requestMaster(token, { recordId: row.id }) });
                  setPanel("history");
                })}>Riwayat</button>
              </div></td>
            </tr>)}</tbody>
          </table>
        </div>
        <div className="fiori-header-actions">
          <span>{rows.length} entri</span>
          <button className="secondary" type="button" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>Sebelumnya</button>
          <button className="secondary" type="button" disabled={currentPage >= lastPage} onClick={() => setPage(currentPage + 1)}>Berikutnya</button>
        </div>
      </section>}
      {panel === "excel" && <WorkbookPanel token={token} onApplied={changed} />}
      {panel === "history" && <section className="panel admin-data-panel">
        <h2>{history ? "Riwayat " + history.label : "Riwayat batch terbaru"}</h2>
        {history && <button className="secondary" type="button" onClick={() => setHistory(null)}>Lihat semua batch</button>}
        <div className="scroll admin-data-table" tabIndex={0} aria-label="Riwayat perubahan master">
          <table><thead><tr><th>Waktu WITA</th><th>ID admin</th><th>{history ? "Sebelum" : "Perubahan"}</th>
            {history && <th>Sesudah</th>}</tr></thead>
            <tbody>{(history?.rows ?? data.history).map(row => <tr key={row.id ?? row.batch_id}>
              <td>{time.format(new Date(row.applied_at))}</td><td>{row.actor}</td>
              <td>{history ? describeRecord(row.previous) : Object.entries(row.counts ?? {})
                .map(([action, count]) => masterActions[action] + " " + count).join(" · ")}</td>
              {history && <td>{describeRecord(row.changed)}</td>}
            </tr>)}</tbody>
          </table>
        </div>
      </section>}
    </>}
  </>;
}
