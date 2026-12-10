import React, { useEffect, useState } from "react";
import { counts, requestIw29 } from "./iw29-client.js";
import { MessageStrip } from "./FioriUI.jsx";

const time = new Intl.DateTimeFormat("id-ID", {
  timeZone: "Asia/Makassar", dateStyle: "medium", timeStyle: "short"
});

export function ReceiptSummary({ receipt }) {
  return <div className="receipt">
    <div className="receipt-head">
      <strong>{receipt.archived_at ? "Batch IW29 diarsipkan"
        : receipt.reprocessed ? "File diproses ulang" : receipt.already ? "File sudah pernah diimpor" : "Impor selesai"}</strong>
      <p>{receipt.file_name}</p>
      {receipt.imported_at && <small>Diimpor {time.format(new Date(receipt.imported_at))} WITA</small>}
      {receipt.id && <small className="receipt-id mono-inline">Tanda terima {receipt.id}</small>}
    </div>
    {receipt.archived_at && <p>Admin Data dapat memulihkan batch ini dari Administrasi.</p>}
    {receipt.counts.eligible === 0 && <p>Tidak ada baris dengan SysStatus NOPR ORAS atau NOCO ORAS.</p>}
    <dl>{Object.entries(counts).map(([key, label]) =>
      <div key={key}><dt>{label}</dt><dd className="numeric">{receipt.counts[key] ?? "—"}</dd></div>)}</dl>
  </div>;
}

export default function JobReceipt({ session, id }) {
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState(null);

  useEffect(() => {
    if (!open) return;
    let current = true;
    const query = new URLSearchParams({ view: "imports", receipt: id });
    requestIw29(session, "?" + query).then(({ rows }) => {
      if (current) setResult(rows.length ? { receipt: rows[0] } : { error: "Tanda terima tidak ditemukan." });
    }).catch((cause) => { if (current) setResult({ error: cause.message }); });
    return () => { current = false; };
  }, [open, session, id, attempt]);

  return <details className="job-receipt" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>Lihat tanda terima impor</summary>
    {!result && <p role="status">Memuat tanda terima…</p>}
    {result?.error && <MessageStrip tone="negative" role="alert" actions={
      <button type="button" className="secondary" onClick={() => {
        setResult(null); setAttempt((old) => old + 1);
      }}>Coba lagi</button>
    }>{result.error}</MessageStrip>}
    {result?.receipt && <div aria-live="polite"><ReceiptSummary receipt={result.receipt} /></div>}
  </details>;
}
