import { randomUUID } from "node:crypto";
import { PNG } from "pngjs";
import { checked, HttpError, UUID } from "./iw29-http.js";

const bucket = "odo-private";

export async function runOdoRetentionProbe(storage) {
  const probeId = randomUUID();
  const prefix = "retention-probe/" + probeId;
  const names = ["angka.png", "panel.png"];
  const owned = [];
  const png = PNG.sync.write({ width: 1, height: 1, data: Buffer.from([0, 0, 0, 255]) });
  const list = async () => checked(await storage.list(prefix, { limit: 10 }));
  let uploaded = false;
  try {
    for (const name of names) {
      checked(await storage.upload(prefix + "/" + name, png, { contentType: "image/png", upsert: false }));
      owned.push(name);
    }
    const before = await list();
    uploaded = names.every(name => before.some(file => file.name === name && Number(file.metadata?.size) === png.length));
  } finally {
    if (owned.length) {
      let remaining = owned;
      let failure;
      for (let attempt = 0; attempt < 2 && remaining.length; attempt++) {
        try {
          const deleted = await storage.remove(remaining.map(name => prefix + "/" + name));
          failure = deleted.error ?? failure;
          const after = await list();
          remaining = remaining.filter(name => after.some(file => file.name === name));
        } catch (error) {
          failure = error;
        }
      }
      if (remaining.length) {
        console.error("odometer retention probe cleanup", probeId, failure?.code ?? failure?.name);
        throw new HttpError(503, "Pembersihan file uji belum terkonfirmasi. ID uji " + probeId + ".");
      }
    }
  }
  if (!uploaded) throw new HttpError(503, "Ukuran file sintetis belum terverifikasi. ID uji " + probeId + ".");
  return { probeId, files: owned.length, bytes: owned.length * png.length, remaining: 0 };
}

export async function adminOdoRetentionRequest(db, source, actor, req, params) {
  const scope = { p_source: source, p_actor: actor };
  if (req.method === "POST") {
    const { action, tripId, active, reason } = req.body ?? {};
    if (action === "probe") {
      checked(await db.rpc("admin_master_authorize", scope));
      return runOdoRetentionProbe(db.storage.from(bucket));
    }
    if (action !== "hold" || typeof tripId !== "string" || !UUID.test(tripId) || typeof active !== "boolean"
        || typeof reason !== "string" || !reason.trim() || reason.trim().length > 250) {
      throw new HttpError(400, "Pilih trip dan isi alasan, maksimal 250 karakter.");
    }
    checked(await db.rpc("admin_odo_retention_hold", {
      ...scope, p_trip: tripId, p_active: active, p_reason: reason.trim()
    }));
    return { saved: true };
  }
  const days = params.get("days") ?? "90";
  const page = params.get("page") ?? "0";
  if (!/^\d{1,4}$/.test(days) || !/^\d{1,5}$/.test(page)) throw new HttpError(400, "Periode atau halaman tidak valid.");
  return checked(await db.rpc("admin_odo_retention_preview", {
    ...scope, p_days: Number(days), p_filter: params.get("filter") ?? "all", p_offset: Number(page) * 25
  }));
}
