import { createHash } from "node:crypto";
import { checked, HttpError } from "./iw29-http.js";
import { csvLines, optionalId, sourceMonth } from "./rkap-report.js";
import { buildRkapForecast } from "./rkap-forecast-model.js";
import { rkapLanes } from "../shared/rkap-kpi.js";
import { forecastRates, forecastStatuses } from "../shared/rkap-forecast.js";

function scope(data) {
  if (typeof data.unit!=="string" || !data.unit || data.unit.length>100 || !["PERTAMAX","DEXLITE"].includes(data.fuel)) {
    throw new HttpError(400,"Pilih departemen dan jenis BBM untuk prognosa.");
  }
  const { p_lane,p_month } = sourceMonth(data.month,data.lane);
  return {p_lane,p_month,p_unit:data.unit,p_fuel:data.fuel,p_vehicle:optionalId(data.vehicle)};
}

const optionalNumber = (value,max,digits,min=0) => {
  if (value==null) return null;
  if (typeof value!=="number" || !Number.isFinite(value) || value<min || value>max ||
      Number(value.toFixed(digits))!==value) {
    throw new HttpError(400,"Periksa angka hari operasi, rencana aktivitas atau tarif.");
  }
  return value;
};

export async function saveForecastInput(db,source,actor,body) {
  const args = scope(body);
  if (!Number.isInteger(body.revision) || body.revision<0 || body.revision>2147483647) {
    throw new HttpError(400,"Revisi asumsi tidak valid.");
  }
  return checked(await db.rpc("rkap_forecast_save", {
    p_source:source,p_actor:actor,...args,p_revision:body.revision,
    p_days:optionalNumber(body.observed_days,31,0),
    p_activity:optionalNumber(body.planned_activity,args.p_vehicle?1000000:31,args.p_vehicle?3:0),
    p_tariff:optionalNumber(body.tariff,10000000,2,0.01)
  }));
}

export async function sendForecast(res,db,source,actor,query) {
  const data = Object.fromEntries(query);
  if (!/^20\d{2}$/.test(data.year??"") || !["","csv"].includes(data.format??"")) {
    throw new HttpError(400,"Tahun atau format prognosa tidak valid.");
  }
  const args = scope({...data,month:data.cutoff});
  const raw = checked(await db.rpc("rkap_forecast_data",{
    p_source:source,p_actor:actor,p_lane:args.p_lane,p_unit:args.p_unit,p_fuel:args.p_fuel,
    p_vehicle:args.p_vehicle,p_year:Number(data.year),p_cutoff:args.p_month,p_version:optionalId(data.version)
  }));
  const report = buildRkapForecast(raw);
  const fingerprint = createHash("sha256").update(JSON.stringify(report)).digest("hex");
  if (!data.format) return res.status(200).json({...report,fingerprint});
  if (data.fingerprint && data.fingerprint!==fingerprint) {
    throw new HttpError(409,"Asumsi atau realisasi berubah. Muat ulang prognosa sebelum mengunduh.");
  }
  const rows = [["Tahun","Batas data WITA","Sumber","Departemen","Jenis BBM","ID kendaraan","Versi RKAP",
    "Bulan","Status","Pagu liter","Pagu rupiah","Liter","Rupiah sebelum admin","Rencana aktivitas","Tarif Rp/L","Sumber tarif"]];
  for (const row of report.months) rows.push([report.year,report.cutoff.slice(0,7),rkapLanes[report.lane],
    [report.unit,true],report.fuel,report.vehicle,report.version?.version,row.month.slice(0,7),forecastStatuses[row.status],
    row.plan_liters,row.plan_cost,row.liters,row.cost,row.activity,row.tariff,forecastRates[row.tariff_source]]);
  res.setHeader("Content-Type","text/csv; charset=utf-8");
  res.setHeader("Content-Disposition",'attachment; filename="prognosa-bbm-'+report.year+'.csv"');
  return res.status(200).send(csvLines(rows));
}
