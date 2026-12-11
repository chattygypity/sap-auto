import React, { useEffect, useState } from "react";
import { MessageStrip } from "./FioriUI.jsx";
import { downloadRkap as download, requestRkap } from "./rkap-client.js";
import { RkapVehicleMaster, RkapVehiclePlans } from "./RkapVehicles.jsx";
import "./rkap.css";

const monthWita = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", timeZone: "Asia/Makassar" });
const dateWita = new Intl.DateTimeFormat("id-ID", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Makassar" });
const number = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 2 });
const rupiah = new Intl.NumberFormat("id-ID", { style: "currency", currency: "IDR", maximumFractionDigits: 0 });
const states = { draft: "Draf", submitted: "Diajukan", published: "Terbit", archived: "Arsip" };
const actions = { create: "Draf dibuat", save: "Draf diedit", apply: "Impor disimpan", submit: "Diajukan",
  return: "Dikembalikan ke draf", publish: "Diterbitkan", archive: "Diarsipkan", vehicle_allocation: "Alokasi kendaraan disimpan" };
const xlsx = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const key = row => [row.month, row.unit_code, row.fuel].join("|");
const monthNames = ["Jan","Feb","Mar","Apr","Mei","Jun","Jul","Agu","Sep","Okt","Nov","Des"];

function totals(lines, admin) {
  const sums = lines.reduce((result, row) => ({
    liters: result.liters + (row.liters ?? 0),
    cost: result.cost + (row.liters ?? 0) * (row.rate ?? 0),
    incomplete: result.incomplete + Number(row.liters == null || row.rate == null)
  }), { liters: 0, cost: 0, incomplete: 0 });
  return { ...sums, gross: admin == null ? null : sums.cost * (1 + admin) };
}

function Summary({ summary, active }) {
  return <div className="table-scroll"><table className="data-table">
    <thead><tr><th scope="col">Anggaran</th><th scope="col">Liter</th>
      <th scope="col">Sebelum admin</th><th scope="col">Termasuk admin</th></tr></thead>
    <tbody>
      <tr><th scope="row">{summary.incomplete ? "Jumlah sementara" : "Versi ini"}</th>
        <td>{number.format(summary.liters)}</td><td>{rupiah.format(summary.cost)}</td>
        <td>{summary.gross == null ? "Belum diisi" : rupiah.format(summary.gross)}</td></tr>
      {active && <>
        <tr><th scope="row">Pagu aktif</th><td>{number.format(active.liters)}</td><td>{rupiah.format(active.cost)}</td>
          <td>{active.gross == null ? "—" : rupiah.format(active.gross)}</td></tr>
        <tr><th scope="row">Selisih dari pagu aktif</th><td>{number.format(summary.liters - active.liters)}</td>
          <td>{rupiah.format(summary.cost - active.cost)}</td>
          <td>{summary.gross == null || active.gross == null ? "—" : rupiah.format(summary.gross - active.gross)}</td></tr>
      </>}
    </tbody>
  </table></div>;
}

function ImportPreview({ preview, onApply, busy }) {
  function downloadErrors() {
    const csv = [ ["Sel", "Kesalahan"], ...preview.errors.map(({cell,message}) => [cell,message]) ]
      .map(row => row.map(value => '"' + String(value).replace(/"/g, '""') + '"').join(",")).join("\r\n");
    download(new Blob(["\uFEFF", csv], {type:"text/csv;charset=utf-8"}), "kesalahan-rkap.csv");
  }
  return <section className="panel rkap-pane">
    <h2>Pratinjau impor</h2>
    {preview.errors.length ? <>
      <p>{preview.count} baris valid dan {preview.errors.length} kesalahan. Perbaiki di spreadsheet dan unggah kembali.</p>
      <button className="secondary" onClick={downloadErrors}>Unduh daftar kesalahan</button>
      <ul className="rkap-errors">{preview.errors.slice(0, 20).map(({cell,message}, index) =>
        <li key={index}><strong>{cell}</strong> {message}</li>)}</ul>
    </> : <>
      <p>{preview.count} baris lolos validasi.</p>
      <Summary summary={preview.summary} active={preview.active} />
      <details><summary>Rincian per bulan dan jenis BBM</summary>
        <div className="table-scroll"><table className="data-table"><thead><tr>
          <th>Bulan</th><th>Jenis BBM</th><th>Liter</th><th>Sebelum admin</th>
        </tr></thead><tbody>{preview.summary.groups.map(group => <tr key={group.month + group.fuel}>
          <td>{monthNames[group.month - 1]}</td><td>{group.fuel}</td><td>{number.format(group.liters)}</td>
          <td>{rupiah.format(group.cost)}</td>
        </tr>)}</tbody></table></div>
      </details>
      {preview.already ? <p>Unggahan ini sudah diterapkan pada draf.</p> :
        <button className="primary" disabled={busy} onClick={onApply}>Ganti isi draf dengan hasil impor</button>}
    </>}
  </section>;
}

function History({ data, token }) {
  const [change, setChange] = useState(null);
  async function open(event) {
    if (change?.id === event.id) { setChange(null); return; }
    setChange({id:event.id, loading:true});
    try {
      const result = await requestRkap(token, {view:"event", id:data.version.id, event:event.id});
      const before = new Map(result.prior_lines.map(row => [key(row),row]));
      const rows = result.lines.flatMap(row => {
        const old = before.get(key(row));
        return old && (old.liters !== row.liters || old.rate !== row.rate) ? [{row,old}] : [];
      });
      setChange(current => current?.id === event.id ? {id:event.id, rows, result} : current);
    } catch (cause) {
      setChange(current => current?.id === event.id ? {id:event.id, error:cause.message} : current);
    }
  }
  const labels = new Map(data.version.catalog.map(unit => [unit.code,unit.label]));
  const amount = value => value == null ? "—" : number.format(value);
  return <section className="panel rkap-pane">
    <h2>Riwayat versi</h2>
    <ul>{data.events.map(event => <li key={event.id}>
      {dateWita.format(new Date(event.occurred_at))} WITA · {actions[event.action] ?? event.action}
      {event.detail?.reason ? " · " + event.detail.reason : ""}
      {["save","apply"].includes(event.action) && <button type="button" className="secondary rkap-history-button"
        aria-expanded={change?.id === event.id} onClick={() => open(event)}>
        {change?.id === event.id ? "Tutup perubahan" : "Lihat perubahan"}
      </button>}
      {change?.id === event.id && (change.error ? <p role="alert">{change.error}</p> :
        change.loading ? <p role="status">Memuat perubahan…</p> : <>
          {change.result.prior_admin !== change.result.admin_pct && <p>Biaya admin {amount(change.result.prior_admin == null ?
            null : change.result.prior_admin * 100)}% → {amount(change.result.admin_pct == null ?
            null : change.result.admin_pct * 100)}%</p>}
          {change.rows.length > 0 && <div className="table-scroll"><table className="data-table">
            <thead><tr><th>Bulan</th><th>Unit</th><th>BBM</th><th>Liter lama</th><th>Liter baru</th>
              <th>Tarif lama</th><th>Tarif baru</th></tr></thead>
            <tbody>{change.rows.map(({row,old}) => <tr key={key(row)}>
              <td>{monthNames[row.month - 1]}</td><td>{labels.get(row.unit_code)}</td><td>{row.fuel}</td>
              <td>{amount(old.liters)}</td><td>{amount(row.liters)}</td><td>{amount(old.rate)}</td><td>{amount(row.rate)}</td>
            </tr>)}</tbody>
          </table></div>}
          {change.rows.length === 0 && change.result.prior_admin === change.result.admin_pct && <p>Angka pagu sama dengan revisi sebelumnya.</p>}
        </>)}
    </li>)}</ul>
  </section>;
}

function PlanTable({ data, lines, edit, onEdit }) {
  const [month, setMonth] = useState("1");
  const [unit, setUnit] = useState("");
  const [fuel, setFuel] = useState("");
  const units = data.version.catalog;
  const labels = new Map(units.map(item => [item.code, item.label]));
  const active = new Map((data.active?.lines ?? []).map(row => [key(row),row]));
  const shown = lines.filter(row => (!month || row.month === Number(month)) &&
    (!unit || row.unit_code === unit) && (!fuel || row.fuel === fuel));
  return <>
    <div className="rkap-controls">
      <label>Bulan<select value={month} onChange={e => setMonth(e.target.value)}>
        <option value="">Semua bulan</option>{monthNames.map((name,i) => <option key={name} value={i+1}>{name}</option>)}
      </select></label>
      <label>Unit<select value={unit} onChange={e => setUnit(e.target.value)}>
        <option value="">Semua unit</option>{units.map(row => <option key={row.code} value={row.code}>{row.label}</option>)}
      </select></label>
      <label>Jenis BBM<select value={fuel} onChange={e => setFuel(e.target.value)}>
        <option value="">Semua BBM</option><option>PERTAMAX</option><option>DEXLITE</option>
      </select></label>
    </div>
    <div className="table-scroll"><table className="data-table rkap-lines">
      <thead><tr><th>Bulan</th><th>Unit RKAP</th><th>Jenis BBM</th><th>Liter</th><th>Tarif Rp/L</th><th>Sebelum admin</th>
        {data.active && <><th>Selisih liter</th><th>Selisih rupiah</th></>}</tr></thead>
      <tbody>{shown.map(row => {
        const id = key(row);
        const label = (labels.get(row.unit_code) ?? row.unit_code) + " " + row.fuel + " " + monthNames[row.month - 1];
        const cost = row.liters == null || row.rate == null ? null : row.liters * row.rate;
        const prior = active.get(id);
        return <tr key={id}>
          <td>{monthNames[row.month - 1]}</td><th scope="row">{labels.get(row.unit_code) ?? row.unit_code}</th>
          <td>{row.fuel}</td>
          {["liters","rate"].map(field => <td key={field}>
            {edit ? <input type="number" min="0" step={field === "rate" ? "1" : "any"} value={row[field] ?? ""}
              aria-label={(field === "rate" ? "Tarif " : "Liter ") + label}
              onChange={event => onEdit(id, field, event.target.value === "" ? null : event.target.valueAsNumber)} />
              : row[field] == null ? "—" : number.format(row[field])}
          </td>)}
          <td>{cost == null ? "—" : rupiah.format(cost)}</td>
          {data.active && <><td>{row.liters == null ? "—" : number.format(row.liters - (prior?.liters ?? 0))}</td>
            <td>{cost == null ? "—" : rupiah.format(cost - (prior ? prior.liters * prior.rate : 0))}</td></>}
        </tr>;
      })}</tbody>
    </table></div>
  </>;
}

export default function Rkap({ session, role, supabase, onReport }) {
  const token = session.access_token;
  const [year, setYear] = useState(() => {
    const parts = monthWita.formatToParts(new Date());
    const current = parts.find(part => part.type === "year").value;
    return String(Number(current) + Number(parts.find(part => part.type === "month").value === "12"));
  });
  const [listed, setListed] = useState(null);
  const [selected, setSelected] = useState("");
  const [parent, setParent] = useState("");
  const [data, setData] = useState(null);
  const [lines, setLines] = useState([]);
  const [admin, setAdmin] = useState("");
  const [file, setFile] = useState(null);
  const [uploadId, setUploadId] = useState("");
  const [preview, setPreview] = useState(null);
  const [priorYear, setPriorYear] = useState(false);
  const [sourceVersions, setSourceVersions] = useState([]);
  const [dirty, setDirty] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [allocationOpen,setAllocationOpen] = useState(false);
  const [masterOpen,setMasterOpen] = useState(false);
  const [masterRevision,setMasterRevision] = useState(0);
  const [vehicleDirty,setVehicleDirty] = useState(false);
  const locked = busy || dirty || vehicleDirty;
  const validYear = /^20\d{2}$/.test(year);
  const version = data?.version;
  const editing = role === "planner" && version?.state === "draft";
  const reviewing = role === "approver" && version?.state === "submitted";
  const adminPct = admin === "" ? null : Number((Number(admin) / 100).toFixed(8));
  const overview = data ? totals(lines, adminPct) : null;
  const active = data?.active ? totals(data.active.lines, data.active.admin_pct) : null;

  useEffect(() => {
    if (!validYear) return;
    const controller = new AbortController();
    requestRkap(token, {view:"list", year}, undefined, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setListed({ year, ...result });
      setSelected(current => result.versions.some(item => item.id === current) ? current : result.versions[0]?.id ?? "");
      const parents = result.versions.filter(item => ["published","archived"].includes(item.state));
      if (!priorYear) setSourceVersions(parents);
    }).catch(cause => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [token, year, validYear, refresh, priorYear]);

  useEffect(() => {
    if (!priorYear || !validYear || Number(year) <= 2000) return;
    const controller = new AbortController();
    requestRkap(token, {view:"list", year:Number(year)-1}, undefined, controller.signal).then(result => {
      if (!controller.signal.aborted) setSourceVersions(result.versions.filter(item => ["published","archived"].includes(item.state)));
    }).catch(cause => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [token, year, validYear, priorYear]);

  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    requestRkap(token, {view:"version", id:selected}, undefined, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setData(result);
      setLines(result.lines);
      setAdmin(result.version.admin_pct == null ? "" : String(Number((result.version.admin_pct * 100).toFixed(6))));
      setDirty(false);
    }).catch(cause => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [token, selected, refresh]);

  async function run(task) {
    setBusy(true);
    setError("");
    setMessage("");
    try { await task(); } catch (cause) { setError(cause.message); }
    finally { setBusy(false); }
  }

  function select(id) {
    setData(null);
    setPreview(null);
    setFile(null);
    setUploadId("");
    setReason("");
    setDirty(false);
    setSelected(id);
  }

  function changeYear(next) {
    setYear(next);
    setParent("");
    setSourceVersions([]);
    select("");
  }

  function downloadTemplate(id) {
    return run(async () => {
      const blob = await requestRkap(token, {view:"template", year, ...(id && {id})});
      download(blob, "RKAP-BBM-" + year + (id ? "-v" + version.version : "-template") + ".xlsx");
    });
  }

  function create() {
    return run(async () => {
      const draft = await requestRkap(token, null, {action:"create", year, parent});
      select(draft.id);
      setRefresh(old => old + 1);
      setMessage("Draf RKAP dibuat.");
    });
  }

  function edit(id, field, value) {
    setDirty(true);
    setPreview(null);
    setLines(previous => previous.map(row => key(row) === id ? { ...row, [field]:value } : row));
  }

  function change(action, fields = {}) {
    return run(async () => {
      await requestRkap(token, null, {action, id:version.id, revision:version.revision, ...fields});
      setPreview(null);
      setUploadId("");
      setReason("");
      setData(null);
      setRefresh(old => old + 1);
      setMessage((actions[action] ?? "RKAP diperbarui") + ".");
    });
  }

  function inspectFile() {
    return run(async () => {
      let id = uploadId;
      if (!id) {
        const prepared = await requestRkap(token, null,
          {action:"upload", id:version.id, revision:version.revision, name:file.name, size:file.size});
        const result = await supabase.storage.from("rkap-private").uploadToSignedUrl(prepared.path, prepared.token,
          new Blob([file], {type:xlsx}), {contentType:xlsx, upsert:false});
        if (result.error) throw new Error("Unggahan XLSX belum selesai. Coba unggah kembali.");
        id = prepared.upload;
        setUploadId(id);
      }
      const result = await requestRkap(token, null, {action:"preview", id:version.id, upload:id});
      setPreview(result);
    });
  }

  return <section aria-labelledby="rkap-title">
    <div className="rkap-heading rkap-controls"><h1 id="rkap-title">RKAP BBM</h1>
      <button type="button" className="secondary" disabled={locked} onClick={onReport}>RKAP dan realisasi</button>
    </div>
    {error && <MessageStrip tone="negative" role="alert">{error}
      <button type="button" className="secondary" disabled={busy || dirty}
        onClick={() => { setError(""); setRefresh(old => old + 1); }}>Muat ulang</button>
    </MessageStrip>}
    {message && <MessageStrip tone="positive" role="status">{message}</MessageStrip>}
    <section className="panel rkap-pane">
      <div className="rkap-controls">
        <label>Tahun RKAP<input type="number" min="2000" max="2099" value={year}
          disabled={locked} onChange={e => changeYear(e.target.value)} /></label>
        {listed?.year === year && <>
          <label>Versi<select value={selected} disabled={locked} onChange={e => select(e.target.value)}>
            <option value="" disabled={listed.versions.length > 0}>Belum ada versi</option>
            {listed.versions.map(item => <option key={item.id} value={item.id}>v{item.version} · {states[item.state]}</option>)}
          </select></label>
          <button className="secondary" disabled={busy || !listed.catalog.length} onClick={() => downloadTemplate()}>Unduh template kosong</button>
          {version && <button className="secondary" disabled={busy || dirty} onClick={() => downloadTemplate(version.id)}>Unduh versi ini</button>}
        </>}
      </div>
      {role === "planner" && listed?.year === year && <div className="rkap-controls">
          <label>Sumber draf<select value={parent} disabled={locked} onChange={e => setParent(e.target.value)}>
          <option value="">Dari master unit</option>
          {sourceVersions.map(item => <option key={item.id} value={item.id}>{item.year} v{item.version} · {states[item.state]}</option>)}
        </select></label>
        <label>Periode sumber<select value={priorYear ? "prior" : "same"} disabled={locked || Number(year) <= 2000}
          onChange={e => {setParent(""); setSourceVersions([]); setPriorYear(e.target.value === "prior");}}>
          <option value="same">Tahun yang dipilih</option><option value="prior">Tahun sebelumnya</option>
        </select></label>
        <button className="primary" disabled={locked || !listed.catalog.length} onClick={create}>Buat draf</button>
      </div>}
    </section>
    {role==="planner" && <div className="rkap-controls rkap-heading">
      <button type="button" className="secondary" aria-expanded={masterOpen} disabled={locked}
        onClick={() => setMasterOpen(old => !old)}>Riwayat nopol kendaraan</button>
    </div>}
    {masterOpen && role==="planner" && <RkapVehicleMaster token={token} onChange={() => setMasterRevision(old => old+1)} />}
    {version && <>
      <section className="panel rkap-pane">
        <h2>RKAP {version.year} v{version.version} · {states[version.state]}</h2>
        {version.published_at && <p>Diterbitkan {dateWita.format(new Date(version.published_at))} WITA.</p>}
        {overview.incomplete > 0 && <p>{overview.incomplete} baris masih memerlukan liter atau tarif.</p>}
        <div className="rkap-controls">
          <label>Biaya admin (%)<input type="number" min="0" max="100" step="any" value={admin}
            disabled={!editing || busy || vehicleDirty} onChange={e => {setAdmin(e.target.value); setDirty(true); setPreview(null);}} /></label>
          {editing && <>
            <button className="primary" disabled={busy || !dirty} onClick={() => change("save", {lines, admin_pct:adminPct})}>Simpan draf</button>
            {dirty && <button className="secondary" disabled={busy} onClick={() => {
              setLines(data.lines);
              setAdmin(version.admin_pct == null ? "" : String(Number((version.admin_pct * 100).toFixed(6))));
              setDirty(false);
            }}>Batalkan edit</button>}
            <button className="secondary" disabled={locked || overview.incomplete > 0 || adminPct == null}
              onClick={() => change("submit")}>Ajukan ke Keuangan</button>
          </>}
        </div>
        <Summary summary={overview} active={active} />
        {reviewing && <div className="rkap-controls">
          <label>Alasan keputusan<input value={reason} maxLength={1000} onChange={e => setReason(e.target.value)} /></label>
          <button className="primary" disabled={busy || !reason.trim()} onClick={() => change("publish", {reason})}>Terbitkan RKAP</button>
          <button className="secondary" disabled={busy || !reason.trim()} onClick={() => change("return", {reason})}>Kembalikan ke draf</button>
        </div>}
      </section>
      {editing && <section className="panel rkap-pane">
        <h2>Unggah RKAP</h2>
        <div className="rkap-controls">
          <label>File XLSX<input key={version.id} type="file" accept=".xlsx" disabled={locked}
            onChange={e => {setFile(e.target.files[0] ?? null); setUploadId(""); setPreview(null);}} /></label>
          <button className="secondary" disabled={locked || !file} onClick={inspectFile}>Periksa unggahan</button>
        </div>
      </section>}
      {editing && preview && <ImportPreview preview={preview} busy={locked}
        onApply={() => change("apply", {receipt:preview.id})} />}
      <section className="panel rkap-pane">
        <h2>Rincian anggaran</h2>
        <PlanTable key={version.id} data={data} lines={lines} edit={editing && !busy && !vehicleDirty} onEdit={edit} />
      </section>
      <div className="rkap-heading">
        <button type="button" className="secondary" disabled={locked} aria-expanded={allocationOpen}
          onClick={() => setAllocationOpen(old => !old)}>Alokasi pagu per kendaraan</button>
      </div>
      {allocationOpen && <RkapVehiclePlans key={"vehicle-" + version.id} token={token} version={version} editable={editing && !busy && !dirty}
        masterRevision={masterRevision} onDirty={setVehicleDirty} onSaved={() => {
          setPreview(null); setUploadId(""); setRefresh(old => old+1);
        }} />}
      <History key={"history-" + version.id} data={data} token={token} />
    </>}
  </section>;
}
