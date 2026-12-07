import React, { useEffect, useState } from "react";
import { counts, requestIw29 } from "./iw29-client.js";

const time = new Intl.DateTimeFormat("id-ID", {
  timeZone: "Asia/Makassar", dateStyle: "medium", timeStyle: "short"
});

export function ReceiptSummary({ receipt }) {
  return <div className="receipt">
    <strong>{receipt.already ? "File sudah pernah diimpor" : "Impor selesai"}</strong>
    <p>{receipt.file_name}</p>
    {receipt.imported_at && <small>Diimpor {time.format(new Date(receipt.imported_at))} WITA</small>}
    {receipt.id && <small className="receipt-id">Tanda terima {receipt.id}</small>}
    <dl>{Object.entries(counts).map(([key, label]) =>
      <div key={key}><dt>{label}</dt><dd>{receipt.counts[key]}</dd></div>)}</dl>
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
    {result?.error && <>
      <p className="error" role="alert">{result.error}</p>
      <button type="button" className="secondary" onClick={() => {
        setResult(null); setAttempt((old) => old + 1);
      }}>Coba lagi</button>
    </>}
    {result?.receipt && <div aria-live="polite"><ReceiptSummary receipt={result.receipt} /></div>}
  </details>;
}
