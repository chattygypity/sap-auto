import { caller, checked, HttpError, prepareImport, processUpload, RECEIPT, respondError, serverContext, UUID, workflowCaller } from "../server/iw29-http.js";

const PAGE_SIZE = 30;
const SNAPSHOT = "snapshot_key,exported_at,row_number,notif,valid_notif,status,indication,reason,data";
const WORK_ITEM = SNAPSHOT + ",request_type,sap_completed,sap_review,realization_status,sheets_recorded";

async function list(db, source, params, { userId, role, workflowAdmin }) {
  const view = params.get("view") ?? "imports";
  const pageText = params.get("page") ?? "0";
  if (!/^\d{1,5}$/.test(pageText)) throw new HttpError(400, "Halaman tidak valid.");
  const offset = Number(pageText) * PAGE_SIZE;
  if (view === "imports") {
    const query = db.from("iw29_imports").select(RECEIPT).eq("source", source);
    const receipt = params.get("receipt");
    if (receipt !== null) {
      if (!UUID.test(receipt)) throw new HttpError(400, "ID tanda terima tidak valid.");
      query.eq("id", receipt);
    } else {
      query.is("archived_at", null);
    }
    const rows = checked(await query.order("imported_at", { ascending: false }).order("id").range(offset, offset + PAGE_SIZE));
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
  if (view === "candidate") {
    const notif = params.get("notif") ?? "";
    if (!/^\d{6,20}$/.test(notif)) throw new HttpError(400, "Nomor notifikasi tidak valid.");
    const row = checked(await db.from("iw29_work_items").select(WORK_ITEM).eq("source", source)
      .eq("valid_notif", true).eq("notif", notif).maybeSingle());
    if (!row) throw new HttpError(404, "Notifikasi SAP tidak ditemukan.");
    return { row, role };
  }
  if (view === "pipeline") {
    if (!workflowAdmin) throw new HttpError(403, "Akses Admin Sarana BBM diperlukan.");
    const data = checked(await db.rpc("iw29_pipeline", { p_source: source, p_actor: userId,
      p_status: params.get("status") ?? "BBM", p_notif: params.get("notif") ?? "", p_stage: params.get("stage") ?? "ALL",
      p_offset: offset, p_limit: PAGE_SIZE }));
    return { ...data, role };
  }
  if (view !== "candidates") throw new HttpError(400, "Tampilan tidak dikenal.");
  const filter = params.get("status") ?? "BBM";
  const notif = params.get("notif") ?? "";
  const query = db.from("iw29_work_items").select(WORK_ITEM).eq("source", source);
  if (notif && !/^\d{1,20}$/.test(notif)) throw new HttpError(400, "Pencarian menggunakan angka nomor notif.");
  if (notif) query.like("notif", notif + "%");
  if (filter === "OTHER") query.eq("indication", false).eq("sap_completed", false).is("request_type", null);
  else if (filter === "BBM") query.or("indication.eq.true,sap_completed.eq.true,request_type.not.is.null");
  else if (filter === "SELESAI") query.eq("sap_completed", true);
  else if (filter === "SIAP") query.eq("indication", true).eq("status", "SIAP").eq("sap_completed", false);
  else if (filter === "TINJAU") query.or("sap_review.not.is.null,and(indication.eq.true,status.eq.TINJAU,sap_completed.eq.false)");
  else if (filter !== "ALL") throw new HttpError(400, "Filter status tidak valid.");
  const rows = checked(await query.order("exported_at", { ascending: false })
    .order("row_number").order("snapshot_key").range(offset, offset + PAGE_SIZE));
  return { rows: rows.slice(0, PAGE_SIZE), more: rows.length > PAGE_SIZE, role };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  try {
    const { db, source } = serverContext();
    if (req.method === "GET") {
      const access = await workflowCaller(req, db, source);
      return res.status(200).json({ ...await list(db, source, new URL(req.url, "http://localhost").searchParams, access),
        workflowAdmin: access.workflowAdmin });
    }
    const { userId, role } = await caller(req, db);
    if (req.method !== "POST") {
      res.setHeader("Allow", "GET, POST");
      throw new HttpError(405, "Metode tidak tersedia.");
    }
    if (role !== "reviewer") throw new HttpError(403, "Pengiriman IW29 memerlukan peran reviewer.");
    if (!req.body || typeof req.body !== "object") throw new HttpError(400, "Permintaan JSON tidak valid.");
    const { action, uploadId } = req.body;
    if (action === "prepare") return res.status(201).json(await prepareImport(db, source, userId, req.body));
    if (action === "process") return res.status(200).json(await processUpload(db, source, userId, uploadId));
    throw new HttpError(400, "Aksi tidak dikenal.");
  } catch (error) {
    return respondError(res, error);
  }
}
