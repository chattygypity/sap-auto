import { createHash } from "node:crypto";
import { authenticatedUser, checked, HttpError, respondError, serverContext, UUID } from "../server/iw29-http.js";
import { RKAP_BUCKET, RKAP_MAX_BYTES, XLSX_TYPE, readRkapWorkbook, rkapWorkbook,
  summarizePlan, validatePlan } from "../server/rkap-workbook.js";
import { closeRkapMonth, sendRkapReport } from "../server/rkap-report.js";
import { sendVehicleReport, vehicleMaster, vehiclePlan } from "../server/rkap-vehicles.js";
import { saveForecastInput, sendForecast } from "../server/rkap-forecast.js";

const readYear = value => {
  if (!/^20\d{2}$/.test(String(value))) throw new HttpError(400, "Tahun RKAP harus 2000–2099.");
  return Number(value);
};
const readId = value => {
  if (typeof value !== "string" || !UUID.test(value)) throw new HttpError(400, "ID RKAP tidak valid.");
  return value;
};
const readRevision = value => {
  if (!Number.isInteger(value) || value < 1 || value > 2147483647) throw new HttpError(400, "Revisi RKAP tidak valid.");
  return value;
};

export async function rkapRequest(req, res, db, source) {
  res.setHeader("Cache-Control", "private, no-store");
  const actor = await authenticatedUser(req, db, "Masuk untuk mengakses RKAP BBM.");
  const rpc = async (action, input = {}) => checked(await db.rpc("rkap_workflow", {
    p_source: source, p_actor: actor, p_action: action, p_input: input
  }));
  const query = new URL(req.url, "http://localhost").searchParams;
  if (req.method === "GET") {
    const view = query.get("view") ?? "access";
    if (view === "kpi") return sendRkapReport(res, db, source, actor, query);
    if (view === "vehicle-kpi") return sendVehicleReport(res, db, source, actor, query);
    if (view === "forecast") return sendForecast(res,db,source,actor,query);
    if (view === "vehicle-master") return res.status(200).json(await vehicleMaster(db,source,actor));
    if (view === "vehicle-plan" || view === "vehicle-suggestion") {
      return res.status(200).json(await vehiclePlan(db,source,actor,
        view === "vehicle-plan" ? "view" : "suggest",Object.fromEntries(query)));
    }
    if (view === "close-preview") {
      return res.status(200).json(await closeRkapMonth(db, source, actor, query.get("month"), query.get("lane")));
    }
    if (view === "access") return res.status(200).json(await rpc("access"));
    if (view === "list") return res.status(200).json(await rpc("list", { year: readYear(query.get("year")) }));
    if (view === "version") return res.status(200).json(await rpc("view", { id: readId(query.get("id")) }));
    if (view === "event") {
      const event = query.get("event");
      if (!/^[1-9]\d{0,14}$/.test(event ?? "")) throw new HttpError(400, "ID riwayat RKAP tidak valid.");
      return res.status(200).json(await rpc("event", { id: readId(query.get("id")), event }));
    }
    if (view === "template") {
      const id = query.get("id");
      const year = readYear(query.get("year"));
      const version = id ? await rpc("view", { id: readId(id) }) : null;
      const catalog = version ? version.version.catalog : (await rpc("list", { year })).catalog;
      if (!catalog.length) throw new HttpError(409, "Master unit RKAP belum tersedia.");
      const targetYear = version?.version.year ?? year;
      const file = await rkapWorkbook(targetYear, catalog, version?.lines, version?.version.admin_pct);
      res.setHeader("Content-Type", XLSX_TYPE);
      res.setHeader("Content-Disposition", 'attachment; filename="RKAP-BBM-' + targetYear +
        (version ? "-v" + version.version.version : "-template") + '.xlsx"');
      return res.status(200).send(file);
    }
    throw new HttpError(400, "Tampilan RKAP tidak dikenal.");
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Metode tidak didukung." });
  }
  const body = req.body ?? {};
  if (body.action === "forecast-input") return res.status(200).json(await saveForecastInput(db,source,actor,body));
  if (body.action === "vehicle-plate") return res.status(200).json(await vehicleMaster(db,source,actor,body));
  if (body.action === "vehicle-save") return res.status(200).json(await vehiclePlan(db,source,actor,"save",body));
  if (body.action === "close-month") {
    return res.status(200).json(await closeRkapMonth(db, source, actor, body.month, body.lane, body));
  }
  if (body.action === "create") {
    const input = { year: readYear(body.year), id: body.parent ? readId(body.parent) : null };
    return res.status(200).json(await rpc("create", input));
  }
  const id = readId(body.id);
  if (body.action === "upload") {
    if (typeof body.name !== "string" || !/\.xlsx$/i.test(body.name) || body.name.length > 200 ||
        !Number.isInteger(body.size) || body.size < 1 || body.size > RKAP_MAX_BYTES) {
      throw new HttpError(400, "Pilih file XLSX maksimal 2 MiB.");
    }
    const upload = await rpc("upload", { id, name: body.name, size: body.size, revision: readRevision(body.revision) });
    const path = upload.id + ".xlsx";
    const signed = checked(await db.storage.from(RKAP_BUCKET).createSignedUploadUrl(path, { upsert: false }));
    return res.status(200).json({ upload: upload.id, path, token: signed.token });
  }
  if (body.action === "preview") {
    const upload = readId(body.upload);
    const meta = await rpc("upload_info", { id, upload });
    const file = await db.storage.from(RKAP_BUCKET).download(upload + ".xlsx");
    if (file.error) throw new HttpError(409, "File belum tersedia. Coba periksa kembali setelah unggahan selesai.");
    const bytes = Buffer.from(await file.data.arrayBuffer());
    if (bytes.length !== meta.byte_size) throw new HttpError(400, "Ukuran file berbeda dari saat unggah.");
    const digest = createHash("sha256").update(bytes).digest("hex");
    const parsed = await readRkapWorkbook(bytes, meta.year, meta.catalog);
    const receipt = await rpc("stage", { id, upload, digest, ...parsed });
    const plan = await rpc("view", { id });
    return res.status(200).json({
      id: receipt.id, already: receipt.already, errors: receipt.errors,
      count: receipt.count, summary: summarizePlan(receipt.lines, receipt.admin_pct),
      active: plan.active ? summarizePlan(plan.active.lines, plan.active.admin_pct) : null
    });
  }
  if (body.action === "apply") return res.status(200).json(await rpc("apply", { id, receipt: readId(body.receipt) }));

  const input = { id, revision: readRevision(body.revision) };
  if (body.action === "save") {
    const { admin_pct, lines } = body;
    const current = await rpc("view", { id });
    if (!Array.isArray(lines) || lines.length > current.lines.length) {
      throw new HttpError(400, "Daftar anggaran tidak valid.");
    }
    const errors = validatePlan(current.version.catalog, lines, admin_pct ?? null, false);
    if (errors.length) return res.status(400).json({ error: errors[0].message, errors });
    return res.status(200).json(await rpc("save", {
      ...input, admin_pct: admin_pct ?? null,
      lines: lines.map(({ month, unit_code, fuel, liters, rate }) =>
        ({ month, unit_code, fuel, liters: liters ?? null, rate: rate ?? null }))
    }));
  }
  if (["submit", "publish", "return"].includes(body.action)) {
    if (["publish", "return"].includes(body.action)) {
      if (typeof body.reason !== "string" || !body.reason.trim() || body.reason.length > 1000) {
        throw new HttpError(400, "Isi alasan keputusan (maksimal 1.000 karakter).");
      }
      input.reason = body.reason.trim();
    }
    return res.status(200).json(await rpc(body.action, input));
  }
  throw new HttpError(400, "Tindakan RKAP tidak dikenal.");
}

export default async function handler(req, res) {
  try {
    const { db, source } = serverContext();
    return await rkapRequest(req, res, db, source);
  } catch (error) {
    return respondError(res, error);
  }
}
