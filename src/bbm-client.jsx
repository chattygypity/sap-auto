import React from "react";

export const format = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 6 });
const percent = new Intl.NumberFormat("id-ID", { style: "percent", maximumFractionDigits: 1 });
export const stamp = new Intl.DateTimeFormat("id-ID", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Makassar" });
export const formatValue = (value) => value == null || value === "" ? "—" : typeof value === "number" ? format.format(value) : value;
export const cellValue = (value, style) => style === "pct" && value != null ? percent.format(value) : formatValue(value);
export const summaryFormat = (value) => format.format(value ?? 0);

export async function send(session, query, body) {
  const headers = { Authorization: "Bearer " + session.access_token };
  if (body) headers["Content-Type"] = "application/json";
  const response = await fetch("/api/bbm?" + (query ?? ""), { headers, method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw Object.assign(new Error(data.error ?? "Layanan BBM belum tersedia."), { status: response.status });
  }
  return response;
}

export function Pick({ title, name, values, required, initial, placeholder, onChange }) {
  return <label>{title}<select name={name} defaultValue={initial ?? ""} required={required} onChange={onChange}>
    <option value="">{placeholder ?? (required ? "Pilih" : "Semua")}</option>
    {values.map((value) => <option key={value.key} value={value.key}>{value.label}</option>)}
  </select></label>;
}
