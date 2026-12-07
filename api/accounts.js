import { authenticatedUser, checked, HttpError, respondError, serverContext, UUID } from "../server/iw29-http.js";

const pageSize = 20;

export function accountRedirect(environment = process.env) {
  const hostname = (environment.VERCEL_ENV === "production" ? environment.VERCEL_PROJECT_PRODUCTION_URL
    : environment.VERCEL_BRANCH_URL) || environment.VERCEL_URL;
  const configured = environment.SAP_AUTO_ACCOUNT_ORIGIN || (hostname && "https://" + hostname)
    || (environment.NODE_ENV !== "production" && "http://localhost:3000");
  try {
    const url = new URL(configured);
    const local = url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
    if ((!local && url.protocol !== "https:") || url.username || url.password) throw new Error();
    return url.origin + "/?auth=finish";
  } catch {
    throw new HttpError(503, "Alamat aplikasi untuk tautan email belum dikonfigurasi.");
  }
}

function checkEmailResult(result) {
  const { error } = result;
  if (!error) return result.data;
  if (["email_exists", "user_already_exists"].includes(error.code)) {
    throw new HttpError(409, "Email sudah terdaftar. Buka akun tersebut untuk mengatur perannya.");
  }
  if (error.status === 429) {
    const message = error.message ?? "";
    const cooldown = /\bonly request this after\s+(\d{1,6})\s+seconds?\b/i.exec(message);
    if (cooldown) throw new HttpError(429, "Supabase meminta jeda " + cooldown[1] + " detik sebelum mengirim lagi.");
    if (error.code === "over_email_send_rate_limit" || /\bemail rate limit exceeded\b/i.test(message)) {
      throw new HttpError(429, "Kuota email proyek Supabase tercapai. Undangan dan reset kata sandi berbagi kuota. Coba lagi setelah kuota tersedia.");
    }
    throw new HttpError(429, "Supabase membatasi permintaan untuk sementara. Coba lagi setelah beberapa saat.");
  }
  throw new HttpError(502, "Email belum terkirim. Periksa konfigurasi pengiriman di Supabase Auth.");
}

export async function accountsRequest(req, db, source, environment) {
  if (req.method !== "GET" && req.method !== "POST") throw new HttpError(405, "Metode tidak tersedia.");
  const actor = await authenticatedUser(req, db, "Masuk untuk membuka Pengguna & Akses.");
  const allowed = checked(await db.rpc("account_admin_allowed", { p_actor: actor }));
  const params = new URL(req.url, "http://localhost").searchParams;
  if (req.method === "GET" && !params.has("view")) return { allowed: Boolean(allowed) };
  if (!allowed) throw new HttpError(403, "Akses Admin Akun diperlukan.");

  if (req.method === "GET") {
    const search = params.get("search") ?? "";
    const page = params.get("page") ?? "0";
    if (params.get("view") !== "directory" || search.length > 254 || !/^\d{1,7}$/.test(page)) {
      throw new HttpError(400, "Pencarian akun tidak valid.");
    }
    return checked(await db.rpc("account_admin_directory", {
      p_source: source, p_actor: actor, p_search: search, p_offset: Number(page) * pageSize
    }));
  }

  const { action, email, id, roles, expected } = req.body ?? {};
  if (action === "invite") {
    const address = typeof email === "string" ? email.trim().toLowerCase() : "";
    if (address.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
      throw new HttpError(400, "Masukkan alamat email yang valid.");
    }
    const { user } = checkEmailResult(await db.auth.admin.inviteUserByEmail(address,
      { redirectTo: accountRedirect(environment) }));
    return { id: user.id, email: user.email };
  }
  if ((action !== "save" && action !== "reset") || typeof id !== "string" || !UUID.test(id)) {
    throw new HttpError(400, "Pilih akun dan tindakan yang valid.");
  }
  if (action === "save") {
    if (!roles || !expected || (roles.iw29Role !== null && !["operator", "reviewer"].includes(roles.iw29Role))
      || (roles.driverName !== null && (typeof roles.driverName !== "string" || roles.driverName.length > 160))
      || ["odometerActive", "odometerAdmin", "dataAdmin", "accountAdmin"].some(key => typeof roles[key] !== "boolean")) {
      throw new HttpError(400, "Konfigurasi peran akun tidak valid.");
    }
    return { roles: checked(await db.rpc("account_admin_save", {
      p_source: source, p_actor: actor, p_id: id, p_roles: roles, p_expected: expected
    })) };
  }

  const { data, error } = await db.auth.admin.getUserById(id);
  if (error && error.status !== 404) throw error;
  if (!data?.user?.email || data.user.is_anonymous) throw new HttpError(404, "Akun tidak ditemukan.");
  if (!data.user.email_confirmed_at) throw new HttpError(409, "Kirim undangan agar pengguna mengonfirmasi emailnya.");
  checkEmailResult(await db.auth.resetPasswordForEmail(data.user.email, { redirectTo: accountRedirect(environment) }));
  return { sent: true };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Vary", "Authorization");
  if (!["GET", "POST"].includes(req.method)) res.setHeader("Allow", "GET, POST");
  try {
    const { db, source } = serverContext();
    return res.status(200).json(await accountsRequest(req, db, source));
  } catch (error) {
    return respondError(res, error);
  }
}
