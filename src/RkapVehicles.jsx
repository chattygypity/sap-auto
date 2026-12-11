import React, { useEffect, useState } from "react";
import { MessageStrip } from "./FioriUI.jsx";
import { requestRkap } from "./rkap-client.js";

const months = ["Jan","Feb","Mar","Apr","Mei","Jun","Jul","Agu","Sep","Okt","Nov","Des"];
const amount = new Intl.NumberFormat("id-ID",{maximumFractionDigits:9});
const money = new Intl.NumberFormat("id-ID",{style:"currency",currency:"IDR",maximumFractionDigits:0});
const date = new Intl.DateTimeFormat("en-CA",{year:"numeric",month:"2-digit",day:"2-digit",timeZone:"Asia/Makassar"});
const number = (value, formatter=amount) => value == null ? "—" : formatter.format(value);
const vehicleName = row => row.plate + (row.label ? " · " + row.label : "");
const first = value => value ?? [];

export function RkapVehicleMaster({ token, onChange }) {
  const [data,setData] = useState(null);
  const [pending,setPending] = useState(false);
  const [error,setError] = useState("");
  const [message,setMessage] = useState("");
  const [epoch,setEpoch] = useState(0);
  const [form,setForm] = useState({operation:"add",master:"",vehicle:"",plate:"",from:date.format(),until:""});
  const rows = first(data?.vehicles);
  const candidates = first(data?.candidates);
  const registered = new Set(rows.map(row => row.master_key));
  const candidateCount = candidates.reduce((map, item) => map.set(item.master_key,(map.get(item.master_key)??0)+1),new Map());

  useEffect(() => {
    const controller = new AbortController();
    requestRkap(token,{view:"vehicle-master"},undefined,controller.signal).then(value => {
      if (!controller.signal.aborted) setData(value);
    }).catch(cause => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  },[token,epoch]);

  function update(next) { setForm(old => ({...old,...next})); }
  function reset() {
    setForm({operation:"add",master:"",vehicle:"",plate:"",from:date.format(),until:""});
  }
  function select(operation, vehicle, previous) {
    setError("");
    setMessage("");
    setForm({operation,vehicle:vehicle.id,previous:previous.id,plate:"",from:date.format(),until:"",
      oldPlate:previous.plate,oldFrom:previous.valid_from});
  }
  async function save(event) {
    event.preventDefault();
    setPending(true);
    setError("");
    setMessage("");
    try {
      await requestRkap(token,null,{action:"vehicle-plate",...form});
      setEpoch(value => value+1);
      reset();
      onChange();
      setMessage("Riwayat nopol disimpan.");
    } catch (cause) { setError(cause.message); }
    finally { setPending(false); }
  }

  return <section className="panel rkap-pane">
    <h2>Riwayat nopol kendaraan</h2>
    <p>Pilih kendaraan dari master BBM. Saat pelat berubah, gunakan identitas yang sama dan isi tanggal mulai pelat baru.</p>
    {error && <MessageStrip tone="negative">{error}</MessageStrip>}
    {message && <MessageStrip tone="positive">{message}</MessageStrip>}
    {!data && <p role="status">Memuat master kendaraan…</p>}
    {data && <>
      <form className="rkap-controls" onSubmit={save}>
        {form.operation==="add" && <>
          <label>Kendaraan terdaftar<select value={form.vehicle} onChange={event => update({vehicle:event.target.value,master:"",plate:""})}>
            <option value="">Daftarkan dari master BBM</option>
            {rows.map(row => <option key={row.id} value={row.id}>{row.master_key}{row.label && " · " + row.label}</option>)}
          </select></label>
          {!form.vehicle && <label>Master kendaraan BBM<select value={form.master} required
            onChange={event => {
              const candidate = candidates.find(row => row.master_key===event.target.value);
              update({master:event.target.value,plate:candidate?.plate ?? ""});
            }}><option value="">Pilih kendaraan</option>{candidates.map((row,index) =>
              <option key={index} value={row.master_key} disabled={registered.has(row.master_key) || candidateCount.get(row.master_key)>1}>
                {vehicleName(row)}{row.plate_count>1 && " · nopol ganda di master"}
              </option>)}
          </select></label>}
        </>}
        {form.operation==="replace" && <p>Nopol asal {form.oldPlate}</p>}
        {form.operation==="end" ? <p>Akhiri nopol {form.oldPlate} yang berlaku sejak {form.oldFrom}.</p> : <>
          <label>Nopol definitif<input value={form.plate} required maxLength={40} onChange={event => update({plate:event.target.value})} /></label>
          <label>Mulai berlaku<input type="date" value={form.from} required onChange={event => update({from:event.target.value})} /></label>
        </>}
        <label>Berlaku sampai sebelum<input type="date" value={form.until} required={form.operation==="end"}
          onChange={event => update({until:event.target.value})} /></label>
        <button className="primary" disabled={pending}>{form.operation==="end" ? "Akhiri nopol" : "Simpan nopol"}</button>
        {form.operation!=="add" && <button type="button" className="secondary" disabled={pending} onClick={reset}>Batalkan</button>}
      </form>
      {rows.length ? <div className="table-scroll"><table className="data-table">
        <thead><tr><th>ID master BBM</th><th>Kendaraan</th><th>Nopol</th><th>Mulai</th><th>Akhir eksklusif</th><th>Tindakan</th></tr></thead>
        <tbody>{rows.flatMap(row => row.plates.map(plate => <tr key={plate.id}>
          <td>{row.master_key}</td><td>{row.label}</td><td>{plate.plate}</td><td>{plate.valid_from}</td><td>{plate.valid_until ?? "—"}</td>
          <td>{!plate.valid_until && <>
            <button type="button" className="secondary" disabled={pending} onClick={() => select("replace",row,plate)}>Ganti nopol</button>
            <button type="button" className="secondary" disabled={pending} onClick={() => select("end",row,plate)}>Akhiri</button>
          </>}</td>
        </tr>))}</tbody>
      </table></div> : <p>Belum ada kendaraan terdaftar untuk RKAP.</p>}
    </>}
  </section>;
}

export function RkapVehiclePlans({ token, version, editable, masterRevision, onSaved, onDirty }) {
  const [scope,setScope] = useState({month:"1",unit:version.catalog[0]?.code ?? "",fuel:"PERTAMAX"});
  const [data,setData] = useState(null);
  const [rows,setRows] = useState([]);
  const [vehicle,setVehicle] = useState("");
  const [epoch,setEpoch] = useState(0);
  const [error,setError] = useState("");
  const [message,setMessage] = useState("");
  const [busy,setBusy] = useState(false);
  const [dirty,setDirty] = useState(false);
  const [history,setHistory] = useState("");
  const [proposal,setProposal] = useState(null);
  const query = new URLSearchParams({view:"vehicle-plan",id:version.id,...scope}).toString();
  const scopeData = data?.key===query ? data.value : null;
  const canEdit = editable && scopeData?.state==="draft" && scopeData?.liters!=null && scopeData?.rate!=null;
  const allocated = Number(rows.reduce((sum,row) => sum+(row.liters??0),0).toFixed(9));
  const labels = new Map(first(scopeData?.available).map(row => [row.vehicle_id,row]));
  const remaining = scopeData?.liters == null ? null : Number((scopeData.liters-allocated).toFixed(9));

  useEffect(() => {
    if (dirty) return;
    const controller = new AbortController();
    requestRkap(token,Object.fromEntries(new URLSearchParams(query)),undefined,controller.signal).then(value => {
      if (!controller.signal.aborted) {
        setData({value,key:query});
        setRows(value.rows);
        setDirty(false);
        onDirty(false);
      }
    }).catch(cause => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  },[token,query,version.revision,masterRevision,epoch,onDirty,dirty]);
  useEffect(() => () => onDirty(false),[onDirty]);

  function modify(value) {
    setRows(value);
    setDirty(true);
    onDirty(true);
    setMessage("");
  }
  function filter(update) {
    setError("");
    setProposal(null);
    setVehicle("");
    setScope(old => ({...old,...update}));
  }
  async function run(callback) {
    setBusy(true);
    setError("");
    setMessage("");
    try { await callback(); }
    catch (cause) { setError(cause.message); }
    finally { setBusy(false); }
  }
  function save(event) {
    event.preventDefault();
    return run(async () => {
      await requestRkap(token,null,{action:"vehicle-save",id:version.id,...scope,
        revision:scopeData.revision,rows:rows.map(({vehicle_id,liters}) => ({vehicle_id,liters}))});
      setMessage("Alokasi kendaraan disimpan.");
      setDirty(false);
      onDirty(false);
      setProposal(null);
      setEpoch(old => old+1);
      onSaved();
    });
  }
  function suggest() {
    return run(async () => {
      setProposal(await requestRkap(token,{view:"vehicle-suggestion",id:version.id,...scope,history,lane:"pilot"}));
    });
  }

  return <section className="panel rkap-pane">
    <h2>Alokasi pagu per kendaraan</h2>
    {error && <MessageStrip tone="negative" actions={!dirty && <button type="button" className="secondary" disabled={busy}
      onClick={() => {setError("");setEpoch(old => old+1);}}>Muat ulang</button>}>{error}</MessageStrip>}
    {message && <MessageStrip tone="positive">{message}</MessageStrip>}
    <div className="rkap-controls">
      <label>Bulan alokasi<select value={scope.month} disabled={dirty||busy} onChange={event => filter({month:event.target.value})}>
        {months.map((label,index) => <option key={label} value={String(index+1)}>{label}</option>)}
      </select></label>
      <label>Departemen alokasi<select value={scope.unit} disabled={dirty||busy} onChange={event => filter({unit:event.target.value})}>
        {version.catalog.map(unit => <option key={unit.code} value={unit.code}>{unit.label}</option>)}
      </select></label>
      <label>BBM alokasi<select value={scope.fuel} disabled={dirty||busy} onChange={event => filter({fuel:event.target.value})}>
        <option>PERTAMAX</option><option>DEXLITE</option>
      </select></label>
    </div>
    {scopeData && <>
      <p>Pagu {number(scopeData.liters)} liter · Dialokasikan {number(allocated)} liter · Belum dialokasikan {number(remaining)} liter
        {remaining!=null && " (" + number(remaining*scopeData.rate,money) + ")"}.</p>
      {remaining<0 && <MessageStrip tone="negative">Total alokasi melebihi pagu departemen.</MessageStrip>}
      {canEdit && <>
        <div className="rkap-controls">
          <label>Kendaraan yang berlaku<select value={vehicle} disabled={busy} onChange={event => setVehicle(event.target.value)}>
            <option value="">Pilih kendaraan</option>
            {scopeData.available.filter(row => !rows.some(item => item.vehicle_id===row.vehicle_id))
              .map(row => <option key={row.vehicle_id} value={row.vehicle_id}>{vehicleName(row)}</option>)}
          </select></label>
          <button type="button" className="secondary" disabled={!vehicle||busy} onClick={() => {
            modify([...rows,{...labels.get(vehicle),vehicle_id:vehicle,liters:null}]);
            setVehicle("");
          }}>Tambah alokasi</button>
        </div>
        {!scopeData.available.length && <p>Daftarkan masa berlaku nopol terlebih dahulu.</p>}
      </>}
      <form onSubmit={save}>
        {rows.length ? <div className="table-scroll"><table className="data-table rkap-lines">
          <thead><tr><th>Kendaraan</th><th>Liter alokasi</th><th>Rupiah sebelum admin</th>{canEdit && <th>Tindakan</th>}</tr></thead>
          <tbody>{rows.map(row => <tr key={row.vehicle_id}>
            <th scope="row">{vehicleName(row)}</th>
            <td>{canEdit ? <input type="number" min="0" step="any" required value={row.liters??""}
              disabled={busy} aria-label={"Liter alokasi " + row.plate}
              onChange={event => modify(rows.map(item => item.vehicle_id===row.vehicle_id ?
                {...item,liters:event.target.value===""?null:event.target.valueAsNumber} : item))} /> : number(row.liters)}</td>
            <td>{number(row.liters==null?null:row.liters*scopeData.rate,money)}</td>
            {canEdit && <td><button type="button" className="secondary" disabled={busy}
              aria-label={"Hapus alokasi " + row.plate} onClick={() => modify(rows.filter(item => item.vehicle_id!==row.vehicle_id))}>Hapus</button></td>}
          </tr>)}</tbody>
        </table></div> : <p>Belum ada alokasi kendaraan untuk pagu ini.</p>}
        {canEdit && <div className="rkap-controls">
          <button className="primary" disabled={!dirty||busy||remaining<0||rows.some(row => row.liters==null)}>Simpan alokasi kendaraan</button>
          {dirty && <button type="button" className="secondary" disabled={busy} onClick={() => {
            setRows(scopeData.rows); setDirty(false); onDirty(false); setError(""); setProposal(null);
          }}>Batalkan perubahan alokasi</button>}
        </div>}
      </form>
      {canEdit && <details>
        <summary>Usulan dari histori realisasi</summary>
        <p>Gunakan bulan tutup Pilot Supabase dengan pemetaan kendaraan. Porsi transaksi yang belum terpetakan atau kendaraannya sudah tidak berlaku menjadi sisa pagu.</p>
        <div className="rkap-controls">
          <label>Bulan referensi<input type="month" value={history} onChange={event => {setHistory(event.target.value);setProposal(null);}} /></label>
          <button type="button" className="secondary" disabled={busy||!history} onClick={suggest}>Hitung usulan alokasi</button>
        </div>
        {proposal && <div>
          <p>Referensi {number(proposal.historic_liters)} liter · {proposal.rows.length} kendaraan dengan usulan · Sisa pagu {number(proposal.remaining)} liter.</p>
          {proposal.rows.length>0 && <button type="button" className="secondary" disabled={busy}
            onClick={() => {modify(proposal.rows); setProposal(null);}}>Gunakan usulan untuk baris ini</button>}
        </div>}
      </details>}
    </>}
  </section>;
}
