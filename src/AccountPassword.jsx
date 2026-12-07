import React, { useEffect, useRef, useState } from "react";
import { MessageStrip } from "./FioriUI.jsx";

const titles = {
  forgot: "Lupa kata sandi", change: "Ganti kata sandi", finish: "Atur kata sandi"
};

function passwordProblem(error, mode) {
  if (error.code === "weak_password") return "Pilih kata sandi yang memenuhi aturan keamanan akun.";
  if (error.code === "same_password") return "Pilih kata sandi yang berbeda dari kata sandi sebelumnya.";
  return mode === "change" ? "Kata sandi belum berubah. Periksa kata sandi saat ini dan coba lagi."
    : "Kata sandi belum tersimpan. Coba lagi atau minta tautan pemulihan baru.";
}

export default function AccountPassword({ route, supabase, session }) {
  const { mode, authorize } = route;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  const inFlight = useRef(false);
  const linkSession = useRef(null);
  const invalidLink = mode === "finish" && !authorize;
  const requiresLogin = mode === "change" && !session;

  useEffect(() => {
    if (mode === "finish") history.replaceState(null, "", "/?auth=finish");
  }, [mode]);

  async function submit(event) {
    event.preventDefault();
    if (inFlight.current) return;
    const values = new FormData(event.currentTarget);
    const password = values.get("password");
    if (mode !== "forgot" && password !== values.get("confirm")) {
      setError("Konfirmasi kata sandi belum cocok.");
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      if (mode === "forgot") {
        await supabase.auth.resetPasswordForEmail(values.get("email").trim(),
          { redirectTo: new URL("/?auth=finish", location.origin).href });
      } else {
        if (mode === "finish" && !linkSession.current) {
          const result = authorize.token_hash ? await supabase.auth.verifyOtp(authorize)
            : await supabase.auth.setSession(authorize);
          if (result.error || !result.data?.session) throw new Error("Tautan sudah tidak berlaku. Minta tautan baru.");
          linkSession.current = result.data.session.user.id;
        }
        if (mode === "finish") {
          const { data } = await supabase.auth.getSession();
          if (data?.session?.user?.id !== linkSession.current) throw new Error("Sesi tautan berubah. Buka kembali tautan Anda.");
        }
        const attributes = mode === "change"
          ? { password, current_password: values.get("current") } : { password };
        const result = await supabase.auth.updateUser(attributes);
        if (result.error) throw new Error(passwordProblem(result.error, mode));
      }
      setDone(true);
    } catch (cause) {
      if (mode === "forgot") setDone(true);
      else setError(cause.message);
    } finally {
      setBusy(false);
      inFlight.current = false;
    }
  }

  return <section className="panel login" aria-labelledby="password-title">
    <h1 id="password-title">{titles[mode]}</h1>
    {mode === "forgot" && <p>Masukkan email akun SAP-AUTO untuk meminta tautan pemulihan.</p>}
    {invalidLink && <MessageStrip tone="negative">
      Tautan tidak lengkap atau sudah habis masa berlakunya. <a href="/?auth=forgot">Minta tautan baru</a>.
    </MessageStrip>}
    {requiresLogin && <MessageStrip tone="info">
      {session === undefined ? "Memeriksa sesi…" : "Masuk ke SAP-AUTO sebelum mengganti kata sandi."}
    </MessageStrip>}
    {error && <MessageStrip tone="negative">{error}</MessageStrip>}
    {done && <MessageStrip tone="positive">{mode === "forgot"
      ? "Jika email terdaftar, periksa kotak masuk dan folder spam untuk tautan pemulihan."
      : "Kata sandi tersimpan."}</MessageStrip>}
    {!done && !invalidLink && !requiresLogin && <form className="login-form account-password-form" onSubmit={submit}>
      {mode === "forgot" ? <label>Email
        <input name="email" type="email" autoComplete="email" required maxLength={254} />
      </label> : <>
        {mode === "change" && <label>Kata sandi saat ini
          <input name="current" type="password" autoComplete="current-password" required />
        </label>}
        <label>Kata sandi baru<input name="password" type="password" autoComplete="new-password" required /></label>
        <label>Ulangi kata sandi baru<input name="confirm" type="password" autoComplete="new-password" required /></label>
      </>}
      <button className="primary" disabled={busy}>{busy ? "Memproses…" :
        mode === "forgot" ? "Kirim tautan" : "Simpan kata sandi"}</button>
    </form>}
    <div className="login-footer">
      <a href="/">Ke SAP-AUTO</a>
      <a href="/odometer/">Ke Odometer</a>
    </div>
  </section>;
}
