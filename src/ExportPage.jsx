import React, { useRef, useState } from "react";
import Companion from "./Companion.jsx";
import { ReceiptSummary } from "./ExportReceipt.jsx";
import { requestIw29 } from "./iw29-client.js";
import { FioriIcon, MessageStrip } from "./FioriUI.jsx";

const xlsxType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const maxFileSize = 10 * 1024 * 1024;
const kbFormat = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 1 });

function validFile(file) {
  return file && file.name.toLowerCase().endsWith(".xlsx") && file.size > 0 && file.size <= maxFileSize;
}

function fileSizeLabel(bytes) {
  return bytes >= 1024 * 1024
    ? kbFormat.format(bytes / (1024 * 1024)) + " MiB"
    : kbFormat.format(bytes / 1024) + " KiB";
}

function Upload({ session, supabase, onReceipt }) {
  const storageKey = "iw29:pending:" + session.user.id;
  const [file, setFile] = useState(null);
  const [pending, setPending] = useState(() => {
    try {
      const value = JSON.parse(localStorage.getItem(storageKey));
      return value?.uploadId && value?.name ? value : null;
    } catch { return null; }
  });
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState(null);
  const input = useRef(null);
  const inFlight = useRef(false);

  function remember(value) {
    setPending(value);
    try {
      if (value) localStorage.setItem(storageKey, JSON.stringify(value));
      else localStorage.removeItem(storageKey);
    } catch {
      // The recovery action remains available in this tab when storage is unavailable.
    }
  }

  async function submit(event, resume = false) {
    event.preventDefault();
    if (inFlight.current || (resume && !pending)) return;
    inFlight.current = true;
    setError("");
    setReceipt(null);
    setMessage(resume ? "Memeriksa hasil impor…" : "Menyiapkan unggahan…");
    try {
      let target = pending;
      if (!resume) {
        if (!validFile(file)) throw new Error("Pilih file XLSX IW29 berukuran lebih dari 0 hingga 10 MiB.");
        const prepared = await requestIw29(session, "", { action: "prepare", name: file.name, size: file.size });
        target = { uploadId: prepared.uploadId, name: file.name };
        remember(target);
        setMessage("Mengunggah XLSX…");
        const { error: uploadError } = await supabase.storage.from("iw29-private")
          .uploadToSignedUrl(prepared.path, prepared.token, new Blob([file], { type: xlsxType }), { contentType: xlsxType, upsert: false });
        if (uploadError) throw new Error("Unggahan belum terkonfirmasi. Periksa hasil atau unggah ulang file yang sama.");
      }
      setMessage("Membaca dan mencatat hasil IW29…");
      const result = await requestIw29(session, "", { action: "process", uploadId: target.uploadId });
      remember(null);
      setReceipt(result);
      if (!resume || file?.name === target.name) {
        setFile(null);
        if (input.current) input.current.value = "";
      }
      onReceipt();
    } catch (cause) { setError(cause.message); }
    finally {
      inFlight.current = false;
      setMessage("");
    }
  }

  return <section className="panel export-upload" aria-labelledby="upload-title">
    <h2 id="upload-title">Unggah XLSX manual</h2>
    <p id="upload-help">Pilih XLSX asli dari Laporan lokal SAP-AUTO Portable. Maksimal 10 MiB.</p>
    {pending && !message && <MessageStrip tone="critical" title="Unggahan perlu diperiksa" className="export-strip" actions={
      <button className="secondary" type="button" disabled={Boolean(message)} onClick={(event) => submit(event, true)}>Periksa hasil</button>
    }>
      <p>{pending.name}. Periksa hasil untuk melanjutkan. Jika file belum tersedia di server, unggah ulang XLSX asli.</p>
    </MessageStrip>}
    <form className="export-upload-form" onSubmit={submit}>
      <label className={"fiori-dropzone" + (file ? " has-file" : "")}>
        <input ref={input} className="sr-only" type="file" accept=".xlsx" required disabled={Boolean(message)} aria-describedby="upload-help"
          onChange={(event) => {
            const selected = event.target.files[0];
            setFile(selected ?? null);
            setError(selected && !validFile(selected) ? "Pilih file XLSX IW29 berukuran lebih dari 0 hingga 10 MiB." : "");
            setReceipt(null);
          }} />
        <span className="fiori-dropzone-icon" aria-hidden="true"><FioriIcon name="upload" size={22} /></span>
        <span className="fiori-dropzone-title">{file ? file.name : "Pilih file XLSX IW29"}</span>
        <span className="fiori-dropzone-meta">{file ? fileSizeLabel(file.size) + " · Klik untuk ganti file" : "Format .xlsx · Maksimal 10 MiB"}</span>
      </label>
      <button className="secondary" disabled={!validFile(file) || Boolean(message)}>Impor file</button>
    </form>
    {message && <MessageStrip tone="info" className="export-strip">{message}</MessageStrip>}
    {error && <MessageStrip tone="negative" role="alert" className="export-strip">{error}</MessageStrip>}
    {receipt && <div aria-live="polite"><ReceiptSummary receipt={receipt} /></div>}
  </section>;
}

export default function ExportPage({ session, supabase, onImport, hidden }) {
  return <section hidden={hidden} className="export-page" aria-labelledby="export-title">
    <div className="fiori-page-header">
      <div className="page-width">
        <div className="fiori-header-top">
          <div>
            <h1 id="export-title">Ekspor SAP</h1>
            <p className="page-subtitle">Jalankan ekspor IW29 melalui Pendamping Windows atau unggah file XLSX lokal.</p>
          </div>
        </div>
      </div>
    </div>
    <div className="page-width export-body">
      <Companion session={session} onImport={onImport}>
        <Upload session={session} supabase={supabase} onReceipt={onImport} />
      </Companion>
    </div>
  </section>;
}
