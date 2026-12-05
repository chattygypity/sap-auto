import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { createClient } from "@supabase/supabase-js";
import Companion from "./Companion.jsx";
import Bbm from "./Bbm.jsx";
import "./style.css";

const url = import.meta.env.VITE_SUPABASE_URL;
const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;
const supabase = url && key ? createClient(url, key) : null;
const counts = { ready: "Siap", review: "Tinjau", other: "Tanpa indikasi", revisions: "Revisi", duplicates: "Identik" };
const xlsxType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const time = new Intl.DateTimeFormat("id-ID", { timeZone: "Asia/Makassar", dateStyle: "medium", timeStyle: "short" });
const decimal = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 6 });
const isoLocal = (date) => date ? date.split("-").reverse().join("/") : "—";

async function request(session, path = "", body) {
  const headers = { Authorization: "Bearer " + session.access_token };
  if (body) headers["Content-Type"] = "application/json";
  const res = await fetch("/api/iw29" + path, { headers, method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(payload.error ?? "Server impor belum bisa dihubungi.");
  return payload;
}

function Login() {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function signIn(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setError("");
    setBusy(true);
    try {
      const { error: authError } = await supabase.auth.signInWithPassword({
        email: form.get("email"), password: form.get("password")
      });
      if (authError) throw new Error("Email atau kata sandi tidak bisa diverifikasi.");
    } catch (cause) {
      setError(cause.message);
    } finally { setBusy(false); }
  }

  return <section className="panel login">
    <h2>Masuk</h2>
    <p>Gunakan akun yang telah diberi akses IW29.</p>
    <form onSubmit={signIn}>
      <label>Email<input name="email" type="email" autoComplete="username" required /></label>
      <label>Kata sandi<input name="password" type="password" autoComplete="current-password" required /></label>
      <button className="primary" disabled={busy}>{busy ? "Memeriksa…" : "Masuk"}</button>
    </form>
    {error && <p className="error" role="alert">{error}</p>}
  </section>;
}

function Receipt({ receipt }) {
  return <section className="receipt" aria-live="polite">
    <strong>{receipt.already ? "File sudah pernah diimpor" : "Impor selesai"}</strong>
    <p>{receipt.file_name}</p>
    <dl>{Object.entries(counts).map(([key, label]) =>
      <div key={key}><dt>{label}</dt><dd>{receipt.counts[key]}</dd></div>)}</dl>
  </section>;
}

function Upload({ session, onReceipt }) {
  const storageKey = "iw29:pending:" + session.user.id;
  const [file, setFile] = useState(null);
  const [pending, setPending] = useState(() => {
    try { return JSON.parse(localStorage.getItem(storageKey)); } catch { return null; }
  });
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState(null);

  function remember(value) {
    setPending(value);
    if (value) localStorage.setItem(storageKey, JSON.stringify(value));
    else localStorage.removeItem(storageKey);
  }

  async function submit(event, resume = false) {
    event.preventDefault();
    setError("");
    setReceipt(null);
    setMessage(resume ? "Memeriksa hasil impor…" : "Menyiapkan unggahan…");
    try {
      let target = pending;
      if (!resume) {
        if (!file || !file.name.toLowerCase().endsWith(".xlsx") || file.size > 10 * 1024 * 1024) {
          throw new Error("Pilih file XLSX IW29 dengan ukuran maksimal 10 MiB.");
        }
        const prepared = await request(session, "", { action: "prepare", name: file.name, size: file.size });
        target = { uploadId: prepared.uploadId, name: file.name };
        remember(target);
        setMessage("Mengunggah XLSX…");
        const { error: uploadError } = await supabase.storage.from("iw29-private")
          .uploadToSignedUrl(prepared.path, prepared.token, new Blob([file], { type: xlsxType }), { contentType: xlsxType, upsert: false });
        if (uploadError) throw new Error("Unggahan belum terkonfirmasi. Periksa hasil atau unggah ulang file yang sama.");
      }
      setMessage("Membaca dan mencatat hasil IW29…");
      const result = await request(session, "", { action: "process", uploadId: target.uploadId });
      remember(null);
      setReceipt(result);
      onReceipt();
    } catch (cause) { setError(cause.message); }
    finally { setMessage(""); }
  }

  return <section className="panel upload" aria-labelledby="upload-title">
    <h2 id="upload-title">Unggah hasil IW29</h2>
    <p>Pilih XLSX asli dari Laporan lokal SAP-AUTO Portable. Maksimal 10 MiB.</p>
    <form onSubmit={submit}>
      <label className="file">File XLSX<input type="file" accept=".xlsx" onChange={(e) => setFile(e.target.files[0])} required /></label>
      <button className="primary" disabled={!file || Boolean(message)}>Impor file</button>
    </form>
    {pending && <div className="recovery">
      <span>Unggahan terakhir · {pending.name}</span>
      <button className="secondary" type="button" disabled={Boolean(message)} onClick={(e) => submit(e, true)}>Periksa hasil</button>
    </div>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert" className="error">{error}</p>}
    {receipt && <Receipt receipt={receipt} />}
  </section>;
}

function ReportTable({ view, rows, openHistory, onRealize }) {
  if (!rows.length) return <p className="empty">Belum ada data untuk ditampilkan.</p>;
  if (view === "imports") return <div className="scroll"><table>
    <thead><tr><th>File / waktu impor WITA</th>{Object.values(counts).map((label) => <th key={label}>{label}</th>)}</tr></thead>
    <tbody>{rows.map((row) => <tr key={row.id}>
      <td><strong>{row.file_name}</strong><small>{time.format(new Date(row.imported_at))}</small></td>
      {Object.keys(counts).map((key) => <td key={key}>{row.counts[key]}</td>)}
    </tr>)}</tbody>
  </table></div>;
  return <div className="scroll"><table>
    <thead><tr><th>Notif / order</th><th>Tanggal SAP</th><th>Jenis / liter</th><th>Status</th><th>Deskripsi SAP</th><th>Waktu ekspor WITA</th></tr></thead>
    <tbody>{rows.map((row) => <tr key={row.snapshot_key}>
      <td>{row.valid_notif && view !== "history" ? <button type="button" className="text-button" onClick={() => openHistory(row.notif)}>{row.notif}</button>
        : <strong>{row.notif || "—"}</strong>}<small>{row.data.order || "—"}</small></td>
      <td>{isoLocal(row.data.day)}</td>
      <td>{row.data.fuel || "—"}<small>{row.data.liters == null ? "—" : decimal.format(row.data.liters) + " L"}</small></td>
      <td><span className={row.status === "SIAP" ? "badge ready" : "badge"}>{row.indication ? row.status : "TANPA INDIKASI"}</span>
        {row.reason && <small>{row.reason}</small>}<small>{row.data.userStatus}</small></td>
      <td>{row.data.description || "—"}<small>{row.data.sortField}</small></td>
      <td>{time.format(new Date(row.exported_at))}
        {view === "candidates" && onRealize && row.indication && row.valid_notif &&
          <button className="text-button realize-action" type="button" onClick={() => onRealize(row)}>Catat realisasi</button>}
      </td>
    </tr>)}</tbody>
  </table></div>;
}

function Dashboard({ session }) {
  const [bbmOpen, setBbmOpen] = useState(false);
  const [candidate, setCandidate] = useState(null);
  const [view, setView] = useState("imports");
  const [status, setStatus] = useState("BBM");
  const [search, setSearch] = useState("");
  const [notif, setNotif] = useState("");
  const [history, setHistory] = useState("");
  const [page, setPage] = useState(0);
  const [revision, setRevision] = useState(0);
  const [response, setResponse] = useState(null);
  const [role, setRole] = useState("");
  const params = new URLSearchParams({ view, status, page, notif: view === "history" ? history : notif }).toString();
  const requestKey = revision + ":" + params;
  const matchingResponse = response?.key === requestKey ? response : null;
  const result = matchingResponse?.data;
  const error = matchingResponse?.error;

  useEffect(() => {
    let current = true;
    request(session, "?" + params).then((data) => {
      if (current) {
        setRole(data.role);
        setResponse({ key: requestKey, data });
      }
    }).catch((cause) => {
      if (current) setResponse({ key: requestKey, error: cause.message });
    });
    return () => { current = false; };
  }, [session, params, requestKey]);

  const changeView = (next) => { setView(next); setPage(0); };
  if (bbmOpen) return <Bbm session={session} role={role} picked={candidate} clearPicked={() => setCandidate(null)}
    close={() => { setBbmOpen(false); setCandidate(null); }} />;
  return <>
    {role && <div className="iw29-bbm-link"><button className="secondary" onClick={() => setBbmOpen(true)}>Realisasi dan Laporan BBM</button></div>}
    {role === "reviewer" && <>
      <Companion session={session} onImport={() => setRevision((old) => old + 1)} />
      <Upload session={session} onReceipt={() => setRevision((old) => old + 1)} />
    </>}
    <section className="panel results">
      <nav aria-label="Tampilan IW29">
        <button type="button" aria-pressed={view === "imports"} onClick={() => changeView("imports")}>Riwayat impor</button>
        <button type="button" aria-pressed={view !== "imports"} onClick={() => changeView("candidates")}>Kandidat SAP</button>
      </nav>
      {view === "candidates" && <form className="filters" onSubmit={(event) => {
        event.preventDefault(); setNotif(search); setPage(0);
      }}>
        <label>Status<select value={status} onChange={(e) => { setStatus(e.target.value); setPage(0); }}>
          <option value="BBM">Semua kandidat BBM</option><option value="SIAP">Siap</option>
          <option value="TINJAU">Tinjau</option><option value="OTHER">Tanpa indikasi BBM</option>
        </select></label>
        <label>Nomor notifikasi<input value={search} onChange={(e) => setSearch(e.target.value)} inputMode="numeric" pattern="[0-9]*" maxLength={20} placeholder="Awalan nomor" /></label>
        <button className="secondary">Cari</button>
      </form>}
      {view === "history" && <div className="history-head">
        <h2>Revisi notifikasi {history}</h2>
        <button className="secondary" onClick={() => changeView("candidates")}>Kembali ke kandidat</button>
      </div>}
      {error && <p className="error" role="alert">{error}</p>}
      {!error && !result && <p role="status">Memuat data…</p>}
      {result && <ReportTable view={view} rows={result.rows} onRealize={role === "reviewer" ? (row) => {
        setCandidate(row); setBbmOpen(true);
      } : undefined} openHistory={(id) => {
        setHistory(id); changeView("history");
      }} />}
      {result && (page > 0 || result.more) && <div className="paging">
        <button className="secondary" disabled={page === 0} onClick={() => setPage(page - 1)}>Sebelumnya</button>
        <span>Halaman {page + 1}</span>
        <button className="secondary" disabled={!result.more} onClick={() => setPage(page + 1)}>Berikutnya</button>
      </div>}
    </section>
  </>;
}

function App() {
  const [session, setSession] = useState(undefined);
  useEffect(() => {
    if (!supabase) return;
    const { data } = supabase.auth.onAuthStateChange((_event, value) => setSession(value));
    return () => data.subscription.unsubscribe();
  }, []);
  return <>
    <header><div className="top"><div className="brand"><span aria-hidden="true" className="mark">SA</span>SAP-AUTO</div>
      {session && <div className="account"><span>{session.user.email}</span>
        <button className="secondary" onClick={() => supabase.auth.signOut()}>Keluar</button></div>}
    </div></header>
    <main>
      <h1>Impor IW29</h1>
      {!supabase && <p role="alert" className="error">Konfigurasi Supabase untuk aplikasi belum tersedia.</p>}
      {supabase && (session === undefined ? <p role="status">Memeriksa sesi…</p>
        : session ? <Dashboard key={session.user.id} session={session} /> : <Login />)}
    </main>
  </>;
}
createRoot(document.getElementById("app")).render(<App />);
