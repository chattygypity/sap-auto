import { createHash, randomBytes } from "node:crypto";
import { InvalidWorkbook, MAX_BYTES, reportMetadata, validISODate } from "../server/iw29.js";
import { caller, checked, HttpError, processUpload, RECEIPT, respondError, serverContext,
  signedUpload, UUID } from "../server/iw29-http.js";
import { ACTIVE_EXPORT_STATUSES } from "../shared/iw29-export-status.js";

const TOKEN = /^iw29_pc_([0-9a-f]{64})$/;
const DEVICE = "id,label,created_at,last_seen_at,revoked_at,supports_end_date";
const JOB = "id,device_id,requester_id,selected_on,end_on,status,decision_id,decision,decision_expires_at,file_name,receipt_id,error_code,created_at,updated_at,last_seen_at";
const hash = (value) => createHash("sha256").update(value).digest("hex");

function uuid(value) {
  if (typeof value !== "string" || !UUID.test(value)) throw new HttpError(400, "ID permintaan tidak valid.");
  return value;
}

function fields(body, keys) {
  return Object.fromEntries(keys.map((key) => [key, uuid(body[key])]));
}

function publicJob(job, actor) {
  if (!job) return null;
  const { requester_id, upload_id, claim_id, request_id, source, cancelled_by, ...safe } = job;
  return { ...safe, mine: requester_id === actor };
}

async function reviewerAction(req, db, source, input) {
  const { userId, role } = await caller(req, db);
  if (role !== "reviewer") throw new HttpError(403, "Antrean ekspor memerlukan peran reviewer.");
  if (req.method === "GET") {
    const [pcs, recent] = await Promise.all([
      db.from("iw29_devices").select(DEVICE).eq("source", source).is("revoked_at", null).order("created_at"),
      db.from("iw29_export_jobs").select(JOB).eq("source", source)
        .order("created_at", { ascending: false }).limit(10)
    ]);
    return { devices: checked(pcs), jobs: checked(recent).map((job) => publicJob(job, userId)) };
  }
  if (input.action === "register") {
    const label = typeof input.label === "string" ? input.label.trim() : "";
    if (!label || label.length > 60) throw new HttpError(400, "Masukkan nama Pendamping hingga 60 karakter.");
    const token = "iw29_pc_" + randomBytes(32).toString("hex");
    const device = checked(await db.from("iw29_devices").insert({ source, label, token_hash: hash(token),
      created_by: userId }).select(DEVICE).single());
    return { device, token };
  }
  if (input.action === "cancel") {
    const jobId = uuid(input.jobId);
    const status = input.status ?? "WAITING";
    if (!ACTIVE_EXPORT_STATUSES.includes(status)) throw new HttpError(400, "Status pembatalan tidak valid.");
    const job = checked(await db.rpc("iw29_cancel_export", {
      p_source: source, p_actor: userId, p_job: jobId, p_expected_status: status
    }));
    return { job: publicJob(job, userId) };
  }
  let args;
  if (input.action === "enqueue") {
    args = fields(input, ["deviceId", "requestId"]);
    for (const [field, label] of [["date", "awal"], ["endDate", "akhir"]]) {
      const value = input[field];
      if (value == null || value === "") continue;
      if (!validISODate(value)) throw new HttpError(400, "Tanggal " + label + " IW29 tidak valid.");
      args[field] = value;
    }
    if (args.date && args.endDate && args.endDate < args.date) {
      throw new HttpError(400, "Tanggal akhir IW29 harus sama dengan atau setelah tanggal awal.");
    }
  } else if (input.action === "revoke") {
    args = fields(input, ["deviceId"]);
  } else if (input.action === "decide") {
    args = fields(input, ["jobId", "decisionId"]);
    if (!["terminate", "cancel"].includes(input.decision)) throw new HttpError(400, "Keputusan sesi tidak valid.");
    args.decision = input.decision;
  } else if (input.action === "close") {
    args = fields(input, ["jobId"]);
  } else {
    throw new HttpError(400, "Aksi antrean tidak dikenal.");
  }
  const result = checked(await db.rpc("iw29_web_job", { p_source: source, p_actor: userId,
    p_action: input.action, p_args: args }));
  return input.action === "revoke" ? result : { job: publicJob(result, userId) };
}

async function processJob(db, source, rpc, args, job) {
  if (job.status === "CANCELLED") return { job };
  if (job.status === "COMPLETED") {
    const receipt = checked(await db.from("iw29_imports").select(RECEIPT).eq("id", job.receipt_id).single());
    return { job, receipt };
  }
  if (job.status !== "XLSX_READY" || !job.upload_id || !job.requester_id) {
    throw new HttpError(409, "Unggahan IW29 belum didaftarkan untuk pekerjaan ini.");
  }
  let receipt;
  try {
    receipt = await processUpload(db, source, job.requester_id, job.upload_id);
  } catch (error) {
    if (!(error instanceof InvalidWorkbook)) throw error;
    job = await rpc("finish", { ...args, result: "invalid_xlsx" });
    return { job, message: error.message };
  }
  job = await rpc("finalize", args);
  return { job, receipt };
}

async function deviceAction(db, source, input, token, storageOrigin) {
  const device = checked(await db.from("iw29_devices").select("id").eq("source", source)
    .eq("token_hash", hash(token)).is("revoked_at", null).maybeSingle());
  if (!device) throw new HttpError(401, "Kunci Pendamping tidak berlaku.");
  const rpc = async (action, args) => checked(await db.rpc("iw29_pc_job",
    { p_source: source, p_pc: device.id, p_action: action, p_args: args }));
  const supportsEndDate = input.supportsEndDate === true;
  if (input.action === "ping") return { ...(await rpc("ping", { supportsEndDate })), storageOrigin };
  if (input.action === "claim") {
    const job = await rpc("claim", { ...fields(input, ["claimId"]), supportsEndDate });
    // Pendamping lama membersihkan jurnal klaim saat web mengembalikan job null.
    return { job: job?.status === "CANCELLED" ? null : job };
  }
  const args = fields(input, ["claimId", "jobId"]);
  if (input.action === "heartbeat" || input.action === "read") return { job: await rpc(input.action, args) };
  if (input.action === "waitDuplicateLogin") {
    const job = await rpc(input.action, { ...args, decisionId: uuid(input.decisionId) });
    return { decision: job.status === "CANCELLED" ? "cancel" : job.decision ?? null };
  }
  if (input.action === "finish") {
    if (!["cancelled", "sap_failed", "invalid_xlsx", "interrupted"].includes(input.result)) {
      throw new HttpError(400, "Hasil ekspor tidak dikenal.");
    }
    return { job: await rpc("finish", { ...args, result: input.result }) };
  }
  if (input.action === "prepare") {
    if (typeof input.name !== "string" || !Number.isInteger(input.size) || input.size < 1 || input.size > MAX_BYTES) {
      throw new HttpError(400, "Ukuran XLSX ekspor tidak valid.");
    }
    const meta = reportMetadata(input.name);
    const job = await rpc("prepare", { ...args, name: input.name, size: input.size, date: meta.selected, endDate: meta.endOn });
    if (job.status !== "XLSX_READY" || !job.upload_id) return { job };
    try {
      const upload = await signedUpload(db, job.upload_id);
      return { job, upload: { url: upload.url } };
    } catch (error) {
      if (!["KeyAlreadyExists", "ResourceAlreadyExists", "already_exists"].includes(error.code)) throw error;
      try {
        return await processJob(db, source, rpc, args, job);
      } catch (processError) {
        if (processError instanceof HttpError && processError.status === 409) {
          throw new HttpError(503, "XLSX tersimpan belum bisa diproses. Silakan coba lagi.");
        }
        throw processError;
      }
    }
  }
  if (input.action === "process") return processJob(db, source, rpc, args, await rpc("read", args));
  throw new HttpError(400, "Aksi Pendamping tidak dikenal.");
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  try {
    if (!["GET", "POST"].includes(req.method)) {
      res.setHeader("Allow", "GET, POST");
      throw new HttpError(405, "Metode tidak tersedia.");
    }
    const input = req.method === "POST" ? req.body : {};
    if (!input || Array.isArray(input) || typeof input !== "object"
      || (req.method === "POST" && typeof input.action !== "string")) throw new HttpError(400, "Permintaan tidak valid.");
    const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1];
    const { db, source, storageOrigin } = serverContext();
    const result = req.method === "POST" && TOKEN.test(token ?? "")
      ? await deviceAction(db, source, input, token, storageOrigin)
      : await reviewerAction(req, db, source, input);
    return res.status(200).json(result);
  } catch (error) {
    return respondError(res, error);
  }
}
