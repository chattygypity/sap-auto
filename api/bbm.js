import { caller, checked, HttpError, respondError, serverContext, UUID } from "../server/iw29-http.js";

const MONTH = /^20\d{2}-(?:0[1-9]|1[0-2])$/;
const DAY = /^20\d{2}-\d{2}-\d{2}$/;
const DAY_WITA = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Makassar", year: "numeric", month: "2-digit", day: "2-digit" });
const PAGE = 50;
const CSV_LIMIT = 5000;
const validDay = (day) => DAY.test(day) && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
const columns = [
  ["day", "Tanggal"], ["notif", "No Notif"], ["sap_order", "No Order"], ["unit", "Unit Kerja"],
  ["dept", "Departemen"], ["category", "Kategori"], ["fuel", "Jenis BBM"], ["liters", "Liter"],
  ["cost", "Biaya Rp"], ["plate", "No Pol"], ["id", "ID Transaksi"], ["sap_status", "Status SAP"],
  ["origin", "Sumber"]
];

function csvCell(value, forceText = false) {
  const text = String(value ?? "");
  let safe = text;
  if ((typeof value === "string" && /^\s*[=+\-@\t\r\n]/.test(text)) || (forceText && /^\d+$/.test(text))) {
    safe = "'" + text;
  }
  return '"' + safe.replaceAll('"', '""') + '"';
}

export async function getReport(req, res, db, source, role, userId) {
  const search = new URL(req.url, "http://localhost").searchParams;
  const view = search.get("view") ?? "report";
  if (view === "odometer") {
    const trip = search.get("tripId") ?? "";
    if (!UUID.test(trip)) throw new HttpError(400, "ID perjalanan tidak valid.");
    const proof = checked(await db.rpc("odo_verified", { p_source: source, p_actor: userId, p_trip: trip }));
    return res.status(200).json(proof);
  }
  if (view === "odometerTrips") {
    const day = search.get("day") ?? "";
    const driver = (search.get("driver") ?? "").trim();
    const vehicle = (search.get("vehicle") ?? "").trim();
    if (!validDay(day) || !driver || driver.length > 160 || !vehicle || vehicle.length > 60) {
      throw new HttpError(400, "Pilih tanggal penyaluran, pengemudi, dan kendaraan.");
    }
    const choices = checked(await db.rpc("bbm_odometer_trips", { p_source: source, p_actor: userId,
      p_day: day, p_driver: driver, p_vehicle: vehicle }));
    return res.status(200).json(choices);
  }
  if (view === "master") {
    const current = checked(await db.from("bbm_sheet_current").select("sync_id").eq("source", source).maybeSingle());
    const snapshot = current && checked(await db.from("bbm_sheet_sync")
      .select("catalog,captured_at,report_month").eq("id", current.sync_id).single());
    return res.status(200).json({ ...snapshot, today: DAY_WITA.format(new Date()), role });
  }
  if (view !== "report") throw new HttpError(400, "Tampilan BBM tidak dikenal.");
  const lane = search.get("lane") ?? "sheets";
  const month = search.get("month") ?? DAY_WITA.format(new Date()).slice(0, 7);
  const page = search.get("page") ?? "0";
  if (!["sheets", "pilot"].includes(lane) || !MONTH.test(month) || !/^\d{1,5}$/.test(page)) {
    throw new HttpError(400, "Periode, sumber, atau halaman laporan tidak valid.");
  }
  const csv = search.get("format") === "csv";
  const filters = Object.fromEntries(["dept", "fuel", "category"].map((key) => {
    const value = search.get(key) ?? "";
    if (value.length > 160) throw new HttpError(400, "Filter laporan terlalu panjang.");
    return [key, value];
  }));
  const params = { p_source: source, p_month: month + "-01",
    p_dept: filters.dept, p_fuel: filters.fuel, p_category: filters.category,
    p_offset: csv ? 0 : +page * PAGE, p_limit: csv ? CSV_LIMIT : PAGE };
  const result = checked(lane === "pilot" && !csv
    ? await db.rpc("bbm_pilot_report", params) : await db.rpc("bbm_report", { ...params, p_lane: lane }));
  if (csv) {
    if (result.summary.count > CSV_LIMIT) throw new HttpError(422, "Gunakan filter lebih sempit untuk ekspor hingga 5.000 transaksi.");
    const lines = [columns.map(([, title]) => csvCell(title)).join(","),
      ...result.rows.map((row) => columns.map(([key]) => csvCell(row[key], key === "notif" || key === "sap_order")).join(","))];
    res.setHeader("X-BBM-Report-Summary", JSON.stringify({ ...result.summary, capturedAt: result.capturedAt ?? null }));
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="bbm-' + lane + '-' + month + '.csv"');
    return res.status(200).send("\uFEFF" + lines.join("\r\n"));
  }
  return res.status(200).json({ ...result, month, more: (+page + 1) * PAGE < result.summary.count });
}

function postValues(input) {
  if (!input || !["manual", "approve", "complete"].includes(input.action)) throw new HttpError(400, "Aksi realisasi tidak dikenal.");
  const text = (key, size) => {
    const value = input[key] ?? "";
    if (typeof value !== "string" || value.length > size) throw new HttpError(400, "Periksa isian " + key + ".");
    return value.trim();
  };
  const order = text("order", 20);
  const sapStatus = text("sapStatus", 50);
  if (input.action === "complete") {
    if (typeof input.id !== "string" || !UUID.test(input.id) || !Number.isSafeInteger(input.revision) || input.revision < 1) {
      throw new HttpError(400, "Versi realisasi tidak valid.");
    }
    return { id: input.id, revision: input.revision, order, sapStatus };
  }
  const day = text("day", 10);
  if (!validDay(day)
    || typeof input.requestId !== "string" || !UUID.test(input.requestId)) throw new HttpError(400, "Tanggal atau ID pengiriman tidak valid.");
  const category = text("category", 16);
  const requester = text("requester", 160);
  const destination = text("destination", 240);
  if (!["Dinas", "Pribadi"].includes(category) || !requester || !destination) {
    throw new HttpError(400, "Lengkapi pemohon, kategori, dan tujuan.");
  }
  const liters = text("liters", 16).replace(",", ".");
  if (liters && (!/^\d{1,7}(?:\.\d{1,6})?$/.test(liters) || Number(liters) <= 0 || Number(liters) > 1000000)) {
    throw new HttpError(400, "Jumlah liter tidak valid.");
  }
  const odo = (key) => {
    const value = text(key, 10);
    if (!value) return null;
    if (!/^\d+$/.test(value) || Number(value) > 2147483647) throw new HttpError(400, "Odometer harus berupa bilangan bulat positif.");
    return Number(value);
  };
  const odoStart = odo("odoStart");
  const odoEnd = odo("odoEnd");
  if (odoStart != null && odoEnd != null && odoEnd < odoStart) throw new HttpError(400, "Odometer akhir lebih kecil dari awal.");
  const odoTripId = text("odoTripId", 36);
  if (odoTripId && (!UUID.test(odoTripId) || !Number.isSafeInteger(input.odoTripRevision) ||
    input.odoTripRevision < 1 || input.odoTripRevision > 2147483647)) {
    throw new HttpError(400, "ID atau revisi perjalanan Odometer tidak valid.");
  }
  const snapshot = text("snapshot", 32);
  if (input.action === "approve" && !/^[a-f0-9]{32}$/.test(snapshot)) throw new HttpError(400, "Versi kandidat SAP tidak valid.");
  return { requestId: input.requestId, day, notif: text("notif", 20), order, sapStatus, category, requester, destination,
    liters: liters || null, odoStart, odoEnd, snapshot, fuel: text("fuel", 60), unit: text("unit", 160),
    vehicle: text("vehicle", 60), driver: text("driver", 160), note: text("note", 500), delivered: input.delivered === true,
    ...(odoTripId ? { odoTripId, odoTripRevision: input.odoTripRevision } : {}) };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  try {
    const { db, source } = serverContext();
    const { userId, role } = await caller(req, db);
    if (req.method === "GET") return await getReport(req, res, db, source, role, userId);
    if (req.method !== "POST") {
      res.setHeader("Allow", "GET, POST");
      throw new HttpError(405, "Metode tidak tersedia.");
    }
    const input = req.body;
    const args = postValues(input);
    const procedure = args.odoTripId ? "bbm_post_with_odometer" : "bbm_post";
    const receipt = checked(await db.rpc(procedure, { p_source: source, p_actor: userId, p_action: input.action, p_args: args }));
    return res.status(200).json(receipt);
  } catch (error) {
    return respondError(res, error);
  }
}
