import React, { useEffect, useRef, useState } from "react";
import { MessageStrip } from "./FioriUI.jsx";

const blank = { fuel: "Pertamax", effectiveOn: "", rate: "", reference: "", revision: 0 };
const number = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 2 });
const timestamp = new Intl.DateTimeFormat("id-ID", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Makassar"
});
const date = new Intl.DateTimeFormat("id-ID", { dateStyle: "medium", timeZone: "UTC" });
const showDate = value => date.format(new Date(value + "T00:00:00Z"));

export default function AdminFuelRates({ request, onChange }) {
  const [data, setData] = useState(null);
  const [form, setForm] = useState(blank);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const rateInput = useRef(null);
  const editing = form.revision > 0;

  useEffect(() => {
    const controller = new AbortController();
    request(controller.signal).then(result => {
      if (!controller.signal.aborted) setData(result);
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause.message);
    });
    return () => controller.abort();
  }, [request, attempt]);

  function chooseRate(row) {
    setForm({ fuel: row.fuel, effectiveOn: row.effective_on, rate: String(row.rate),
      reference: row.reference, revision: row.revision });
    setNotice("");
    setError("");
    rateInput.current?.focus();
  }

  async function save(event) {
    event.preventDefault();
    if (pending.current) return;
    pending.current = true;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const result = await request(undefined, { action: "saveFuelRate", ...form });
      setNotice(result.already ? "Tarif ini sudah tersimpan."
        : "Tarif tersimpan. Biaya " + number.format(result.repriced) + " transaksi SAP dihitung ulang.");
      setForm({ ...blank, fuel: form.fuel });
      setAttempt(value => value + 1);
      onChange();
    } catch (cause) {
      setError(cause.message);
      if (cause.status === 409) setAttempt(value => value + 1);
    } finally {
      setSaving(false);
      pending.current = false;
    }
  }

  const setField = event => {
    const { name, value } = event.currentTarget;
    setForm(old => ({ ...old, [name]: value }));
  };

  return <section className="panel admin-data-panel" aria-labelledby="fuel-rate-title" aria-busy={saving || (!data && !error)}>
    <h2 id="fuel-rate-title">Tarif BBM</h2>
    <p>Tambah tarif setiap kali harga berubah. Tarif berlaku mulai tanggal yang dipilih (WITA) hingga sehari sebelum tarif berikutnya.</p>
    <p>Gunakan Koreksi untuk memperbaiki tarif atau rujukan pada tanggal yang sama. Perubahan menghitung ulang biaya transaksi SAP otomatis dalam periode tersebut.</p>
    {error && <MessageStrip tone="negative" role="alert" actions={!data &&
      <button type="button" className="secondary" onClick={() => { setError(""); setAttempt(value => value + 1); }}>Coba lagi</button>
    }>{error}</MessageStrip>}
    {notice && <MessageStrip tone="positive" role="status">{notice}</MessageStrip>}
    {data ? <>
      <form className="admin-data-filters" onSubmit={save}>
        <label>Jenis BBM
          <select name="fuel" value={form.fuel} onChange={setField} disabled={editing || saving}>
            <option>Pertamax</option><option>Dexlite</option>
          </select>
        </label>
        <label>Tanggal mulai berlaku
          <input name="effectiveOn" required type="date" min="2000-01-01" max="2099-12-31"
            value={form.effectiveOn} onChange={setField} readOnly={editing} disabled={saving} />
        </label>
        <label>Tarif (Rp/liter)
          <input ref={rateInput} name="rate" required type="number" min="0.01" max="1000000000" step="0.01"
            value={form.rate} onChange={setField} disabled={saving} />
        </label>
        <label>Rujukan resmi
          <input name="reference" required maxLength={300} placeholder="Nomor surat atau tautan pengumuman"
            value={form.reference} onChange={setField} disabled={saving} />
        </label>
        <button className="primary" disabled={saving}>{saving ? "Menyimpan…" : editing ? "Simpan koreksi" : "Tambah tarif"}</button>
        {editing && <button type="button" className="secondary" disabled={saving} onClick={() => setForm(blank)}>Batal koreksi</button>}
      </form>
      {data.rates.length ? <div className="scroll" tabIndex={0} aria-label="Jadwal tarif BBM">
        <table>
          <thead><tr><th>Jenis BBM</th><th>Berlaku mulai</th><th>Tarif berikutnya</th><th>Rp/liter</th><th>Rujukan</th><th>Tindakan</th></tr></thead>
          <tbody>{data.rates.map(row => <tr key={row.fuel + row.effective_on}>
            <td>{row.fuel}</td><td>{showDate(row.effective_on)}</td>
            <td>{row.next_effective_on ? showDate(row.next_effective_on) : "—"}</td>
            <td>{number.format(row.rate)}</td><td>{row.reference}</td>
            <td><button type="button" className="secondary" disabled={saving} onClick={() => chooseRate(row)}
              aria-label={"Koreksi " + row.fuel + " mulai " + showDate(row.effective_on)}>Koreksi</button></td>
          </tr>)}</tbody>
        </table>
      </div> : <p>Belum ada jadwal tarif BBM.</p>}
      {data.history.length > 0 && <details>
        <summary>Riwayat perubahan tarif</summary>
        <div className="scroll" tabIndex={0} aria-label="Riwayat perubahan tarif BBM">
          <table>
            <thead><tr><th>Diubah (WITA)</th><th>Jenis BBM</th><th>Mulai berlaku</th><th>Tarif lama</th><th>Tarif baru</th><th>Rujukan</th><th>Transaksi dihitung ulang</th></tr></thead>
            <tbody>{data.history.map(row => <tr key={row.id}>
              <td>{timestamp.format(new Date(row.recorded_at))}</td><td>{row.fuel}</td><td>{showDate(row.effective_on)}</td>
              <td>{row.previous ? number.format(row.previous.rate) : "—"}</td><td>{number.format(row.current_value.rate)}</td>
              <td>{row.current_value.reference}</td><td>{number.format(row.repriced)}</td>
            </tr>)}</tbody>
          </table>
        </div>
      </details>}
    </> : !error && <p role="status">Memuat jadwal tarif…</p>}
  </section>;
}

