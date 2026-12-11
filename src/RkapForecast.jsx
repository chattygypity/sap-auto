import React, { useEffect, useState } from "react";
import { MessageStrip } from "./FioriUI.jsx";
import { downloadRkap, requestRkap } from "./rkap-client.js";
import { rkapLanes, rkapMonthName } from "../shared/rkap-kpi.js";
import { forecastHistoryStatuses, forecastRates, forecastStatuses } from "../shared/rkap-forecast.js";

const decimal = new Intl.NumberFormat("id-ID",{maximumFractionDigits:2});
const money = new Intl.NumberFormat("id-ID",{style:"currency",currency:"IDR",maximumFractionDigits:0});
const pct = new Intl.NumberFormat("id-ID",{style:"percent",maximumFractionDigits:1});
const dateWita = new Intl.DateTimeFormat("en-CA",{year:"numeric",month:"2-digit",timeZone:"Asia/Makassar"});
const amount = (value,format=decimal) => value==null ? "—" : format.format(value);
const minus = (a,b) => a==null || b==null ? null : a-b;

function lastCompleteMonth() {
  const parts = dateWita.formatToParts(new Date());
  const year = Number(parts.find(part=>part.type==="year").value);
  const month = Number(parts.find(part=>part.type==="month").value);
  return new Date(Date.UTC(year,month-2,1)).toISOString().slice(0,7);
}

function AssumptionEditor({ month,input,fields,params,token,onSaved }) {
  const [values,setValues] = useState({
    observed_days:input?.observed_days??"",planned_activity:input?.planned_activity??"",tariff:input?.tariff??""
  });
  const [error,setError] = useState("");
  const [saving,setSaving] = useState(false);
  async function save(event) {
    event.preventDefault();
    setError("");
    setSaving(true);
    try {
      await requestRkap(token,null,{action:"forecast-input",...params,month:month.slice(0,7),revision:input?.revision??0,
        ...Object.fromEntries(Object.entries(values).map(([key,value])=>[key,value===""?null:Number(value)]))});
      onSaved();
    } catch (cause) { setError(cause.message); }
    finally { setSaving(false); }
  }
  return <details>
    <summary>Ubah {rkapMonthName(month)}</summary>
    {error && <MessageStrip tone="negative">{error}</MessageStrip>}
    <form className="rkap-controls" onSubmit={save}>
      {fields.map(({key,label,min=0,max,step})=><label key={key}>{label}
        <input type="number" min={min} max={max} step={step} value={values[key]} disabled={saving}
          onChange={event=>setValues(old=>({...old,[key]:event.target.value}))} />
      </label>)}
      <button type="submit" className="primary" disabled={saving}>{saving?"Menyimpan…":"Simpan asumsi"}</button>
    </form>
  </details>;
}

function Backtest({ value }) {
  return <section className="panel rkap-pane">
    <h2>Uji balik</h2>
    <p>Setiap bulan uji memakai tiga bulan layak yang lebih awal. Aktivitas aktual bulan uji dipakai sebagai pengali untuk menguji laju konsumsi dan tarif historis.</p>
    {!value.rows.length ? <p>Belum ada bulan uji dengan tiga bulan pelatihan sebelumnya.</p> : <>
      <div className="table-scroll"><table className="data-table">
        <thead><tr><th>Ukuran</th><th>Galat absolut rata-rata</th><th>Bias rata-rata</th><th>WAPE</th><th>Bias (%)</th></tr></thead>
        <tbody>{[["Liter",value.liters,decimal],["Rupiah",value.cost,money]].map(([label,row,format])=>
          <tr key={label}><th scope="row">{label}</th><td>{amount(row.mae,format)}</td><td>{amount(row.bias,format)}</td>
            <td>{amount(row.wape,pct)}</td><td>{amount(row.bias_pct,pct)}</td></tr>)}</tbody>
      </table></div>
      <div className="table-scroll"><table className="data-table">
        <thead><tr><th>Bulan uji</th><th>Bulan pelatihan</th><th>Aktual liter</th><th>Estimasi liter</th>
          <th>Aktual rupiah</th><th>Estimasi rupiah</th></tr></thead>
        <tbody>{value.rows.map(row=><tr key={row.month}><th scope="row">{rkapMonthName(row.month)}</th>
          <td>{row.training.map(rkapMonthName).join(", ")}</td><td>{amount(row.actual_liters)}</td><td>{amount(row.forecast_liters)}</td>
          <td>{amount(row.actual_cost,money)}</td><td>{amount(row.forecast_cost,money)}</td></tr>)}</tbody>
      </table></div>
      <p>Bias positif berarti estimasi rata-rata melebihi realisasi. WAPE membagi total galat absolut dengan total realisasi absolut.</p>
    </>}
  </section>;
}

export default function RkapForecast({ session,filters }) {
  const token = session.access_token;
  const year = filters.month.slice(0,4);
  const maxCutoff = [lastCompleteMonth(),year+"-12"].sort()[0];
  const minCutoff = String(Number(year)-1)+"-01";
  const [cutoff,setCutoff] = useState(maxCutoff);
  const [level,setLevel] = useState("department");
  const [vehicle,setVehicle] = useState("");
  const [fleet,setFleet] = useState(null);
  const [fleetError,setFleetError] = useState("");
  const [result,setResult] = useState(null);
  const [epoch,setEpoch] = useState(0);
  const [download,setDownload] = useState({busy:false,error:""});
  const perVehicle = level==="vehicle";
  const scope = {lane:filters.lane,unit:filters.unit,fuel:filters.fuel,vehicle:perVehicle?vehicle:""};
  const params = {view:"forecast",...scope,year,cutoff,version:filters.version};
  const readyScope = filters.unit && filters.unit!=="__unmapped__" && ["PERTAMAX","DEXLITE"].includes(filters.fuel) &&
    (!perVehicle || filters.lane==="pilot" && vehicle) && /^\d{4}-\d{2}$/.test(cutoff) && cutoff>=minCutoff && cutoff<=maxCutoff;
  const key = new URLSearchParams(params).toString();
  const report = result?.key===key ? result.data : null;
  const error = result?.key===key ? result.error : "";

  useEffect(()=>{
    if (!perVehicle || filters.lane!=="pilot") return;
    const controller = new AbortController();
    requestRkap(token,{view:"vehicle-master"},undefined,controller.signal).then(value=>{
      if (!controller.signal.aborted) setFleet(value.vehicles);
    }).catch(cause=>{ if (!controller.signal.aborted) setFleetError(cause.message); });
    return ()=>controller.abort();
  },[perVehicle,filters.lane,token]);
  useEffect(()=>{
    if (!readyScope) return;
    const controller = new AbortController();
    requestRkap(token,Object.fromEntries(new URLSearchParams(key)),undefined,controller.signal)
      .then(data=>{if (!controller.signal.aborted) setResult({key,data});})
      .catch(cause=>{if (!controller.signal.aborted) setResult({key,error:cause.message});});
    return ()=>controller.abort();
  },[token,key,readyScope,epoch]);

  async function exportCsv() {
    setDownload({busy:true,error:""});
    try {
      const blob = await requestRkap(token,{...params,format:"csv",fingerprint:report.fingerprint});
      downloadRkap(blob,"prognosa-bbm-"+year+".csv");
      setDownload({busy:false,error:""});
    } catch (cause) { setDownload({busy:false,error:cause.message}); }
  }

  const canEdit = report?.role==="planner";
  const model = report?.calibration;
  const plannedFields = [
    {key:"planned_activity",label:perVehicle?"Rencana km":"Rencana hari operasi",max:perVehicle?1000000:31,step:perVehicle?0.001:1},
    {key:"tariff",label:"Tarif rencana Rp/L",min:0.01,max:10000000,step:0.01}
  ];
  const actualFields = [{key:"observed_days",label:"Hari operasi aktual",max:31,step:1}];
  const changed = () => setEpoch(value=>value+1);

  return <>
    <section className="panel rkap-pane">
      <h2>Prognosa BBM {year}</h2>
      <div className="rkap-controls">
        <label>Metode<select value={level} onChange={event=>setLevel(event.target.value)}>
          <option value="department">Departemen · hari operasi</option>
          <option value="vehicle">Kendaraan · odometer</option>
        </select></label>
        <label>Batas data<input type="month" min={minCutoff} max={maxCutoff} value={cutoff}
          onChange={event=>setCutoff(event.target.value)} /></label>
        {perVehicle && filters.lane==="pilot" && <label>Kendaraan<select value={vehicle} onChange={event=>setVehicle(event.target.value)}>
          <option value="">Pilih kendaraan</option>
          {fleet?.map(row=><option key={row.id} value={row.id}>
            {row.plates[0]?.plate??row.master_key}{row.label&&" · "+row.label}
          </option>)}
        </select></label>}
        <button type="button" className="secondary" disabled={!report||download.busy} onClick={exportCsv}>Unduh prognosa CSV</button>
      </div>
      <p>Pilih satu departemen dan satu jenis BBM pada filter laporan. Batas data memakai bulan yang sudah berakhir di WITA.</p>
      {perVehicle && filters.lane!=="pilot" && <MessageStrip tone="info">Pilih Pilot Supabase untuk prognosa berdasarkan kilometer.</MessageStrip>}
      {perVehicle && fleetError && <MessageStrip tone="negative">{fleetError}</MessageStrip>}
      {error && <MessageStrip tone="negative">{error}</MessageStrip>}
      {download.error && <MessageStrip tone="negative">{download.error}</MessageStrip>}
      {readyScope && !report && !error && <p role="status">Memuat prognosa…</p>}
    </section>
    {report && <>
      <section className="panel rkap-pane">
        <h2>Perkiraan akhir tahun</h2>
        <p>{rkapLanes[report.lane]} · Batas {rkapMonthName(report.cutoff)} · {report.version?"RKAP v"+report.version.version:"Pagu RKAP belum tersedia"}</p>
        <p>Realisasi tersedia untuk {report.annual.months_actual} dari {report.annual.months_expected} bulan sampai batas data.
          {" "}Total tahunan tersedia setelah angka 12 bulan lengkap.</p>
        {!report.validated && <MessageStrip tone="info">Estimasi berbasis model memerlukan tiga bulan pelatihan dan setidaknya satu bulan uji yang memenuhi syarat.</MessageStrip>}
        {model && <p>Kalibrasi {model.months.map(rkapMonthName).join(", ")}.
          {" "}{perVehicle?amount(1/model.liters_per_activity)+" km/L":amount(model.liters_per_activity)+" L/hari operasi"}.
          {" "}Tarif efektif historis {amount(model.tariff,money)} per liter.</p>}
        <div className="table-scroll"><table className="data-table">
          <thead><tr><th>Ukuran</th><th>Realisasi tercatat</th><th>Prognosa setahun</th><th>Pagu setahun</th><th>Deviasi prognosa</th></tr></thead>
          <tbody><tr><th scope="row">Liter</th><td>{amount(report.annual.actual_liters)}</td><td>{amount(report.annual.liters)}</td>
            <td>{amount(report.annual.plan_liters)}</td><td>{amount(minus(report.annual.liters,report.annual.plan_liters))}</td></tr>
            <tr><th scope="row">Rupiah sebelum admin</th><td>{amount(report.annual.actual_cost,money)}</td><td>{amount(report.annual.cost,money)}</td>
              <td>{amount(report.annual.plan_cost,money)}</td><td>{amount(minus(report.annual.cost,report.annual.plan_cost),money)}</td></tr></tbody>
        </table></div>
      </section>
      <section className="panel rkap-pane">
        <h2>Realisasi dan estimasi bulanan</h2>
        <p>Isi rencana {perVehicle?"kilometer untuk jenis BBM terpilih":"hari operasi"} per bulan. Jika tarif rencana kosong, estimasi memakai tarif efektif dari kalibrasi.</p>
        <div className="table-scroll"><table className="data-table">
          <thead><tr><th>Bulan</th><th>Status</th><th>RKAP liter</th><th>Liter</th><th>RKAP rupiah</th><th>Rupiah sebelum admin</th>
            <th>{perVehicle?"Km rencana":"Hari rencana"}</th><th>Tarif Rp/L</th>{canEdit&&<th>Asumsi</th>}</tr></thead>
          <tbody>{report.months.map(row=><tr key={row.month}><th scope="row">{rkapMonthName(row.month)}</th>
            <td>{forecastStatuses[row.status]}{row.close_revision!=null&&" · revisi "+row.close_revision}</td>
            <td>{amount(row.plan_liters)}</td><td>{amount(row.liters)}</td><td>{amount(row.plan_cost,money)}</td><td>{amount(row.cost,money)}</td>
            <td>{amount(row.activity)}</td><td>{row.tariff==null?"—":amount(row.tariff)+" · "+forecastRates[row.tariff_source]}</td>
            {canEdit&&<td>{row.month>report.cutoff&&<AssumptionEditor key={String(row.input?.revision??0)} month={row.month}
              input={row.input} fields={plannedFields} params={scope} token={token} onSaved={changed} />}</td>}
          </tr>)}</tbody>
        </table></div>
      </section>
      <section className="panel rkap-pane">
        <h2>Cakupan histori</h2>
        {perVehicle&&<p>Kalibrasi memakai bulan tutup dengan liter terpetakan dan berpasangan penuh dengan odometer terverifikasi.</p>}
        {!report.history.length ? <p>Belum ada bulan tutup pada cakupan ini.</p> : <div className="table-scroll"><table className="data-table">
          <thead><tr><th>Bulan tutup</th><th>Liter</th><th>Rupiah</th><th>{perVehicle?"Km terverifikasi":"Hari operasi aktual"}</th>
            {perVehicle&&<><th>Liter berpasangan</th><th>Perjalanan</th></>}<th>Liter pengecualian pemetaan</th><th>Cakupan model</th>
            {canEdit&&!perVehicle&&<th>Hari operasi</th>}</tr></thead>
          <tbody>{[...report.history].reverse().map(row=><tr key={row.month}><th scope="row">{rkapMonthName(row.month)}</th>
            <td>{amount(perVehicle&&!row.has_vehicle_snapshot?null:row.liters)}</td>
            <td>{amount(perVehicle&&!row.has_vehicle_snapshot?null:row.cost,money)}</td>
            <td>{amount(perVehicle?row.km:row.input?.observed_days)}</td>{perVehicle&&<><td>{amount(row.paired_liters)}</td><td>{amount(row.trips)}</td></>}
            <td>{amount(perVehicle&&!row.has_vehicle_snapshot?null:row.unmapped_liters)}</td>
            <td>{row.eligible?"Layak":forecastHistoryStatuses[row.reason]}</td>
            {canEdit&&!perVehicle&&<td><AssumptionEditor key={String(row.input?.revision??0)} month={row.month} input={row.input}
              fields={actualFields} params={scope} token={token} onSaved={changed} /></td>}
          </tr>)}</tbody>
        </table></div>}
      </section>
      <Backtest value={report.backtest} />
    </>}
  </>;
}
