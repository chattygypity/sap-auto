import { createHash } from "node:crypto";
import { checked, HttpError, UUID } from "./iw29-http.js";
import { rkapExceptions, rkapLanes, rkapMetric, rkapPeriods } from "../shared/rkap-kpi.js";

const PAGE = 50;
const CSV_LIMIT = 5000;

export const sourceMonth = (month, lane) => {
  if (!/^20\d{2}-(0[1-9]|1[0-2])$/.test(month ?? "") || !Object.hasOwn(rkapLanes, lane)) {
    throw new HttpError(400, "Periode dan sumber laporan tidak valid.");
  }
  return { p_month: month + "-01", p_lane: lane };
};

export const optionalId = value => {
  if (value && !UUID.test(value)) throw new HttpError(400, "ID versi atau revisi tutup bulan tidak valid.");
  return value || null;
};

export async function closeRkapMonth(db, source, actor, month, lane, body = null) {
  if (body && (typeof body.token !== "string" || !/^[a-f0-9]{64}$/.test(body.token)
      || typeof body.reason !== "string" || !body.reason.trim() || body.reason.length > 1000
      || body.reconciled !== true)) {
    throw new HttpError(400, "Konfirmasikan rekonsiliasi, periksa pratinjau, dan isi alasan tutup bulan.");
  }
  return checked(await db.rpc("rkap_close_month", {
    p_source: source, p_actor: actor, ...sourceMonth(month, lane),
    p_token: body?.token ?? null, p_reason: body?.reason ?? null, p_include_pending: body?.includePending === true
  }));
}

const csvCell = (value, identifier = false) => {
  if (value == null) return '""';
  let text = String(value);
  if (typeof value === "string" && (/^[\s\uFEFF]*[=+\-@\t\r\n]/.test(text) || identifier && /^\d+$/.test(text))) {
    text = "'" + text;
  }
  return '"' + text.replaceAll('"', '""') + '"';
};

export const csvLines = rows => "\uFEFF" + rows.map(row => row.map(value =>
  Array.isArray(value) ? csvCell(...value) : csvCell(value)).join(",")).join("\r\n");

const metricData = (row, actual, plan, closed) => {
  const m = rkapMetric(row[actual], row[plan], closed);
  return [m.plan, m.actual, m.percentage == null ? null : m.percentage * 100, m.delta, m.remaining, m.status];
};

function summaryCsv(data, filterUnit, filterFuel) {
  const rows = [
    ["Periode", "Sumber", "Versi RKAP", "Status periode", "Cutoff WITA", "Revisi tutup", "Filter departemen",
      "Filter BBM", "Cakupan", "Departemen", "Pagu liter", "Realisasi liter", "Serapan liter (%)", "Deviasi liter",
      "Sisa liter", "Status liter", "Pagu sebelum admin (Rp)", "Realisasi sebelum admin (Rp)", "Serapan rupiah (%)",
      "Deviasi rupiah", "Sisa rupiah", "Status rupiah", "Pagu termasuk admin (Rp)", "Dampak volume (Rp)",
      "Dampak tarif (Rp)", "Transaksi",
      "Transaksi belum dipetakan", "Transaksi tanpa pagu", "Transaksi pada pagu nol", "Liter pengecualian", "Rupiah pengecualian"]
  ];
  function add(scope, label, row, meta) {
    const complete = meta.state === "closed";
    const prefix = [meta.month.slice(0,7), rkapLanes[data.lane], meta.version, rkapPeriods[meta.state],
      meta.cutoff, meta.revision, [filterUnit, true], filterFuel];
    rows.push([...prefix, scope, label,
      ...metricData(row, "liters", "plan_liters", complete), ...metricData(row, "cost", "plan_cost", complete),
      row.plan_gross, row.volume_delta, row.rate_delta, row.count,
      row.unmapped, row.unbudgeted, row.zero_budget, row.exception_liters, row.exception_cost]);
  }
  add("Bulan", "Total", data.summary, data.summary);
  for (const row of data.departments) add("Bulan", row.label, row, data.summary);
  for (const row of data.trend) add("Tren bulanan", "Total", row, row);
  if (data.ytd.through) {
    const through = data.trend.find(row => row.month === data.ytd.through);
    const meta = { ...through, version:null, revision:null };
    add("YTD", "Total", data.ytd, meta);
    add("Sisa pagu tahun dengan realisasi YTD", "Total", { ...data.ytd, plan_liters:data.ytd.annual_liters,
      plan_cost:data.ytd.annual_cost, plan_gross:data.ytd.annual_gross }, { ...meta, state:"open" });
  }
  return csvLines(rows);
}

function transactionsCsv(data) {
  const labels = new Map(data.available_units.map(row => [row.code,row.label]));
  return csvLines([
    ["Sumber", "Versi RKAP", "Revisi tutup", "Tanggal", "Notifikasi", "Order", "Departemen sumber",
      "Unit kerja sumber", "Departemen RKAP", "Kategori", "Jenis BBM", "Liter", "Biaya sebelum admin (Rp)",
      "No polisi", "Status realisasi", "Pengecualian", "ID transaksi"],
    ...data.rows.map(row => [rkapLanes[data.lane], data.summary.version, data.summary.revision, row.day,
      [row.notif,true], [row.sap_order,true], row.dept, row.unit, labels.get(row.unit_code) ?? "",
      row.category, row.fuel, row.liters, row.cost, row.plate, row.status, rkapExceptions[row.exception],
      [row.id,true]])
  ]);
}

export async function sendRkapReport(res, db, source, actor, query) {
  const month = query.get("month");
  const lane = query.get("lane") ?? "pilot";
  const unit = query.get("unit") ?? "";
  const fuel = query.get("fuel") ?? "";
  const exception = query.get("exception") ?? "";
  const page = query.get("page") ?? "0";
  const format = query.get("format") ?? "";
  if (unit.length > 100 || fuel.length > 160 || !/^\d{1,5}$/.test(page)
      || (exception && !Object.hasOwn(rkapExceptions, exception))
      || !["", "csv", "transactions"].includes(format)) {
    throw new HttpError(400, "Filter atau format laporan tidak valid.");
  }
  const data = checked(await db.rpc("rkap_kpi_report", {
    p_source: source, p_actor: actor, ...sourceMonth(month, lane),
    p_unit: unit, p_fuel: fuel, p_version: optionalId(query.get("version")), p_close: optionalId(query.get("close")),
    p_exception: exception, p_offset: format ? 0 : Number(page) * PAGE,
    p_limit: format === "transactions" ? CSV_LIMIT : format === "csv" ? 0 : PAGE
  }));
  const { rows, detail_digest, ...summary } = data;
  const fingerprint = createHash("sha256").update(JSON.stringify({summary,detail_digest})).digest("hex");
  if (!format) {
    return res.status(200).json({ ...summary, rows, fingerprint, more: data.detail_count > (Number(page)+1)*PAGE });
  }
  if (query.has("fingerprint") && query.get("fingerprint") !== fingerprint) {
    throw new HttpError(409, "Laporan berubah. Muat ulang sebelum mengunduh.");
  }
  if (format === "transactions" && data.detail_count > CSV_LIMIT) {
    throw new HttpError(400, "Persempit filter untuk mengunduh maksimal 5.000 transaksi.");
  }
  const name = format === "transactions" ? "transaksi-rkap-bbm" : "kpi-rkap-bbm";
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="' + name + "-" + lane + "-" + month + '.csv"');
  return res.status(200).send(format === "transactions" ? transactionsCsv(data) : summaryCsv(data, unit, fuel));
}
