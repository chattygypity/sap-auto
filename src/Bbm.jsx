import React, { useEffect, useState } from "react";
import { format, stamp, formatValue, cellValue, summaryFormat, send, Pick } from "./bbm-client.jsx";

const icons = {
  filter: "M3 4h14l-5.5 6.2V16l-3 1v-6.8z",
  download: "M10 3v9m-3-3 3 3 3-3M4 13v3h12v-3",
  clock: "M10 5.5V10l2.5 1.5 M17 10a7 7 0 1 0-14 0 7 7 0 0 0 14 0z",
  sheet: "M4 4h12v12H4zM4 8h12M8 8v8M4 12h12",
  database: "M16 6c0 1.7-2.7 3-6 3s-6-1.3-6-3 2.7-3 6-3 6 1.3 6 3zm0 0v8c0 1.7-2.7 3-6 3s-6-1.3-6-3V6m12 4c0 1.7-2.7 3-6 3s-6-1.3-6-3",
  receipt: "M5 3h10v14l-2.5-1.5L10 17l-2.5-1.5L5 17zM8 7h4M8 10h4",
  volume: "M10 3c2.6 3.6 5 6.2 5 9a5 5 0 1 1-10 0c0-2.8 2.4-5.4 5-9zM8 12a2 2 0 0 0 2 2",
  wallet: "M15 7V5L5 7a2 2 0 0 0-2 2v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2H6m11 3h-4a1.5 1.5 0 1 0 0 3h4",
};

function Icon({ name }) {
  return <svg aria-hidden="true" viewBox="0 0 20 20" width="20" height="20"
    fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d={icons[name]} />
  </svg>;
}

function Table({ columns, rows, footer, caption, wide }) {
  if (!rows.length) return <p className="empty">Belum ada baris untuk ditampilkan.</p>;
  const numeric = (style) => style ? "numeric" : undefined;
  return <>
    <p className="bbm-table-hint">Geser tabel untuk melihat kolom lain.</p>
    <div className="scroll bbm-table-scroll" tabIndex={0} role="region" aria-label={caption}>
      <table className={wide ? "bbm-table bbm-table-wide" : "bbm-table"}>
        <caption className="sr-only">{caption}</caption>
        <thead><tr>{columns.map(([field, name, style]) =>
          <th scope="col" className={numeric(style)} key={field}>{name}</th>)}
        </tr></thead>
        <tbody>{rows.map((row) => <tr key={row.listKey ?? row.id ?? row.name ?? row.month}>
          {columns.map(([field, , style], index) => {
            const value = cellValue(row[field], style);
            return index === 0 ? <th scope="row" key={field}>{value}</th> :
              <td className={numeric(style)} key={field}>{value}</td>;
          })}
        </tr>)}</tbody>
        {footer && <tfoot><tr>{columns.map(([field, , style], index) =>
          index === 0 ? <th scope="row" key={field}>{formatValue(footer[field])}</th> :
            <td className={numeric(style)} key={field}>{cellValue(footer[field], style)}</td>)}
        </tr></tfoot>}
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
  const values = formatValue(row.odo_start) + " → " + formatValue(row.odo_end) + " km" +
    (row.distance_km == null ? "" : " · Jarak " + formatValue(row.distance_km) + " km");
  if (!row.odo_trip_id) return values;
  return <details className="bbm-odo-reference">
    <summary>{values}</summary>
    <p><code>{row.odo_trip_id}</code><br />Revisi {row.odo_trip_revision}</p>
  </details>;
}

function ReportTable({ view, report, lane, page, setPage }) {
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
        odometer: lane === "pilot" ? <TripReference row={row} /> : undefined }))} />
    {(page > 0 || report.more) && <nav className="paging" aria-label="Halaman rincian transaksi">
      <button type="button" className="secondary" disabled={!page} onClick={() => setPage(page - 1)}>Sebelumnya</button>
      <span aria-live="polite">Halaman {page + 1}</span>
      <button type="button" className="secondary" disabled={!report.more} onClick={() => setPage(page + 1)}>Berikutnya</button>
    </nav>}
  </>;
}

export default function Bbm({ session }) {
  const [master, setMaster] = useState(null);
  const [masterAttempt, setMasterAttempt] = useState(0);
  const [lane, setLane] = useState("sheets");
  const [view, setView] = useState("departments");
  const [applied, setApplied] = useState({});
  const [page, setPage] = useState(0);
  const [current, setCurrent] = useState(null);
  const [download, setDownload] = useState(null);
  const [nonce, setNonce] = useState(0);

  const defaultMonth = master?.today ? monthFor(lane, master) : "";
  const filters = applied[lane] ?? emptyFilters(defaultMonth);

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

  function applyFilters(values) {
    setPage(0);
    setApplied((old) => ({ ...old, [lane]: values }));
  }

  function switchLane(next) {
    if (next === lane) return;
    setLane(next);
    setCurrent(null);
    setPage(0);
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
        <div className="bbm-heading">
          <h1 id="bbm-title">Laporan BBM</h1>
          <button type="button" className="secondary bbm-download" disabled={download?.busy || !report?.summary.count} onClick={exportCsv}>
            <Icon name="download" />{download?.busy ? "Menyiapkan CSV…" : "Unduh rincian CSV"}
          </button>
          {exportError && <p className="error bbm-export-error" role="alert">{exportError}</p>}
        </div>
        <div className="bbm-source-row">
          <span className="bbm-source-label">Sumber data</span>
          <nav className="bbm-source-picker" aria-label="Sumber laporan BBM">
            <button type="button" aria-pressed={lane === "sheets"} onClick={() => switchLane("sheets")}>
              <Icon name="sheet" />Salinan Google Sheets
            </button>
            <button type="button" aria-pressed={lane === "pilot"} onClick={() => switchLane("pilot")}>
              <Icon name="database" />Pilot Supabase
            </button>
          </nav>
          {capturedAt && <span className="bbm-snapshot"><Icon name="clock" />Salinan Sheets {stamp.format(new Date(capturedAt))} WITA</span>}
        </div>
        <p className="bbm-source-note">{lane === "sheets"
          ? "Google Sheets menjadi sumber realisasi harian. Salinan ini dapat dibaca dan diunduh."
          : "Laporan penyaluran yang tercatat di Pilot Supabase."}</p>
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
      {master && !master.error && !master.catalog && <p className="bbm-feedback">Salinan master Google Sheets belum tersedia.</p>}
      {report?.overlap > 0 && <p className="error bbm-feedback" role="alert">
        {report.overlap} transaksi pilot berbagi notifikasi atau order dengan salinan terbaru. Periksa sebelum rekonsiliasi.
      </p>}
      {filters.month && <ReportFilters key={lane} initial={filters}
        defaultMonth={defaultMonth || filters.month} options={options} onApply={applyFilters} />}
      {report && <Metrics report={report} month={filters.month} />}

      {filters.month && <section className="panel bbm-results" aria-labelledby="bbm-report-title">
        <nav className="report-tabs bbm-report-tabs" aria-label="Jenis laporan BBM">
          {Object.entries(reports).map(([id, meta]) => <button type="button" key={id}
            aria-pressed={view === id} aria-controls="bbm-report-content" onClick={() => setView(id)}>{meta.label}</button>)}
        </nav>
        <div id="bbm-report-content">
          <div className="bbm-report-heading">
            <div><h2 id="bbm-report-title">{reports[view].heading}</h2>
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
          {report && <ReportTable view={view} report={report} lane={lane} page={page} setPage={setPage} />}
        </div>
      </section>}
    </div>
  </section>;
}
