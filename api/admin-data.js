import { authenticatedUser, checked, HttpError, respondError, serverContext, UUID } from "../server/iw29-http.js";
import { adminMasterRequest } from "../server/admin-master-data.js";
import { adminOdoRetentionRequest } from "../server/admin-odo-retention.js";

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
  if (req.method !== "GET" && req.method !== "POST") throw new HttpError(405, "Metode tidak tersedia.");
  const userId = await authenticatedUser(req, db, "Masuk untuk membuka Administrasi.");
  const params = new URL(req.url, "http://localhost").searchParams;
  if (params.get("kind") === "master") return adminMasterRequest(db, source, userId, req, params);
  if (params.get("kind") === "photos") return adminOdoRetentionRequest(db, source, userId, req, params);
  if (req.method === "POST") {
    const { action, kind, id, requestId, reason, demo } = req.body ?? {};
    if (action === "saveFuelRate") {
      const { fuel, effectiveOn, rate, reference, revision } = req.body;
      const effective = typeof effectiveOn === "string"
        ? dateParam(new URLSearchParams({ effectiveOn }), "effectiveOn") : null;
      if (!["Pertamax", "Dexlite"].includes(fuel) || !effective || !effective.startsWith("20")
          || typeof rate !== "string" || !/^\d{1,10}(?:\.\d{1,2})?$/.test(rate)
          || Number(rate) <= 0 || Number(rate) > 1000000000
          || typeof reference !== "string" || !reference.trim() || reference.trim().length > 300
          || !Number.isInteger(revision) || revision < 0 || revision > 2147483647) {
        throw new HttpError(400, "Periksa jenis BBM, tanggal berlaku, tarif, dan rujukan resmi.");
      }
      return checked(await db.rpc("bbm_admin_rate_save", {
        p_source: source, p_actor: userId, p_fuel: fuel, p_effective: effective,
        p_rate: rate, p_reference: reference.trim(), p_revision: revision
      }));
    }
    if ((action !== "archive" && action !== "restore") || typeof id !== "string" || !UUID.test(id)
        || typeof reason !== "string" || !reason.trim() || reason.trim().length > 250) {
      throw new HttpError(400, "Pilih data dan isi alasan maksimal 250 karakter.");
    }
    if (action === "archive" && ((kind !== "imports" && kind !== "trips")
        || typeof requestId !== "string" || !UUID.test(requestId) || demo !== true)) {
      throw new HttpError(400, "Konfirmasikan bahwa data yang dipilih berasal dari demo.");
    }
    return checked(await db.rpc("admin_data_change", {
      p_source: source, p_actor: userId, p_action: action, p_kind: action === "archive" ? kind : null,
      p_id: id, p_request: action === "archive" ? requestId : null, p_reason: reason.trim(), p_demo: demo === true
    }));
  }

  const kind = params.get("kind");
  if (kind === "fuelRates") {
    return checked(await db.rpc("bbm_admin_rate_list", { p_source: source, p_actor: userId }));
  }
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
  const scope = { p_source: source, p_actor: userId, p_kind: kind };
  if (id) return checked(await db.rpc("admin_data_preview", {
    ...scope, p_from: null, p_to: null, p_offset: 0, p_id: id
  }));
  return checked(await db.rpc("admin_data_list", {
    ...scope, p_from: from, p_to: to, p_offset: Number(page) * pageSize, p_archive: params.get("view") === "archive"
  }));
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Vary", "Authorization");
  if (req.method !== "GET" && req.method !== "POST") res.setHeader("Allow", "GET, POST");
  try {
    const { db, source } = serverContext();
    const result = await adminDataRequest(req, db, source);
    if (result.workbook) {
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", 'attachment; filename="' + result.fileName + '"');
      return res.status(200).send(result.workbook);
    }
    return res.status(200).json(result);
  } catch (error) {
    return respondError(res, error);
  }
}
