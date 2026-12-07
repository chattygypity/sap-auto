import React from "react";
import { FioriIcon, MessageStrip, ObjectStatus } from "./FioriUI.jsx";

const stages = [
  { value: "ALL", label: "Semua", tone: "neutral" },
  { value: "NEW", label: "Belum diproses", tone: "neutral" },
  { value: "WAITING", label: "Menunggu berangkat", tone: "critical" },
  { value: "ACTIVE", label: "Dalam perjalanan", tone: "info" },
  { value: "ACTION", label: "Perlu tindakan", tone: "critical" },
  { value: "DONE", label: "Selesai", tone: "positive" }
];

const types = { POOL: "Kendaraan pool", BBM_ONLY: "BBM saja" };

const trips = {
  WAITING: { label: "Menunggu berangkat", tone: "critical" },
  ACTIVE: { label: "Dalam perjalanan", tone: "info" },
  REVIEW: { label: "Selesai · Perlu ditinjau", tone: "critical" },
  VERIFIED: { label: "Selesai · Tervalidasi", tone: "positive" }
};

const fuel = {
  NOT_RECORDED: { label: "Belum tercatat", tone: "neutral" },
  TERCATAT: { label: "Tercatat", tone: "info" },
  SAP_MENYUSUL: { label: "SAP menyusul", tone: "critical" },
  DISETUJUI: { label: "Disetujui", tone: "positive" },
  SHEETS: { label: "Tercatat di Sheets", tone: "positive" }
};

const actions = {
  CLASSIFY: "Pilih jenis permintaan",
  ASSIGN: "Tugaskan driver & kendaraan",
  REVIEW: "Tinjau bacaan odometer",
  COMPLETE_SAP: "Lengkapi SAP",
  RECORD_FUEL: "Catat penyaluran BBM"
};

const countsFormat = new Intl.NumberFormat("id-ID");

export function PipelineStages({ stage, counts, onChange, onRefresh, loading, compact = false }) {
  return <section className={"pipeline-stages" + (compact ? " is-compact" : "")} aria-label="Ringkasan tahap pipeline">
    <div className="pipeline-stage-row">
      <div className="pipeline-stage-controls" role="group" aria-label="Tahap pipeline">
        {stages.map(({ value, label, tone }) => {
          const active = stage === value;
          const count = counts ? countsFormat.format(counts[value]) : "—";
          return <button
            type="button"
            key={value}
            className={`pipeline-tile tone-${tone}`}
            aria-pressed={active}
            onClick={() => onChange(value)}
          >
            <span className="pipeline-tile-label">{label}</span>
            <span className="pipeline-count">{count}</span>
          </button>;
        })}
      </div>
      <button type="button" className="secondary pipeline-refresh" onClick={onRefresh} disabled={loading}>
        <FioriIcon name="refresh" size={15} />
        <span>Segarkan</span>
      </button>
    </div>
    {stage === "ACTION" && <MessageStrip tone="info" className="pipeline-stage-note">
      Notifikasi pada tahap trip lain juga dapat memerlukan tindakan.
    </MessageStrip>}
  </section>;
}

export default function CandidatePipeline({ rows, selected, openDetail, onRealize }) {
  return <div className="scroll table-scroll pipeline-scroll" role="region" aria-label="Tabel pipeline notifikasi" tabIndex={0}>
    <table className="pipeline-table">
      <caption className="sr-only">Pipeline Kandidat SAP</caption>
      <thead><tr>
        <th scope="col">Notifikasi / order</th>
        <th scope="col">Aksi</th>
        <th scope="col" className="detail-column">Jenis permintaan</th>
        <th scope="col" className="detail-column">Status SAP</th>
        <th scope="col">Status trip</th>
        <th scope="col" className="detail-column">Penyaluran BBM</th>
        <th scope="col" className="detail-column">Driver / plat</th>
      </tr></thead>
      <tbody>{rows.map(row => {
        const active = row.snapshot_key === selected?.snapshot_key;
        const tripMeta = trips[row.trip_status];
        const fuelMeta = fuel[row.fuel_status];
        const sapStatus = row.data.userStatus || "";
        return <tr key={row.snapshot_key} className={active ? "selected-row" : undefined}>
          <td className="mono-cell">
            <button type="button" className="text-button notification-link" aria-expanded={active}
              aria-controls={active ? "notification-detail" : undefined}
              onClick={event => openDetail(row, event.currentTarget)}>{row.notif}</button>
            <small className="mono-sub">{row.data.order || "—"}</small>
          </td>
          <td className="action-cell">
            {onRealize && row.fuel_status !== "SHEETS" ?
              <button type="button" className="secondary compact-action realize-action" aria-label={"Proses notifikasi " + row.notif}
                onClick={event => onRealize(row, event.currentTarget)}>Proses notifikasi</button> : "—"}
            {actions[row.next_action] && <small className="next-action-hint">{actions[row.next_action]}</small>}
          </td>
          <td className="detail-column">{types[row.request_type] ?? "—"}</td>
          <td className="detail-column">
            {sapStatus ? <span className={"sap-code-tag" + (sapStatus.includes("APPR") && !sapStatus.includes("NOAP") ? " is-appr" : "")}>{sapStatus}</span> : "—"}
          </td>
          <td>
            {tripMeta ? <ObjectStatus tone={tripMeta.tone}>{tripMeta.label}</ObjectStatus> : <span className="muted-dash">—</span>}
          </td>
          <td className="detail-column">
            {fuelMeta ? <ObjectStatus tone={fuelMeta.tone} subtle>{fuelMeta.label}</ObjectStatus> : <span className="muted-dash">—</span>}
          </td>
          <td className="detail-column">
            {row.driver || "—"}
            {row.plate && <small className="plate-inline">{row.plate}</small>}
          </td>
        </tr>;
      })}</tbody>
    </table>
  </div>;
}
