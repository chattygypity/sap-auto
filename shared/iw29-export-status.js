export const CLAIMED_EXPORT_STATUSES = ["RUNNING", "AWAITING_SAP_DECISION", "XLSX_READY"];
export const ACTIVE_EXPORT_STATUSES = ["WAITING", "CHECK_REQUIRED", ...CLAIMED_EXPORT_STATUSES];

// Ambang yang sama digunakan oleh iw29_cancel_export saat memeriksa ulang status.
export const EXPORT_STALL_MS = 120_000;
