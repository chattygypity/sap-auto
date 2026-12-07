import React, { useEffect, useRef, useState } from "react";

const format = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 6 });
const percent = new Intl.NumberFormat("id-ID", { style: "percent", maximumFractionDigits: 1 });
const stamp = new Intl.DateTimeFormat("id-ID", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Makassar" });
const formatValue = (value) => value == null || value === "" ? "—" : typeof value === "number" ? format.format(value) : value;
const cellValue = (value, style) => style === "pct" && value != null ? percent.format(value) : formatValue(value);
const summaryFormat = (value) => format.format(value ?? 0);

async function send(session, query, body) {
  const headers = { Authorization: "Bearer " + session.access_token };
  if (body) headers["Content-Type"] = "application/json";
  const response = await fetch("/api/bbm?" + (query ?? ""), { headers, method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error ?? "Layanan realisasi atau laporan BBM belum tersedia.");
  }
  return response;
}

function Pick({ title, name, values, required, initial }) {
  return <label>{title}<select name={name} defaultValue={initial ?? ""} required={required}>
    <option value="">{required ? "Pilih" : "Semua"}</option>
    {values.map((value) => <option key={value.key} value={value.key}>{value.label}</option>)}
  </select></label>;
}

const icons = {
  filter: "M3 4h14l-5.5 6.2V16l-3 1v-6.8z",
  download: "M10 3v9m-3-3 3 3 3-3M4 13v3h12v-3",
  clock: "M10 5.5V10l2.5 1.5 M17 10a7 7 0 1 0-14 0 7 7 0 0 0 14 0z",
  sheet: "M4 4h12v12H4zM4 8h12M8 8v8M4 12h12",
  database: "M16 6c0 1.7-2.7 3-6 3s-6-1.3-6-3 2.7-3 6-3 6 1.3 6 3zm0 0v8c0 1.7-2.7 3-6 3s-6-1.3-6-3V6m12 4c0 1.7-2.7 3-6 3s-6-1.3-6-3",
  receipt: "M5 3h10v14l-2.5-1.5L10 17l-2.5-1.5L5 17zM8 7h4M8 10h4",
  volume: "M10 3c2.6 3.6 5 6.2 5 9a5 5 0 1 1-10 0c0-2.8 2.4-5.4 5-9zM8 12a2 2 0 0 0 2 2",
  wallet: "M15 7V5L5 7a2 2 0 0 0-2 2v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2H6m11 3h-4a1.5 1.5 0 1 0 0 3h4",
  chevron: "m8 5 5 5-5 5"
};

function Icon({ name }) {
  return <svg aria-hidden="true" viewBox="0 0 20 20" width="20" height="20"
    fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d={icons[name]} />
  </svg>;
}

function Table({ columns, rows, footer, action, caption, wide }) {
  if (!rows.length) return <p className="empty">Belum ada baris untuk ditampilkan.</p>;
  const numeric = (style) => style ? "numeric" : undefined;
  return <>
    <p className="bbm-table-hint">Geser tabel untuk melihat kolom lain.</p>
    <div className="scroll bbm-table-scroll" tabIndex={0} role="region" aria-label={caption}>
      <table className={wide ? "bbm-table bbm-table-wide" : "bbm-table"}>
        <caption className="sr-only">{caption}</caption>
        <thead><tr>{columns.map(([field, name, style]) =>
          <th scope="col" className={numeric(style)} key={field}>{name}</th>)}
          {action && <th scope="col">Aksi</th>}</tr></thead>
        <tbody>{rows.map((row) => <tr key={row.listKey ?? row.id ?? row.name ?? row.month}>
          {columns.map(([field, , style], index) => {
            const value = cellValue(row[field], style);
            return index === 0 ? <th scope="row" key={field}>{value}</th> :
              <td className={numeric(style)} key={field}>{value}</td>;
          })}
          {action && <td>{action(row)}</td>}
        </tr>)}</tbody>
        {footer && <tfoot><tr>{columns.map(([field, , style], index) =>
          index === 0 ? <th scope="row" key={field}>{formatValue(footer[field])}</th> :
            <td className={numeric(style)} key={field}>{cellValue(footer[field], style)}</td>)}
          {action && <td />}</tr></tfoot>}
      </table>
    </div>
  </>;
}

const totalsCols = [["count", "Transaksi", "num"], ["liters", "Total (L)", "num"], ["cost", "Biaya (Rp)", "num"]];
const departmentBreakdown = [
  ["dinas", "Dinas (L)", "num"], ["pribadi", "Pribadi (L)", "num"], ["otherCategory", "Kategori lain (L)", "num"],
  ["pertamax", "Pertamax (L)", "num"], ["dexlite", "Dexlite (L)", "num"], ["otherFuel", "BBM lain (L)", "num"]
];
const departmentCols = [["name", "Departemen"], totalsCols[0], ...departmentBreakdown, ...totalsCols.slice(1)];
const trendCols = [["month", "Bulan"], totalsCols[0], ["pertamax", "Pertamax (L)", "num"], ["dexlite", "Dexlite (L)", "num"],
  ["other", "BBM lain (L)", "num"], ...totalsCols.slice(1), ["mom", "Δ MoM", "pct"]];
const periodCols = [["name", "Unit kerja"], ...totalsCols.slice(1), ["last_liters", "Bulan lalu (L)", "num"],
  ["last_cost", "Bulan lalu (Rp)", "num"], ["mom_delta", "Δ MoM (L)", "num"], ["mom", "Δ MoM", "pct"],
  ["year_liters", "Tahun lalu (L)", "num"], ["year_cost", "Tahun lalu (Rp)", "num"], ["yoy", "Δ YoY", "pct"]];
const transactionCols = [["day", "Tanggal"], ["notif", "Notifikasi"], ["sap_order", "Order"], ["unit", "Unit kerja"], ["dept", "Departemen"],
  ["plate", "Kendaraan"], ["fuel", "Jenis BBM"], ...totalsCols.slice(1), ["status", "Status"], ["sap_status", "Status SAP"]];

const reports = {
  departments: { label: "Per departemen", heading: "Pemakaian BBM per departemen" },
  trend: { label: "Laporan GM", heading: "Tren bulanan pemakaian BBM" },
  units: { label: "Rekap unit kerja", heading: "Perbandingan pemakaian per unit kerja" },
  rows: { label: "Rincian transaksi", heading: "Rincian transaksi BBM" }
};
const monthFormat = new Intl.DateTimeFormat("id-ID", { month: "long", year: "numeric", timeZone: "UTC" });
const signedPercent = new Intl.NumberFormat("id-ID", { style: "percent", maximumFractionDigits: 1, signDisplay: "exceptZero" });
const monthName = (month) => monthFormat.format(new Date(month + "-01T00:00:00Z"));
const emptyFilters = (month) => ({ month, dept: "", fuel: "", category: "" });

function monthFor(lane, master) {
  return (lane === "pilot" ? master.today : master.report_month ?? master.today).slice(0, 7);
}

function Metrics({ report, month }) {
  const totalUnits = report.units.at(-1);
  const previous = totalUnits?.name === "TOTAL PERIODE" ? totalUnits : {};
  const metrics = [
    { name: "Total transaksi", value: report.summary.count, icon: "receipt", detail: monthName(month) },
    { name: "Volume BBM", value: report.summary.liters, unit: "L", icon: "volume", baseline: previous.last_liters },
    { name: "Total biaya", value: report.summary.cost, prefix: "Rp", icon: "wallet", baseline: previous.last_cost }
  ];
  return <dl className="bbm-metrics" aria-label="Ringkasan periode">
    {metrics.map(({ name, value, unit, prefix, detail, icon, baseline }) => <div className="bbm-metric" key={icon}>
      <span className={"bbm-metric-icon metric-" + icon}><Icon name={icon} /></span>
      <dt>{name}</dt>
      <dd>{prefix && <span>{prefix} </span>}{summaryFormat(value)}{unit && <span> {unit}</span>}</dd>
      <dd className="bbm-metric-detail">{baseline > 0 ? signedPercent.format(value / baseline - 1) + " dari bulan lalu" : detail ?? monthName(month)}</dd>
    </div>)}
  </dl>;
}

function ReportFilters({ initial, defaultMonth, options, onApply }) {
  const [draft, setDraft] = useState(initial);
  const fields = [
    { key: "dept", label: "Departemen", all: "Semua departemen", values: options?.departmentsAvailable ?? [] },
    { key: "fuel", label: "Jenis BBM", all: "Semua jenis", values: options?.fuelsAvailable ?? [] },
    { key: "category", label: "Kategori", all: "Semua kategori", values: options?.categoriesAvailable ?? [] }
  ];

  function update(event) {
    const { name, value } = event.target;
    setDraft((old) => ({ ...old, [name]: value }));
  }

  return <section className="panel bbm-filter-panel" aria-labelledby="bbm-filter-title">
    <div className="bbm-filter-heading">
      <h2 id="bbm-filter-title"><Icon name="filter" />Filter laporan</h2>
      <button type="button" className="reset-button" onClick={() => {
        const reset = emptyFilters(defaultMonth);
        setDraft(reset);
        onApply(reset);
      }}>Atur ulang</button>
    </div>
    <form className="bbm-filters" onSubmit={(event) => { event.preventDefault(); onApply(draft); }}>
      <label>Bulan<input type="month" name="month" min="2000-01" max="2099-12" value={draft.month} onChange={update} required /></label>
      {fields.map(({ key, label, all, values }) => <label key={key}>{label}
        <select name={key} value={draft[key]} onChange={update}>
          <option value="">{all}</option>
          {draft[key] && !values.includes(draft[key]) && <option>{draft[key]}</option>}
          {values.filter(Boolean).map((value) => <option key={value} value={value}>{value}</option>)}
        </select>
      </label>)}
      <button type="submit" className="primary">Terapkan filter</button>
    </form>
  </section>;
}

function addTotals(rows, fields, start) {
  const totals = { ...start };
  for (const row of rows) {
    for (const field of fields) totals[field] = (totals[field] ?? 0) + row[field];
  }
  return totals;
}

function TripReference({ row }) {
  if (!row.odo_trip_id && row.odo_start == null && row.odo_end == null) return "—";
  const values = formatValue(row.odo_start) + " → " + formatValue(row.odo_end) + " km";
  if (!row.odo_trip_id) return values;
  return <details className="bbm-odo-reference">
    <summary>{values}</summary>
    <p><code>{row.odo_trip_id}</code><br />Revisi {row.odo_trip_revision}</p>
  </details>;
}

function ReportTable({ view, report, lane, onComplete, page, setPage }) {
  const caption = reports[view].heading;
  if (view === "departments") {
    const rows = report.departments.map((row) => ({
      ...row,
      otherCategory: Math.round((row.liters - row.dinas - row.pribadi) * 1e6) / 1e6 || 0,
      otherFuel: Math.round((row.liters - row.pertamax - row.dexlite) * 1e6) / 1e6 || 0
    }));
    const footer = addTotals(rows, departmentBreakdown.map(([field]) => field), { name: "Total periode", ...report.summary });
    return <Table caption={caption} columns={departmentCols} rows={rows} footer={footer} />;
  }
  if (view === "trend") {
    const footer = addTotals(report.trend, ["count", "pertamax", "dexlite", "other", "liters", "cost"], { month: "Total hingga bulan pilihan" });
    return <Table caption={caption} columns={trendCols} rows={report.trend} footer={footer} />;
  }
  if (view === "units") {
    const total = report.units.at(-1);
    const footer = total?.name === "TOTAL PERIODE" ? { ...total, name: "Total periode" } : null;
    const rows = footer ? report.units.slice(0, -1) : report.units;
    return <Table caption={caption} columns={periodCols} rows={rows} footer={footer} />;
  }
  const columns = lane === "pilot" ? [...transactionCols, ["odometer", "Odometer"]] : transactionCols;
  return <>
    <Table caption={caption} columns={columns} wide
      rows={report.rows.map((row, index) => ({ ...row, listKey: row.id + "-" + index,
        odometer: lane === "pilot" ? <TripReference row={row} /> : undefined }))}
      action={onComplete && ((row) => row.status === "SAP_MENYUSUL" &&
        <button type="button" className="secondary" onClick={() => onComplete(row)}>Lengkapi SAP</button>)} />
    {(page > 0 || report.more) && <nav className="paging" aria-label="Halaman rincian transaksi">
      <button type="button" className="secondary" disabled={!page} onClick={() => setPage(page - 1)}>Sebelumnya</button>
      <span aria-live="polite">Halaman {page + 1}</span>
      <button type="button" className="secondary" disabled={!report.more} onClick={() => setPage(page + 1)}>Berikutnya</button>
    </nav>}
  </>;
}

const statusLabel = {
  TERCATAT: "Tercatat", SAP_MENYUSUL: "SAP menyusul", DISETUJUI: "Disetujui"
};

function useSave(session, onSaving, onDone) {
  const inFlight = useRef(false);
  const [error, setError] = useState("");

  async function save(payload, context) {
    if (inFlight.current) return;
    inFlight.current = true;
    onSaving(true);
    setError("");
    try {
      const response = await send(session, "", payload);
      onDone(await response.json(), context);
    } catch (cause) { setError(cause.message); }
    finally {
      inFlight.current = false;
      onSaving(false);
    }
  }

  return { error, save };
}

function FormActions({ busy, onBack, label }) {
  return <div className="bbm-buttons">
    <button className="primary" disabled={busy}>{busy ? "Menyimpan…" : label}</button>
    <button className="secondary" type="button" disabled={busy} onClick={onBack}>Batal</button>
  </div>;
}

function validateRealization(values) {
  const liters = Number(values.liters.replace(",", "."));
  if (!Number.isFinite(liters) || liters <= 0 || liters > 1000000) {
    return { field: "liters", message: "Isi jumlah liter lebih dari 0 dan maksimal 1.000.000." };
  }
  if (Number(values.odoStart) > 2147483647) {
    return { field: "odoStart", message: "Odometer awal maksimal 2.147.483.647." };
  }
  if (Number(values.odoEnd) > 2147483647) {
    return { field: "odoEnd", message: "Odometer akhir maksimal 2.147.483.647." };
  }
  if (values.odoStart && values.odoEnd && Number(values.odoEnd) < Number(values.odoStart)) {
    return { field: "odoEnd", message: "Odometer akhir harus sama dengan atau lebih besar dari odometer awal." };
  }
  return null;
}

function RealizationForm({ session, metadata, candidate, onDone, onBack, busy, onSaving }) {
  const cat = metadata.catalog;
  const sap = candidate?.data;
  const lockSap = candidate?.status === "SIAP";
  const match = [...new Set(cat.mapping.filter((row) => row.center === sap?.costCenter && row.section === sap?.plantSection)
    .map((row) => row.unit))];
  const choices = (values) => [...new Set(values)].map((value) => ({ key: value, label: value }));
  const requestId = useRef(null);
  const [invalid, setInvalid] = useState(null);
  const [tripId, setTripId] = useState("");
  const [proof, setProof] = useState(null);
  const [tripOptions, setTripOptions] = useState(null);
  const [lookup, setLookup] = useState({ busy: false, error: "" });
  const manualOdo = useRef(null);
  const { error, save } = useSave(session, onSaving, onDone);
  const invalidProps = (field) => invalid?.field === field
    ? { "aria-invalid": true, "aria-describedby": "bbm-field-error" } : {};

  function submit(event) {
    event.preventDefault();
    if (busy || lookup.busy) return;
    const form = event.currentTarget;
    const info = Object.fromEntries(new FormData(form));
    const problem = validateRealization(info);
    if (problem) {
      setInvalid(problem);
      form.elements.namedItem(problem.field).focus();
      return;
    }
    setInvalid(null);
    const input = { ...info, action: candidate ? "approve" : "manual", snapshot: candidate?.snapshot_key,
      delivered: info.delivered === "on", ...(proof && { odoTripId: proof.id, odoTripRevision: proof.revision }) };
    const payload = JSON.stringify(input);
    if (requestId.current?.payload !== payload) requestId.current = { payload, id: crypto.randomUUID() };
    save({ ...input, requestId: requestId.current.id }, { day: info.day, notif: info.notif });
  }

  function applyTrip(form, next) {
    const driver = cat.drivers.find((driver) => driver.name.trim().toUpperCase() === next.driver.trim().toUpperCase());
    const vehicle = cat.vehicles.find((vehicle) => vehicle.key === next.vehicleId);
    if (!driver || !vehicle) throw new Error("Pengemudi atau kendaraan perjalanan sudah tidak aktif di master BBM.");
    form.elements.namedItem("driver").value = driver.name;
    form.elements.namedItem("vehicle").value = vehicle.key;
    const start = form.elements.namedItem("odoStart");
    const end = form.elements.namedItem("odoEnd");
    if (!proof) manualOdo.current = { start: start.value, end: end.value };
    start.value = next.odoStart;
    end.value = next.odoEnd;
    setProof(next);
    setInvalid(null);
  }

  async function searchTrips(form) {
    const day = form.elements.namedItem("day").value;
    const driver = form.elements.namedItem("driver").value;
    const vehicle = form.elements.namedItem("vehicle").value;
    if (!day || !driver || !vehicle) {
      setLookup({ busy: false, error: "Isi tanggal penyaluran serta pilih pengemudi dan kendaraan terlebih dahulu." });
      return;
    }
    setTripOptions(null);
    setLookup({ busy: true, error: "" });
    try {
      const query = new URLSearchParams({ view: "odometerTrips", day, driver, vehicle });
      const response = await send(session, query);
      setTripOptions(await response.json());
      setLookup({ busy: false, error: "" });
    } catch (cause) {
      setLookup({ busy: false, error: cause.message });
    }
  }

  async function loadTrip(form) {
    const id = tripId.trim();
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
      setLookup({ busy: false, error: "Isi ID perjalanan dari PWA Odometer." });
      return;
    }
    setLookup({ busy: true, error: "" });
    try {
      const response = await send(session, "view=odometer&tripId=" + encodeURIComponent(id));
      applyTrip(form, await response.json());
      setTripOptions(null);
      setLookup({ busy: false, error: "" });
    } catch (cause) {
      detachTrip(form);
      setLookup({ busy: false, error: cause.message });
    }
  }

  function detachTrip(form) {
    if (!proof) return;
    form.elements.namedItem("odoStart").value = manualOdo.current.start;
    form.elements.namedItem("odoEnd").value = manualOdo.current.end;
    setProof(null);
  }

  function pickTrip(event) {
    const form = event.target.form;
    const next = tripOptions.trips.find((trip) => trip.id === event.target.value);
    setTripId("");
    setLookup({ busy: false, error: "" });
    if (!next) {
      detachTrip(form);
      return;
    }
    try { applyTrip(form, next); } catch (cause) {
      detachTrip(form);
      setLookup({ busy: false, error: cause.message });
    }
  }

  return <section className="bbm-inset" aria-labelledby="bbm-entry-title">
    <h2 id="bbm-entry-title">{candidate ? "Catat penyaluran dari kandidat SAP" : "Input realisasi manual"}</h2>
    {lockSap && <p>Nomor, status SAP, jenis BBM, dan liter mengikuti kandidat yang sudah siap.</p>}
    <form className="bbm-form" onSubmit={submit}
      onChange={(event) => {
        if (invalid && [invalid.field, "odoStart"].includes(event.target.name)) setInvalid(null);
        if (["day", "vehicle", "driver"].includes(event.target.name)) {
          setTripOptions(null);
          detachTrip(event.currentTarget);
          setLookup({ busy: false, error: proof ? "Pilihan tanggal, pengemudi, atau kendaraan berubah. Ambil kembali bacaan bila sesuai." : "" });
        }
      }}>
      <fieldset className="bbm-fields" disabled={busy || lookup.busy}>
        <legend>Identitas transaksi</legend>
        <label>Tanggal penyaluran (WITA)<input name="day" type="date" min={sap?.day || "2000-01-01"} max={metadata.today} defaultValue={metadata.today} required /></label>
        <label>Nomor notifikasi<input name="notif" pattern="[0-9]{6,20}" inputMode="numeric" defaultValue={candidate?.notif} readOnly={!!candidate} required /></label>
        <label>Nomor order<input name="order" pattern="[0-9]{5,20}" inputMode="numeric" defaultValue={sap?.order} readOnly={lockSap} required={!candidate} /></label>
        {candidate && <label>Status SAP<input name="sapStatus" maxLength={50} defaultValue={sap?.userStatus} readOnly={lockSap} /></label>}
        <label>Nama pemohon<input name="requester" maxLength={160} required /></label>
        <Pick title="Unit kerja" name="unit" required initial={match.length === 1 ? match[0] : ""}
          values={cat.units.map((row) => ({ key: row.unit, label: row.unit + " · " + row.dept }))} />
      </fieldset>
      <fieldset className="bbm-fields" disabled={busy || lookup.busy}>
        <legend>Penyaluran dan kendaraan</legend>
        <Pick title="Kategori" name="category" required values={choices(["Dinas", "Pribadi"])} />
        {lockSap ? <label>Jenis BBM<input name="fuel" value={sap.fuel} readOnly /></label>
          : <Pick title="Jenis BBM" name="fuel" required initial={sap?.fuel} values={choices(cat.rates.map((row) => row.fuel))} />}
        <label>Liter<input name="liters" inputMode="decimal" pattern="[0-9]{1,7}([.,][0-9]{1,6})?" defaultValue={sap?.liters ?? ""} readOnly={lockSap}
          required {...invalidProps("liters")} /></label>
        <Pick title="Pengemudi" name="driver" required values={choices(cat.drivers.map((row) => row.name))} />
        <Pick title="Kendaraan" name="vehicle" required values={cat.vehicles.map((row) => ({ key: row.key, label: row.plate }))} />
        <label>Tujuan<input name="destination" maxLength={240} required /></label>
        <div className="bbm-odo-lookup">
          <button className="secondary" type="button"
            onClick={(event) => searchTrips(event.currentTarget.form)}>Cari perjalanan terverifikasi</button>
          {tripOptions?.trips.length > 0 && <label>Perjalanan terverifikasi
            <select value={proof?.id ?? ""} onChange={pickTrip}>
              <option value="">Pilih perjalanan</option>
              {tripOptions.trips.map((trip) => <option key={trip.id} value={trip.id}>
                {stamp.format(new Date(trip.endAt))} WITA · {trip.destination} · {formatValue(trip.odoStart)} → {formatValue(trip.odoEnd)} km
              </option>)}
            </select>
          </label>}
          {tripOptions?.trips.length === 0 && <p role="status">Belum ada perjalanan terverifikasi untuk pilihan ini.</p>}
          {tripOptions?.more && <p role="status">Menampilkan 30 perjalanan terbaru. Gunakan ID bila perjalanan tidak muncul.</p>}
        </div>
        <div className="bbm-odo-lookup">
          <label>ID perjalanan Odometer<input value={tripId} maxLength={36} disabled={lookup.busy}
            onChange={(event) => {
              setTripId(event.target.value); detachTrip(event.target.form); setLookup({ busy: false, error: "" });
            }} onKeyDown={(event) => {
              if (event.key === "Enter") { event.preventDefault(); loadTrip(event.target.form); }
            }} /></label>
          <button className="secondary" type="button" disabled={lookup.busy}
            onClick={(event) => loadTrip(event.currentTarget.form)}>{lookup.busy ? "Memeriksa…" : "Ambil dari perjalanan"}</button>
          {proof && <button className="secondary" type="button" onClick={(event) => {
            setTripId(""); detachTrip(event.currentTarget.form);
          }}>Lepas perjalanan</button>}
          {proof && <p role="status">Bacaan terverifikasi · {proof.plate} · {proof.driver}</p>}
          {lookup.error && <p className="error" role="alert">{lookup.error}</p>}
        </div>
        {[["odoStart", "Odometer awal"], ["odoEnd", "Odometer akhir"]].map(([field, label]) =>
          <label key={field}>{label}<input name={field} inputMode="numeric" pattern="[0-9]{1,10}"
            readOnly={!!proof} {...invalidProps(field)} /></label>)}
        <label>Catatan<textarea name="note" maxLength={500} rows={2} /></label>
        {candidate && <label className="bbm-check"><input name="delivered" type="checkbox" required /> BBM sudah disalurkan</label>}
      </fieldset>
      {invalid && <p id="bbm-field-error" className="error" role="alert">{invalid.message}</p>}
      {!invalid && error && <p className="error" role="alert">{error}</p>}
      <FormActions busy={busy || lookup.busy} onBack={onBack} label="Simpan realisasi pilot" />
    </form>
  </section>;
}

function CompleteForm({ row, session, onDone, onBack, busy, onSaving }) {
  const { error, save } = useSave(session, onSaving, onDone);
  return <section className="bbm-inset" aria-labelledby="bbm-entry-title">
    <h2 id="bbm-entry-title">Lengkapi SAP · {row.notif}</h2>
    <p>Perbarui nomor order dan status dari SAP untuk notifikasi ini.</p>
    <form className="bbm-form" onSubmit={(event) => {
      event.preventDefault();
      if (busy) return;
      const values = Object.fromEntries(new FormData(event.currentTarget));
      save({ action: "complete", id: row.id, revision: row.revision, ...values }, { day: row.day, notif: row.notif });
    }}>
      <fieldset className="bbm-fields" disabled={busy}>
        <legend>Data SAP</legend>
        <label>Nomor order<input name="order" defaultValue={row.sap_order} pattern="[0-9]{5,20}" inputMode="numeric" /></label>
        <label>Status SAP<input name="sapStatus" defaultValue={row.sap_status} maxLength={50} /></label>
      </fieldset>
      {error && <p className="error" role="alert">{error}</p>}
      <FormActions busy={busy} onBack={onBack} label="Simpan perubahan" />
    </form>
  </section>;
}

export default function Bbm({ session, role, picked, clearPicked, close, saving, onSaving }) {
  const [master, setMaster] = useState(null);
  const [masterAttempt, setMasterAttempt] = useState(0);
  const [lane, setLane] = useState(picked ? "pilot" : "sheets");
  const [view, setView] = useState("departments");
  const [applied, setApplied] = useState({});
  const [filterVersion, setFilterVersion] = useState(0);
  const [page, setPage] = useState(0);
  const [current, setCurrent] = useState(null);
  const [mode, setMode] = useState(picked ? "candidate" : "");
  const [selected, setSelected] = useState(null);
  const [confirmation, setConfirmation] = useState(null);
  const [download, setDownload] = useState(null);
  const [nonce, setNonce] = useState(0);
  const formSection = useRef(null);
  const reportTitle = useRef(null);
  const showReport = useRef(false);

  const defaultMonth = master?.today ? monthFor(lane, master) : "";
  const filters = applied[lane] ?? emptyFilters(defaultMonth);
  const editable = role === "reviewer" || role === "operator";
  const entryMode = role === "reviewer" || mode === "manual" ? mode : "";

  const reportQuery = new URLSearchParams({ lane, ...filters }).toString();
  const params = reportQuery + "&page=" + page;
  const key = nonce + ":" + params;
  const report = current?.key === key ? current.data : null;
  const error = current?.key === key ? current.error : "";
  const options = current?.lane === lane ? current.data ?? current.options : null;
  const capturedAt = report?.capturedAt ?? master?.captured_at;
  const exportError = download?.query === reportQuery ? download.error : "";

  useEffect(() => {
    let active = true;
    send(session, "view=master").then((response) => response.json()).then((values) => {
      if (!active) return;
      setMaster(values);
    }).catch((cause) => { if (active) setMaster({ error: cause.message }); });
    return () => { active = false; };
  }, [session, masterAttempt]);
  useEffect(() => {
    if (!filters.month) return;
    let active = true;
    send(session, params).then((response) => response.json()).then((values) => {
      if (active) setCurrent({ key, lane, data: values });
    }).catch((cause) => {
      if (active) setCurrent((old) => ({ key, lane, error: cause.message, options: old?.data ?? old?.options }));
    });
    return () => { active = false; };
  }, [session, filters.month, lane, params, key]);

  const catalog = master?.catalog;
  useEffect(() => {
    if (entryMode && catalog) formSection.current?.focus();
  }, [entryMode, catalog]);
  useEffect(() => {
    if (showReport.current) {
      reportTitle.current?.focus();
      showReport.current = false;
    }
  }, [filterVersion]);

  function applyFilters(values) {
    setPage(0);
    setApplied((old) => ({ ...old, [lane]: values }));
  }

  function dismissForm() { clearPicked(); setSelected(null); setMode(""); }

  function completed(reply, transaction) {
    dismissForm();
    setConfirmation({ ...reply, ...transaction });
    setNonce((old) => old + 1);
  }

  function switchLane(next) {
    if (saving || next === lane) return;
    setLane(next);
    setCurrent(null);
    dismissForm();
    setPage(0);
    setConfirmation(null);
  }

  async function exportCsv() {
    if (download?.busy || !report?.summary.count) return;
    setDownload({ query: reportQuery, busy: true });
    try {
      const response = await send(session, reportQuery + "&format=csv");
      const manifest = response.headers.get("X-BBM-Report-Summary");
      if (!manifest) throw new Error("Ringkasan CSV belum tersedia. Muat ulang halaman sebelum mengunduh.");
      const exported = JSON.parse(manifest);
      const totalsChanged = ["count", "liters", "cost"].some((key) => exported[key] !== report.summary[key]);
      if (totalsChanged || (lane === "sheets" && exported.capturedAt !== (report.capturedAt ?? null))) {
        setNonce((old) => old + 1);
        throw new Error("Data laporan berubah. Laporan dimuat ulang. Unduh kembali setelah angka diperbarui.");
      }
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "bbm-" + lane + "-" + filters.month + ".csv";
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setDownload(null);
    } catch (cause) { setDownload({ query: reportQuery, error: cause.message }); }
  }

  return <section className="bbm" aria-labelledby="bbm-title">
    <div className="bbm-page-header">
      <div className="bbm-width">
        <nav className="bbm-breadcrumb" aria-label="Lokasi halaman">
          <button type="button" className="reset-button" disabled={saving} onClick={close}>Impor IW29</button>
          <Icon name="chevron" /><span aria-current="page">Realisasi BBM</span>
        </nav>
        <div className="bbm-heading">
          <h1 id="bbm-title">Realisasi dan Laporan BBM</h1>
          <button type="button" className="secondary bbm-download" disabled={download?.busy || !report?.summary.count} onClick={exportCsv}>
            <Icon name="download" />{download?.busy ? "Menyiapkan CSV…" : "Unduh rincian CSV"}
          </button>
          {exportError && <p className="error bbm-export-error" role="alert">{exportError}</p>}
        </div>
        <div className="bbm-source-row">
          <span className="bbm-source-label">Sumber data</span>
          <nav className="bbm-source-picker" aria-label="Sumber laporan BBM">
            <button type="button" aria-pressed={lane === "sheets"} disabled={saving} onClick={() => switchLane("sheets")}>
              <Icon name="sheet" />Salinan Google Sheets
            </button>
            <button type="button" aria-pressed={lane === "pilot"} disabled={saving} onClick={() => switchLane("pilot")}>
              <Icon name="database" />Pilot Supabase
            </button>
          </nav>
          {capturedAt && <span className="bbm-snapshot"><Icon name="clock" />Salinan Sheets {stamp.format(new Date(capturedAt))} WITA</span>}
        </div>
        <p className="bbm-source-note">{lane === "sheets"
          ? "Google Sheets menjadi sumber realisasi harian. Salinan ini dapat dibaca dan diunduh."
          : "Catat transaksi yang ditetapkan untuk pilot. Hindari pencatatan ulang transaksi Google Sheets."}</p>
      </div>
    </div>

    <div className="bbm-width bbm-body">
      {master?.error && <div className="panel bbm-feedback">
        <p className="error" role="alert">{master.error}</p>
        <button type="button" className="secondary" onClick={() => {
          setMaster(null); setMasterAttempt((old) => old + 1);
        }}>Muat ulang sumber</button>
      </div>}
      {!master && <p className="bbm-feedback" role="status">Memuat sumber data BBM…</p>}
      {master && !master.error && !catalog && <p className="bbm-feedback">Salinan master Google Sheets belum tersedia.</p>}
      {report?.overlap > 0 && <p className="error bbm-feedback" role="alert">
        {report.overlap} transaksi pilot berbagi notifikasi atau order dengan salinan terbaru. Periksa sebelum rekonsiliasi.
      </p>}
      {lane === "pilot" && catalog && editable && <>
        {!entryMode && <div className="bbm-entry-actions">
          <button type="button" className="primary" onClick={() => { setConfirmation(null); setMode("manual"); }}>Input realisasi</button>
        </div>}
        {entryMode && <div className="panel bbm-entry-form" ref={formSection} tabIndex={-1} role="region" aria-labelledby="bbm-entry-title">
          {["manual", "candidate"].includes(entryMode) && <RealizationForm key={picked?.snapshot_key ?? "manual"}
            session={session} metadata={master} candidate={entryMode === "candidate" ? picked : null}
            onDone={completed} onBack={dismissForm} busy={saving} onSaving={onSaving} />}
          {entryMode === "complete" && <CompleteForm key={selected.id} row={selected} session={session} onDone={completed} onBack={dismissForm} busy={saving} onSaving={onSaving} />}
        </div>}
      </>}
      {confirmation && <div className="bbm-confirmation">
        <div role="status">
          <strong>{confirmation.already ? "Realisasi sudah tercatat" : "Realisasi tersimpan"}</strong>
          <p>Notifikasi {confirmation.notif} · {statusLabel[confirmation.status] ?? confirmation.status}
            {confirmation.cost != null && " · Rp " + format.format(confirmation.cost)}</p>
        </div>
        <button type="button" className="secondary" onClick={() => {
          showReport.current = true;
          applyFilters(emptyFilters(confirmation.day.slice(0, 7)));
          setView("rows");
          setFilterVersion((old) => old + 1);
        }}>Lihat rincian bulan penyaluran</button>
      </div>}
      {filters.month && <ReportFilters key={lane + ":" + filterVersion} initial={filters}
        defaultMonth={defaultMonth || filters.month} options={options} onApply={applyFilters} />}
      {report && <Metrics report={report} month={filters.month} />}

      {filters.month && <section className="panel bbm-results" aria-labelledby="bbm-report-title">
        <nav className="report-tabs bbm-report-tabs" aria-label="Jenis laporan BBM">
          {Object.entries(reports).map(([id, meta]) => <button type="button" key={id}
            aria-pressed={view === id} aria-controls="bbm-report-content" onClick={() => setView(id)}>{meta.label}</button>)}
        </nav>
        <div id="bbm-report-content">
          <div className="bbm-report-heading">
            <div><h2 id="bbm-report-title" ref={reportTitle} tabIndex={-1}>{reports[view].heading}</h2>
              <p>{view === "trend" ? "Tahun " + filters.month.slice(0, 4) : monthName(filters.month)}</p></div>
            {report && view === "departments" && <span className="bbm-row-count">{format.format(report.departments.length)} departemen</span>}
          </div>
          {error && <div className="load-state">
            <p className="error" role="alert">{error}</p>
            <button type="button" className="secondary" onClick={() => setNonce((old) => old + 1)}>Coba lagi</button>
          </div>}
          {!report && !error && <div className="load-state">
            <p role="status">Memuat laporan BBM…</p>
            <div className="loading-lines" aria-hidden="true"><span /><span /><span /></div>
          </div>}
          {report && <ReportTable view={view} report={report} lane={lane} page={page} setPage={setPage}
            onComplete={lane === "pilot" && role === "reviewer" && !entryMode ? (row) => {
              setSelected(row); setMode("complete"); setConfirmation(null);
            } : undefined} />}
        </div>
      </section>}
    </div>
  </section>;
}
