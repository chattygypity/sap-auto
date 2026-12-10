import React, { useEffect, useState } from "react";
import { format, stamp, formatValue, cellValue, summaryFormat, send, Pick } from "./bbm-client.jsx";
import { FioriIcon, MessageStrip, ObjectStatus } from "./FioriUI.jsx";

const statusTones = {
  DISETUJUI: "positive",
  SAP: "positive",
  TERCATAT: "info",
  MANUAL: "info",
  SAP_MENYUSUL: "critical"
};

function renderFormattedCell(field, raw, style) {
  if (field === "status" && raw) {
    const key = String(raw).toUpperCase().replace(/\s+/g, "_");
    const tone = statusTones[key] ?? "neutral";
    return <ObjectStatus tone={tone} subtle>{raw}</ObjectStatus>;
  }
  if (field === "plate" && raw) return <span className="plate-inline">{raw}</span>;
  if ((field === "notif" || field === "sap_order") && raw) return <span className="mono-inline">{raw}</span>;
  if (style === "pct" && typeof raw === "number") {
    const cls = raw > 0 ? "delta-up" : raw < 0 ? "delta-down" : "";
    return <span className={cls}>{cellValue(raw, style)}</span>;
  }
  return cellValue(raw, style);
}

function Table({ columns, rows, footer, caption, wide }) {
  if (!rows.length) return <p className="empty">Belum ada baris untuk ditampilkan.</p>;
  const cellClass = (field, style) => {
    const list = [];
    if (style) list.push("numeric");
    if (["day", "plate", "status", "sap_status", "notif", "sap_order"].includes(field)) list.push("nowrap-cell");
    return list.join(" ") || undefined;
  };
  return <>
    <p className="bbm-table-hint">Geser tabel untuk melihat kolom lain.</p>
    <div className="scroll bbm-table-scroll" tabIndex={0} role="region" aria-label={caption}>
      <table className={wide ? "bbm-table bbm-table-wide" : "bbm-table"}>
        <caption className="sr-only">{caption}</caption>
        <thead><tr>{columns.map(([field, name, style]) =>
          <th scope="col" className={cellClass(field, style)} key={field}>{name}</th>)}
        </tr></thead>
        <tbody>{rows.map((row) => <tr key={row.listKey ?? row.id ?? row.name ?? row.month}>
          {columns.map(([field, , style], index) => {
            const value = field === "odometer" ? row[field] : renderFormattedCell(field, row[field], style);
            return index === 0
              ? <th scope="row" className={field === "day" ? "nowrap-cell" : "dept-col"} key={field}>{value}</th>
              : <td className={cellClass(field, style)} key={field}>{value}</td>;
          })}
        </tr>)}</tbody>
        {footer && <tfoot><tr>{columns.map(([field, , style], index) =>
          index === 0 ? <th scope="row" key={field}>{formatValue(footer[field])}</th> :
            <td className={cellClass(field, style)} key={field}>{cellValue(footer[field], style)}</td>)}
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
  return (lane === "sheets" ? master.report_month ?? master.today : master.today).slice(0, 7);
}

function Metrics({ report, month }) {
  const totalUnits = report.units.at(-1);
  const previous = totalUnits?.name === "TOTAL PERIODE" ? totalUnits : {};
  const { unpriced = 0, count, cost } = report.summary;
  const metrics = [
    { name: "Total transaksi", value: report.summary.count, icon: "receipt", detail: monthName(month) },
    { name: "Volume BBM", value: report.summary.liters, unit: "L", icon: "volume", baseline: previous.last_liters },
    { name: unpriced ? "Biaya terhitung" : "Total biaya", value: unpriced === count && unpriced > 0 ? null : cost,
      prefix: "Rp", icon: "wallet", baseline: unpriced ? null : previous.last_cost,
      detail: unpriced ? format.format(unpriced) + " transaksi menunggu tarif" : undefined }
  ];
  return <dl className="bbm-metrics" aria-label="Ringkasan periode">
    {metrics.map(({ name, value, unit, prefix, detail, icon, baseline }) => <div className="bbm-metric" key={icon}>
      <span className={"bbm-metric-icon metric-" + icon}><FioriIcon name={icon} size={20} /></span>
      <dt>{name}</dt>
      <dd>{value == null ? "—" : <>{prefix && <span>{prefix} </span>}{summaryFormat(value)}{unit && <span> {unit}</span>}</>}</dd>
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
      <h2 id="bbm-filter-title"><FioriIcon name="filter" size={18} /><span>Filter laporan</span></h2>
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
  if (!row.odo_trip_id) return <span className="mono-inline">{values}</span>;
  return <details className="bbm-odo-reference">
    <summary className="mono-inline">{values}</summary>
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
      <span className="paging-label" aria-live="polite">Halaman {page + 1}</span>
      <button type="button" className="secondary" disabled={!report.more} onClick={() => setPage(page + 1)}>Berikutnya</button>
    </nav>}
  </>;
}

export default function Bbm({ session, initialContext, revision }) {
  const [master, setMaster] = useState(null);
  const [masterAttempt, setMasterAttempt] = useState(0);
  const [lane, setLane] = useState(initialContext?.lane ?? "pilot");
  const [view, setView] = useState(initialContext?.view ?? "departments");
  const [applied, setApplied] = useState(() => (initialContext?.lane && initialContext?.filters?.month
    ? { [initialContext.lane]: initialContext.filters } : {}));
  const [page, setPage] = useState(0);
  const [current, setCurrent] = useState(null);
  const [download, setDownload] = useState(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!initialContext?.key) return;
    if (initialContext.lane) setLane(initialContext.lane);
    if (initialContext.view) setView(initialContext.view);
    if (initialContext.lane && initialContext.filters?.month) {
      setApplied((old) => ({ ...old, [initialContext.lane]: initialContext.filters }));
    }
    setCurrent(null);
    setPage(0);
  }, [initialContext?.key]);

  const defaultMonth = master?.today ? monthFor(lane, master) : "";
  const filters = applied[lane] ?? emptyFilters(defaultMonth);

  const reportQuery = new URLSearchParams({ lane, ...filters }).toString();
  const params = reportQuery + "&page=" + page;
  const key = revision + ":" + nonce + ":" + params;
  const report = current?.key === key ? current.data : null;
  const error = current?.key === key ? current.error : "";
  const options = current?.lane === lane ? current.data ?? current.options : null;
  const capturedAt = lane === "sheets" ? (report?.capturedAt ?? master?.captured_at) : null;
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
      if (totalsChanged || (lane !== "pilot" && exported.capturedAt !== (report.capturedAt ?? null))) {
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
    <div className="fiori-page-header bbm-page-header">
      <div className="page-width">
        <div className="fiori-header-top">
          <div>
            <h1 id="bbm-title">Laporan BBM</h1>
            <p className="page-subtitle">{lane === "sheets"
              ? "Google Sheets menjadi sumber realisasi harian. Salinan ini dapat dibaca dan diunduh."
              : "Laporan BBM dari impor SAP dan pencatatan langsung di Pilot Supabase."}</p>
          </div>
          <div className="fiori-header-actions">
            <button type="button" className="secondary bbm-download" disabled={download?.busy || !report?.summary.count} onClick={exportCsv}>
              <FioriIcon name="download" size={16} />
              <span>{download?.busy ? "Menyiapkan CSV…" : "Unduh rincian CSV"}</span>
            </button>
          </div>
        </div>
        {exportError && <MessageStrip tone="negative" role="alert" className="bbm-export-error">{exportError}</MessageStrip>}
        <div className="bbm-source-row">
          <span className="bbm-source-label">Sumber data</span>
          <nav className="segmented-control bbm-source-picker" aria-label="Sumber laporan BBM">
            <button type="button" aria-pressed={lane === "sheets"} onClick={() => switchLane("sheets")}>
              <FioriIcon name="sheet" size={15} />
              <span>Salinan Google Sheets</span>
            </button>
            <button type="button" aria-pressed={lane === "pilot"} onClick={() => switchLane("pilot")}>
              <FioriIcon name="database" size={15} />
              <span>Pilot Supabase</span>
            </button>
          </nav>
          {lane === "sheets" && capturedAt && <span className="bbm-snapshot">
            <FioriIcon name="clock" size={15} />
            <span>Salinan Sheets {stamp.format(new Date(capturedAt))} WITA</span>
          </span>}
          {lane === "pilot" && <ObjectStatus tone="info" subtle className="bbm-snapshot-status">Data langsung Pilot Supabase</ObjectStatus>}
        </div>
      </div>
    </div>

    <div className="page-width bbm-body">
      {master?.error && <MessageStrip tone="negative" role="alert" actions={
        <button type="button" className="secondary" onClick={() => {
          setMaster(null); setMasterAttempt((old) => old + 1);
        }}>Muat ulang sumber</button>
      }>{master.error}</MessageStrip>}
      {!master && <div className="panel load-state">
        <p role="status">Memuat sumber data BBM…</p>
        <div className="loading-lines" aria-hidden="true"><span /><span /></div>
      </div>}
      {master && !master.error && !master.catalog && <MessageStrip tone="info">Salinan master Google Sheets belum tersedia.</MessageStrip>}
      {report?.overlap > 0 && <MessageStrip tone="critical" role="alert" title="Potensi duplikasi data pilot">
        {report.overlap} transaksi pilot berbagi notifikasi atau order dengan salinan terbaru. Periksa sebelum rekonsiliasi.
      </MessageStrip>}
      {filters.month && <ReportFilters key={lane + ":" + (initialContext?.key ?? "")} initial={filters}
        defaultMonth={defaultMonth || filters.month} options={options} onApply={applyFilters} />}
      {report && <Metrics report={report} month={filters.month} />}
      {report?.summary.unpriced > 0 && <MessageStrip tone="info" title="Tarif historis belum lengkap">
        Volume BBM sudah tercatat. Rupiah terisi setelah tarif untuk tanggal transaksi tersedia di katalog.
      </MessageStrip>}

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
            <MessageStrip tone="negative" role="alert" actions={
              <button type="button" className="secondary" onClick={() => setNonce((old) => old + 1)}>Coba lagi</button>
            }>{error}</MessageStrip>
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
