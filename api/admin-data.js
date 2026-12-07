import { authenticatedUser, checked, HttpError, respondError, serverContext, UUID } from "../server/iw29-http.js";

const pageSize = 25;

function dateParam(params, name) {
  const value = params.get(name);
  if (!value) return null;
  const date = new Date(value + "T00:00:00Z");
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value) || value.startsWith("0000")
      || !Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== value) {
    throw new HttpError(400, "Tanggal filter tidak valid.");
  }
  return value;
}

export async function adminDataRequest(req, db, source) {
  if (req.method !== "GET") throw new HttpError(405, "Metode tidak tersedia.");
  const userId = await authenticatedUser(req, db, "Masuk untuk membuka Administrasi.");
  const params = new URL(req.url, "http://localhost").searchParams;
  const kind = params.get("kind");
  if (kind === null) {
    const membership = checked(await db.from("admin_data_members").select("user_id")
      .eq("source", source).eq("user_id", userId).maybeSingle());
    return { allowed: Boolean(membership) };
  }
  if (kind !== "imports" && kind !== "trips") throw new HttpError(400, "Pilih jenis data inventaris.");
  const from = dateParam(params, "from");
  const to = dateParam(params, "to");
  if (from && to && from > to) throw new HttpError(400, "Tanggal akhir harus sama atau setelah tanggal awal.");
  const page = params.get("page") ?? "0";
  if (!/^\d{1,7}$/.test(page)) throw new HttpError(400, "Nomor halaman tidak valid.");
  const id = params.get("id");
  if (id !== null && !UUID.test(id)) throw new HttpError(400, "ID data tidak valid.");

  return checked(await db.rpc("admin_data_preview", {
    p_source: source, p_actor: userId, p_kind: kind,
    p_from: id ? null : from, p_to: id ? null : to, p_offset: id ? 0 : Number(page) * pageSize, p_id: id
  }));
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Vary", "Authorization");
  if (req.method !== "GET") res.setHeader("Allow", "GET");
  try {
    const { db, source } = serverContext();
    return res.status(200).json(await adminDataRequest(req, db, source));
  } catch (error) {
    return respondError(res, error);
  }
}
