import React from "react";
import { FioriIcon } from "./FioriUI.jsx";

export default function AdminReimport({ onOpenExport }) {
  return (
    <section className="panel admin-data-panel" aria-labelledby="reimport-sap">
      <h2 id="reimport-sap">Impor ulang dari SAP</h2>
      <p>Ekspor IW29 lewat Pendamping Windows atau unggah XLSX asli. Periksa jumlah kandidat,
        revisi, dan baris identik pada tanda terima.</p>
      {onOpenExport ? <div className="fiori-header-actions"><button className="secondary" type="button" onClick={onOpenExport}>
        <FioriIcon name="external" /> Buka Ekspor SAP
      </button></div> : <p>Akses Reviewer diperlukan untuk menjalankan ekspor atau mengunggah IW29.</p>}
    </section>
  );
}
