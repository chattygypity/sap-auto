import React, { useRef, useState } from "react";
import { FioriIcon, MessageBox, MessageStrip } from "./FioriUI.jsx";

const maxBytes = 10 * 1024 * 1024;
const decimal = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 6 });
const stamp = new Intl.DateTimeFormat("id-ID", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Makassar"
});
const month = new Intl.DateTimeFormat("id-ID", { month: "long", year: "numeric", timeZone: "UTC" });

function SheetComparison({ preview }) {
  return <>
    <div className="admin-sheet-summary">
      <div>
        <h3>Snapshot yang diperiksa</h3>
        <p>{stamp.format(new Date(preview.capturedAt))} WITA · {decimal.format(preview.rows)} transaksi</p>
      </div>
      <div>
        <h3>Salinan aktif saat diperiksa</h3>
        <p>{preview.currentId
          ? stamp.format(new Date(preview.currentCapturedAt)) + " WITA · " + decimal.format(preview.currentRows) + " transaksi"
          : "Belum ada salinan aktif."}</p>
      </div>
    </div>
    {preview.overlap > 0 && <MessageStrip tone="critical" title="Benturan dengan Supabase">
      <p>{decimal.format(preview.overlap)} realisasi pilot memiliki nomor notifikasi atau order yang sama.
        Periksa keduanya sebelum mengaktifkan salinan.</p>
    </MessageStrip>}
    {preview.blockedReason && <MessageStrip tone="negative">{preview.blockedReason}</MessageStrip>}
    {preview.periods.length > 0 && <div className="scroll admin-sheet-table" tabIndex={0} aria-label="Perbandingan salinan per bulan">
      <table>
        <caption>Rekonsiliasi per bulan</caption>
        <thead>
          <tr><th rowSpan={2} scope="col">Bulan</th><th colSpan={3} scope="colgroup">Salinan aktif</th>
            <th colSpan={3} scope="colgroup">Snapshot yang diperiksa</th></tr>
          <tr>{["Transaksi", "Liter", "Rupiah", "Transaksi", "Liter", "Rupiah"]
            .map((label, index) => <th scope="col" key={index} className="numeric">{label}</th>)}</tr>
        </thead>
        <tbody>{preview.periods.map(record => <tr key={record.period}>
          <th scope="row">{month.format(new Date(record.period + "-01T00:00:00Z"))}</th>
          {[...record.current, ...record.incoming].map((value, index) =>
            <td key={index} className="numeric nowrap-cell">{decimal.format(value)}</td>)}
        </tr>)}</tbody>
      </table>
    </div>}
  </>;
}

export default function AdminReimport({ userId, request, supabase, onOpenExport, onOpenReports }) {
  const storageKey = "bbm:pending-sheet-snapshot:" + userId;
  const [pending, setPending] = useState(() => {
    try { return localStorage.getItem(storageKey); } catch { return null; }
  });
  const [file, setFile] = useState(null);
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [needsReview, setNeedsReview] = useState(false);
  const input = useRef(null);
  const inFlight = useRef(false);
  const validFile = file && file.name.toLowerCase().endsWith(".json") && file.size > 0 && file.size <= maxBytes;

  function remember(id) {
    setPending(id);
    try {
      if (id) localStorage.setItem(storageKey, id);
      else localStorage.removeItem(storageKey);
    } catch {
      // Resume remains available for the current tab.
    }
  }

  async function run(message, operation) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(message);
    setError("");
    try { await operation(); }
    catch (error) {
      setError(error.message);
      if (error.status === 409) setNeedsReview(true);
    } finally {
      inFlight.current = false;
      setBusy("");
    }
  }

  async function inspect(id) {
    const result = await request({ action: "sheetsPreview", id });
    setPreview(result);
    setNeedsReview(false);
    if (result.active) remember(null);
  }

  function submit(event) {
    event.preventDefault();
    if (!validFile) return;
    run("Menyiapkan dan memeriksa snapshot…", async () => {
      setPreview(null);
      const { id, path, token } = await request({ action: "sheetsPrepare", size: file.size });
      remember(id);
      const { error } = await supabase.storage.from("bbm-snapshot-private")
        .uploadToSignedUrl(path, token, new Blob([file], { type: "application/json" }),
          { contentType: "application/json", upsert: false });
      if (error) throw new Error("Unggahan belum terkonfirmasi. Periksa ulang snapshot atau unggah file lagi.");
      await inspect(id);
      setFile(null);
      if (input.current) input.current.value = "";
    });
  }

  function publish() {
    setConfirm(false);
    run("Mengaktifkan salinan…", async () => {
      const result = await request({ action: "sheetsPublish", id: preview.id, currentId: preview.currentId,
        overlap: preview.overlap });
      setPreview(result);
      remember(null);
    });
  }

  return <>
    <section className="panel admin-data-panel" aria-labelledby="reimport-sap">
      <h2 id="reimport-sap">Impor ulang dari SAP</h2>
      <p>Ekspor IW29 lewat Pendamping Windows atau unggah XLSX asli. Periksa jumlah kandidat,
        revisi, dan baris identik pada tanda terima.</p>
      {onOpenExport ? <div className="fiori-header-actions"><button className="secondary" type="button" onClick={onOpenExport}>
        <FioriIcon name="external" /> Buka Ekspor SAP
      </button></div> : <p>Akses Reviewer diperlukan untuk menjalankan ekspor atau mengunggah IW29.</p>}
    </section>
    <section className="panel admin-data-panel" aria-labelledby="reimport-sheets" aria-busy={Boolean(busy)}>
      <h2 id="reimport-sheets">Segarkan salinan Google Sheets</h2>
      <p>Pilih snapshot JSON dari <code>sap_bbm_snapshot.py</code> yang membaca <code>Source_Harian</code> dan master BBM.</p>
      <form className="admin-data-filters admin-sheet-upload" onSubmit={submit}>
        <label>File snapshot BBM
          <input type="file" ref={input} accept=".json,application/json" disabled={Boolean(busy)}
            onChange={event => {
              const value = event.target.files[0] ?? null;
              setFile(value);
              setError(value && (!value.name.toLowerCase().endsWith(".json") || !value.size || value.size > maxBytes)
                ? "Pilih file JSON snapshot BBM maksimal 10 MiB." : "");
            }} />
        </label>
        <button className="primary" disabled={!validFile || Boolean(busy)}>Periksa snapshot</button>
      </form>
      {busy && <p role="status">{busy}</p>}
      {error && <MessageStrip tone="negative">{error}</MessageStrip>}
      {pending && !busy && (!preview || needsReview) && <div className="fiori-header-actions">
        <button className="secondary" type="button" onClick={() => run("Memeriksa ulang snapshot…", () => inspect(pending))}>
          Periksa ulang snapshot
        </button>
      </div>}
      {preview && <>
        {preview.active && <MessageStrip tone="positive" title="Snapshot ini aktif di laporan BBM.">
          {onOpenReports && <button type="button" className="secondary" onClick={onOpenReports}>Buka Laporan BBM</button>}
        </MessageStrip>}
        <SheetComparison preview={preview} />
        {!preview.active && !preview.blockedReason && <div className="fiori-header-actions">
          <button type="button" className="primary" disabled={Boolean(busy) || needsReview}
            onClick={() => setConfirm(true)}>Aktifkan salinan</button>
        </div>}
      </>}
    </section>
    <MessageBox open={confirm} title="Aktifkan salinan Sheets"
      message="Gunakan snapshot yang sudah direkonsiliasi sebagai salinan aktif di laporan BBM."
      confirmLabel="Aktifkan" onConfirm={publish} onCancel={() => setConfirm(false)} />
  </>;
}
