import React, { useEffect, useRef, useState } from "react";
import { FioriIcon, MessageBox, MessageStrip, ObjectStatus } from "./FioriUI.jsx";

export async function requestAccounts(token, params, signal, body) {
  const url = "/api/accounts" + (params ? "?" + new URLSearchParams(params) : "");
  const response = await fetch(url, {
    headers: { Authorization: "Bearer " + token, ...(body && { "Content-Type": "application/json" }) },
    signal, cache: "no-store", ...(body && { method: "POST", body: JSON.stringify(body) })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(result.error ?? "Permintaan akun belum dapat dikonfirmasi."),
    { status: response.status });
  return result;
}

function badges(roles) {
  return [
    roles.iw29Role === "reviewer" ? "Reviewer" : roles.iw29Role === "operator" ? "Operator" : "",
    roles.odometerActive && roles.driverName ? "Pengemudi" : "",
    roles.odometerActive && roles.odometerAdmin ? "Admin Sarana BBM" : "",
    roles.dataAdmin ? "Admin Data" : "",
    roles.accountAdmin ? "Admin Akun" : ""
  ].filter(Boolean).join(" · ");
}

function AccountEditor({ row, drivers, busy, onSave, onReset, onInvite, onClose }) {
  const [roles, setRoles] = useState(row.roles);
  const heading = useRef(null);
  useEffect(() => { heading.current?.focus(); }, []);
  const selectedDrivers = roles.driverName && !drivers.includes(roles.driverName)
    ? [roles.driverName, ...drivers] : drivers;

  function change(key, value) {
    setRoles(before => ({ ...before, [key]: value }));
  }

  return <section className="panel account-editor" aria-labelledby="account-editor-title">
    <div className="fiori-header-actions">
      <button type="button" className="secondary" onClick={onClose} disabled={busy}>
        <FioriIcon name="back" /> Kembali ke daftar
      </button>
      <h2 id="account-editor-title" tabIndex={-1} ref={heading}>Pengaturan akses</h2>
    </div>
    <p>{row.email} · {row.confirmed ? "Email terverifikasi" : "Menunggu verifikasi email"}</p>
    <form onSubmit={event => {
      event.preventDefault();
      onSave(roles);
    }}>
      <fieldset disabled={busy}>
        <legend>IW29 dan administrasi</legend>
        <label>Peran IW29<select value={roles.iw29Role ?? ""} onChange={event => change("iw29Role", event.target.value || null)}>
          <option value="">Tanpa akses IW29</option><option value="operator">Operator</option><option value="reviewer">Reviewer</option>
        </select></label>
        <label className="account-check"><input type="checkbox" checked={roles.dataAdmin}
          onChange={event => change("dataAdmin", event.target.checked)} /> Admin Data</label>
        <label className="account-check"><input type="checkbox" checked={roles.accountAdmin}
          onChange={event => change("accountAdmin", event.target.checked)} /> Admin Akun</label>
        <p className="page-subtitle">Peran IW29 dan Admin Akun berlaku pada proyek. Admin Data dan akses Odometer mengikuti dataset.</p>
      </fieldset>
      <fieldset disabled={busy}>
        <legend>Odometer</legend>
        <label className="account-check"><input type="checkbox" checked={roles.odometerActive}
          onChange={event => change("odometerActive", event.target.checked)} /> Akses Odometer aktif</label>
        <label>Pengemudi<select value={roles.driverName ?? ""} onChange={event => change("driverName", event.target.value || null)}>
          <option value="">Pilih pengemudi</option>
          {selectedDrivers.map(name => <option key={name}>{name}</option>)}
        </select></label>
        <label className="account-check"><input type="checkbox" checked={roles.odometerAdmin}
          onChange={event => change("odometerAdmin", event.target.checked)} /> Admin Sarana BBM</label>
      </fieldset>
      <div className="fiori-header-actions">
        <button type="submit" className="primary" disabled={busy}>Simpan akses</button>
        {row.confirmed ? <button type="button" className="secondary" onClick={onReset} disabled={busy}>Kirim tautan reset</button>
          : <button type="button" className="secondary" onClick={onInvite} disabled={busy}>Kirim undangan ulang</button>}
      </div>
    </form>
  </section>;
}

export default function UserAccounts({ session, onSelfChange }) {
  const token = session.access_token;
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [reload, setReload] = useState(0);
  const [result, setResult] = useState(null);
  const [target, setTarget] = useState(null);
  const [resetConfirm, setResetConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const inFlight = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    requestAccounts(token, { view: "directory", search, page }, controller.signal).then(
      data => { if (!controller.signal.aborted) setResult(data); },
      error => {
        if (!controller.signal.aborted) {
          setError(error.message);
          setResult({ rows: [], more: false, drivers: [] });
        }
      }
    );
    return () => controller.abort();
  }, [token, search, page, reload]);

  function refresh() {
    setResult(null);
    setReload(value => value + 1);
  }

  async function perform(body, success) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await requestAccounts(token, null, undefined, body);
      success(result);
    } catch (error) {
      setError(error.message);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  function invite(email) {
    perform({ action: "invite", email }, result => {
      setNotice("Undangan dikirim ke " + result.email + ". Pilih akun tersebut untuk mengatur perannya.");
      setTarget(null);
      setSearch(result.email);
      setPage(0);
      refresh();
    });
  }

  return <section aria-labelledby="accounts-title">
    <div className="fiori-page-header">
      <div className="page-width fiori-header-top"><h1 id="accounts-title">Pengguna &amp; Akses</h1></div>
    </div>
    <div className="page-width workspace-body">
      {notice && <MessageStrip tone="positive">{notice}</MessageStrip>}
      {error && <MessageStrip tone="negative">{error}</MessageStrip>}
      {target ? <AccountEditor key={target.id} row={target} drivers={result?.drivers ?? []} busy={busy}
        onClose={() => { setTarget(null); setError(""); refresh(); }}
        onInvite={() => invite(target.email)}
        onReset={() => setResetConfirm(true)}
        onSave={roles => perform({ action: "save", id: target.id, roles, expected: target.roles }, () => {
          setNotice("Akses akun " + target.email + " disimpan.");
          setTarget(null);
          refresh();
          if (target.id === session.user.id) onSelfChange();
        })} /> : <>
        <form className="panel admin-data-filters" onSubmit={event => {
          event.preventDefault();
          invite(new FormData(event.currentTarget).get("email"));
        }}>
          <label>Email pengguna<input type="email" name="email" autoComplete="off" maxLength={254} required /></label>
          <button type="submit" className="primary" disabled={busy}>Undang pengguna</button>
        </form>
        <section className="panel admin-data-panel" aria-labelledby="accounts-directory-title" aria-busy={!result}>
          <h2 id="accounts-directory-title">Daftar pengguna</h2>
          <form className="admin-data-filters" onSubmit={event => {
            event.preventDefault();
            setSearch(new FormData(event.currentTarget).get("search").trim());
            setPage(0);
            setError("");
            refresh();
          }}>
            <label>Cari email<input type="search" name="search" maxLength={254} key={search} defaultValue={search} /></label>
            <button className="secondary" disabled={busy}><FioriIcon name="search" /> Cari</button>
          </form>
          {!result && <p role="status">Memuat daftar pengguna…</p>}
          {result && (result.rows.length === 0 ? <p>Tidak ada akun pada pencarian ini.</p>
            : <div className="scroll admin-data-table" tabIndex={0} aria-label="Daftar pengguna">
              <table>
                <thead><tr><th>Email</th><th>Status</th><th>Peran aktif</th><th>Tindakan</th></tr></thead>
                <tbody>{result.rows.map(row => <tr key={row.id}>
                  <td>{row.email}</td>
                  <td><ObjectStatus tone={row.confirmed ? "positive" : "neutral"}>{row.confirmed
                    ? "Terverifikasi" : row.invited ? "Undangan tertunda" : "Belum terverifikasi"}</ObjectStatus></td>
                  <td>{badges(row.roles) || "Belum diberi akses"}</td>
                  <td><button className="secondary" type="button" aria-label={"Atur akses " + row.email}
                    disabled={busy} onClick={() => { setError(""); setTarget(row); }}>Atur akses</button></td>
                </tr>)}</tbody>
              </table>
            </div>)}
          {result && (page > 0 || result.more) && <div className="fiori-header-actions">
            <button className="secondary" type="button" disabled={page === 0 || busy} onClick={() => {
              setResult(null);
              setPage(value => value - 1);
            }}>Sebelumnya</button>
            <span>Halaman {page + 1}</span>
            <button className="secondary" type="button" disabled={!result.more || busy} onClick={() => {
              setResult(null);
              setPage(value => value + 1);
            }}>Berikutnya</button>
          </div>}
        </section>
      </>}
    </div>
    <MessageBox open={resetConfirm} title="Kirim tautan reset"
      message={"Kirim tautan pemulihan kata sandi ke " + target?.email + "?"}
      confirmLabel="Kirim tautan" busy={busy} onCancel={() => setResetConfirm(false)} onConfirm={() => {
        setResetConfirm(false);
        perform({ action: "reset", id: target.id }, () => setNotice("Tautan reset dikirim ke " + target.email + "."));
      }} />
  </section>;
}
