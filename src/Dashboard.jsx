import React, { useEffect, useMemo, useState } from "react";
import { format, stamp, send } from "./bbm-client.jsx";
import { FioriIcon, MessageStrip, ObjectStatus } from "./FioriUI.jsx";

const idr = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 0 });
const litersFmt = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 1 });
const pctFmt = new Intl.NumberFormat("id-ID", { style: "percent", maximumFractionDigits: 1 });
const signedPct = new Intl.NumberFormat("id-ID", { style: "percent", maximumFractionDigits: 1, signDisplay: "exceptZero" });
const monthFullFmt = new Intl.DateTimeFormat("id-ID", { month: "long", year: "numeric", timeZone: "UTC" });
const monthShortNames = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Ags", "Sep", "Okt", "Nov", "Des"];

const monthName = (month) => month ? monthFullFmt.format(new Date(month + "-01T00:00:00Z")) : "";
const shortMonth = (ym) => {
  const m = Number(ym?.slice(5, 7));
  return m >= 1 && m <= 12 ? monthShortNames[m - 1] : ym;
};
const emptyFilters = (month) => ({ month, dept: "", fuel: "", category: "" });
const monthFor = (lane, master) => (lane === "sheets" ? master.report_month ?? master.today : master.today).slice(0, 7);

function compactCurrency(value) {
  const n = Number(value) || 0;
  if (n >= 1e9) return "Rp " + litersFmt.format(n / 1e9) + " M";
  if (n >= 1e6) return "Rp " + litersFmt.format(n / 1e6) + " jt";
  if (n >= 1e3) return "Rp " + litersFmt.format(n / 1e3) + " rb";
  return "Rp " + idr.format(n);
}

function compactLiters(value) {
  const n = Number(value) || 0;
  if (n >= 1e6) return litersFmt.format(n / 1e6) + " jt L";
  if (n >= 1e3) return litersFmt.format(n / 1e3) + " rb L";
  return litersFmt.format(n) + " L";
}

function DeltaPill({ ratio, suffix = "MoM" }) {
  if (ratio == null || !Number.isFinite(ratio)) {
    return <span className="dash-delta tone-neutral">— {suffix}</span>;
  }
  const tone = ratio > 0.0005 ? "critical" : ratio < -0.0005 ? "positive" : "neutral";
  return <span className={`dash-delta tone-${tone}`}>{signedPct.format(ratio)} {suffix}</span>;
}

function DashboardFilters({ initial, defaultMonth, options, onApply }) {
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

  return <section className="panel bbm-filter-panel dash-filter-panel" aria-labelledby="dash-filter-title">
    <div className="bbm-filter-heading">
      <h2 id="dash-filter-title"><FioriIcon name="filter" size={18} /><span>Filter periode & cakupan</span></h2>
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
      <button type="submit" className="primary">Terapkan</button>
    </form>
  </section>;
}

function ExecutiveKpis({ report, month }) {
  const totalUnits = report.units.at(-1);
  const prev = totalUnits?.name === "TOTAL PERIODE" ? totalUnits : {};
  const { count = 0, liters = 0, cost = 0 } = report.summary ?? {};
  const avgLiters = count > 0 ? liters / count : 0;
  const avgPrice = liters > 0 ? cost / liters : 0;
  const costMom = prev.last_cost > 0 ? cost / prev.last_cost - 1 : null;
  const costYoy = prev.year_cost > 0 ? cost / prev.year_cost - 1 : null;
  const literMom = prev.last_liters > 0 ? liters / prev.last_liters - 1 : null;
  const literYoy = prev.year_liters > 0 ? liters / prev.year_liters - 1 : null;

  const dinasTotal = report.departments.reduce((sum, row) => sum + (Number(row.dinas) || 0), 0);
  const dinasShare = liters > 0 ? dinasTotal / liters : null;

  return <dl className="dash-kpi-grid" aria-label={"Ringkasan KPI " + monthName(month)}>
    <div className="dash-kpi-card">
      <div className="dash-kpi-head">
        <dt>Total biaya BBM</dt>
        <span className="bbm-metric-icon metric-wallet"><FioriIcon name="wallet" size={19} /></span>
      </div>
      <dd className="dash-kpi-value"><span>Rp </span>{idr.format(cost)}</dd>
      <dd className="dash-kpi-foot">
        <DeltaPill ratio={costMom} suffix="MoM" />
        {costYoy != null && <span className="dash-kpi-sub">{signedPct.format(costYoy)} YoY</span>}
      </dd>
    </div>

    <div className="dash-kpi-card">
      <div className="dash-kpi-head">
        <dt>Volume BBM</dt>
        <span className="bbm-metric-icon metric-volume"><FioriIcon name="volume" size={19} /></span>
      </div>
      <dd className="dash-kpi-value">{litersFmt.format(liters)}<span> L</span></dd>
      <dd className="dash-kpi-foot">
        <DeltaPill ratio={literMom} suffix="MoM" />
        {literYoy != null && <span className="dash-kpi-sub">{signedPct.format(literYoy)} YoY</span>}
      </dd>
    </div>

    <div className="dash-kpi-card">
      <div className="dash-kpi-head">
        <dt>Total transaksi</dt>
        <span className="bbm-metric-icon metric-receipt"><FioriIcon name="receipt" size={19} /></span>
      </div>
      <dd className="dash-kpi-value">{idr.format(count)}</dd>
      <dd className="dash-kpi-foot">
        <span className="dash-kpi-sub">
          {count > 0 ? "Rata-rata " + litersFmt.format(avgLiters) + " L / transaksi" : monthName(month)}
        </span>
      </dd>
    </div>

    <div className="dash-kpi-card">
      <div className="dash-kpi-head">
        <dt>Biaya efektif / liter</dt>
        <span className="bbm-metric-icon metric-bar"><FioriIcon name="barChart" size={19} /></span>
      </div>
      <dd className="dash-kpi-value"><span>Rp </span>{idr.format(Math.round(avgPrice))}</dd>
      <dd className="dash-kpi-foot">
        <span className="dash-kpi-sub">
          {dinasShare != null ? pctFmt.format(dinasShare) + " Dinas · " + pctFmt.format(Math.max(0, 1 - dinasShare)) + " Pribadi" : "Belum ada pemakaian"}
        </span>
      </dd>
    </div>
  </dl>;
}

function TrendChartCard({ trend, selectedMonth }) {
  const [metric, setMetric] = useState("liters");
  const [activeMonth, setActiveMonth] = useState(selectedMonth);

  useEffect(() => { setActiveMonth(selectedMonth); }, [selectedMonth]);

  const series = trend?.length ? trend : [];
  const ytdLiters = series.reduce((s, r) => s + (Number(r.liters) || 0), 0);
  const ytdCost = series.reduce((s, r) => s + (Number(r.cost) || 0), 0);
  const activeItem = series.find((r) => r.month === activeMonth) ?? series.find((r) => r.month === selectedMonth) ?? series.at(-1);

  const width = 660;
  const height = 250;
  const pad = { top: 18, right: 16, bottom: 32, left: 68 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;

  const rawMax = Math.max(...series.map((r) => (metric === "liters" ? Number(r.liters) || 0 : Number(r.cost) || 0)), 1);
  const niceStep = (() => {
    const rough = rawMax / 4;
    const pow = 10 ** Math.floor(Math.log10(rough));
    const norm = rough / pow;
    const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
    return step * pow;
  })();
  const maxVal = niceStep * 4;
  const ticks = [0, 1, 2, 3, 4].map((i) => i * niceStep);
  const yOf = (val) => pad.top + innerH - (Math.max(0, val) / maxVal) * innerH;
  const slotW = series.length ? innerW / series.length : innerW;
  const barW = Math.min(28, Math.max(12, slotW * 0.56));

  const linePoints = series.map((r, i) => ({
    x: pad.left + i * slotW + slotW / 2,
    y: yOf(Number(r.cost) || 0),
    row: r
  }));
  const linePath = linePoints.map((p, i) => (i === 0 ? `M ${p.x} ${p.y}` : `L ${p.x} ${p.y}`)).join(" ");
  const areaPath = linePoints.length
    ? `${linePath} L ${linePoints.at(-1).x} ${pad.top + innerH} L ${linePoints[0].x} ${pad.top + innerH} Z`
    : "";

  return <section className="panel dash-card dash-trend-card" aria-labelledby="dash-trend-title">
    <div className="dash-card-head">
      <div>
        <h2 id="dash-trend-title">Tren pemakaian BBM · Tahun {selectedMonth.slice(0, 4)}</h2>
        <p className="dash-card-sub">
          Total YTD: <strong className="mono-inline">{litersFmt.format(ytdLiters)} L</strong> · <strong className="mono-inline">Rp {idr.format(ytdCost)}</strong>
        </p>
      </div>
      <div className="segmented-control" role="group" aria-label="Metrik grafik tren">
        <button type="button" aria-pressed={metric === "liters"} onClick={() => setMetric("liters")}>Volume (L)</button>
        <button type="button" aria-pressed={metric === "cost"} onClick={() => setMetric("cost")}>Biaya (Rp)</button>
      </div>
    </div>

    {metric === "liters" && <div className="dash-legend" aria-label="Legenda jenis BBM">
      <span><i className="swatch c-pertamax" />Pertamax</span>
      <span><i className="swatch c-dexlite" />Dexlite</span>
      <span><i className="swatch c-other" />BBM lain</span>
    </div>}

    {!series.length ? <p className="empty">Belum ada data tren untuk tahun ini.</p> : <>
      <div className="dash-chart-scroll">
        <svg className="dash-svg-chart" viewBox={`0 0 ${width} ${height}`} role="img"
          aria-label={`Grafik tren ${metric === "liters" ? "volume" : "biaya"} BBM tahun ${selectedMonth.slice(0, 4)}`}>
          <defs>
            <linearGradient id="dash-cost-grad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#0070f2" stopOpacity="0.22" />
              <stop offset="100%" stopColor="#0070f2" stopOpacity="0.02" />
            </linearGradient>
          </defs>

          {ticks.map((tick) => {
            const y = yOf(tick);
            return <g key={tick}>
              <line x1={pad.left} x2={width - pad.right} y1={y} y2={y}
                className={tick === 0 ? "chart-axis" : "chart-grid"} />
              <text x={pad.left - 8} y={y + 4} textAnchor="end" className="chart-tick">
                {metric === "liters" ? compactLiters(tick) : compactCurrency(tick)}
              </text>
            </g>;
          })}

          {metric === "liters" ? series.map((row, idx) => {
            const cx = pad.left + idx * slotW + slotW / 2;
            const x = cx - barW / 2;
            const pertamax = Number(row.pertamax) || 0;
            const dexlite = Number(row.dexlite) || 0;
            const other = Math.max(0, Number(row.other) || 0);
            const hP = (pertamax / maxVal) * innerH;
            const hD = (dexlite / maxVal) * innerH;
            const hO = (other / maxVal) * innerH;
            const baseY = pad.top + innerH;
            const isSelected = row.month === selectedMonth;
            const isActive = row.month === activeItem?.month;

            return <g key={row.month} className={"chart-bar-group" + (isActive ? " is-active" : "")}
              tabIndex={0} role="button"
              aria-label={`${monthName(row.month)}: ${litersFmt.format(row.liters)} liter, Rp ${idr.format(row.cost)}`}
              onMouseEnter={() => setActiveMonth(row.month)}
              onFocus={() => setActiveMonth(row.month)}
              onClick={() => setActiveMonth(row.month)}>
              <rect x={pad.left + idx * slotW + 2} y={pad.top} width={slotW - 4} height={innerH}
                rx="6" className={"chart-hit-bg" + (isActive ? " is-active" : isSelected ? " is-selected" : "")} />
              {hP > 0 && <rect x={x} y={baseY - hP} width={barW} height={hP} className="bar-pertamax" rx={hD === 0 && hO === 0 ? 3 : 0} />}
              {hD > 0 && <rect x={x} y={baseY - hP - hD} width={barW} height={hD} className="bar-dexlite" rx={hO === 0 ? 3 : 0} />}
              {hO > 0 && <rect x={x} y={baseY - hP - hD - hO} width={barW} height={hO} className="bar-other" rx="3" />}
              <text x={cx} y={height - 10} textAnchor="middle"
                className={"chart-xlabel" + (isSelected ? " is-selected" : "")}>
                {shortMonth(row.month)}
              </text>
            </g>;
          }) : <>
            {areaPath && <path d={areaPath} fill="url(#dash-cost-grad)" />}
            {linePath && <path d={linePath} fill="none" stroke="#0070f2" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />}
            {linePoints.map(({ x, y, row }, idx) => {
              const isSelected = row.month === selectedMonth;
              const isActive = row.month === activeItem?.month;
              return <g key={row.month} className="chart-bar-group" tabIndex={0} role="button"
                aria-label={`${monthName(row.month)}: Rp ${idr.format(row.cost)}, ${litersFmt.format(row.liters)} liter`}
                onMouseEnter={() => setActiveMonth(row.month)}
                onFocus={() => setActiveMonth(row.month)}
                onClick={() => setActiveMonth(row.month)}>
                <rect x={pad.left + idx * slotW + 2} y={pad.top} width={slotW - 4} height={innerH}
                  rx="6" className={"chart-hit-bg" + (isActive ? " is-active" : "")} />
                {isActive && <line x1={x} x2={x} y1={pad.top} y2={pad.top + innerH} className="chart-guide" />}
                <circle cx={x} cy={y} r={isActive ? 5.5 : isSelected ? 4.5 : 3.5}
                  className={"chart-dot" + (isActive ? " is-active" : isSelected ? " is-selected" : "")} />
                <text x={x} y={height - 10} textAnchor="middle"
                  className={"chart-xlabel" + (isSelected ? " is-selected" : "")}>
                  {shortMonth(row.month)}
                </text>
              </g>;
            })}
          </>}
        </svg>
      </div>

      {activeItem && <div className="dash-chart-inspector" aria-live="polite">
        <div className="dash-inspector-head">
          <strong>{monthName(activeItem.month)}</strong>
          <span>{idr.format(activeItem.count)} transaksi</span>
          <DeltaPill ratio={activeItem.mom} suffix="MoM" />
        </div>
        <div className="dash-inspector-metrics">
          <span>Total: <strong className="mono-inline">{litersFmt.format(activeItem.liters)} L</strong></span>
          <span>Biaya: <strong className="mono-inline">Rp {idr.format(activeItem.cost)}</strong></span>
          <span>Pertamax: <strong className="mono-inline">{litersFmt.format(activeItem.pertamax)} L</strong></span>
          <span>Dexlite: <strong className="mono-inline">{litersFmt.format(activeItem.dexlite)} L</strong></span>
          {(Number(activeItem.other) || 0) > 0 && <span>BBM lain: <strong className="mono-inline">{litersFmt.format(activeItem.other)} L</strong></span>}
        </div>
      </div>}
    </>}
  </section>;
}

function CompositionCard({ departments, totalLiters, month }) {
  const [mode, setMode] = useState("fuel");

  const slices = useMemo(() => {
    const totals = departments.reduce((acc, row) => {
      const l = Number(row.liters) || 0;
      const p = Number(row.pertamax) || 0;
      const d = Number(row.dexlite) || 0;
      const din = Number(row.dinas) || 0;
      const pri = Number(row.pribadi) || 0;
      acc.pertamax += p;
      acc.dexlite += d;
      acc.otherFuel += Math.max(0, l - p - d);
      acc.dinas += din;
      acc.pribadi += pri;
      acc.otherCat += Math.max(0, l - din - pri);
      return acc;
    }, { pertamax: 0, dexlite: 0, otherFuel: 0, dinas: 0, pribadi: 0, otherCat: 0 });

    const list = mode === "fuel"
      ? [
          { key: "pertamax", label: "Pertamax", value: totals.pertamax, color: "#0070f2" },
          { key: "dexlite", label: "Dexlite", value: totals.dexlite, color: "#0e8a7a" },
          { key: "other", label: "BBM lain", value: totals.otherFuel, color: "#d97706" }
        ]
      : [
          { key: "dinas", label: "Dinas", value: totals.dinas, color: "#0070f2" },
          { key: "pribadi", label: "Pribadi", value: totals.pribadi, color: "#d97706" },
          { key: "otherCat", label: "Kategori lain", value: totals.otherCat, color: "#556b82" }
        ];
    return list.filter((s, idx) => s.value > 0 || idx < 2);
  }, [departments, mode]);

  const sum = slices.reduce((s, item) => s + item.value, 0);
  const r = 64;
  const circumference = 2 * Math.PI * r;
  let offset = 0;

  return <section className="panel dash-card dash-comp-card" aria-labelledby="dash-comp-title">
    <div className="dash-card-head">
      <h2 id="dash-comp-title">Komposisi pemakaian</h2>
      <div className="segmented-control" role="group" aria-label="Tipe komposisi">
        <button type="button" aria-pressed={mode === "fuel"} onClick={() => setMode("fuel")}>Jenis BBM</button>
        <button type="button" aria-pressed={mode === "category"} onClick={() => setMode("category")}>Kategori</button>
      </div>
    </div>

    <div className="dash-donut-wrap">
      <svg className="dash-donut" viewBox="0 0 180 180" role="img" aria-label={"Komposisi pemakaian " + monthName(month)}>
        <circle cx="90" cy="90" r={r} fill="none" stroke="#e8eef4" strokeWidth="22" />
        {sum > 0 && slices.map((slice) => {
          const share = slice.value / sum;
          const dash = Math.max(0, share * circumference - (slices.filter((s) => s.value > 0).length > 1 ? 2 : 0));
          const el = <circle key={slice.key} cx="90" cy="90" r={r} fill="none"
            stroke={slice.color} strokeWidth="22"
            strokeDasharray={`${dash} ${circumference}`}
            strokeDashoffset={-offset}
            transform="rotate(-90 90 90)" />;
          offset += share * circumference;
          return el;
        })}
        <text x="90" y="86" textAnchor="middle" className="donut-total">{litersFmt.format(totalLiters)} L</text>
        <text x="90" y="104" textAnchor="middle" className="donut-sub">{shortMonth(month) + " " + month.slice(0, 4)}</text>
      </svg>
    </div>

    <ul className="dash-comp-list">
      {slices.map((slice) => {
        const share = sum > 0 ? slice.value / sum : 0;
        return <li key={slice.key}>
          <div className="dash-comp-row">
            <span className="dash-comp-name"><i className="swatch" style={{ background: slice.color }} />{slice.label}</span>
            <strong className="mono-inline">{pctFmt.format(share)}</strong>
          </div>
          <div className="dash-bar-track" aria-hidden="true">
            <div className="dash-bar-fill" style={{ width: `${Math.min(100, share * 100)}%`, background: slice.color }} />
          </div>
          <small className="mono-inline">{litersFmt.format(slice.value)} L</small>
        </li>;
      })}
    </ul>
  </section>;
}

function niceAxisMax(rawMax, steps = 4) {
  const safe = Math.max(Number(rawMax) || 0, 1);
  const rough = safe / steps;
  const pow = 10 ** Math.floor(Math.log10(rough));
  const norm = rough / pow;
  const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  return { step: step * pow, max: step * pow * steps };
}

function truncateLabel(text, maxChars = 24) {
  const value = String(text ?? "");
  return value.length > maxChars ? value.slice(0, maxChars - 1).trimEnd() + "…" : value;
}

function HorizontalRealizationChart({
  title,
  subtitle,
  rows,
  metric,
  toneClass,
  hoveredDept,
  onHoverDept,
  onDrillDept,
  headerAction
}) {
  const width = 560;
  const labelW = 176;
  const rightPad = 24;
  const topPad = 10;
  const bottomPad = 28;
  const rowH = 30;
  const barH = 18;
  const innerW = width - labelW - rightPad;
  const height = topPad + Math.max(rows.length, 1) * rowH + bottomPad;

  const rawMax = Math.max(...rows.map((r) => Number(r[metric]) || 0), 1);
  const { step, max } = niceAxisMax(rawMax, 4);
  const ticks = [0, 1, 2, 3, 4].map((i) => i * step);
  const xOf = (val) => labelW + (Math.max(0, val) / max) * innerW;

  return <section className="panel dash-card dash-realization-card" aria-label={title}>
    <div className="dash-card-head">
      <div>
        <h2>{title}</h2>
        <p className="dash-card-sub">{subtitle}</p>
      </div>
      {headerAction}
    </div>

    {!rows.length ? <p className="empty">Belum ada data realisasi departemen pada periode ini.</p> : (
      <div className="dash-chart-scroll">
        <svg className="dash-hbar-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={title}>
          {ticks.map((tick) => {
            const x = xOf(tick);
            return <g key={tick}>
              <line x1={x} x2={x} y1={topPad} y2={height - bottomPad}
                className={tick === 0 ? "chart-axis" : "chart-grid"} />
              <text x={x} y={height - 8} textAnchor="middle" className="chart-tick">
                {tick === 0 ? "0" : (metric === "liters" ? idr.format(tick) : compactCurrency(tick))}
              </text>
            </g>;
          })}

          {rows.map((row, idx) => {
            const val = Number(row[metric]) || 0;
            const y = topPad + idx * rowH;
            const barY = y + (rowH - barH) / 2;
            const barW = val > 0 ? Math.max(3, (val / max) * innerW) : 0;
            const ratio = val / max;
            const labelInside = ratio > 0.72;
            const isHovered = hoveredDept === row.name;
            const formattedVal = val > 0
              ? (metric === "liters" ? litersFmt.format(val) : compactCurrency(val))
              : "—";

            return <g key={row.name}
              className={"hbar-row-group" + (isHovered ? " is-active" : "")}
              tabIndex={0}
              role="button"
              aria-label={`${row.name}: ${metric === "liters" ? litersFmt.format(val) + " liter" : "Rp " + idr.format(val)}`}
              onMouseEnter={() => onHoverDept(row.name)}
              onMouseLeave={() => onHoverDept(null)}
              onFocus={() => onHoverDept(row.name)}
              onBlur={() => onHoverDept(null)}
              onClick={() => onDrillDept(row.name)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onDrillDept(row.name);
                }
              }}>
              <title>{`${row.name}: ${litersFmt.format(row.liters)} L · Rp ${idr.format(row.cost)} (${idr.format(row.count)} transaksi)`}</title>
              <rect x={0} y={y + 1} width={width} height={rowH - 2} rx="5" className="hbar-hit-bg" />
              <text x={labelW - 10} y={y + rowH / 2 + 4} textAnchor="end" className="hbar-ylabel">
                {truncateLabel(row.name, 25)}
              </text>
              {barW > 0 && <rect x={labelW} y={barY} width={barW} height={barH} rx="4" className={`hbar-fill ${toneClass}`} />}
              <text
                x={val === 0 ? labelW + 8 : labelInside ? labelW + barW - 7 : labelW + barW + 7}
                y={y + rowH / 2 + 4}
                textAnchor={labelInside ? "end" : "start"}
                className={"hbar-val" + (labelInside ? " is-inside" : val === 0 ? " is-zero" : "")}
              >
                {formattedVal}
              </text>
            </g>;
          })}
        </svg>
      </div>
    )}
  </section>;
}

function RealizationComparisonSection({ departments, departmentsYtd, month, onDrillDept }) {
  const [metric, setMetric] = useState("liters");
  const [hoveredDept, setHoveredDept] = useState(null);

  const { monthRows, ytdRows, monthTotal, ytdTotal } = useMemo(() => {
    const monthMap = new Map(departments.map((d) => [d.name, d]));
    const ytdSource = Array.isArray(departmentsYtd) && departmentsYtd.length ? departmentsYtd : departments;
    const ytdMap = new Map(ytdSource.map((d) => [d.name, d]));
    const names = [...new Set([...monthMap.keys(), ...ytdMap.keys()])];

    const combined = names.map((name) => {
      const m = monthMap.get(name) ?? { name, count: 0, liters: 0, cost: 0 };
      const y = ytdMap.get(name) ?? { name, count: m.count, liters: m.liters, cost: m.cost };
      return { name, month: m, ytd: y };
    });

    combined.sort((a, b) =>
      (Number(b.ytd[metric]) - Number(a.ytd[metric]))
      || (Number(b.month[metric]) - Number(a.month[metric]))
      || a.name.localeCompare(b.name)
    );

    const mRows = combined.map((c) => c.month);
    const yRows = combined.map((c) => c.ytd);
    const sumOf = (arr) => ({
      liters: arr.reduce((s, r) => s + (Number(r.liters) || 0), 0),
      cost: arr.reduce((s, r) => s + (Number(r.cost) || 0), 0)
    });
    return { monthRows: mRows, ytdRows: yRows, monthTotal: sumOf(mRows), ytdTotal: sumOf(yRows) };
  }, [departments, departmentsYtd, metric]);

  const periodLabel = monthName(month);
  const metricSwitch = <div className="segmented-control" role="group" aria-label="Metrik grafik realisasi">
    <button type="button" aria-pressed={metric === "liters"} onClick={() => setMetric("liters")}>Volume (L)</button>
    <button type="button" aria-pressed={metric === "cost"} onClick={() => setMetric("cost")}>Biaya (Rp)</button>
  </div>;

  return <div className="dash-realization-row" aria-label="Perbandingan realisasi BBM bulanan dan akumulasi">
    <HorizontalRealizationChart
      title={`Realisasi BBM ${periodLabel}`}
      subtitle={`Bulan ${periodLabel} · Total: ${metric === "liters" ? litersFmt.format(monthTotal.liters) + " L" : "Rp " + idr.format(monthTotal.cost)}`}
      rows={monthRows}
      metric={metric}
      toneClass="is-month"
      hoveredDept={hoveredDept}
      onHoverDept={setHoveredDept}
      onDrillDept={onDrillDept}
      headerAction={metricSwitch}
    />
    <HorizontalRealizationChart
      title={`Realisasi BBM s.d. ${periodLabel}`}
      subtitle={`Januari s.d. ${periodLabel} · Total: ${metric === "liters" ? litersFmt.format(ytdTotal.liters) + " L" : "Rp " + idr.format(ytdTotal.cost)}`}
      rows={ytdRows}
      metric={metric}
      toneClass="is-ytd"
      hoveredDept={hoveredDept}
      onHoverDept={setHoveredDept}
      onDrillDept={onDrillDept}
    />
  </div>;
}

function TopDepartmentsCard({ departments, summary, month, onDrillDept, onOpenTable }) {
  const [sortBy, setSortBy] = useState("cost");
  const [expanded, setExpanded] = useState(false);

  const sorted = useMemo(() => [...departments].sort((a, b) =>
    sortBy === "cost"
      ? (Number(b.cost) - Number(a.cost)) || (Number(b.liters) - Number(a.liters))
      : (Number(b.liters) - Number(a.liters)) || (Number(b.cost) - Number(a.cost))
  ), [departments, sortBy]);

  const visible = expanded ? sorted : sorted.slice(0, 5);
  const maxVal = Math.max(...sorted.map((d) => Number(d[sortBy]) || 0), 1);
  const totalBase = sortBy === "cost" ? (Number(summary.cost) || 1) : (Number(summary.liters) || 1);

  return <section className="panel dash-card" aria-labelledby="dash-top-dept-title">
    <div className="dash-card-head">
      <div>
        <h2 id="dash-top-dept-title">Top-Spending Departemen</h2>
        <p className="dash-card-sub">{expanded ? `Semua ${sorted.length} departemen` : `Top ${Math.min(5, sorted.length)} departemen`} · {monthName(month)}</p>
      </div>
      <div className="segmented-control" role="group" aria-label="Urutkan departemen">
        <button type="button" aria-pressed={sortBy === "cost"} onClick={() => setSortBy("cost")}>Biaya</button>
        <button type="button" aria-pressed={sortBy === "liters"} onClick={() => setSortBy("liters")}>Volume</button>
      </div>
    </div>

    {!visible.length ? <p className="empty">Belum ada data departemen pada periode ini.</p> : <ol className="dash-rank-list">
      {visible.map((dept, index) => {
        const val = Number(dept[sortBy]) || 0;
        const share = val / totalBase;
        const barPct = (val / maxVal) * 100;
        return <li key={dept.name}>
          <button type="button" className="dash-rank-row is-clickable" onClick={() => onDrillDept(dept.name)}
            title={"Buka Laporan BBM untuk " + dept.name}>
            <span className={"dash-rank-num" + (index === 0 ? " is-top" : "")}>{index + 1}</span>
            <div className="dash-rank-main">
              <div className="dash-rank-top">
                <strong className="dash-rank-name">{dept.name}</strong>
                <strong className="dash-rank-val mono-inline">
                  {sortBy === "cost" ? "Rp " + idr.format(dept.cost) : litersFmt.format(dept.liters) + " L"}
                </strong>
              </div>
              <div className="dash-bar-track" aria-hidden="true">
                <div className="dash-bar-fill" style={{ width: `${barPct}%` }} />
              </div>
              <div className="dash-rank-meta">
                <span>{pctFmt.format(share)} dari total</span>
                <span className="mono-inline">
                  {sortBy === "cost" ? litersFmt.format(dept.liters) + " L" : "Rp " + idr.format(dept.cost)} · {idr.format(dept.count)} trans.
                </span>
              </div>
            </div>
          </button>
        </li>;
      })}
    </ol>}

    <div className="dash-card-footer">
      {sorted.length > 5 && <button type="button" className="ghost-btn" onClick={() => setExpanded((v) => !v)}>
        {expanded ? "Ringkas Top 5" : `Tampilkan semua (${sorted.length})`}
      </button>}
      <button type="button" className="ghost-btn dash-drill-link" onClick={onOpenTable}>
        <span>Lihat tabel departemen</span>
        <FioriIcon name="arrowRight" size={14} />
      </button>
    </div>
  </section>;
}

function TopUnitsCard({ units, month, onOpenTable }) {
  const [sortBy, setSortBy] = useState("cost");
  const [expanded, setExpanded] = useState(false);

  const items = useMemo(() => units.filter((u) => u.name !== "TOTAL PERIODE" && (Number(u.cost) > 0 || Number(u.liters) > 0)), [units]);
  const sorted = useMemo(() => [...items].sort((a, b) =>
    sortBy === "cost"
      ? (Number(b.cost) - Number(a.cost)) || (Number(b.liters) - Number(a.liters))
      : ((b.mom ?? -999) - (a.mom ?? -999)) || (Number(b.cost) - Number(a.cost))
  ), [items, sortBy]);

  const visible = expanded ? sorted : sorted.slice(0, 5);
  const maxCost = Math.max(...sorted.map((u) => Number(u.cost) || 0), 1);

  return <section className="panel dash-card" aria-labelledby="dash-top-unit-title">
    <div className="dash-card-head">
      <div>
        <h2 id="dash-top-unit-title">Top-Spending Unit Kerja</h2>
        <p className="dash-card-sub">{expanded ? `Semua ${sorted.length} unit kerja` : `Top ${Math.min(5, sorted.length)} unit kerja`} · {monthName(month)}</p>
      </div>
      <div className="segmented-control" role="group" aria-label="Urutkan unit kerja">
        <button type="button" aria-pressed={sortBy === "cost"} onClick={() => setSortBy("cost")}>Biaya</button>
        <button type="button" aria-pressed={sortBy === "mom"} onClick={() => setSortBy("mom")}>Δ MoM</button>
      </div>
    </div>

    {!visible.length ? <p className="empty">Belum ada data unit kerja pada periode ini.</p> : <ol className="dash-rank-list">
      {visible.map((unit, index) => {
        const barPct = ((Number(unit.cost) || 0) / maxCost) * 100;
        return <li key={unit.name} className="dash-rank-row">
          <span className={"dash-rank-num" + (index === 0 ? " is-top" : "")}>{index + 1}</span>
          <div className="dash-rank-main">
            <div className="dash-rank-top">
              <strong className="dash-rank-name">{unit.name}</strong>
              <strong className="dash-rank-val mono-inline">Rp {idr.format(unit.cost)}</strong>
            </div>
            <div className="dash-bar-track" aria-hidden="true">
              <div className="dash-bar-fill is-teal" style={{ width: `${barPct}%` }} />
            </div>
            <div className="dash-rank-meta">
              <span className="mono-inline">{litersFmt.format(unit.liters)} L</span>
              <span className="dash-rank-deltas">
                <DeltaPill ratio={unit.mom} suffix="MoM" />
                {unit.yoy != null && <DeltaPill ratio={unit.yoy} suffix="YoY" />}
              </span>
            </div>
          </div>
        </li>;
      })}
    </ol>}

    <div className="dash-card-footer">
      {sorted.length > 5 && <button type="button" className="ghost-btn" onClick={() => setExpanded((v) => !v)}>
        {expanded ? "Ringkas Top 5" : `Tampilkan semua (${sorted.length})`}
      </button>}
      <button type="button" className="ghost-btn dash-drill-link" onClick={onOpenTable}>
        <span>Lihat rekap unit kerja</span>
        <FioriIcon name="arrowRight" size={14} />
      </button>
    </div>
  </section>;
}

function deriveVehiclesFallback(rows = []) {
  const map = new Map();
  for (const row of rows) {
    const plate = (row.plate ?? "").trim() || "Tanpa kendaraan";
    const entry = map.get(plate) ?? { plate, count: 0, liters: 0, cost: 0, primaryFuel: row.fuel || "", dept: row.dept || "", unit: row.unit || "" };
    entry.count += 1;
    entry.liters += Number(row.liters) || 0;
    entry.cost += Number(row.cost) || 0;
    map.set(plate, entry);
  }
  return Array.from(map.values()).sort((a, b) => b.cost - a.cost || b.liters - a.liters);
}

function TopVehiclesCard({ vehicles, rows, summary, month, onOpenRows }) {
  const [sortBy, setSortBy] = useState("cost");
  const [expanded, setExpanded] = useState(false);

  const items = useMemo(() => (Array.isArray(vehicles) ? vehicles : deriveVehiclesFallback(rows)), [vehicles, rows]);
  const sorted = useMemo(() => [...items].sort((a, b) =>
    sortBy === "cost"
      ? (Number(b.cost) - Number(a.cost)) || (Number(b.liters) - Number(a.liters))
      : (Number(b.liters) - Number(a.liters)) || (Number(b.cost) - Number(a.cost))
  ), [items, sortBy]);

  const visible = expanded ? sorted : sorted.slice(0, 6);
  const maxVal = Math.max(...sorted.map((v) => Number(v[sortBy]) || 0), 1);
  const totalBase = sortBy === "cost" ? (Number(summary.cost) || 1) : (Number(summary.liters) || 1);

  return <section className="panel dash-card dash-vehicles-card" aria-labelledby="dash-top-veh-title">
    <div className="dash-card-head">
      <div>
        <h2 id="dash-top-veh-title">Top-Spending Kendaraan (No. Pol)</h2>
        <p className="dash-card-sub">
          {expanded ? `Semua ${sorted.length} kendaraan` : `Top ${Math.min(6, sorted.length)} kendaraan`} · {monthName(month)}
        </p>
      </div>
      <div className="segmented-control" role="group" aria-label="Urutkan kendaraan">
        <button type="button" aria-pressed={sortBy === "cost"} onClick={() => setSortBy("cost")}>Biaya</button>
        <button type="button" aria-pressed={sortBy === "liters"} onClick={() => setSortBy("liters")}>Volume</button>
      </div>
    </div>

    {!visible.length ? <p className="empty">Belum ada data kendaraan pada periode ini.</p> : <ol className="dash-rank-list dash-vehicle-grid">
      {visible.map((vehicle, index) => {
        const val = Number(vehicle[sortBy]) || 0;
        const share = val / totalBase;
        const barPct = (val / maxVal) * 100;
        return <li key={vehicle.plate} className="dash-rank-row dash-vehicle-item">
          <span className={"dash-rank-num" + (index === 0 ? " is-top" : "")}>{index + 1}</span>
          <div className="dash-rank-main">
            <div className="dash-rank-top">
              <div className="dash-vehicle-id">
                <span className="plate-inline">{vehicle.plate}</span>
                {vehicle.primaryFuel && <span className="sap-code-tag">{vehicle.primaryFuel}</span>}
              </div>
              <strong className="dash-rank-val mono-inline">
                {sortBy === "cost" ? "Rp " + idr.format(vehicle.cost) : litersFmt.format(vehicle.liters) + " L"}
              </strong>
            </div>
            <div className="dash-bar-track" aria-hidden="true">
              <div className="dash-bar-fill is-amber" style={{ width: `${barPct}%` }} />
            </div>
            <div className="dash-rank-meta">
              <span className="dash-vehicle-org">{vehicle.unit || vehicle.dept || "—"}</span>
              <span className="mono-inline">
                {pctFmt.format(share)} · {sortBy === "cost" ? litersFmt.format(vehicle.liters) + " L" : "Rp " + idr.format(vehicle.cost)} · {idr.format(vehicle.count)}×
              </span>
            </div>
          </div>
        </li>;
      })}
    </ol>}

    <div className="dash-card-footer">
      {sorted.length > 6 && <button type="button" className="ghost-btn" onClick={() => setExpanded((v) => !v)}>
        {expanded ? "Ringkas Top 6" : `Tampilkan semua (${sorted.length})`}
      </button>}
      <button type="button" className="ghost-btn dash-drill-link" onClick={onOpenRows}>
        <span>Lihat rincian transaksi</span>
        <FioriIcon name="arrowRight" size={14} />
      </button>
    </div>
  </section>;
}

export default function DashboardPage({ session, ready, revision, onOpenBbm }) {
  const [master, setMaster] = useState(null);
  const [masterAttempt, setMasterAttempt] = useState(0);
  const [lane, setLane] = useState("pilot");
  const [applied, setApplied] = useState({});
  const [current, setCurrent] = useState(null);
  const [nonce, setNonce] = useState(0);

  const defaultMonth = master?.today ? monthFor(lane, master) : "";
  const filters = applied[lane] ?? emptyFilters(defaultMonth);
  const reportQuery = new URLSearchParams({ lane, ...filters, include: "vehicles" }).toString();
  const key = revision + ":" + nonce + ":" + reportQuery;
  const report = current?.key === key ? current.data : null;
  const error = current?.key === key ? current.error : "";
  const options = current?.lane === lane ? current.data ?? current.options : null;
  const capturedAt = lane === "sheets" ? (report?.capturedAt ?? master?.captured_at) : null;

  useEffect(() => {
    if (!ready) return;
    let active = true;
    send(session, "view=master").then((response) => response.json()).then((values) => {
      if (active) setMaster(values);
    }).catch((cause) => { if (active) setMaster({ error: cause.message }); });
    return () => { active = false; };
  }, [ready, session, masterAttempt]);

  useEffect(() => {
    if (!ready || !filters.month) return;
    let active = true;
    send(session, reportQuery).then((response) => response.json()).then((values) => {
      if (active) setCurrent({ key, lane, data: values });
    }).catch((cause) => {
      if (active) setCurrent((old) => ({ key, lane, error: cause.message, options: old?.data ?? old?.options }));
    });
    return () => { active = false; };
  }, [ready, session, filters.month, lane, reportQuery, key]);

  function applyFilters(values) {
    setApplied((old) => ({ ...old, [lane]: values }));
  }

  function switchLane(next) {
    if (next === lane) return;
    setLane(next);
    setCurrent(null);
  }

  function drillDown(view = "departments", overrideFilters = {}) {
    onOpenBbm?.({ lane, filters: { ...filters, ...overrideFilters }, view });
  }

  return <section className="dashboard-ovp" aria-labelledby="dashboard-title">
    <div className="fiori-page-header bbm-page-header">
      <div className="page-width">
        <div className="fiori-header-top">
          <div>
            <h1 id="dashboard-title">Dashboard</h1>
            <p className="page-subtitle">Ringkasan eksekutif pemakaian, tren bulanan, dan pengeluaran BBM terbesar.</p>
          </div>
          <div className="fiori-header-actions">
            <button type="button" className="secondary" disabled={!filters.month} onClick={() => drillDown("departments")}>
              <span>Buka Laporan BBM</span>
              <FioriIcon name="arrowRight" size={15} />
            </button>
          </div>
        </div>
        <div className="bbm-source-row">
          <span className="bbm-source-label">Sumber data</span>
          <nav className="segmented-control bbm-source-picker" aria-label="Sumber data Dashboard">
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
      {!ready && <div className="panel load-state">
        <p role="status">Memeriksa akses Dashboard…</p>
        <div className="loading-lines" aria-hidden="true"><span /><span /><span /></div>
      </div>}

      {ready && master?.error && <MessageStrip tone="negative" role="alert" actions={
        <button type="button" className="secondary" onClick={() => {
          setMaster(null); setMasterAttempt((old) => old + 1);
        }}>Muat ulang sumber</button>
      }>{master.error}</MessageStrip>}

      {ready && !master && <div className="panel load-state">
        <p role="status">Memuat sumber data Dashboard…</p>
        <div className="loading-lines" aria-hidden="true"><span /><span /><span /></div>
      </div>}

      {ready && master && !master.error && !master.catalog && <MessageStrip tone="info">
        Salinan master Google Sheets belum tersedia.
      </MessageStrip>}

      {report?.overlap > 0 && <MessageStrip tone="critical" role="alert" title="Potensi duplikasi data pilot">
        {report.overlap} transaksi pilot berbagi notifikasi atau order dengan salinan terbaru. Periksa sebelum rekonsiliasi.
      </MessageStrip>}

      {ready && filters.month && <DashboardFilters key={lane + ":" + defaultMonth} initial={filters}
        defaultMonth={defaultMonth || filters.month} options={options} onApply={applyFilters} />}

      {error && <MessageStrip tone="negative" role="alert" actions={
        <button type="button" className="secondary" onClick={() => setNonce((old) => old + 1)}>Coba lagi</button>
      }>{error}</MessageStrip>}

      {ready && filters.month && !report && !error && <div className="dash-skeleton-grid" aria-busy="true">
        <div className="dash-kpi-grid">
          {[1, 2, 3, 4].map((n) => <div className="panel dash-skeleton-card" key={n}>
            <div className="loading-lines" aria-hidden="true"><span /><span /></div>
          </div>)}
        </div>
        <div className="panel dash-skeleton-chart">
          <p role="status">Memuat infografis pemakaian BBM…</p>
          <div className="loading-lines" aria-hidden="true"><span /><span /><span /></div>
        </div>
      </div>}

      {report && <>
        <ExecutiveKpis report={report} month={filters.month} />

        {report.summary.count === 0 && !report.trend.some((t) => Number(t.liters) > 0) ? (
          <section className="panel dash-empty-card">
            <h2>Belum ada pemakaian BBM pada periode ini</h2>
            <p>Ubah bulan atau atur ulang filter untuk melihat infografis transaksi BBM.</p>
            <button type="button" className="secondary" onClick={() => applyFilters(emptyFilters(defaultMonth || filters.month))}>
              Atur ulang filter
            </button>
          </section>
        ) : <>
          <div className="dash-viz-row">
            <TrendChartCard trend={report.trend} selectedMonth={filters.month} />
            <CompositionCard departments={report.departments} totalLiters={report.summary.liters} month={filters.month} />
          </div>

          <RealizationComparisonSection
            departments={report.departments}
            departmentsYtd={report.departmentsYtd}
            month={filters.month}
            onDrillDept={(deptName) => drillDown("departments", { dept: deptName })}
          />

          <div className="dash-top-row">
            <TopDepartmentsCard
              departments={report.departments}
              summary={report.summary}
              month={filters.month}
              onDrillDept={(deptName) => drillDown("departments", { dept: deptName })}
              onOpenTable={() => drillDown("departments")}
            />
            <TopUnitsCard
              units={report.units}
              month={filters.month}
              onOpenTable={() => drillDown("units")}
            />
          </div>

          <TopVehiclesCard
            vehicles={report.vehicles}
            rows={report.rows}
            summary={report.summary}
            month={filters.month}
            onOpenRows={() => drillDown("rows")}
          />
        </>}
      </>}
    </div>
  </section>;
}
