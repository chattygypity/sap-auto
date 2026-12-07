import { createHash, randomUUID } from "node:crypto";
import { authenticatedUser, checked, HttpError, respondError, serverContext, UUID } from "../server/iw29-http.js";
import { odometerReaderConfig, readConfiguredOdometerPhoto } from "../server/odometer-ai.js";

const BUCKET = "odo-private";
const MAIN_LIMIT = 1_500_000;
const CONTEXT_LIMIT = 300_000;
const PNG_HEADER = Buffer.from("89504e470d0a1a0a", "hex");
const PNG_END = Buffer.from("0000000049454e44ae426082", "hex");
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

function id(value) {
  if (typeof value !== "string" || !UUID.test(value)) throw new HttpError(400, "ID Odometer tidak valid.");
  return value.toLowerCase();
}

function text(value, limit, required = true) {
  if (typeof value !== "string" || value.length > limit || (required && !value.trim())) {
    throw new HttpError(400, "Periksa isian formulir Odometer.");
  }
  return value.trim();
}

function integer(value, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new HttpError(400, "Periksa angka pada formulir Odometer.");
  }
  return value;
}

function stage(value) {
  if (value !== "start" && value !== "end") throw new HttpError(400, "Tahap foto tidak valid.");
  return value;
}

function png(encoded, maxBytes, maxSide) {
  if (typeof encoded !== "string" || encoded.length > 4 * Math.ceil(maxBytes / 3)) {
    throw new HttpError(400, "Ukuran foto PNG tidak sesuai.");
  }
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length < 45 || bytes.length > maxBytes || bytes.toString("base64") !== encoded ||
    !bytes.subarray(0, 8).equals(PNG_HEADER) || bytes.readUInt32BE(8) !== 13 ||
    bytes.toString("ascii", 12, 16) !== "IHDR" || !bytes.subarray(-12).equals(PNG_END)) {
    throw new HttpError(400, "Pilih foto PNG yang valid.");
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (!width || !height || width > maxSide || height > maxSide) throw new HttpError(400, "Dimensi foto terlalu besar.");
  return bytes;
}

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const photoPath = (uploadId, context) => uploadId + (context ? "-panel.png" : ".png");

async function storePhoto(storage, path, bytes, expectedHash) {
  const { error } = await storage.upload(path, bytes, { contentType: "image/png", upsert: false });
  if (!error) return;
  if (Number(error.status) !== 409 && String(error.statusCode) !== "409" && error.code !== "ResourceAlreadyExists") throw error;
  const existing = checked(await storage.download(path));
  if (digest(Buffer.from(await existing.arrayBuffer())) !== expectedHash) {
    throw new HttpError(409, "Berkas bukti berbeda dari unggahan yang didaftarkan.");
  }
}

export async function capture(db, scope, input) {
  const phase = stage(input.stage);
  const photo = png(input.png, MAIN_LIMIT, 1600);
  const context = input.contextPng === undefined ? null : png(input.contextPng, CONTEXT_LIMIT, 800);
  if (typeof input.at !== "string" || !ISO_TIME.test(input.at) || !Number.isFinite(Date.parse(input.at)) ||
    new Date(input.at).toISOString() !== input.at) throw new HttpError(400, "Waktu foto tidak valid.");
  const args = { tripId: id(input.tripId), uploadId: id(input.uploadId), stage: phase, at: input.at,
    digest: digest(photo), contextDigest: context ? digest(context) : null };
  if (phase === "start" && input.pool !== true) {
    args.vehicleId = text(input.vehicleId, 60);
    args.destination = text(input.destination, 120);
  }
  const reserved = checked(await db.rpc("odo_capture", { ...scope, p_args: args, p_commit: false }));
  if (reserved.complete) return reserved.trip;
  const storage = db.storage.from(BUCKET);
  await storePhoto(storage, photoPath(args.uploadId, false), photo, args.digest);
  if (context) await storePhoto(storage, photoPath(args.uploadId, true), context, args.contextDigest);
  const saved = checked(await db.rpc("odo_capture", { ...scope, p_args: args, p_commit: true }));
  return saved.trip;
}

async function loadPhoto(storage, path, expectedHash, limit, maxSide) {
  const file = checked(await storage.download(path));
  if (file.size > limit) throw new Error("Ukuran bukti tersimpan tidak sesuai.");
  const bytes = Buffer.from(await file.arrayBuffer());
  if (digest(bytes) !== expectedHash) throw new Error("Berkas bukti tersimpan berbeda.");
  return png(bytes.toString("base64"), limit, maxSide);
}

export async function readTripPhotos(db, scope, trip, config, read = readConfiguredOdometerPhoto) {
  const requests = ["start", "end"].map(async (stage) => {
    const args = { ...scope, p_trip: trip, p_stage: stage, p_claim: randomUUID() };
    const job = checked(await db.rpc("odo_ai_claim", { ...args, p_model: config.model }));
    if (!job.claimed) return "existing";
    let result = null;
    try {
      const storage = db.storage.from(BUCKET);
      const images = await Promise.all([
        loadPhoto(storage, photoPath(job.uploadId, false), job.digest, MAIN_LIMIT, 1600),
        ...(job.contextDigest ? [
          loadPhoto(storage, photoPath(job.uploadId, true), job.contextDigest, CONTEXT_LIMIT, 800)
        ] : [])
      ]);
      result = await read(config, images);
    } catch (error) {
      console.warn("Odometer AI attempt failed", stage, error.status ?? error.name);
    }
    const saved = checked(await db.rpc("odo_ai_finish", { ...args, p_result: result }));
    return saved && result ? "ready" : "failed";
  });
  const results = await Promise.allSettled(requests);
  const problem = results.find((result) => result.status === "rejected");
  if (problem) throw problem.reason;
  return {
    ready: results.filter((result) => result.value === "ready").length,
    failed: results.some((result) => result.value === "failed")
  };
}

function actionArgs(action, input) {
  switch (action) {
    case "requestVehicle":
      return { id: id(input.id), vehicleId: text(input.vehicleId, 60) };
    case "assignVehicle":
      return { id: id(input.id), driverId: id(input.driverId), vehicleId: text(input.vehicleId, 60),
        hours: integer(input.hours, 1, 168) };
    case "decideAssignment":
      if (!["APPROVED", "REJECTED"].includes(input.decision)) throw new HttpError(400, "Keputusan tidak valid.");
      return { id: id(input.id), decision: input.decision, note: text(input.note ?? "", 200, false),
        hours: input.decision === "APPROVED" ? integer(input.hours, 1, 168) : null };
    case "cancelAssignment":
      return { id: id(input.id), reason: text(input.reason, 250) };
    case "review":
    case "cancel":
      return { id: id(input.tripId), revision: integer(input.revision, 1, 2147483647), reason: text(input.reason, 250),
        ...(action === "review" ? { start: integer(input.start, 0, 99999999), end: integer(input.end, 0, 99999999) } : {}) };
    default:
      throw new HttpError(400, "Aksi Odometer tidak dikenal.");
  }
}

export async function odometerRequest(req, db, source) {
  if (req.method !== "POST") throw new HttpError(405, "Metode tidak tersedia.");
  const userId = await authenticatedUser(req, db, "Masuk untuk mengakses Odometer.");
  const scope = { p_source: source, p_actor: userId };
  const { action, input } = req.body ?? {};
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new HttpError(400, "Permintaan tidak valid.");
  if (action === "state") {
    const state = checked(await db.rpc("odo_state", scope));
    const reader = state.actor.admin ? odometerReaderConfig() : null;
    return { ...state, aiAvailable: Boolean(reader), lcdPilot: Boolean(reader?.lcd) };
  }
  if (action === "capture") return capture(db, scope, input);
  if (action === "poolManual") {
    if (typeof input.at !== "string" || !ISO_TIME.test(input.at) || !Number.isFinite(Date.parse(input.at))) {
      throw new HttpError(400, "Waktu pencatatan tidak valid.");
    }
    return checked(await db.rpc("odo_pool_manual", { ...scope, p_args: {
      tripId: id(input.tripId), stage: stage(input.stage), at: input.at,
      revision: integer(input.revision, 1, 2147483647), km: integer(input.km, 0, 99999999),
      reason: text(input.reason, 250)
    } }));
  }
  if (action === "readPhotos") {
    const config = odometerReaderConfig();
    if (!config) throw new HttpError(503, "Pembacaan foto belum dikonfigurasi.");
    return readTripPhotos(db, scope, id(input.tripId), config);
  }
  if (action === "proof") {
    const upload = checked(await db.rpc("odo_proof", { ...scope, p_trip: id(input.tripId), p_stage: stage(input.stage) }));
    const { data, error } = await db.storage.from(BUCKET).createSignedUrl(photoPath(upload, input.context === true), 90);
    if (error && (Number(error.status) === 404 || String(error.statusCode) === "404")) throw new HttpError(404, "Foto tidak ditemukan.");
    return { url: checked({ data, error }).signedUrl };
  }
  return checked(await db.rpc("odo_action", { ...scope, p_action: action, p_args: actionArgs(action, input) }));
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") res.setHeader("Allow", "POST");
  try {
    const { db, source } = serverContext();
    return res.status(200).json(await odometerRequest(req, db, source));
  } catch (error) {
    return respondError(res, error);
  }
}
