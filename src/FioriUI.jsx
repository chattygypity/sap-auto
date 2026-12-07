import React, { useEffect, useLayoutEffect, useRef } from "react";

const iconPaths = {
  positive: "M10 18a8 8 0 1 0 0-16 8 8 0 0 0 0 16Zm-3-8 2 2 4-4",
  critical: "M10 3.2 2.4 16.5h15.2L10 3.2Zm0 5.3v3.5m0 2.4h.01",
  negative: "M10 18a8 8 0 1 0 0-16 8 8 0 0 0 0 16ZM7.5 7.5l5 5m0-5-5 5",
  info: "M10 18a8 8 0 1 0 0-16 8 8 0 0 0 0 16Zm0-9v4m0-6.2h.01",
  neutral: "M10 18a8 8 0 1 0 0-16 8 8 0 0 0 0 16ZM7 10h6",
  refresh: "M16.5 10a6.5 6.5 0 1 1-1.6-4.3M16.5 3.8v2.7h-2.7",
  search: "M9 15a6 6 0 1 0 0-12 6 6 0 0 0 0 12Zm4.5-1.5 3.5 3.5",
  plus: "M10 4v12M4 10h12",
  close: "M5 5l10 10M15 5 5 15",
  back: "M12.5 4.5 7 10l5.5 5.5",
  chevronDown: "M5.5 7.5 10 12l4.5-4.5",
  external: "M11.5 4.5H16v4.5M16 4.5l-6.5 6.5M14 11.5v4a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1h4",
  logout: "M12 4.5h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-3M8 13.5 4.5 10 8 6.5M4.5 10h8",
  upload: "M10 13V4m-3 3 3-3 3 3M4 13.5v2.5h12v-2.5",
  download: "M10 3.5v9m-3-3 3 3 3-3M4 13.5v2.5h12v-2.5",
  filter: "M3.5 4.5h13L11.5 10v5.5l-3 1V10L3.5 4.5Z",
  clock: "M10 6v4l2.5 1.5M17 10a7 7 0 1 0-14 0 7 7 0 0 0 14 0Z",
  sheet: "M4 4h12v12H4V4Zm0 4h12M8 8v8M4 12h12",
  database: "M16 6c0 1.65-2.7 3-6 3S4 7.65 4 6s2.7-3 6-3 6 1.35 6 3Zm0 0v8c0 1.65-2.7 3-6 3s-6-1.35-6-3V6m12 4c0 1.65-2.7 3-6 3s-6-1.35-6-3",
  receipt: "M5 3.5h10v13.5l-2.5-1.5L10 17l-2.5-1.5L5 17V3.5ZM8 7.5h4M8 10.5h4",
  volume: "M10 3.5c2.6 3.5 5 6 5 8.8a5 5 0 1 1-10 0c0-2.8 2.4-5.3 5-8.8Z",
  wallet: "M15 7V5L5 7a2 2 0 0 0-2 2v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2H6m11 3h-4a1.5 1.5 0 1 0 0 3h4",
  sparkle: "M10 3.5 11.6 8.4 16.5 10l-4.9 1.6L10 16.5l-1.6-4.9L3.5 10l4.9-1.6L10 3.5Z",
  eye: "M2.5 10s2.8-5 7.5-5 7.5 5 7.5 5-2.8 5-7.5 5-7.5-5-7.5-5Zm7.5 2a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z",
  truck: "M3 6h9v8H3V6Zm9 2h3.5l2 3v3H12V8Zm-6 7.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Zm8.5 0a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z",
  barChart: "M4 16.5h12M6 16.5v-5m4 5V5.5m4 11v-8",
  arrowRight: "M4.5 10h11m-4-4 4 4-4 4"
};

export function FioriIcon({ name, size = 16, className = "" }) {
  const path = iconPaths[name] ?? iconPaths.neutral;
  return <svg
    aria-hidden="true"
    viewBox="0 0 20 20"
    width={size}
    height={size}
    className={"fiori-icon" + (className ? " " + className : "")}
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d={path} />
  </svg>;
}

export function ObjectStatus({ tone = "neutral", children, subtle = false, className = "" }) {
  const iconName = ["positive", "critical", "negative", "info", "neutral"].includes(tone) ? tone : "neutral";
  return <span className={`fiori-status tone-${iconName}${subtle ? " is-subtle" : ""}${className ? " " + className : ""}`}>
    <FioriIcon name={iconName} size={14} />
    <span>{children}</span>
  </span>;
}

export function MessageStrip({ tone = "info", title, children, role, className = "", actions }) {
  const iconName = ["positive", "critical", "negative", "info"].includes(tone) ? tone : "info";
  return <div className={`fiori-message-strip tone-${iconName}${className ? " " + className : ""}`}
    role={role ?? (iconName === "negative" || iconName === "critical" ? "alert" : "status")}>
    <FioriIcon name={iconName} size={18} className="fiori-message-icon" />
    <div className="fiori-message-body">
      {title && <strong>{title}</strong>}
      {children}
      {actions && <div className="fiori-message-actions">{actions}</div>}
    </div>
  </div>;
}

export function MessageBox({
  open,
  tone = "critical",
  title,
  message,
  confirmLabel = "Lanjutkan",
  cancelLabel = "Batal",
  destructive = false,
  busy = false,
  confirmDisabled = false,
  children,
  onConfirm,
  onCancel
}) {
  const dialogRef = useRef(null);
  const cancelRef = useRef(null);

  useLayoutEffect(() => {
    const node = dialogRef.current;
    if (!node) return;
    if (open && !node.open) {
      node.showModal();
      cancelRef.current?.focus();
    } else if (!open && node.open) {
      node.close();
    }
  }, [open]);

  useEffect(() => {
    const node = dialogRef.current;
    return () => { if (node?.open) node.close(); };
  }, []);

  if (!open) return null;
  return <dialog
    ref={dialogRef}
    className={`fiori-messagebox tone-${tone}`}
    aria-labelledby="fiori-msgbox-title"
    aria-describedby="fiori-msgbox-desc"
    onCancel={(event) => { event.preventDefault(); if (!busy) onCancel?.(); }}
  >
    <div className="fiori-msgbox-layout">
      <header className="fiori-msgbox-header">
        <FioriIcon name={tone === "negative" ? "negative" : "critical"} size={20} className="fiori-msgbox-icon" />
        <h2 id="fiori-msgbox-title">{title}</h2>
      </header>
      <div className="fiori-msgbox-body">
        <p id="fiori-msgbox-desc">{message}</p>
        {children}
      </div>
      <footer className="fiori-msgbox-footer">
        <button ref={cancelRef} type="button" className="secondary" disabled={busy} onClick={onCancel}>
          {cancelLabel}
        </button>
        <button type="button" className={destructive ? "negative-btn" : "primary"}
          disabled={busy || confirmDisabled} onClick={onConfirm}>
          {confirmLabel}
        </button>
      </footer>
    </div>
  </dialog>;
}
