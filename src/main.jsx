import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { accountRoute, passwordLinkClient, supabase } from "./supabase.js";
import DashboardPage from "./Dashboard.jsx";
import ExportPage from "./ExportPage.jsx";
import Bbm from "./Bbm.jsx";
import Iw29 from "./Iw29.jsx";
import AdminData, { requestAdminData } from "./AdminData.jsx";
import UserAccounts, { requestAccounts } from "./UserAccounts.jsx";
import AccountPassword from "./AccountPassword.jsx";
import Rkap from "./Rkap.jsx";
import { requestRkap } from "./rkap-client.js";
import RkapReport from "./RkapReport.jsx";
import { FioriIcon, MessageStrip } from "./FioriUI.jsx";
import "./style.css";

function BrandMark() {
  return <span className="mark" aria-hidden="true">
    <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
      <path d="M3.5 3.5h5v5h-5zm8 0h5v5h-5zm-8 8h5v5h-5zm8 0h5v5h-5z" />
    </svg>
  </span>;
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

  return <section className="panel login" aria-labelledby="login-title">
    <div className="login-header">
      <BrandMark />
      <div>
        <h1 id="login-title">Masuk ke SAP-AUTO</h1>
        <p>Gunakan akun yang telah diberi akses SAP-AUTO.</p>
      </div>
    </div>
    {error && <MessageStrip tone="negative" role="alert" className="login-alert">{error}</MessageStrip>}
    <form className="login-form" onSubmit={signIn}>
      <label>Email<input name="email" type="email" autoComplete="username" placeholder="nama@perusahaan.co.id" required /></label>
      <label>Kata sandi<input name="password" type="password" autoComplete="current-password" required /></label>
      <button className="primary login-submit" disabled={busy}>{busy ? "Memeriksa…" : "Masuk"}</button>
      <a href="/?auth=forgot">Lupa kata sandi</a>
    </form>
    <div className="login-footer">
      <p>Pengemudi kendaraan operasional?</p>
      <a className="secondary login-odo-link" href="/odometer/">
        <FioriIcon name="external" size={16} />
        <span>Buka PWA Odometer</span>
      </a>
    </div>
  </section>;
}

const moduleLabels = { dashboard: "Dashboard", iw29: "IW29", export: "Ekspor SAP", bbm: "Laporan BBM",
  rkap: "RKAP BBM", rkapReport: "RKAP dan realisasi BBM", admin: "Administrasi", accounts: "Pengguna & Akses" };
const roleNames = { reviewer: "Reviewer", operator: "Operator" };

function UserMenu({ session, role, workflowAdmin, dataAdmin, accountAdmin }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);
  const email = session.user.email ?? "";
  const initials = email.slice(0, 2).toUpperCase() || "SA";
  const roleLabel = workflowAdmin ? "Admin Sarana BBM" : (roleNames[role] ?? "");

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event) {
      if (wrapRef.current && !wrapRef.current.contains(event.target)) setOpen(false);
    }
    function onKeyDown(event) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return <div className="account-menu" ref={wrapRef}>
    <button
      type="button"
      className="account-trigger"
      aria-expanded={open}
      aria-haspopup="menu"
      onClick={() => setOpen((v) => !v)}
    >
      <span className="account-avatar" aria-hidden="true">{initials}</span>
      <span className="account-email">{email}</span>
      <FioriIcon name="chevronDown" size={14} className={"account-caret" + (open ? " is-open" : "")} />
    </button>
    {open && <div className="account-popover" role="menu" aria-label="Menu akun">
      <div className="account-popover-info">
        <strong className="account-popover-email">{email}</strong>
        {roleLabel && <span className="account-role-pill">{roleLabel}</span>}
        {dataAdmin && <span className="account-role-pill">Admin Data</span>}
        {accountAdmin && <span className="account-role-pill">Admin Akun</span>}
      </div>
      <div className="account-popover-divider" />
      <a role="menuitem" href="/?auth=change" className="account-change-password">Ganti kata sandi</a>
      <button
        type="button"
        role="menuitem"
        className="account-signout"
        onClick={() => { setOpen(false); supabase.auth.signOut(); }}
      >
        <FioriIcon name="logout" size={16} />
        <span>Keluar</span>
      </button>
    </div>}
  </div>;
}

function AppHeader({ session, role, workflowAdmin, dataAdmin, accountAdmin, rkapRole, section, onNavigate }) {
  return <header className="app-header" data-section={section}>
    <div className="top">
      <div className="brand">
        <BrandMark />
        <span className="brand-name">SAP-AUTO</span>
      </div>
      {session && <nav className="app-nav" aria-label="Navigasi utama">
        {Object.entries(moduleLabels)
          .filter(([key]) => key !== "rkapReport")
          .filter(([key]) => key === "admin" ? dataAdmin : key === "accounts" ? accountAdmin
            : key === "rkap" ? rkapRole : role && (key !== "export" || role === "reviewer"))
          .map(([key, label]) =>
            <button type="button" key={key} aria-current={section === key ? "page" : undefined}
              onClick={() => onNavigate(key)}><span>{label}</span></button>)}
      </nav>}
      {session && <div className="account">
        <a className="app-nav-link" href="/odometer/">
          <FioriIcon name="external" size={15} />
          <span>PWA Odometer</span>
        </a>
        <UserMenu session={session} role={role} workflowAdmin={workflowAdmin}
          dataAdmin={dataAdmin} accountAdmin={accountAdmin} />
      </div>}
    </div>
  </header>;
}

function Dashboard({ session }) {
  const hasNotifLink = /^\d{6,20}$/.test(new URLSearchParams(location.search).get("notif") ?? "");
  const [section, setSection] = useState(hasNotifLink ? "iw29" : "dashboard");
  const [rkapOrigin, setRkapOrigin] = useState("rkap");
  const [revision, setRevision] = useState(0);
  const [accessInfo, setAccessInfo] = useState({ role: "", workflowAdmin: false });
  const [dataAdmin, setDataAdmin] = useState(null);
  const [accountAdmin, setAccountAdmin] = useState(null);
  const [rkapAccess, setRkapAccess] = useState(null);
  const [bbmContext, setBbmContext] = useState(null);
  const main = useRef(null);
  const moveFocus = useRef(false);
  const { role, workflowAdmin } = accessInfo;
  const rkapRole = rkapAccess?.token === session.access_token ? rkapAccess.role : undefined;
  let activeSection = section;
  if ((section === "export" && role !== "reviewer") || (section === "admin" && !dataAdmin)
      || (section === "accounts" && !accountAdmin)
      || (["rkap","rkapReport"].includes(section) && !rkapRole)) activeSection = "dashboard";
  if (!role && !["admin","accounts","rkap","rkapReport"].includes(activeSection)) {
    activeSection = dataAdmin ? "admin" : accountAdmin ? "accounts" : rkapRole ? "rkap" : activeSection;
  }

  useEffect(() => {
    const controller = new AbortController();
    requestAdminData(session.access_token, null, controller.signal).then(
      access => { if (!controller.signal.aborted) setDataAdmin(access.allowed === true); },
      () => { if (!controller.signal.aborted) setDataAdmin(false); }
    );
    requestAccounts(session.access_token, null, controller.signal).then(
      access => { if (!controller.signal.aborted) setAccountAdmin(access.allowed === true); },
      () => { if (!controller.signal.aborted) setAccountAdmin(false); }
    );
    requestRkap(session.access_token, null, undefined, controller.signal).then(
      access => { if (!controller.signal.aborted) setRkapAccess({token:session.access_token, role:access.role ?? null}); },
      () => { if (!controller.signal.aborted) setRkapAccess({token:session.access_token, role:null}); }
    );
    return () => controller.abort();
  }, [session.access_token]);

  useEffect(() => {
    document.title = moduleLabels[activeSection] + " · SAP-AUTO";
    if (moveFocus.current) {
      moveFocus.current = false;
      main.current?.focus();
    }
    return () => { document.title = "SAP-AUTO"; };
  }, [activeSection]);

  function navigate(next) {
    if (next === activeSection) return;
    moveFocus.current = true;
    setSection(next);
  }
  function openRkap(origin) {
    setRkapOrigin(origin);
    navigate("rkapReport");
  }

  const openBbm = useCallback((context) => {
    setBbmContext({ ...context, key: Date.now() + ":" + Math.random() });
    moveFocus.current = true;
    setSection("bbm");
  }, []);

  const handleRole = useCallback((nextRole, nextAdmin = false) => {
    setAccessInfo((old) => (old.role === nextRole && old.workflowAdmin === nextAdmin
      ? old : { role: nextRole, workflowAdmin: Boolean(nextAdmin) }));
  }, []);

  const refreshIw29 = useCallback(() => setRevision((old) => old + 1), []);
  return <>
    <AppHeader session={session} role={role} workflowAdmin={workflowAdmin}
      dataAdmin={dataAdmin} accountAdmin={accountAdmin} rkapRole={rkapRole}
      section={activeSection === "rkapReport" ? rkapOrigin : activeSection} onNavigate={navigate} />
    <main ref={main} tabIndex={-1} className="app-main">
      {activeSection === "dashboard" && <DashboardPage session={session} ready={Boolean(role)} revision={revision} onOpenBbm={openBbm} />}
      <Iw29 session={session} revision={revision} onRole={handleRole} hidden={activeSection !== "iw29"}
        allowOdoRedirect={dataAdmin === false && accountAdmin === false && rkapRole === null} />
      {role === "reviewer" && <ExportPage hidden={activeSection !== "export"} session={session}
        supabase={supabase} onImport={refreshIw29} />}
      {activeSection === "bbm" && <Bbm session={session} revision={revision} initialContext={bbmContext}
        onRkap={rkapRole ? () => openRkap("bbm") : undefined} />}
      {activeSection === "rkap" && <Rkap session={session} role={rkapRole} supabase={supabase} onReport={() => openRkap("rkap")} />}
      {activeSection === "rkapReport" && <RkapReport session={session} role={rkapRole} onBack={() => navigate(rkapOrigin)} />}
      {activeSection === "admin" && <AdminData session={session} onChange={refreshIw29}
        onOpenExport={role === "reviewer" ? () => navigate("export") : undefined} />}
      {activeSection === "accounts" && <UserAccounts session={session} onSelfChange={() => location.reload()} />}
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

  if (session && !accountRoute.mode) return <Dashboard key={session.user.id} session={session} />;
  return <>
    <AppHeader />
    <main className="entry">
      {!supabase ? <MessageStrip tone="negative" role="alert" className="entry-alert">Konfigurasi Supabase untuk aplikasi belum tersedia.</MessageStrip> :
        accountRoute.mode ? <AccountPassword route={accountRoute} session={session}
          supabase={accountRoute.mode === "finish" ? passwordLinkClient : supabase} />
          : session === undefined ? <section className="panel login login-loading" aria-busy="true">
          <p role="status">Memeriksa sesi…</p>
          <div className="loading-lines" aria-hidden="true"><span /><span /><span /></div>
        </section> : <Login />}
    </main>
  </>;
}
createRoot(document.getElementById("app")).render(<App />);
