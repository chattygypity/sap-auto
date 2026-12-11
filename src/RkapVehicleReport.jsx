import React, { useCallback, useEffect, useRef, useState } from "react";
import { MessageStrip } from "./FioriUI.jsx";
import { downloadRkap, requestRkap } from "./rkap-client.js";
import { rkapMetric } from "../shared/rkap-kpi.js";
import { vehicleMappings } from "../shared/rkap-vehicles.js";

const number = new Intl.NumberFormat("id-ID",{maximumFractionDigits:2});
const money = new Intl.NumberFormat("id-ID",{style:"currency",currency:"IDR",maximumFractionDigits:0});
const percent = new Intl.NumberFormat("id-ID",{style:"percent",maximumFractionDigits:1});
const show = (value, format=number) => value==null ? "—" : format.format(value);

function VehicleComparison({ report, onDrill }) {
  const closed = report.state==="closed";
  return <section className="panel rkap-pane">
    <h2>Realisasi per kendaraan</h2>
    <p>Pool dibebankan ke departemen pada transaksi. Rupiah dialokasikan dengan tarif RKAP departemen.</p>
    <p>{show(report.totals.count)} transaksi · {show(report.totals.unresolved)} tanpa padanan nopol · {" "}
      {show(report.totals.unallocated)} terpetakan tanpa alokasi. Realisasi di luar alokasi {show(report.totals.outside_liters)} liter
      {" · "}{show(report.totals.outside_cost,money)}.</p>
    {report.vehicles.length ? <div className="table-scroll"><table className="data-table">
      <thead><tr><th>Kendaraan</th><th>Departemen RKAP</th><th>BBM</th><th>Alokasi liter</th><th>Realisasi liter</th>
        <th>Serapan liter</th><th>Deviasi liter</th><th>Alokasi rupiah</th><th>Realisasi rupiah</th>
        <th>Serapan rupiah</th><th>Deviasi rupiah</th><th>Status alokasi</th></tr></thead>
      <tbody>{report.vehicles.map((row,index) => {
        const liters = rkapMetric(row.liters,row.allocation_liters,closed);
        const cost = rkapMetric(row.cost,row.allocation_cost,closed);
        const mapping = vehicleMappings[row.vehicle_mapping];
        return <tr key={index}>
          <th scope="row"><button type="button" className="secondary" onClick={() => onDrill(row.vehicle_id ?? "unresolved")}>
            {row.plate ?? mapping}</button>{row.label && <div>{row.label}</div>}</th>
          <td>{row.unit_label}</td><td>{row.fuel}</td>
          <td>{show(liters.plan)}</td><td>{show(liters.actual)}</td>
          <td>{show(liters.percentage,percent)}</td><td>{show(liters.delta)}</td>
          <td>{show(cost.plan,money)}</td><td>{show(cost.actual,money)}</td>
          <td>{show(cost.percentage,percent)}</td><td>{show(cost.delta,money)}</td>
          <td>{row.vehicle_id==null ? mapping : row.allocation_liters==null ? "Belum dialokasikan" :
            row.allocation_liters===0 && row.liters>0 ? "Realisasi pada alokasi nol" : "Dialokasikan"}</td>
        </tr>;
      })}</tbody>
    </table></div> : <p>Belum ada alokasi kendaraan atau penyaluran untuk filter ini.</p>}
  </section>;
}

function VehicleBalances({ rows }) {
  return <section className="panel rkap-pane">
    <h2>Rekonsiliasi pagu departemen</h2>
    <p>Alokasi seluruh kendaraan dan sisa pagu pada departemen serta jenis BBM terpilih.</p>
    {rows.length ? <div className="table-scroll"><table className="data-table">
      <thead><tr><th>Departemen</th><th>BBM</th><th>Pagu induk liter</th><th>Alokasi liter</th><th>Belum dialokasikan liter</th>
        <th>Pagu induk rupiah</th><th>Alokasi rupiah</th><th>Belum dialokasikan rupiah</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.unit_code+row.fuel}>
        <th scope="row">{row.label}</th><td>{row.fuel}</td><td>{show(row.liters)}</td><td>{show(row.allocated_liters)}</td>
        <td>{show(row.unallocated_liters)}</td><td>{show(row.rupiah,money)}</td><td>{show(row.allocated_cost,money)}</td>
        <td>{show(row.unallocated_cost,money)}</td>
      </tr>)}</tbody>
    </table></div> : <p>Belum ada pagu induk untuk filter ini.</p>}
  </section>;
}

export default function RkapVehicleReport({ session, filters, period }) {
  const token = session.access_token;
  const [vehicle,setVehicle] = useState("");
  const [page,setPage] = useState(0);
  const [result,setResult] = useState(null);
  const [error,setError] = useState("");
  const [busy,setBusy] = useState(false);
  const [retry,setRetry] = useState(0);
  const focus = useRef(false);
  const heading = useRef(null);
  const attachHeading = useCallback(node => {
    heading.current = node;
    if (node && focus.current) {
      focus.current = false;
      node.focus();
    }
  }, []);
  const {month,lane,unit,fuel} = filters;
  const query = {view:"vehicle-kpi",month,lane,unit,fuel,close:period.close_id??"",version:period.version_id??"",vehicle,page};
  const key = new URLSearchParams(query).toString();
  const report = result?.key===key ? result.data : null;
  const options = result?.data.vehicle_options ?? [];

  useEffect(() => {
    const controller = new AbortController();
    setError("");
    requestRkap(token,Object.fromEntries(new URLSearchParams(key)),undefined,controller.signal).then(data => {
      if (!controller.signal.aborted) setResult({key,data});
    }).catch(cause => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  },[token,key,retry]);

  function choose(next, drill=false) {
    if (drill && next===vehicle) {
      heading.current?.focus();
      return;
    }
    focus.current=drill;
    setVehicle(next);
    setPage(0);
  }
  async function exportCsv(format) {
    setError("");
    setBusy(true);
    try {
      const file = await requestRkap(token,{...query,format,fingerprint:report.fingerprint});
      downloadRkap(file,"rkap-kendaraan-"+format+"-"+lane+"-"+month+".csv");
    } catch (cause) { setError(cause.message); }
    finally { setBusy(false); }
  }

  return <>
    <section className="panel rkap-pane rkap-controls">
      <label>Kendaraan<select value={vehicle} onChange={event => choose(event.target.value)}>
        <option value="">Semua kendaraan</option><option value="unresolved">Nopol perlu diperiksa</option>
        {options.map(row => <option key={row.vehicle_id} value={row.vehicle_id}>{row.plate}{row.label&&" · "+row.label}</option>)}
      </select></label>
      <button type="button" className="secondary" disabled={!report||busy} onClick={() => exportCsv("csv")}>Unduh KPI kendaraan CSV</button>
    </section>
    {error && <MessageStrip tone="negative" actions={<button type="button" className="secondary" disabled={busy}
      onClick={() => setRetry(value => value+1)}>Muat ulang</button>}>{error}</MessageStrip>}
    {!report && !error && <p role="status">Memuat laporan kendaraan…</p>}
    {report && <>
      {report.state==="closed" && !report.frozen && <MessageStrip tone="info">
        Penutupan ini dibuat sebelum pemetaan kendaraan tersedia. Buat revisi penutupan untuk mengesahkan padanan pada periode ini.
      </MessageStrip>}
      <VehicleComparison report={report} onDrill={id => choose(id,true)} />
      <VehicleBalances rows={report.balances} />
      <section className="panel rkap-pane">
        <h2 tabIndex={-1} ref={attachHeading}>Rincian penyaluran kendaraan</h2>
        {report.rows.length ? <>
          <button type="button" className="secondary" disabled={busy} onClick={() => exportCsv("transactions")}>Unduh transaksi kendaraan CSV</button>
          <div className="table-scroll"><table className="data-table">
            <thead><tr><th>Tanggal</th><th>Notifikasi</th><th>Nopol transaksi</th><th>Departemen asal</th><th>Unit kerja</th>
              <th>BBM</th><th>Liter</th><th>Biaya sebelum admin</th><th>Pemetaan</th></tr></thead>
            <tbody>{report.rows.map((row,index) => <tr key={row.id+":"+index}>
              <td>{row.day}</td><td>{row.notif}</td><td>{row.plate||"—"}</td><td>{row.dept}</td><td>{row.unit}</td>
              <td>{row.fuel}</td><td>{show(row.liters)}</td><td>{show(row.cost,money)}</td><td>{vehicleMappings[row.vehicle_mapping]}</td>
            </tr>)}</tbody>
          </table></div>
          {(page>0||report.more) && <nav className="rkap-controls" aria-label="Halaman penyaluran kendaraan">
            <button type="button" className="secondary" disabled={page===0} onClick={() => setPage(page-1)}>Sebelumnya</button>
            <span>Halaman {page+1} · {show(report.detail_count)} transaksi</span>
            <button type="button" className="secondary" disabled={!report.more} onClick={() => setPage(page+1)}>Berikutnya</button>
          </nav>}
        </> : <p>Belum ada transaksi pada filter ini.</p>}
      </section>
    </>}
  </>;
}
