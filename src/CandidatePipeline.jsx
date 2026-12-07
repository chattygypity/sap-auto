import React from "react";

const stages = {
  ALL: "Semua",
  NEW: "Belum diproses",
  WAITING: "Menunggu berangkat",
  ACTIVE: "Dalam perjalanan",
  ACTION: "Perlu tindakan",
  DONE: "Selesai"
};
const types = { POOL: "Kendaraan pool", BBM_ONLY: "BBM saja" };
const trips = {
  WAITING: "Menunggu berangkat", ACTIVE: "Dalam perjalanan",
  REVIEW: "Selesai · Perlu ditinjau", VERIFIED: "Selesai · Tervalidasi"
};
const fuel = {
  NOT_RECORDED: "Belum tercatat", TERCATAT: "Tercatat", SAP_MENYUSUL: "SAP menyusul",
  DISETUJUI: "Disetujui", SHEETS: "Tercatat di Sheets"
};
const actions = {
  CLASSIFY: "Pilih jenis permintaan", ASSIGN: "Tugaskan driver dan kendaraan",
  REVIEW: "Tinjau bacaan odometer", COMPLETE_SAP: "Lengkapi SAP", RECORD_FUEL: "Catat penyaluran BBM"
};
const countsFormat = new Intl.NumberFormat("id-ID");

export function PipelineStages({ stage, counts, onChange, onRefresh, loading }) {
  return <div className="pipeline-stages">
    <div className="pipeline-stage-controls" role="group" aria-label="Tahap pipeline">
      {Object.entries(stages).map(([value, label]) =>
        <button type="button" key={value} className="secondary" aria-pressed={stage === value} onClick={() => onChange(value)}>
          {label}<span className="pipeline-count">{counts ? countsFormat.format(counts[value]) : "—"}</span>
        </button>)}
    </div>
    <button type="button" className="secondary pipeline-refresh" onClick={onRefresh} disabled={loading}>Segarkan pipeline</button>
    {stage === "ACTION" && <p className="pipeline-stage-note">Notifikasi pada tahap trip lain juga dapat memerlukan tindakan.</p>}
  </div>;
}

export default function CandidatePipeline({ rows, selected, openDetail, onRealize }) {
  return <div className="scroll table-scroll pipeline-scroll" role="region" aria-label="Tabel pipeline notifikasi" tabIndex={0}>
    <table className="pipeline-table">
      <caption className="sr-only">Pipeline Kandidat SAP</caption>
      <thead><tr>
        <th scope="col">Notifikasi / order</th><th scope="col">Aksi</th>
        <th scope="col">Jenis permintaan</th><th scope="col">Status SAP</th>
        <th scope="col">Status trip</th><th scope="col">Penyaluran BBM</th>
        <th scope="col">Driver / plat</th>
      </tr></thead>
      <tbody>{rows.map(row => {
        const active = row.snapshot_key === selected?.snapshot_key;
        return <tr key={row.snapshot_key} className={active ? "selected-row" : undefined}>
          <td><button type="button" className="text-button notification-link" aria-expanded={active}
            aria-controls={active ? "notification-detail" : undefined}
            onClick={event => openDetail(row, event.currentTarget)}>{row.notif}</button>
            <small>{row.data.order || "—"}</small>
          </td>
          <td>{onRealize && row.fuel_status !== "SHEETS" ?
            <button type="button" className="text-button realize-action" aria-label={"Proses notifikasi " + row.notif}
              onClick={event => onRealize(row, event.currentTarget)}>Proses notifikasi</button> : "—"}
            {actions[row.next_action] && <small>{actions[row.next_action]}</small>}
          </td>
          <td>{types[row.request_type] ?? "—"}</td>
          <td>{row.data.userStatus || "—"}</td>
          <td>{trips[row.trip_status] ?? "—"}</td>
          <td>{fuel[row.fuel_status] ?? "—"}</td>
          <td>{row.driver || "—"}{row.plate && <small>{row.plate}</small>}</td>
        </tr>;
      })}</tbody>
    </table>
  </div>;
}
