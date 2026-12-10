export const counts = {
  read: "Dibaca", eligible: "Lolos status SAP", skipped: "Dilewati",
  autoRecorded: "Masuk laporan", autoReview: "Tinjau realisasi",
  ready: "Siap", review: "Tinjau", other: "Tanpa indikasi", revisions: "Revisi", duplicates: "Identik"
};

export async function requestIw29(session, path = "", body) {
  const headers = { Authorization: "Bearer " + session.access_token };
  if (body) headers["Content-Type"] = "application/json";
  const response = await fetch("/api/iw29" + path, {
    headers,
    method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(payload.error ?? "Server IW29 belum bisa dihubungi."), { status: response.status });
  return payload;
}
