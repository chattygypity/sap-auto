import { checked, HttpError, respondError, serverContext, UUID, workflowCaller } from "../server/iw29-http.js";
import { odometerReaderConfig } from "../server/odometer-ai.js";

const MONTH = /^20\d{2}-(?:0[1-9]|1[0-2])$/;
const DAY = /^20\d{2}-\d{2}-\d{2}$/;
const DAY_WITA = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Makassar", year: "numeric", month: "2-digit", day: "2-digit" });
const PAGE = 50;
const CSV_LIMIT = 5000;
const validDay = (day) => DAY.test(day) && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;

function nextMonthStart(month) {
  const [y, m] = month.split("-").map(Number);
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
}

function shiftDay(day, delta) {
  const dt = new Date(day + "T00:00:00Z");
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
}

function daysInMonth(month) {
  const [y, m] = month.split("-").map(Number);
  const count = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return Array.from({ length: count }, (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`);
}

const round6 = (n) => Math.round((Number(n) || 0) * 1e6) / 1e6;

async function fetchLaneRowsInRange(db, source, lane, start, end, filters, columns) {
  if (typeof db?.from !== "function") return [];
  const applyFilters = (q) => {
    if (filters.dept) q = q.eq("dept", filters.dept);
    if (filters.fuel) q = q.eq("fuel", filters.fuel);
    if (filters.category) q = q.eq("category", filters.category);
    return q;
  };
  let rows = [];
  if (lane === "sheets" || lane === "combined") {
    const current = checked(await db.from("bbm_sheet_current").select("sync_id").eq("source", source).maybeSingle());
    if (current?.sync_id) {
      rows = await fetchPagedRows(() => applyFilters(
        db.from("bbm_sheet_rows")
          .select(columns.sheets)
          .eq("sync_id", current.sync_id)
          .gte("day", start)
          .lt("day", end)
          .order("day", { ascending: false })
          .order("sheet_row", { ascending: false })
      ));
    }
  }
  if (lane === "pilot" || lane === "combined") {
    const pilotRows = await fetchPagedRows(() => applyFilters(
      db.from("bbm_realizations")
        .select(columns.pilot)
        .eq("source", source)
        .gte("day", start)
        .lt("day", end)
        .order("day", { ascending: false })
        .order("id", { ascending: false })
    ));
    if (lane === "pilot") rows = pilotRows;
    else {
      const seenNotif = new Set(rows.map((r) => r.notif).filter(Boolean));
      const seenOrder = new Set(rows.map((r) => r.sap_order).filter(Boolean));
      for (const r of pilotRows) {
        if (seenNotif.has(r.notif) || (r.sap_order && seenOrder.has(r.sap_order))) continue;
        rows.push(r);
      }
    }
  }
  return rows;
}

export function buildDailyReportPayload(allRows, day, baseMeta = {}) {
  const month = day.slice(0, 7);
  const monthStart = month + "-01";
  const nextMonth = nextMonthStart(month);
  const prevDay = shiftDay(day, -1);

  const dayRows = [];
  const prevDayRows = [];
  const monthRows = [];
  const mtdRows = [];

  for (const row of allRows) {
    const d = String(row.day ?? "").slice(0, 10);
    if (!d) continue;
    if (d === day) dayRows.push(row);
    if (d === prevDay) prevDayRows.push(row);
    if (d >= monthStart && d < nextMonth) monthRows.push(row);
    if (d >= monthStart && d <= day) mtdRows.push(row);
  }

  const sumTotals = (list) => {
    let liters = 0;
    let cost = 0;
    let unpriced = 0;
    for (const r of list) {
      liters += Number(r.liters) || 0;
      if (r.cost == null) unpriced += 1;
      else cost += Number(r.cost) || 0;
    }
    return { count: list.length, liters: round6(liters), cost: Math.round(cost), ...(unpriced > 0 && { unpriced }) };
  };

  const summary = sumTotals(dayRows);
  const prevSummary = sumTotals(prevDayRows);
  const monthSummary = sumTotals(monthRows);

  // Daily trend for every day of the month
  const byDay = new Map();
  for (const r of monthRows) {
    const d = String(r.day).slice(0, 10);
    let entry = byDay.get(d);
    if (!entry) {
      entry = { day: d, count: 0, liters: 0, cost: 0, pertamax: 0, dexlite: 0, other: 0 };
      byDay.set(d, entry);
    }
    const liters = Number(r.liters) || 0;
    const cost = Number(r.cost) || 0;
    const fuelLower = String(r.fuel ?? "").trim().toLowerCase();
    entry.count += 1;
    entry.liters += liters;
    entry.cost += cost;
    if (fuelLower === "pertamax") entry.pertamax += liters;
    else if (fuelLower === "dexlite") entry.dexlite += liters;
    else entry.other += liters;
  }

  const allDays = daysInMonth(month);
  let prevLiters = prevDay < monthStart ? prevSummary.liters : 0;
  const dailyTrend = allDays.map((d) => {
    const entry = byDay.get(d) ?? { day: d, count: 0, liters: 0, cost: 0, pertamax: 0, dexlite: 0, other: 0 };
    const liters = round6(entry.liters);
    const dod = entry.count > 0 && prevLiters > 0 ? liters / prevLiters - 1 : null;
    prevLiters = liters;
    return {
      day: d,
      count: entry.count,
      liters,
      cost: Math.round(entry.cost),
      pertamax: round6(entry.pertamax),
      dexlite: round6(entry.dexlite),
      other: round6(entry.other),
      dod
    };
  });

  // Departments for selected day
  const deptMap = new Map();
  for (const r of dayRows) {
    const name = (r.dept ?? "").trim();
    if (!name) continue;
    let entry = deptMap.get(name);
    if (!entry) {
      entry = { name, count: 0, liters: 0, cost: 0, dinas: 0, pribadi: 0, pertamax: 0, dexlite: 0 };
      deptMap.set(name, entry);
    }
    const liters = Number(r.liters) || 0;
    const fuelLower = String(r.fuel ?? "").trim().toLowerCase();
    entry.count += 1;
    entry.liters += liters;
    entry.cost += Number(r.cost) || 0;
    if (r.category === "Dinas") entry.dinas += liters;
    else if (r.category === "Pribadi") entry.pribadi += liters;
    if (fuelLower === "pertamax") entry.pertamax += liters;
    else if (fuelLower === "dexlite") entry.dexlite += liters;
  }
  const departments = Array.from(deptMap.values())
    .map((d) => ({
      name: d.name,
      count: d.count,
      liters: round6(d.liters),
      cost: Math.round(d.cost),
      dinas: round6(d.dinas),
      pribadi: round6(d.pribadi),
      pertamax: round6(d.pertamax),
      dexlite: round6(d.dexlite)
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  // Departments MTD (1st of selected month through selected day)
  const mtdDeptMap = new Map();
  for (const r of mtdRows) {
    const name = (r.dept ?? "").trim();
    if (!name) continue;
    let entry = mtdDeptMap.get(name);
    if (!entry) {
      entry = { name, count: 0, liters: 0, cost: 0 };
      mtdDeptMap.set(name, entry);
    }
    entry.count += 1;
    entry.liters += Number(r.liters) || 0;
    entry.cost += Number(r.cost) || 0;
  }
  const departmentsMtd = Array.from(mtdDeptMap.values())
    .map((d) => ({ name: d.name, count: d.count, liters: round6(d.liters), cost: Math.round(d.cost) }))
    .sort((a, b) => a.name.localeCompare(b.name));

  // Units (selected day vs previous day + TOTAL PERIODE)
  const unitMap = new Map();
  const touchUnit = (name) => {
    let u = unitMap.get(name);
    if (!u) {
      u = { name, liters: 0, cost: 0, last_liters: 0, last_cost: 0, hasPrev: false };
      unitMap.set(name, u);
    }
    return u;
  };
  for (const r of dayRows) {
    const name = (r.unit ?? "").trim();
    if (!name) continue;
    const u = touchUnit(name);
    u.liters += Number(r.liters) || 0;
    u.cost += Number(r.cost) || 0;
  }
  for (const r of prevDayRows) {
    const name = (r.unit ?? "").trim();
    if (!name) continue;
    const u = touchUnit(name);
    u.last_liters += Number(r.liters) || 0;
    u.last_cost += Number(r.cost) || 0;
    u.hasPrev = true;
  }
  const units = Array.from(unitMap.values())
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((u) => ({
      name: u.name,
      liters: round6(u.liters),
      cost: Math.round(u.cost),
      last_liters: u.hasPrev ? round6(u.last_liters) : null,
      last_cost: u.hasPrev ? Math.round(u.last_cost) : null,
      mom_delta: u.hasPrev ? round6(u.liters - u.last_liters) : null,
      mom: u.hasPrev && u.last_liters > 0 ? u.liters / u.last_liters - 1 : null,
      year_liters: null,
      year_cost: null,
      yoy: null
    }));
  units.push({
    name: "TOTAL PERIODE",
    liters: summary.liters,
    cost: summary.cost,
    last_liters: prevSummary.count > 0 ? prevSummary.liters : null,
    last_cost: prevSummary.count > 0 && !prevSummary.unpriced ? prevSummary.cost : null,
    mom_delta: prevSummary.count > 0 ? round6(summary.liters - prevSummary.liters) : null,
    mom: prevSummary.liters > 0 ? summary.liters / prevSummary.liters - 1 : null,
    year_liters: null,
    year_cost: null,
    yoy: null
  });

  // Top vehicles for selected day
  const vehMap = new Map();
  for (const r of dayRows) {
    const plate = (r.plate ?? "").trim() || "Tanpa kendaraan";
    let v = vehMap.get(plate);
    if (!v) {
      v = { plate, count: 0, liters: 0, cost: 0, fuels: new Map(), dept: r.dept || "", unit: r.unit || "" };
      vehMap.set(plate, v);
    }
    const liters = Number(r.liters) || 0;
    v.count += 1;
    v.liters += liters;
    v.cost += Number(r.cost) || 0;
    if (r.fuel) v.fuels.set(r.fuel, (v.fuels.get(r.fuel) ?? 0) + liters);
    if (!v.dept && r.dept) v.dept = r.dept;
    if (!v.unit && r.unit) v.unit = r.unit;
  }
  const vehicles = Array.from(vehMap.values())
    .map(({ fuels, liters, cost, ...rest }) => {
      let primaryFuel = "";
      let maxFuel = -1;
      for (const [f, q] of fuels.entries()) {
        if (q > maxFuel) { maxFuel = q; primaryFuel = f; }
      }
      return { ...rest, liters: round6(liters), cost: Math.round(cost), primaryFuel };
    })
    .sort((a, b) => b.cost - a.cost || b.liters - a.liters || a.plate.localeCompare(b.plate));

  const activeDays = byDay.size;
  const rows = dayRows.slice(0, 200).map((r) => ({
    id: r.id ?? r.legacy_id ?? `${r.day}-${r.notif}`,
    day: String(r.day).slice(0, 10),
    notif: r.notif ?? "",
    sap_order: r.sap_order ?? "",
    unit: r.unit ?? "",
    dept: r.dept ?? "",
    category: r.category ?? "",
    fuel: r.fuel ?? "",
    liters: round6(r.liters),
    cost: r.cost == null ? null : Math.round(Number(r.cost) || 0),
    plate: r.plate ?? "",
    status: r.status ?? r.origin ?? "",
    sap_status: r.sap_status ?? ""
  }));

  return {
    ...baseMeta,
    day,
    month,
    previousDay: prevDay,
    summary,
    monthSummary,
    activeDaysInMonth: activeDays,
    dailyTrend,
    departments,
    departmentsMtd,
    departmentsYtd: departmentsMtd,
    units,
    vehicles,
    rows,
    more: dayRows.length > rows.length
  };
}

async function aggregateTopVehicles(db, source, lane, month, filters) {
  if (typeof db?.from !== "function") return [];
  const start = month + "-01";
  const end = nextMonthStart(month);
  let query;
  if (lane === "sheets") {
    const current = checked(await db.from("bbm_sheet_current").select("sync_id").eq("source", source).maybeSingle());
    if (!current?.sync_id) return [];
    query = db.from("bbm_sheet_rows")
      .select("plate,liters,cost,fuel,dept,unit")
      .eq("sync_id", current.sync_id)
      .gte("day", start)
      .lt("day", end);
  } else {
    query = db.from("bbm_realizations")
      .select("plate,liters,cost,fuel,dept,unit")
      .eq("source", source)
      .gte("day", start)
      .lt("day", end);
  }
  if (filters.dept) query = query.eq("dept", filters.dept);
  if (filters.fuel) query = query.eq("fuel", filters.fuel);
  if (filters.category) query = query.eq("category", filters.category);
  const rows = checked(await query.range(0, CSV_LIMIT - 1)) ?? [];
  const map = new Map();
  for (const row of rows) {
    const plate = (row.plate ?? "").trim() || "Tanpa kendaraan";
    let entry = map.get(plate);
    if (!entry) {
      entry = { plate, count: 0, liters: 0, cost: 0, fuels: new Map(), dept: row.dept || "", unit: row.unit || "" };
      map.set(plate, entry);
    }
    const liters = Number(row.liters) || 0;
    const cost = Number(row.cost) || 0;
    entry.count += 1;
    entry.liters += liters;
    entry.cost += cost;
    if (row.fuel) entry.fuels.set(row.fuel, (entry.fuels.get(row.fuel) ?? 0) + liters);
    if (!entry.dept && row.dept) entry.dept = row.dept;
    if (!entry.unit && row.unit) entry.unit = row.unit;
  }
  return Array.from(map.values())
    .map(({ fuels, liters, cost, ...rest }) => {
      let primaryFuel = "";
      let maxFuel = -1;
      for (const [fuel, qty] of fuels.entries()) {
        if (qty > maxFuel) { maxFuel = qty; primaryFuel = fuel; }
      }
      return {
        ...rest,
        liters: Math.round(liters * 1e6) / 1e6,
        cost: Math.round(cost),
        primaryFuel
      };
    })
    .sort((a, b) => b.cost - a.cost || b.liters - a.liters || a.plate.localeCompare(b.plate));
}
async function fetchPagedRows(buildQuery) {
  const pageSize = 1000;
  const all = [];
  for (let offset = 0; offset < 25000; offset += pageSize) {
    const batch = checked(await buildQuery().range(offset, offset + pageSize - 1)) ?? [];
    all.push(...batch);
    if (batch.length < pageSize) break;
  }
  return all;
}

async function aggregateDepartmentsYtd(db, source, lane, month, filters) {
  if (typeof db?.from !== "function") return [];
  const start = month.slice(0, 4) + "-01-01";
  const end = nextMonthStart(month);
  let rows = [];
  const applyFilters = (q) => {
    if (filters.dept) q = q.eq("dept", filters.dept);
    if (filters.fuel) q = q.eq("fuel", filters.fuel);
    if (filters.category) q = q.eq("category", filters.category);
    return q;
  };
  if (lane === "sheets" || lane === "combined") {
    const current = checked(await db.from("bbm_sheet_current").select("sync_id").eq("source", source).maybeSingle());
    if (current?.sync_id) {
      rows = await fetchPagedRows(() => applyFilters(
        db.from("bbm_sheet_rows")
          .select("dept,liters,cost,notif,sap_order")
          .eq("sync_id", current.sync_id)
          .gte("day", start)
          .lt("day", end)
          .order("sheet_row", { ascending: true })
      ));
    }
  }
  if (lane === "pilot" || lane === "combined") {
    const pilotRows = await fetchPagedRows(() => applyFilters(
      db.from("bbm_realizations")
        .select("dept,liters,cost,notif,sap_order")
        .eq("source", source)
        .gte("day", start)
        .lt("day", end)
        .order("day", { ascending: true })
    ));
    if (lane === "pilot") rows = pilotRows;
    else {
      const seenNotif = new Set(rows.map((r) => r.notif).filter(Boolean));
      const seenOrder = new Set(rows.map((r) => r.sap_order).filter(Boolean));
      for (const r of pilotRows) {
        if (seenNotif.has(r.notif) || (r.sap_order && seenOrder.has(r.sap_order))) continue;
        rows.push(r);
      }
    }
  }
  const map = new Map();
  for (const row of rows) {
    const name = (row.dept ?? "").trim();
    if (!name) continue;
    let entry = map.get(name);
    if (!entry) {
      entry = { name, count: 0, liters: 0, cost: 0 };
      map.set(name, entry);
    }
    entry.count += 1;
    entry.liters += Number(row.liters) || 0;
    entry.cost += Number(row.cost) || 0;
  }
  return Array.from(map.values())
    .map(({ liters, cost, ...rest }) => ({
      ...rest,
      liters: Math.round(liters * 1e6) / 1e6,
      cost: Math.round(cost)
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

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

export async function getReport(req, res, db, source, role, userId, workflowAdmin = false) {
  const search = new URL(req.url, "http://localhost").searchParams;
  const view = search.get("view") ?? "report";
  if (view === "request") {
    const notif = search.get("notif") ?? "";
    if (!/^\d{6,20}$/.test(notif)) throw new HttpError(400, "Nomor notifikasi tidak valid.");
    if (!workflowAdmin && role !== "reviewer") throw new HttpError(403, "Akses pemrosesan notifikasi diperlukan.");
    const lookup = db.from("bbm_realizations").select("id,notif,day,revision,status,sap_order,sap_status,sap_user_status")
      .eq("source", source).eq("notif", notif).maybeSingle();
    if (!workflowAdmin) {
      const [result, request] = await Promise.all([lookup, db.from("bbm_requests").select("notif")
        .eq("source", source).eq("notif", notif).maybeSingle()]);
      return res.status(200).json({ realization: checked(request) ? null : checked(result) });
    }
    const [state, realization] = await Promise.all([
      db.rpc("bbm_request_state", { p_source: source, p_actor: userId, p_notif: notif }), lookup
    ]);
    return res.status(200).json({ ...checked(state), realization: checked(realization), aiAvailable: Boolean(odometerReaderConfig()) });
  }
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
    const costCenter = (search.get("costCenter") ?? "").trim().replace(/\.0+$/, "").replace(/^0+(?=\d)/, "");
    const unit = /^\d+$/.test(costCenter) && checked(await db.from("iw29_cost_centers")
      .select("unit,dept").eq("cost_center", costCenter).maybeSingle());
    const costCenterUnit = unit?.unit ?? null;
    return res.status(200).json({ ...snapshot, costCenterUnit, costCenterDept: unit?.dept ?? null, today: DAY_WITA.format(new Date()), role });
  }
  if (view !== "report") throw new HttpError(400, "Tampilan BBM tidak dikenal.");
  const lane = search.get("lane") ?? "sheets";
  const rawDay = (search.get("day") ?? "").trim();
  const month = rawDay ? rawDay.slice(0, 7) : (search.get("month") ?? DAY_WITA.format(new Date()).slice(0, 7));
  const page = search.get("page") ?? "0";
  if (!["combined", "sheets", "pilot"].includes(lane)
    || (rawDay && !validDay(rawDay))
    || !MONTH.test(month)
    || !/^\d{1,5}$/.test(page)) {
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
    p_offset: csv ? 0 : +page * PAGE, p_limit: csv ? CSV_LIMIT : (rawDay ? 1 : PAGE) };
  const result = checked(lane === "pilot" && !csv
    ? await db.rpc("bbm_pilot_report", params) : await db.rpc("bbm_report", { ...params, p_lane: lane }));
  if (rawDay && !csv) {
    const monthStart = month + "-01";
    const prevDay = shiftDay(rawDay, -1);
    const rangeStart = prevDay < monthStart ? prevDay : monthStart;
    const rangeEnd = nextMonthStart(month);
    const allRows = await fetchLaneRowsInRange(db, source, lane, rangeStart, rangeEnd, filters, {
      sheets: "legacy_id,sheet_row,day,notif,sap_order,unit,dept,category,fuel,liters,cost,plate,sap_status,origin",
      pilot: "id,day,notif,sap_order,unit,dept,category,fuel,liters,cost,plate,sap_status,origin,status"
    });
    return res.status(200).json(buildDailyReportPayload(allRows, rawDay, {
      capturedAt: result.capturedAt ?? null,
      overlap: result.overlap ?? 0,
      trend: result.trend ?? [],
      departmentsAvailable: result.departmentsAvailable ?? [],
      fuelsAvailable: result.fuelsAvailable ?? [],
      categoriesAvailable: result.categoriesAvailable ?? []
    }));
  }
  if (csv) {
    if (result.summary.count > CSV_LIMIT) throw new HttpError(422, "Gunakan filter lebih sempit untuk ekspor hingga 5.000 transaksi.");
    const lines = [columns.map(([, title]) => csvCell(title)).join(","),
      ...result.rows.map((row) => columns.map(([key]) => csvCell(row[key], key === "notif" || key === "sap_order")).join(","))];
    res.setHeader("X-BBM-Report-Summary", JSON.stringify({ ...result.summary, capturedAt: result.capturedAt ?? null }));
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="bbm-' + lane + '-' + month + '.csv"');
    return res.status(200).send("\uFEFF" + lines.join("\r\n"));
  }
  const include = search.get("include") ?? "";
  const wantsDashboard = include === "vehicles" || include === "dashboard";
  const vehicles = wantsDashboard
    ? (lane === "combined" ? result.vehicles ?? [] : await aggregateTopVehicles(db, source, lane, month, filters))
    : undefined;
  const departmentsYtd = wantsDashboard
    ? (Array.isArray(result.departmentsYtd) ? result.departmentsYtd : await aggregateDepartmentsYtd(db, source, lane, month, filters))
    : result.departmentsYtd;
  return res.status(200).json({
    ...result,
    ...(vehicles && { vehicles }),
    ...(departmentsYtd !== undefined && { departmentsYtd }),
    month,
    more: (+page + 1) * PAGE < result.summary.count
  });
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
    return { id: input.id, revision: input.revision, order, sapStatus,
      ...(input.sapUserStatus !== undefined && { sapUserStatus: text("sapUserStatus", 50) }) };
  }
  const day = text("day", 10);
  if (!validDay(day)
    || typeof input.requestId !== "string" || !UUID.test(input.requestId)) throw new HttpError(400, "Tanggal atau ID pengiriman tidak valid.");
  const category = text("category", 16);
  const requester = text("requester", 160);
  const destination = text("destination", 240);
  if (!["Dinas", "Pribadi"].includes(category) || !requester || (input.action === "manual" && !destination)) {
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
    const { userId, role, workflowAdmin } = await workflowCaller(req, db, source);
    if (req.method === "GET") return await getReport(req, res, db, source, role, userId, workflowAdmin);
    if (req.method !== "POST") {
      res.setHeader("Allow", "GET, POST");
      throw new HttpError(405, "Metode tidak tersedia.");
    }
    const input = req.body;
    if (input?.action === "processRequest") {
      if (!workflowAdmin) throw new HttpError(403, "Akses Admin Sarana BBM diperlukan.");
      if (!/^[a-f0-9]{32}$/.test(input.snapshot ?? "") ||
        !["POOL", "BBM_ONLY"].includes(input.requestType) ||
        !["save", "cancel"].includes(input.operation) ||
        (input.operation === "cancel" && (!Number.isSafeInteger(input.revision) || input.revision < 1)) ||
        (input.operation === "save" && input.requestType === "POOL" &&
          (!UUID.test(input.driverId ?? "") || typeof input.vehicleId !== "string" ||
            input.vehicleId.length > 60 || (input.destination != null &&
              (typeof input.destination !== "string" || input.destination.trim().length > 120))))) {
        throw new HttpError(400, "Periksa jenis permintaan dan data penugasan.");
      }
      const { snapshot, requestType, operation, revision, driverId, vehicleId, destination } = input;
      const result = checked(await db.rpc("bbm_process_request", { p_source: source, p_actor: userId,
        p_args: { snapshot, requestType, operation, revision, driverId, vehicleId, destination } }));
      return res.status(200).json(result);
    }
    const args = postValues(input);
    if (input.action === "approve") {
      if (!workflowAdmin) throw new HttpError(403, "Akses Admin Sarana BBM diperlukan.");
      if (args.odoTripId || args.odoStart != null || args.odoEnd != null) {
        throw new HttpError(400, "Catat odometer pada detail trip.");
      }
      args.workflow = true;
    }
    const procedure = args.odoTripId ? "bbm_post_with_odometer" : "bbm_post";
    const receipt = checked(await db.rpc(procedure, { p_source: source, p_actor: userId, p_action: input.action, p_args: args }));
    return res.status(200).json(receipt);
  } catch (error) {
    return respondError(res, error);
  }
}
