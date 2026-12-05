import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { InvalidWorkbook, MAX_BYTES, parseWorkbook, reportMetadata } from "../server/iw29.js";

const BUCKET = "iw29-private";
const PAGE_SIZE = 30;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const RECEIPT = "id,file_name,selected_on,exported_at,imported_at,counts";
const SNAPSHOT = "snapshot_key,exported_at,row_number,notif,valid_notif,status,indication,reason,data";

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function checked(result) {
  if (result.error) throw result.error;
  return result.data;
}

function displayReceipt(receipt) {
  const { id, file_name, selected_on, exported_at, imported_at, counts, already } = receipt;
  return { id, file_name, selected_on, exported_at, imported_at, counts, already: Boolean(already) };
}

async function caller(req, db) {
  const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "");
  if (!bearer) throw new HttpError(401, "Masuk untuk mengakses data IW29.");
  const { data, error } = await db.auth.getUser(bearer[1]);
  if (error || !data.user || data.user.is_anonymous) throw new HttpError(401, "Sesi berakhir. Masuk kembali.");
  const role = checked(await db.from("iw29_members").select("role")
    .eq("user_id", data.user.id).maybeSingle())?.role;
  if (!role) throw new HttpError(403, "Akun ini belum diberi akses IW29.");
  return { userId: data.user.id, role };
}

async function list(db, source, params, role) {
  const view = params.get("view") ?? "imports";
  const pageText = params.get("page") ?? "0";
  if (!/^\d{1,5}$/.test(pageText)) throw new HttpError(400, "Halaman tidak valid.");
  const offset = Number(pageText) * PAGE_SIZE;
  if (view === "imports") {
    const rows = checked(await db.from("iw29_imports").select(RECEIPT).eq("source", source)
      .order("imported_at", { ascending: false }).order("id").range(offset, offset + PAGE_SIZE));
    return { rows: rows.slice(0, PAGE_SIZE), more: rows.length > PAGE_SIZE, role };
  }
  if (view === "history") {
    const notif = params.get("notif") ?? "";
    if (!/^\d{6,20}$/.test(notif)) throw new HttpError(400, "Nomor notifikasi tidak valid.");
    const rows = checked(await db.from("iw29_snapshots").select(SNAPSHOT).eq("source", source)
      .eq("valid_notif", true).eq("notif", notif).order("exported_at", { ascending: false })
      .order("row_number").order("snapshot_key").range(offset, offset + PAGE_SIZE));
    return { rows: rows.slice(0, PAGE_SIZE), more: rows.length > PAGE_SIZE, role };
  }
  if (view !== "candidates") throw new HttpError(400, "Tampilan tidak dikenal.");
  const filter = params.get("status") ?? "BBM";
  const notif = params.get("notif") ?? "";
  const query = db.from("iw29_candidates").select(SNAPSHOT).eq("source", source);
  if (notif && !/^\d{1,20}$/.test(notif)) throw new HttpError(400, "Pencarian menggunakan angka nomor notif.");
  if (notif) query.like("notif", notif + "%");
  if (filter === "OTHER") query.eq("indication", false);
  else if (["BBM", "SIAP", "TINJAU"].includes(filter)) {
    query.eq("indication", true);
    if (filter !== "BBM") query.eq("status", filter);
  } else throw new HttpError(400, "Filter status tidak valid.");
  const rows = checked(await query.order("exported_at", { ascending: false })
    .order("row_number").order("snapshot_key").range(offset, offset + PAGE_SIZE));
  return { rows: rows.slice(0, PAGE_SIZE), more: rows.length > PAGE_SIZE, role };
}

async function prepare(db, source, userId, body) {
  if (typeof body.name !== "string" || !Number.isInteger(body.size) || body.size < 1 || body.size > MAX_BYTES) {
    throw new HttpError(400, "Pilih file XLSX dengan ukuran maksimal 10 MiB.");
  }
  reportMetadata(body.name);
  const upload = checked(await db.from("iw29_uploads").insert({
    source, user_id: userId, file_name: body.name, byte_size: body.size
  }).select("id").single());
  const path = upload.id + ".xlsx";
  const signed = checked(await db.storage.from(BUCKET).createSignedUploadUrl(path, { upsert: false }));
  return { uploadId: upload.id, path, token: signed.token };
}

async function processUpload(db, source, userId, uploadId) {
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

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  try {
    const { VITE_SUPABASE_URL: url, SUPABASE_SECRET_KEY: secret, IW29_SAP_SOURCE: source = "iw29" } = process.env;
    if (!url || !secret) throw new HttpError(503, "Koneksi server Supabase belum dikonfigurasi.");
    const db = createClient(url, secret, { auth: { persistSession: false, autoRefreshToken: false } });
    const { userId, role } = await caller(req, db);
    if (req.method === "GET") return res.status(200).json(await list(db, source, new URL(req.url, "http://localhost").searchParams, role));
    if (req.method !== "POST") {
      res.setHeader("Allow", "GET, POST");
      throw new HttpError(405, "Metode tidak tersedia.");
    }
    if (role !== "reviewer") throw new HttpError(403, "Pengiriman IW29 memerlukan peran reviewer.");
    if (!req.body || typeof req.body !== "object") throw new HttpError(400, "Permintaan JSON tidak valid.");
    const { action, uploadId } = req.body;
    if (action === "prepare") return res.status(201).json(await prepare(db, source, userId, req.body));
    if (action === "process") return res.status(200).json(await processUpload(db, source, userId, uploadId));
    throw new HttpError(400, "Aksi tidak dikenal.");
  } catch (error) {
    if (error instanceof HttpError) return res.status(error.status).json({ error: error.message });
    if (error instanceof InvalidWorkbook) return res.status(422).json({ error: error.message });
    console.error("iw29 API", error.code ?? error.name, error.message);
    return res.status(500).json({ error: "Permintaan belum terkonfirmasi. Silakan coba lagi." });
  }
}
