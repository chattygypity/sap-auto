import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { InvalidWorkbook, MAX_BYTES, parseWorkbook, reportMetadata } from "./iw29.js";

const BUCKET = "iw29-private";
export const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const RECEIPT = "id,file_name,selected_on,exported_at,imported_at,counts,archived_at";

export function serverContext() {
  const { VITE_SUPABASE_URL: url, SUPABASE_SECRET_KEY: secret, IW29_SAP_SOURCE: source = "iw29" } = process.env;
  if (!url || !secret) throw new HttpError(503, "Koneksi server Supabase belum dikonfigurasi.");
  const db = createClient(url, secret, { auth: { persistSession: false, autoRefreshToken: false } });
  return { db, source, storageOrigin: new URL(url).origin };
}

export function respondError(res, error) {
  if (error instanceof HttpError) return res.status(error.status).json({ error: error.message });
  if (error instanceof InvalidWorkbook) return res.status(422).json({ error: error.message });
  if (/^PT(?:400|401|403|404|409)$/.test(error.code)) {
    return res.status(Number(error.code.slice(2))).json({ error: error.message });
  }
  console.error("iw29 API", error.code ?? error.name, error.message);
  return res.status(500).json({ error: "Permintaan belum terkonfirmasi. Silakan coba lagi." });
}

export async function signedUpload(db, uploadId) {
  const path = uploadId + ".xlsx";
  const signed = checked(await db.storage.from(BUCKET).createSignedUploadUrl(path, { upsert: false }));
  return { uploadId, path, token: signed.token, url: signed.signedUrl };
}

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function checked(result) {
  if (result.error) throw result.error;
  return result.data;
}

function displayReceipt(receipt) {
  const { id, file_name, selected_on, exported_at, imported_at, counts, already, archived_at } = receipt;
  return { id, file_name, selected_on, exported_at, imported_at, counts, already: Boolean(already),
    ...(archived_at && { archived_at }) };
}

export async function authenticatedUser(req, db, message) {
  const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "");
  if (!bearer) throw new HttpError(401, message);
  const { data, error } = await db.auth.getUser(bearer[1]);
  if (error?.name === "AuthRetryableFetchError" || error?.status >= 500) {
    throw new HttpError(503, "Layanan masuk belum bisa dihubungi.");
  }
  if (error || !data?.user || data.user.is_anonymous) throw new HttpError(401, "Sesi berakhir. Masuk kembali.");
  return data.user.id;
}

export async function caller(req, db) {
  const userId = await authenticatedUser(req, db, "Masuk untuk mengakses data IW29.");
  const role = checked(await db.from("iw29_members").select("role")
    .eq("user_id", userId).maybeSingle())?.role;
  if (!role) throw new HttpError(403, "Akun ini belum diberi akses IW29.");
  return { userId, role };
}

export async function workflowCaller(req, db, source) {
  const userId = await authenticatedUser(req, db, "Masuk untuk mengakses data IW29.");
  const [membership, admin] = await Promise.all([
    db.from("iw29_members").select("role").eq("user_id", userId).maybeSingle(),
    db.rpc("bbm_workflow_admin", { p_source: source, p_actor: userId })
  ]);
  const role = checked(membership)?.role;
  const workflowAdmin = checked(admin);
  if (!role && !workflowAdmin) throw new HttpError(403, "Akun ini belum diberi akses IW29.");
  return { userId, role: role || "operator", workflowAdmin };
}

export async function prepareImport(db, source, userId, body) {
  if (typeof body.name !== "string" || !Number.isInteger(body.size) || body.size < 1 || body.size > MAX_BYTES) {
    throw new HttpError(400, "Pilih file XLSX dengan ukuran maksimal 10 MiB.");
  }
  reportMetadata(body.name);
  const upload = checked(await db.from("iw29_uploads").insert({
    source, user_id: userId, file_name: body.name, byte_size: body.size
  }).select("id").single());
  const { uploadId, path, token } = await signedUpload(db, upload.id);
  return { uploadId, path, token };
}

export async function processUpload(db, source, userId, uploadId) {
  if (typeof uploadId !== "string" || !UUID.test(uploadId)) throw new HttpError(400, "ID unggahan tidak valid.");
  const upload = checked(await db.from("iw29_uploads").select("id,file_name,byte_size,import_id")
    .eq("source", source).eq("id", uploadId).eq("user_id", userId).maybeSingle());
  if (!upload) throw new HttpError(404, "Sesi unggah tidak ditemukan.");
  if (upload.import_id) {
    const receipt = checked(await db.from("iw29_imports").select(RECEIPT).eq("id", upload.import_id).single());
    return displayReceipt({ ...receipt, already: true });
  }
  const path = upload.id + ".xlsx";
  const storage = db.storage.from(BUCKET);
  const download = await storage.download(path);
  if (download.error) throw new HttpError(409, "XLSX belum tersedia. Ulangi unggahan bila belum selesai.");
  const bytes = Buffer.from(await download.data.arrayBuffer());
  if (bytes.length !== upload.byte_size) throw new InvalidWorkbook("Ukuran file berbeda dari unggahan yang didaftarkan.");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const previous = checked(await db.from("iw29_imports").select("id").eq("source", source)
    .eq("sha256", digest).maybeSingle());
  const meta = reportMetadata(upload.file_name);
  const rows = previous ? [] : await parseWorkbook(bytes);
  const receipt = checked(await db.rpc("iw29_commit_import", { p_upload: upload.id, p_user: userId,
    p_sha256: digest, p_selected: meta.selected, p_exported: meta.exported, p_rows: rows }));
  if (receipt.already && receipt.object_path !== path) {
    const { error } = await storage.remove([path]);
    if (error) console.error("iw29 duplicate archive cleanup", error.name);
  }
  return displayReceipt(receipt);
}
