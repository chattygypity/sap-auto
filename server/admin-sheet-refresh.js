import { createHash, randomUUID } from "node:crypto";
import { checked, HttpError, UUID } from "./iw29-http.js";

const bucket = "bbm-snapshot-private";
const maxBytes = 10 * 1024 * 1024;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const catalogFields = {
  units: ["unit", "dept"], vehicles: ["key", "plate", "type"], drivers: ["name"],
  rates: ["fuel", "day"], mapping: ["center", "section", "unit"]
};

function validateCatalog(text) {
  let snapshot;
  try { snapshot = JSON.parse(text); }
  catch { throw new HttpError(400, "File snapshot BBM harus berupa JSON yang valid."); }

  const catalog = snapshot?.catalog;
  if (!catalog || Object.entries(catalogFields).some(([key, fields]) =>
    !Array.isArray(catalog[key]) || catalog[key].some(entry =>
      !entry || fields.some(field => typeof entry[field] !== "string")))) {
    throw new HttpError(400, "Struktur master BBM pada snapshot tidak sesuai.");
  }
  if (catalog.rates.some(entry => {
    const parsed = new Date(entry.day + "T00:00:00Z");
    return !datePattern.test(entry.day) || !Number.isFinite(parsed.valueOf())
      || parsed.toISOString().slice(0, 10) !== entry.day || !Number.isFinite(entry.rate) || entry.rate <= 0;
  })) throw new HttpError(400, "Tanggal atau nilai tarif pada snapshot BBM tidak valid.");
}

export async function adminSheetRefresh(db, source, userId, body) {
  const membership = checked(await db.from("admin_data_members").select("user_id")
    .eq("source", source).eq("user_id", userId).maybeSingle());
  if (!membership) throw new HttpError(403, "Akses Admin Data diperlukan.");

  const { action, size, currentId, overlap } = body;
  const id = action === "sheetsPrepare" ? randomUUID() : body.id;
  if (typeof id !== "string" || !UUID.test(id)) throw new HttpError(400, "ID snapshot Sheets tidak valid.");
  const scope = { p_source: source, p_actor: userId, p_id: id };
  const call = (mode, { file = null, current = null, conflicts = null } = {}) => db.rpc("bbm_admin_sheet_import", {
    ...scope, p_action: mode, p_file: file, p_current: current, p_overlap: conflicts
  });

  if (action === "sheetsPublish") {
    if ((currentId !== null && (typeof currentId !== "string" || !UUID.test(currentId)))
      || !Number.isInteger(overlap) || overlap < 0 || overlap > 2147483647) {
      throw new HttpError(400, "Buka pratinjau terbaru sebelum mengaktifkan salinan.");
    }
    return checked(await call("publish", { current: currentId, conflicts: overlap }));
  }

  const path = createHash("sha256").update(source).digest("hex") + "/" + userId + "/" + id + ".json";
  const storage = db.storage.from(bucket);
  if (action === "sheetsPrepare") {
    if (!Number.isInteger(size) || size < 1 || size > maxBytes) {
      throw new HttpError(400, "Pilih file JSON snapshot BBM maksimal 10 MiB.");
    }
    const signed = checked(await storage.createSignedUploadUrl(path, { upsert: false }));
    return { id, path, token: signed.token };
  }

  const prior = await call("inspect");
  if (prior.error?.code !== "PT404") return checked(prior);
  const downloaded = await storage.download(path);
  if (downloaded.error) throw new HttpError(409, "File snapshot belum tersedia. Unggah ulang jika pengunggahan belum selesai.");
  const bytes = downloaded.data;
  if (bytes.size < 1 || bytes.size > maxBytes) throw new HttpError(400, "Ukuran snapshot BBM tidak valid.");
  const file = await bytes.text();
  validateCatalog(file);
  const preview = checked(await call("stage", { file }));
  try {
    const { error } = await storage.remove([path]);
    if (error) console.error("BBM snapshot upload cleanup", error.name);
  } catch (error) {
    console.error("BBM snapshot upload cleanup", error.name);
  }
  return preview;
}
