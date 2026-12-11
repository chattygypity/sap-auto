import React, { useCallback, useEffect, useRef, useState } from "react";
import { FioriIcon, MessageStrip } from "./FioriUI.jsx";
import { downloadRkap, requestRkap } from "./rkap-client.js";
import RkapVehicleReport from "./RkapVehicleReport.jsx";
import RkapForecast from "./RkapForecast.jsx";
import { rkapExceptions, rkapLanes, rkapMetric, rkapMonthName, rkapPeriods } from "../shared/rkap-kpi.js";
import "./rkap.css";

const decimal = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 2 });
const rupiah = new Intl.NumberFormat("id-ID", { style: "currency", currency: "IDR", maximumFractionDigits: 0 });
const percent = new Intl.NumberFormat("id-ID", { style: "percent", maximumFractionDigits: 1 });
const witaDate = new Intl.DateTimeFormat("en-CA", { timeZone:"Asia/Makassar", year:"numeric", month:"2-digit", day:"2-digit" });
const stamp = new Intl.DateTimeFormat("id-ID", { timeZone:"Asia/Makassar", dateStyle:"medium", timeStyle:"short" });
const show = (value, format = decimal) => value == null ? "—" : format.format(value);
const witaNow = () => witaDate.format(new Date());
const justMonth = month => month.slice(0,7);
const metric = (row, money, closed) => money ?
  rkapMetric(row.cost, row.plan_cost, closed) : rkapMetric(row.liters, row.plan_liters, closed);

function MetricCard({ label, value, money }) {
  const formatter = money ? rupiah : decimal;
  return <article className="panel rkap-kpi-card">
    <h3>{label}</h3>
    <strong>{show(value.actual,formatter)}</strong>
    <dl>
      <div><dt>RKAP</dt><dd>{show(value.plan,formatter)}</dd></div>
      <div><dt>Serapan</dt><dd>{show(value.percentage,percent)}</dd></div>
      <div><dt>Deviasi</dt><dd>{show(value.delta,formatter)}</dd></div>
      <div><dt>Sisa pagu</dt><dd>{show(value.remaining,formatter)}</dd></div>
    </dl>
    <p>{value.status}</p>
  </article>;
}

function DepartmentTable({ report, onDrill }) {
  const closed = report.summary.state === "closed";
  if (!report.departments.length) return <p>Belum ada pagu atau penyaluran untuk filter ini.</p>;
  return <div className="table-scroll"><table className="data-table">
    <thead><tr><th>Departemen RKAP</th><th>RKAP liter</th><th>Aktual liter</th><th>Serapan liter</th><th>Deviasi liter</th>
      <th>RKAP rupiah</th><th>Aktual rupiah</th><th>Serapan rupiah</th><th>Deviasi rupiah</th>
      <th>Dampak volume (Rp)</th><th>Dampak tarif (Rp)</th><th>Transaksi</th></tr></thead>
    <tbody>{report.departments.map(row => {
      const volume = metric(row,false,closed);
      const cost = metric(row,true,closed);
      return <tr key={row.code}>
        <th scope="row"><button className="secondary" type="button" onClick={() => onDrill(row.code)}>{row.label}</button></th>
        <td>{show(volume.plan)}</td><td>{show(volume.actual)}</td><td>{show(volume.percentage,percent)}</td><td>{show(volume.delta)}</td>
        <td>{show(cost.plan,rupiah)}</td><td>{show(cost.actual,rupiah)}</td><td>{show(cost.percentage,percent)}</td><td>{show(cost.delta,rupiah)}</td>
        <td>{show(row.volume_delta,rupiah)}</td><td>{show(row.rate_delta,rupiah)}</td>
        <td>{show(row.count)}</td>
      </tr>;
    })}</tbody>
  </table></div>;
}

function Trend({ trend, month, onSelect }) {
  const [by, setBy] = useState("liters");
  const measure = by === "liters" ? ["plan_liters","liters",decimal] : ["plan_cost","cost",rupiah];
  const max = Math.max(1, ...trend.flatMap(row => [row[measure[0]] ?? 0,row[measure[1]] ?? 0]));
  return <section className="panel rkap-pane">
    <div className="rkap-controls">
      <h2>Tren bulanan</h2>
      <label>Ukuran<select value={by} onChange={event => setBy(event.target.value)}>
        <option value="liters">Liter</option><option value="cost">Rupiah sebelum admin</option>
      </select></label>
    </div>
    <div className="table-scroll"><table className="data-table rkap-trend">
      <thead><tr><th>Bulan</th><th>RKAP</th><th>Realisasi</th><th>Status periode</th></tr></thead>
      <tbody>{trend.map(row => <tr key={row.month}>
        <th scope="row"><button type="button" className="secondary" aria-current={month === justMonth(row.month) ? "date" : undefined}
          onClick={() => onSelect(justMonth(row.month))}>{rkapMonthName(row.month)}</button></th>
        {measure.slice(0,2).map((field,index) => <td key={field}>
          {show(row[field],measure[2])}
          {row[field] > 0 && <span aria-hidden="true" className={index ? "rkap-bar actual" : "rkap-bar"} style={{width:(row[field]/max*100)+"%"}} />}
        </td>)}
        <td>{rkapPeriods[row.state]}{row.version != null && " · v" + row.version}</td>
      </tr>)}</tbody>
    </table></div>
  </section>;
}

function TransactionTable({ report, heading, page, setPage }) {
  const units = new Map(report.available_units.map(row => [row.code,row.label]));
  return <>
    <h2 tabIndex={-1} ref={heading}>Rincian penyaluran</h2>
    {report.rows.length ? <div className="table-scroll"><table className="data-table">
      <thead><tr><th>Tanggal</th><th>Notifikasi</th><th>Order</th><th>Unit asal</th><th>Departemen RKAP</th>
        <th>Kategori</th><th>BBM</th><th>Liter</th><th>Biaya sebelum admin</th><th>Nopol</th><th>Status</th></tr></thead>
      <tbody>{report.rows.map((row,index) => <tr key={row.id + ":" + index}>
        <td>{row.day}</td><td>{row.notif}</td><td>{row.sap_order}</td><td>{row.unit}{row.dept && " · " + row.dept}</td>
        <td>{units.get(row.unit_code) ?? "Belum dipetakan"}</td><td>{row.category}</td><td>{row.fuel}</td>
        <td>{show(row.liters)}</td><td>{show(row.cost,rupiah)}</td><td>{row.plate}</td>
        <td>{[row.status, rkapExceptions[row.exception], row.mapping === "ambiguous" && "Alias ganda"].filter(Boolean).join(" · ") || "—"}</td>
      </tr>)}</tbody>
    </table></div> : <p>Belum ada transaksi untuk filter ini.</p>}
    {(page>0 || report.more) && <nav className="rkap-controls" aria-label="Halaman rincian">
      <button type="button" className="secondary" disabled={page===0} onClick={() => setPage(page-1)}>Sebelumnya</button>
      <span>Halaman {page+1} · {show(report.detail_count)} transaksi</span>
      <button type="button" className="secondary" disabled={!report.more} onClick={() => setPage(page+1)}>Berikutnya</button>
    </nav>}
  </>;
}

function CloseMonth({ token, month, lane, report, onClosed }) {
  const [form,setForm] = useState(null);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [reason,setReason] = useState("");
  const [reconciled,setReconciled] = useState(false);
  const [includePending,setIncludePending] = useState(false);
  async function prepare() {
    setBusy(true);
    setError("");
    setForm(null);
    setReason("");
    setReconciled(false);
    setIncludePending(false);
    try { setForm(await requestRkap(token,{view:"close-preview",month,lane})); }
    catch (cause) { setError(cause.message); }
    finally { setBusy(false); }
  }
  async function close(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await requestRkap(token,null,{action:"close-month",month,lane,token:form.token,reason,reconciled,includePending});
      setForm(null);
      onClosed();
    } catch (cause) { setError(cause.message); }
    finally { setBusy(false); }
  }
  return <section className="panel rkap-pane">
    <h2>Tutup bulan</h2>
    <button type="button" className="secondary" disabled={busy} onClick={prepare}>
      {report.closes.length ? "Siapkan revisi tutup bulan" : "Siapkan tutup bulan"}
    </button>
    {error && <MessageStrip tone="negative">{error}</MessageStrip>}
    {form && <form onSubmit={close}>
      <p>Seluruh transaksi {rkapLanes[lane]} untuk bulan {month} sampai {form.cutoff} WITA. RKAP v{form.version}, revisi tutup {form.revision}.</p>
      <div className="table-scroll"><table className="data-table"><thead><tr>
        <th>Data penutupan</th><th>Transaksi</th><th>Liter</th><th>Sebelum admin</th><th>Belum dipetakan</th><th>SAP Menyusul</th>
      </tr></thead><tbody>
        <tr><th scope="row">Realisasi terkini</th><td>{show(form.live.count)}</td><td>{show(form.live.liters)}</td>
          <td>{show(form.live.cost,rupiah)}</td><td>{show(form.live.unmapped)}</td><td>{show(form.live.pending)}</td></tr>
        {form.earlier && <tr><th scope="row">Penutupan sebelumnya</th><td>{show(form.earlier.count)}</td>
          <td>{show(form.earlier.liters)}</td><td>{show(form.earlier.cost,rupiah)}</td>
          <td>{show(form.earlier.unmapped)}</td><td>{show(form.earlier.pending)}</td></tr>}
      </tbody></table></div>
      <label className="rkap-check"><input type="checkbox" checked={reconciled} onChange={event => setReconciled(event.target.checked)} />
        Saya sudah mencocokkan total dengan sumber BBM dan memastikan bulan lengkap.
      </label>
      {form.live.pending>0 && <label className="rkap-check">
        <input type="checkbox" checked={includePending} onChange={event => setIncludePending(event.target.checked)} />
        Sertakan transaksi SAP Menyusul dalam angka penutupan ini.
      </label>}
      <div className="rkap-controls">
        <label>Alasan penutupan<input value={reason} maxLength={1000} required onChange={event => setReason(event.target.value)} /></label>
        <button className="primary" disabled={busy || !reconciled || !reason.trim() || form.live.pending>0 && !includePending}>
          {form.revision>1 ? "Simpan revisi penutupan" : "Tutup bulan"}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={() => setForm(null)}>Batalkan</button>
      </div>
    </form>}
  </section>;
}

export default function RkapReport({ session, role, onBack }) {
  const token = session.access_token;
  const [filters,setFilters] = useState(() => ({month:justMonth(witaNow()),lane:"pilot",unit:"",fuel:"",version:"",close:"",exception:""}));
  const [page,setPage] = useState(0);
  const [result,setResult] = useState(null);
  const [epoch,setEpoch] = useState(0);
  const [downloadBusy,setDownloadBusy] = useState(false);
  const [exportError,setExportError] = useState("");
  const [mode,setMode] = useState("department");
  const vehicleView = mode==="vehicle";
  const forecastView = mode==="forecast";
  const detailHeading = useRef(null);
  const focusDetail = useRef(false);
  const attachDetailHeading = useCallback(node => {
    detailHeading.current = node;
    if (node && focusDetail.current) {
      focusDetail.current = false;
      node.focus();
    }
  }, []);
  const queryKey = new URLSearchParams({view:"kpi",...filters,page}).toString();
  const validMonth = /^20\d{2}-(0[1-9]|1[0-2])$/.test(filters.month);
  const report = result?.key === queryKey && result?.epoch === epoch ? result.data : null;
  const error = result?.key === queryKey && result?.epoch === epoch ? result.error : "";
  const optionSource = result?.data ?? result?.options;
  const options = optionSource?.month.slice(0,4) === filters.month.slice(0,4) ? optionSource : null;
  const revisions = options?.lane === filters.lane && options.month.slice(0,7) === filters.month ? options.closes : [];
  const closeInfo = report?.closes.find(item => item.id === report.summary.close_id);
  const selectedClosed = report?.summary.state === "closed";

  useEffect(() => {
    if (!validMonth) return;
    const controller = new AbortController();
    requestRkap(token,Object.fromEntries(new URLSearchParams(queryKey)),undefined,controller.signal).then(data => {
      if (!controller.signal.aborted) setResult({key:queryKey,epoch,data});
    }).catch(cause => {
      if (!controller.signal.aborted) setResult(previous => ({key:queryKey,epoch,error:cause.message,options:previous?.data}));
    });
    return () => controller.abort();
  },[token,queryKey,validMonth,epoch]);

  function change(values) {
    setFilters(old => ({...old,...values}));
    setPage(0);
    setExportError("");
  }
  function chooseMonth(next) {
    change({month:next,close:"",...(next.slice(0,4) !== filters.month.slice(0,4) && {version:""})});
  }
  function drill(values) {
    if (Object.entries(values).every(([key,value]) => filters[key] === value)) {
      detailHeading.current?.focus();
      return;
    }
    focusDetail.current = true;
    change(values);
  }
  async function exportCsv(format) {
    setDownloadBusy(true);
    setExportError("");
    try {
      const file = await requestRkap(token,{view:"kpi",...filters,format,fingerprint:report.fingerprint});
      downloadRkap(file,"rkap-bbm-" + format + "-" + filters.lane + "-" + filters.month + ".csv");
    } catch (cause) { setExportError(cause.message); }
    finally { setDownloadBusy(false); }
  }

  return <section className="bbm" aria-labelledby="rkap-kpi-title">
    <div className="fiori-page-header bbm-page-header"><div className="page-width">
      <div className="fiori-header-top">
        <div><h1 id="rkap-kpi-title">RKAP dan realisasi BBM</h1>
          <p className="page-subtitle">Perbandingan biaya memakai rupiah sebelum admin.</p></div>
        <div className="fiori-header-actions">
          <button type="button" className="secondary" onClick={onBack}>Kembali</button>
          {mode==="department" && <button type="button" className="secondary" disabled={!report || downloadBusy} onClick={() => exportCsv("csv")}>
            <FioriIcon name="download" size={16} /> Unduh KPI CSV
          </button>}
        </div>
      </div>
    </div></div>
    <div className="page-width bbm-body">
      <nav className="segmented-control rkap-heading" aria-label="Tingkat laporan RKAP">
        <button type="button" aria-pressed={mode==="department"} onClick={() => setMode("department")}>Per departemen</button>
        <button type="button" aria-pressed={vehicleView} onClick={() => setMode("vehicle")}>Per kendaraan</button>
        <button type="button" aria-pressed={forecastView} onClick={() => setMode("forecast")}>Prognosa</button>
      </nav>
      <section className="panel rkap-pane rkap-controls" aria-label="Filter RKAP dan realisasi">
        <label>{forecastView?"Periode tahun prognosa":"Periode"}<input type="month" value={filters.month}
          onChange={event => chooseMonth(event.target.value)} /></label>
        <label>Departemen<select value={filters.unit} onChange={event => change({unit:event.target.value})}>
          <option value="">Semua departemen</option><option value="__unmapped__">Belum dipetakan</option>
          {options?.available_units.map(row => <option key={row.code} value={row.code}>{row.label}</option>)}
        </select></label>
        <label>Jenis BBM<select value={filters.fuel} onChange={event => change({fuel:event.target.value})}>
          <option value="">Semua BBM</option>{options?.available_fuels.map(fuel => <option key={fuel}>{fuel}</option>)}
        </select></label>
        <label>Versi RKAP<select value={filters.version} onChange={event => change({version:event.target.value})}>
          <option value="">Otomatis per bulan</option>
          {options?.versions.map(version => <option key={version.id} value={version.id}>v{version.version} · {version.state==="published" ? "Aktif" : "Arsip"}</option>)}
        </select></label>
        {!forecastView && (revisions.length>0 || filters.close) && <label>Revisi penutupan<select value={filters.close}
          onChange={event => change({close:event.target.value})}>
          <option value="">Penutupan terbaru</option>
          {revisions.map(close => <option key={close.id} value={close.id}>Revisi {close.revision}</option>)}
        </select></label>}
      </section>
      {error && <MessageStrip tone="negative" actions={<button className="secondary" onClick={() => setEpoch(old => old+1)}>Muat ulang</button>}>{error}</MessageStrip>}
      {exportError && <MessageStrip tone="negative">{exportError}</MessageStrip>}
      {!report && !error && <p role="status">{validMonth ? "Memuat RKAP dan realisasi…" : "Pilih bulan dan tahun."}</p>}
      {validMonth && forecastView && <RkapForecast key={filters.month.slice(0,4)} session={session} filters={filters} />}
      {report && !forecastView && <>
        <section className="panel rkap-pane">
          <h2>{rkapMonthName(report.month)} · {rkapPeriods[report.summary.state]}</h2>
          <p>{rkapLanes[filters.lane]}{report.summary.cutoff && " · Cutoff " + report.summary.cutoff + " WITA"}
            {report.summary.version == null ? " · Belum ada RKAP terbit" : " · RKAP v" + report.summary.version}
            {closeInfo && " · Revisi tutup " + closeInfo.revision}</p>
          {filters.lane==="sheets" && (closeInfo?.captured_at || report.snapshot?.captured_at) &&
            <p>Salinan {stamp.format(new Date(closeInfo?.captured_at ?? report.snapshot.captured_at))} WITA.</p>}
          {report.range?.first_day && <p>Transaksi tercatat pada tahun terpilih {report.range.first_day} hingga {report.range.last_day}.</p>}
          {!selectedClosed && filters.lane==="pilot" && <p>Angka sementara mencakup transaksi SAP Menyusul.</p>}
          {closeInfo && <p>Ditutup {stamp.format(new Date(closeInfo.closed_at))} WITA. {closeInfo.reason}
            {closeInfo.included_pending && " SAP Menyusul disertakan."}</p>}
          {selectedClosed && report.summary.version_id !== report.summary.close_version &&
            <MessageStrip tone="info">Realisasi mengikuti data penutupan. Perbandingan memakai versi RKAP yang dipilih.</MessageStrip>}
          {report.summary.plan_gross != null && <p>Pagu termasuk admin {show(report.summary.plan_gross,rupiah)}.</p>}
          {!vehicleView && <div className="rkap-kpi-grid">
            <MetricCard label="Liter bulan ini" value={metric(report.summary,false,selectedClosed)} money={false} />
            <MetricCard label="Rupiah bulan ini" value={metric(report.summary,true,selectedClosed)} money />
          </div>}
        </section>
        {vehicleView ? <RkapVehicleReport session={session} filters={filters} period={report.summary} /> : <>
        <section className="panel rkap-pane">
          <h2>Realisasi kumulatif (YTD)</h2>
          {report.ytd.through ? <>
            <p>Sampai {rkapMonthName(report.ytd.through)} · {report.ytd.months_closed} bulan berturut-turut ditutup sejak Januari.</p>
            <div className="rkap-kpi-grid">
              <MetricCard label="Liter YTD" value={metric(report.ytd,false,true)} money={false} />
              <MetricCard label="Rupiah YTD" value={metric(report.ytd,true,true)} money />
            </div>
            <p>Sisa pagu tahun {show(rkapMetric(report.ytd.liters,report.ytd.annual_liters,true).remaining)} liter
              {" · "}{show(rkapMetric(report.ytd.cost,report.ytd.annual_cost,true).remaining,rupiah)}.</p>
          </> : <p>YTD tersedia saat rangkaian bulan yang ditutup dimulai dari Januari.</p>}
        </section>
        <Trend trend={report.trend} month={filters.month} onSelect={chooseMonth} />
        <section className="panel rkap-pane">
          <h2>Departemen RKAP</h2>
          <p>Dampak volume dan tarif dihitung per jenis BBM dengan pagu liter positif.</p>
          <DepartmentTable report={report} onDrill={unit => drill({unit,exception:""})} />
        </section>
        <section className="panel rkap-pane">
          <h2>Rekonsiliasi pemetaan</h2>
          <p>Terpetakan {show(report.summary.liters > 0 ? report.summary.mapped_liters/report.summary.liters : null,percent)} liter
            {" · "}{show(report.summary.cost > 0 ? report.summary.mapped_cost/report.summary.cost : null,percent)} rupiah.
            {" "}Pengecualian mencakup {show(report.summary.exception_liters)} liter dan {show(report.summary.exception_cost,rupiah)}.</p>
          <div className="rkap-controls">
            {Object.entries({unmapped:report.summary.unmapped,no_budget:report.summary.unbudgeted,zero_budget:report.summary.zero_budget})
              .map(([key,count]) => <button type="button" className="secondary" key={key} disabled={!count}
                onClick={() => drill({exception:key})}>{rkapExceptions[key]} ({show(count)})</button>)}
          </div>
        </section>
        <section className="panel rkap-pane">
          <div className="rkap-controls">
            <label>Pengecualian transaksi<select value={filters.exception} onChange={event => change({exception:event.target.value})}>
              <option value="">Semua transaksi</option>
              {Object.entries(rkapExceptions).map(([key,label]) => <option key={key} value={key}>{label}</option>)}
            </select></label>
            <button type="button" className="secondary" disabled={!report.detail_count || downloadBusy}
              onClick={() => exportCsv("transactions")}>Unduh transaksi CSV</button>
          </div>
          <TransactionTable report={report} heading={attachDetailHeading} page={page} setPage={setPage} />
        </section>
        </>}
        {role==="approver" && filters.month<justMonth(witaNow()) &&
          <CloseMonth key={filters.month + filters.lane} token={token} month={filters.month} lane={filters.lane} report={report}
            onClosed={() => {change({close:""}); setEpoch(old => old+1);}} />}
      </>}
    </div>
  </section>;
}
