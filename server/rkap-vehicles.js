import { createHash } from "node:crypto";
import { checked, HttpError, UUID } from "./iw29-http.js";
import { csvLines, optionalId, sourceMonth } from "./rkap-report.js";
import { rkapLanes, rkapMetric, rkapPeriods } from "../shared/rkap-kpi.js";
import { vehicleMappings } from "../shared/rkap-vehicles.js";

const fuels = ["PERTAMAX", "DEXLITE"];
const pageSize = 50;

function requiredId(value) {
  if (typeof value !== "string" || !UUID.test(value)) throw new HttpError(400, "ID kendaraan atau RKAP tidak valid.");
  return value;
}

function day(value, mandatory) {
  if (!value && !mandatory) return null;
  if (typeof value !== "string" || !/^20\d{2}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0,10) !== value) {
    throw new HttpError(400, "Tanggal mulai atau akhir nopol tidak valid.");
  }
  return value;
}

export async function vehicleMaster(db, source, actor, body = null) {
  const operation = body?.operation ?? "list";
  if (body && !["add","replace","end"].includes(operation)) throw new HttpError(400, "Tindakan nopol tidak valid.");
  const input = {};
  if (body && operation !== "end") {
    if (typeof body.plate !== "string" || !body.plate.trim() || body.plate.length>40 ||
        (!body.vehicle && (typeof body.master !== "string" || !body.master || body.master.length>80))) {
      throw new HttpError(400, "Pilih kendaraan dari master dan isi nopol definitif.");
    }
    input.plate = body.plate;
    input.from = day(body.from,true);
    input.vehicle = optionalId(body.vehicle);
    input.master = input.vehicle ? null : body.master;
  }
  if (body) input.until = day(body.until,operation==="end");
  if (["replace","end"].includes(operation)) input.previous = requiredId(body.previous);
  return checked(await db.rpc("rkap_vehicle_master", {
    p_source:source,p_actor:actor,p_action:operation,p_input:input
  }));
}

export async function vehiclePlan(db, source, actor, action, data) {
  const month = Number(data.month);
  if (!Number.isInteger(month) || month<1 || month>12 || typeof data.unit !== "string" ||
      !data.unit || data.unit.length>100 || !fuels.includes(data.fuel)) {
    throw new HttpError(400, "Periksa bulan, unit dan jenis BBM untuk alokasi.");
  }
  const input = {};
  if (action==="save") {
    if (!Array.isArray(data.rows) || data.rows.length>500 || !Number.isInteger(data.revision) || data.revision<1 ||
        data.revision>2147483647 || data.rows.some(row => !row || typeof row.vehicle_id !== "string" ||
          !UUID.test(row.vehicle_id) || typeof row.liters !== "number" || !Number.isFinite(row.liters) ||
          row.liters<0 || row.liters>100000000 || Number(row.liters.toFixed(9))!==row.liters)) {
      throw new HttpError(400, "Periksa revisi, kendaraan, dan liter alokasi (maksimal 9 desimal).");
    }
    input.rows = data.rows.map(({vehicle_id,liters}) => ({vehicle_id,liters}));
    input.revision = data.revision;
  }
  if (action==="suggest") {
    const history = sourceMonth(data.history,data.lane);
    input.month = history.p_month;
    input.lane = history.p_lane;
  }
  return checked(await db.rpc("rkap_vehicle_plan", {
    p_source:source,p_actor:actor,p_action:action,p_id:requiredId(data.id),p_month:month,p_unit:data.unit,
    p_fuel:data.fuel,p_input:input
  }));
}

function reportCsv(data, lane) {
  const prefix = [data.month.slice(0,7),rkapLanes[lane],data.version,rkapPeriods[data.state],data.cutoff,data.close_revision];
  const columns = ["Periode","Sumber","Versi RKAP","Status periode","Cutoff WITA","Revisi tutup","Cakupan",
    "Kendaraan","Departemen","BBM","Pemetaan kendaraan","Pagu induk liter","Pagu induk rupiah","Alokasi liter",
    "Alokasi rupiah","Belum dialokasikan liter","Belum dialokasikan rupiah","Realisasi liter","Realisasi rupiah",
    "Serapan liter (%)","Serapan rupiah (%)","Deviasi liter","Deviasi rupiah","Transaksi"];
  const vehicleRows = data.vehicles.map(row => {
    const liters = rkapMetric(row.liters,row.allocation_liters,data.state==="closed");
    const cost = rkapMetric(row.cost,row.allocation_cost,data.state==="closed");
    return [...prefix,"Kendaraan",row.plate ?? vehicleMappings[row.vehicle_mapping],row.unit_label,row.fuel,
      vehicleMappings[row.vehicle_mapping],null,null,row.allocation_liters,row.allocation_cost,null,null,row.liters,row.cost,
      liters.percentage==null?null:liters.percentage*100,cost.percentage==null?null:cost.percentage*100,liters.delta,cost.delta,row.count];
  });
  const budgets = data.balances.map(row => [...prefix,"Pagu departemen",null,row.label,row.fuel,null,row.liters,
    row.rupiah,row.allocated_liters,row.allocated_cost,row.unallocated_liters,row.unallocated_cost,null,null,null,null,null,null,null]);
  return csvLines([columns,...vehicleRows,...budgets]);
}

function detailCsv(data, lane) {
  return csvLines([["Sumber","Versi RKAP","Revisi tutup","Tanggal","Notifikasi","Order","Nopol transaksi",
    "Pemetaan kendaraan","Departemen sumber","Unit sumber","Kode unit RKAP","BBM","Liter","Rupiah sebelum admin","ID transaksi"],
  ...data.rows.map(row => [rkapLanes[lane],data.version,data.close_revision,row.day,[row.notif,true],[row.sap_order,true],
    row.plate,vehicleMappings[row.vehicle_mapping],row.dept,row.unit,[row.unit_code,true],row.fuel,row.liters,row.cost,[row.id,true]])]);
}

export async function sendVehicleReport(res, db, source, actor, query) {
  const month = query.get("month");
  const lane = query.get("lane") ?? "pilot";
  const unit = query.get("unit") ?? "";
  const fuel = query.get("fuel") ?? "";
  const vehicle = query.get("vehicle") ?? "";
  const page = query.get("page") ?? "0";
  const format = query.get("format") ?? "";
  if (unit.length>100 || fuel.length>160 || vehicle && vehicle!=="unresolved" && !UUID.test(vehicle)
      || !/^\d{1,5}$/.test(page) || !["","csv","transactions"].includes(format)) {
    throw new HttpError(400, "Filter laporan kendaraan tidak valid.");
  }
  const data = checked(await db.rpc("rkap_vehicle_report", {
    p_source:source,p_actor:actor,...sourceMonth(month,lane),p_unit:unit,p_fuel:fuel,
    p_version:optionalId(query.get("version")),p_close:optionalId(query.get("close")),p_vehicle:vehicle,
    p_offset:format?0:Number(page)*pageSize,p_limit:format==="transactions"?5000:format?0:pageSize
  }));
  const { rows,detail_digest,...report } = data;
  const fingerprint = createHash("sha256").update(JSON.stringify({report,detail_digest})).digest("hex");
  if (!format) return res.status(200).json({ ...report, rows, fingerprint, more:data.detail_count>(Number(page)+1)*pageSize });
  if (query.has("fingerprint") && query.get("fingerprint")!==fingerprint) {
    throw new HttpError(409, "Data kendaraan berubah. Muat ulang sebelum mengunduh.");
  }
  if (format==="transactions" && data.detail_count>5000) {
    throw new HttpError(400, "Persempit filter untuk mengunduh maksimal 5.000 transaksi.");
  }
  res.setHeader("Content-Type","text/csv; charset=utf-8");
  res.setHeader("Content-Disposition",'attachment; filename="rkap-kendaraan-'+format+"-"+lane+"-"+month+'.csv"');
  return res.status(200).send(format==="transactions"?detailCsv(data,lane):reportCsv(data,lane));
}
