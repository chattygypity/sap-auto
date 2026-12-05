import React, { useEffect, useRef, useState } from "react";

const format = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 6 });
const percent = new Intl.NumberFormat("id-ID", { style: "percent", maximumFractionDigits: 1 });
const stamp = new Intl.DateTimeFormat("id-ID", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Makassar" });
const formatValue = (value) => value == null || value === "" ? "—" : typeof value === "number" ? format.format(value) : value;
const summaryFormat = (value) => format.format(value ?? 0);

async function send(session, query, body) {
  const headers = { Authorization: "Bearer " + session.access_token };
  if (body) headers["Content-Type"] = "application/json";
  const response = await fetch("/api/bbm?" + (query ?? ""), { headers, method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error ?? "Layanan realisasi atau laporan BBM belum tersedia.");
  }
  return response;
}

function Pick({ title, name, values, required, initial }) {
  return <label>{title}<select name={name} defaultValue={initial ?? ""} required={required}>
    <option value="">{required ? "Pilih" : "Semua"}</option>
    {values.map((value) => <option key={value.key} value={value.key}>{value.label}</option>)}
  </select></label>;
}

function Table({ columns, rows, note, footer, action, caption }) {
  return <>{rows.length === 0 ? <p>Belum ada baris untuk ditampilkan.</p> : <div className="scroll"><table>
    <caption>{caption}</caption>
    <thead><tr>{columns.map(([field, name]) => <th scope="col" key={field}>{name}</th>)}{action && <th scope="col">Aksi</th>}</tr></thead>
    <tbody>{rows.map((row) => <tr key={row.listKey ?? row.id ?? row.name ?? row.month}>
      {columns.map(([field, , style]) => <td key={field}>{style === "pct" && row[field] != null
        ? percent.format(row[field]) : formatValue(row[field])}</td>)}
      {action && <td>{action(row)}</td>}
    </tr>)}</tbody>
    {footer && <tfoot><tr>{columns.map(([field]) => <td key={field}><strong>{formatValue(footer[field])}</strong></td>)}</tr></tfoot>}
  </table></div>}{note && <p><small>{note}</small></p>}</>;
}

const totalsCols = [["count","Transaksi"],["liters","Liter"],["cost","Biaya (Rp)"]];
const periodCols = [["name","Unit kerja"],["liters","Liter"],["cost","Biaya (Rp)"],["last_liters","Bulan lalu (L)"],
  ["last_cost","Bulan lalu (Rp)"],["mom_delta","Δ MoM (L)"],["mom","Δ MoM","pct"],
  ["year_liters","Tahun lalu (L)"],["year_cost","Tahun lalu (Rp)"],["yoy","Δ YoY","pct"]];

function RealizationForm({ session, metadata, candidate, onDone, onBack }) {
  const cat = metadata.catalog;
  const sap = candidate?.data;
  const lockSap = candidate?.status === "SIAP";
  const match = [...new Set(cat.mapping.filter((row) => row.center === sap?.costCenter && row.section === sap?.plantSection)
    .map((row) => row.unit))];
  const choices = (values) => [...new Set(values)].map((value) => ({ key: value, label: value }));
  const requestId = useRef(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save(event) {
    event.preventDefault();
    if (busy) return;
    const info = Object.fromEntries(new FormData(event.currentTarget));
    const input = { ...info, action: candidate ? "approve" : "manual", snapshot: candidate?.snapshot_key,
      delivered: info.delivered === "on" };
    const payload = JSON.stringify(input);
    if (requestId.current?.payload !== payload) requestId.current = { payload, id: crypto.randomUUID() };
    setBusy(true);
    setError("");
    try {
      const response = await send(session, "", { ...input, requestId: requestId.current.id });
      onDone(await response.json());
    } catch (cause) { setError(cause.message); }
    finally { setBusy(false); }
  }
  return <section className="bbm-inset">
    <h3>{candidate ? "Catat penyaluran dari kandidat SAP" : "Input realisasi manual"}</h3>
    <form className="bbm-form" onSubmit={save}>
      <label>Tanggal penyaluran (WITA)<input name="day" type="date" min={sap?.day || "2000-01-01"} max={metadata.today} defaultValue={metadata.today} required /></label>
      <label>Nomor notifikasi<input name="notif" pattern="[0-9]{6,20}" inputMode="numeric" defaultValue={candidate?.notif} readOnly={!!candidate} required /></label>
      <label>Nomor order<input name="order" pattern="[0-9]{5,20}" inputMode="numeric" defaultValue={sap?.order} readOnly={lockSap} required={!candidate} /></label>
      {candidate && <label>Status SAP<input name="sapStatus" maxLength={50} defaultValue={sap?.userStatus} readOnly={lockSap} /></label>}
      <label>Nama pemohon<input name="requester" maxLength={160} required /></label>
      <Pick title="Unit kerja" name="unit" required initial={match.length === 1 ? match[0] : ""}
        values={cat.units.map((row) => ({ key: row.unit, label: row.unit + " · " + row.dept }))} />
      <Pick title="Kategori" name="category" required values={choices(["Dinas", "Pribadi"])} />
      {lockSap ? <label>Jenis BBM<input name="fuel" value={sap.fuel} readOnly /></label>
        : <Pick title="Jenis BBM" name="fuel" required initial={sap?.fuel} values={choices(cat.rates.map((row) => row.fuel))} />}
      <label>Liter<input name="liters" inputMode="decimal" pattern="[0-9]{1,7}([.,][0-9]{1,6})?" defaultValue={sap?.liters ?? ""} readOnly={lockSap} required /></label>
      <Pick title="Pengemudi" name="driver" required values={choices(cat.drivers.map((row) => row.name))} />
      <Pick title="Kendaraan" name="vehicle" required values={cat.vehicles.map((row) => ({ key: row.key, label: row.plate }))} />
      <label>Tujuan<input name="destination" maxLength={240} required /></label>
      <label>Odometer awal<input name="odoStart" inputMode="numeric" pattern="[0-9]{1,10}" /></label>
      <label>Odometer akhir<input name="odoEnd" inputMode="numeric" pattern="[0-9]{1,10}" /></label>
      <label>Catatan<textarea name="note" maxLength={500} rows={2} /></label>
      {candidate && <label className="bbm-check"><input name="delivered" type="checkbox" required /> BBM sudah disalurkan</label>}
      <div className="bbm-buttons"><button className="primary" disabled={busy}>{busy ? "Menyimpan…" : "Simpan realisasi pilot"}</button>
        <button className="secondary" type="button" onClick={onBack} disabled={busy}>Batal</button></div>
    </form>
    {error && <p className="error" role="alert">{error}</p>}
  </section>;
}

function CompleteForm({ row, session, onDone, onBack }) {
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  return <section className="bbm-inset">
    <h3>Lengkapi SAP · {row.notif}</h3>
    <form onSubmit={async (event) => {
      event.preventDefault();
      if (busy) return;
      const values = Object.fromEntries(new FormData(event.currentTarget));
      setBusy(true); setMessage("");
      try {
        const reply = await send(session, "", { action: "complete", id: row.id, revision: row.revision, ...values });
        onDone(await reply.json());
      } catch (error) { setMessage(error.message); }
      finally { setBusy(false); }
    }}>
      <label>Nomor order<input name="order" defaultValue={row.sap_order} pattern="[0-9]{5,20}" inputMode="numeric" /></label>
      <label>Status SAP<input name="sapStatus" defaultValue={row.sap_status} maxLength={50} /></label>
      <button className="primary" disabled={busy}>Simpan perubahan</button>
      <button className="secondary" type="button" onClick={onBack} disabled={busy}>Batal</button>
    </form>
    {message && <p className="error" role="alert">{message}</p>}
  </section>;
}

export default function Bbm({ session, role, picked, clearPicked, close }) {
  const [master, setMaster] = useState(null);
  const [lane, setLane] = useState(picked ? "pilot" : "sheets");
  const [filters, setFilters] = useState({ month: "", dept: "", fuel: "", category: "" });
  const [page, setPage] = useState(0);
  const [current, setCurrent] = useState(null);
  const [mode, setMode] = useState(picked ? "candidate" : "");
  const [selected, setSelected] = useState(null);
  const [message, setMessage] = useState("");
  const [exportError, setExportError] = useState("");
  const [nonce, setNonce] = useState(0);
  const params = new URLSearchParams({ lane, ...filters, page }).toString();
  const key = nonce + ":" + params;
  const report = current?.key === key ? current.data : null;
  const error = current?.key === key ? current.error : "";
  useEffect(() => {
    let active = true;
    send(session, "view=master").then((response) => response.json()).then((values) => {
      if (!active) return;
      setMaster(values);
      setFilters((old) => ({ ...old, month: old.month || (picked ? values.today : values.report_month ?? values.today).slice(0, 7) }));
    }).catch((cause) => { if (active) setMaster({ error: cause.message }); });
    return () => { active = false; };
  }, [session, picked]);
  useEffect(() => {
    if (!filters.month) return;
    let active = true;
    send(session, params).then((response) => response.json()).then((values) => {
      if (active) setCurrent({ key, data: values });
    }).catch((cause) => { if (active) setCurrent({ key, error: cause.message }); });
    return () => { active = false; };
  }, [session, filters.month, params, key]);

  function dismissForm() { clearPicked(); setSelected(null); setMode(""); }
  function completed(reply) {
    dismissForm();
    setMessage("Realisasi tersimpan · " + reply.status + " · " + reply.id);
    setPage(0);
    setNonce((old) => old + 1);
  }
  function switchLane(next) {
    setLane(next); dismissForm(); setPage(0); setMessage(""); setExportError("");
    setFilters((old) => ({ ...old, month: next === "pilot" && master?.today ? master.today.slice(0, 7) : old.month,
      dept: "", fuel: "", category: "" }));
  }

  return <section className="panel bbm" aria-labelledby="bbm-title">
    <div className="bbm-heading"><h2 id="bbm-title">Realisasi dan Laporan BBM</h2><button className="secondary" onClick={close}>Kembali ke IW29</button></div>
    <nav aria-label="Sumber laporan BBM">
      <button aria-pressed={lane === "sheets"} onClick={() => switchLane("sheets")}>Salinan Google Sheets</button>
      <button aria-pressed={lane === "pilot"} onClick={() => switchLane("pilot")}>Pilot Supabase</button>
    </nav>
    <p>{lane === "sheets"
      ? "Google Sheets tetap menjadi sumber realisasi harian. Salinan ini dapat dibaca dan diekspor."
      : "Catat hanya transaksi yang ditetapkan untuk pilot. Transaksi yang sudah dicatat di Google Sheets jangan dimasukkan lagi."}</p>
    {(report?.capturedAt ?? master?.captured_at) && <p><small>Salinan Sheets per {stamp.format(new Date(report?.capturedAt ?? master.captured_at))} WITA.</small></p>}
    {report?.overlap > 0 && <p className="error" role="alert">{report.overlap} transaksi pilot berbagi notifikasi atau order dengan salinan terbaru. Periksa sebelum rekonsiliasi.</p>}
    {master?.error && <p className="error" role="alert">{master.error}</p>}
    {master && !master.error && !master.catalog && <p>Salinan master Google Sheets belum tersedia.</p>}
    {lane === "pilot" && master?.catalog && <>
      {!mode && <button className="primary" onClick={() => { setMessage(""); setMode("manual"); }}>Input realisasi</button>}
      {["manual","candidate"].includes(mode) && <RealizationForm key={picked?.snapshot_key ?? "manual"} session={session}
        metadata={master} candidate={mode === "candidate" ? picked : null} onDone={completed} onBack={dismissForm} />}
      {mode === "complete" && <CompleteForm key={selected.id} row={selected} session={session} onDone={completed} onBack={dismissForm} />}
    </>}
    {message && <p role="status">{message}</p>}
    {filters.month && <form className="filters bbm-filters" onSubmit={(event) => {
      event.preventDefault(); setPage(0); setFilters(Object.fromEntries(new FormData(event.currentTarget)));
    }} key={lane}>
      <label>Bulan<input name="month" type="month" defaultValue={filters.month} required /></label>
      <Pick title="Departemen" name="dept" initial={filters.dept} values={(report?.departmentsAvailable ?? []).map((item) => ({ key:item,label:item }))} />
      <Pick title="Jenis BBM" name="fuel" initial={filters.fuel} values={(report?.fuelsAvailable ?? []).map((item) => ({ key:item,label:item }))} />
      <Pick title="Kategori" name="category" initial={filters.category} values={(report?.categoriesAvailable ?? []).map((item) => ({ key:item,label:item }))} />
      <button className="secondary">Terapkan filter</button>
    </form>}
    {error && <p role="alert" className="error">{error}</p>}
    {filters.month && !report && !error && <p role="status">Memuat laporan BBM…</p>}
    {report && <>
      <dl className="bbm-summary">{totalsCols.map(([field,name]) => <div key={field}><dt>{name}</dt><dd>{summaryFormat(report.summary[field])}</dd></div>)}</dl>
      <details open><summary>Laporan bulanan per departemen</summary><Table caption="Pemakaian BBM per departemen" rows={report.departments.map((row) =>
        ({ ...row, otherCategory: row.liters - row.dinas - row.pribadi, otherFuel: row.liters - row.pertamax - row.dexlite }))}
        columns={[["name","Departemen"],["count","Transaksi"],["dinas","Dinas (L)"],["pribadi","Pribadi (L)"],["otherCategory","Kategori lain (L)"],
          ["pertamax","Pertamax (L)"],["dexlite","Dexlite (L)"],["otherFuel","BBM lain (L)"],...totalsCols.slice(1)]} /></details>
      <details><summary>Report to GM</summary><Table caption="Tren bulanan hingga bulan pilihan" rows={report.trend}
        columns={[["month","Bulan"],["count","Transaksi"],["pertamax","Pertamax (L)"],["dexlite","Dexlite (L)"],["other","BBM lain (L)"],...totalsCols.slice(1),["mom","Δ MoM","pct"]]}
        footer={report.trend.reduce((total,row) => {
          for (const field of ["count","pertamax","dexlite","other","liters","cost"]) total[field] = (total[field] ?? 0) + row[field];
          return total;
        },{month:"Total hingga bulan pilihan"})} /></details>
      <details><summary>Rekap unit kerja, MoM dan YoY</summary><Table caption="Perbandingan unit kerja" rows={report.units} columns={periodCols} /></details>
      <details open><summary>Rincian transaksi</summary>
        <button className="secondary bbm-export" disabled={!report.summary.count} onClick={async () => {
          setExportError("");
          try {
            const response = await send(session, params + "&format=csv");
            const url = URL.createObjectURL(await response.blob());
            const anchor = document.createElement("a"); anchor.href = url;
            anchor.download = "bbm-" + lane + "-" + filters.month + ".csv"; anchor.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          } catch (cause) { setExportError(cause.message); }
        }}>Unduh rincian CSV</button>
        {exportError && <p className="error" role="alert">{exportError}</p>}
        <Table caption="Rincian bulan terpilih" rows={report.rows.map((row,index) => ({ ...row, listKey: row.id + "-" + index }))}
          columns={[["day","Tanggal"],["notif","Notifikasi"],["sap_order","Order"],["unit","Unit kerja"],["dept","Departemen"],
            ["plate","Kendaraan"],["fuel","Jenis BBM"],...totalsCols.slice(1),["status","Status"],["sap_status","Status SAP"]]}
          action={lane === "pilot" && role === "reviewer" ? (row) => row.status === "SAP_MENYUSUL" &&
            <button className="secondary" onClick={() => { setSelected(row); setMode("complete"); setMessage(""); }}>Lengkapi SAP</button> : null} />
        {(page > 0 || report.more) && <div className="paging"><button className="secondary" disabled={!page} onClick={() => setPage((p) => p-1)}>Sebelumnya</button>
          <span>Halaman {page+1}</span><button className="secondary" disabled={!report.more} onClick={() => setPage((p) => p+1)}>Berikutnya</button></div>}
      </details>
    </>}
  </section>;
}
