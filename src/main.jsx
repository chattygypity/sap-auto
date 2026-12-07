import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { supabase } from "./supabase.js";
import ExportPage from "./ExportPage.jsx";
import Bbm from "./Bbm.jsx";
import Iw29 from "./Iw29.jsx";
import "./style.css";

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
    <h1>Masuk</h1>
    <p>Gunakan akun yang telah diberi akses IW29.</p>
    <form onSubmit={signIn}>
      <label>Email<input name="email" type="email" autoComplete="username" required /></label>
      <label>Kata sandi<input name="password" type="password" autoComplete="current-password" required /></label>
      <button className="primary" disabled={busy}>{busy ? "Memeriksa…" : "Masuk"}</button>
    </form>
    {error && <p className="error" role="alert">{error}</p>}
    <p><a href="/odometer/">Buka PWA Odometer</a></p>
  </section>;
}

const moduleLabels = { iw29: "IW29", export: "Ekspor SAP", bbm: "BBM" };

function AppHeader({ session, role, section, onNavigate, saving }) {
  return <header className="app-header" data-section={section}>
    <div className="top">
      <div className="brand">
        <span className="mark"><svg aria-hidden="true" viewBox="0 0 20 20" width="18" height="18"
          fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
          <path d="M3.5 3.5h5v5h-5zm8 0h5v5h-5zm-8 8h5v5h-5zm8 0h5v5h-5z" />
        </svg></span>
        SAP-AUTO
      </div>
      {session && <nav className="app-nav" aria-label="Navigasi utama">
        {role && Object.entries(moduleLabels).filter(([key]) => key !== "export" || role === "reviewer").map(([key, label]) =>
          <button type="button" key={key} aria-current={section === key ? "page" : undefined}
            disabled={saving} onClick={() => onNavigate(key)}>{label}</button>)}
        <a className="app-nav-link" href={saving ? undefined : "/odometer/"} aria-disabled={saving || undefined}>Odometer</a>
      </nav>}
      {session && <div className="account">
        <span className="account-avatar" aria-hidden="true">{session.user.email?.slice(0, 2).toUpperCase()}</span>
        <span className="account-email">{session.user.email}</span>
        <button type="button" className="secondary" disabled={saving} onClick={() => supabase.auth.signOut()}>Keluar</button></div>}
    </div>
  </header>;
}

function Dashboard({ session }) {
  const [bbmSaving, setBbmSaving] = useState(false);
  const [section, setSection] = useState("iw29");
  const [candidate, setCandidate] = useState(null);
  const [revision, setRevision] = useState(0);
  const [role, setRole] = useState("");
  const main = useRef(null);
  const moveFocus = useRef(false);
  const activeSection = section === "export" && role !== "reviewer" ? "iw29" : section;

  useEffect(() => {
    document.title = moduleLabels[activeSection] + " · SAP-AUTO";
    if (moveFocus.current) {
      moveFocus.current = false;
      main.current.focus();
    }
    return () => { document.title = "SAP-AUTO"; };
  }, [activeSection]);

  function navigate(next, picked = null) {
    if (bbmSaving || next === activeSection) return;
    moveFocus.current = true;
    setCandidate(picked);
    setSection(next);
  }

  const refreshIw29 = useCallback(() => setRevision((old) => old + 1), []);
  return <>
    <AppHeader session={session} role={role} section={activeSection} onNavigate={navigate} saving={bbmSaving} />
    <main ref={main} tabIndex={-1} className={activeSection === "iw29" ? undefined : activeSection + "-main"}>
      <Iw29 session={session} revision={revision} onRole={setRole} hidden={activeSection !== "iw29"}
        onRealize={role === "reviewer" ? (row) => navigate("bbm", row) : undefined} />
      {role === "reviewer" && <ExportPage hidden={activeSection !== "export"} session={session}
        supabase={supabase} onImport={refreshIw29} />}
      {activeSection === "bbm" && <Bbm session={session} role={role} picked={candidate}
        clearPicked={() => setCandidate(null)} close={() => navigate("iw29")} saving={bbmSaving} onSaving={setBbmSaving} />}
    </main>
  </>;
}

function App() {
  const [session, setSession] = useState(undefined);
  useEffect(() => {
    if (!supabase) return;
    const { data } = supabase.auth.onAuthStateChange((_event, value) => setSession(value));
    return () => data.subscription.unsubscribe();
  }, []);

  if (session) return <Dashboard key={session.user.id} session={session} />;
  return <>
    <AppHeader />
    <main className="entry">
      {!supabase ? <p role="alert" className="error">Konfigurasi Supabase untuk aplikasi belum tersedia.</p> :
        session === undefined ? <p role="status">Memeriksa sesi…</p> : <Login />}
    </main>
  </>;
}
createRoot(document.getElementById("app")).render(<App />);
