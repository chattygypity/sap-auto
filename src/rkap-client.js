export async function requestRkap(token, query, body, signal) {
  const response = await fetch("/api/rkap?" + new URLSearchParams(query ?? {}), {
    method: body ? "POST" : "GET", signal,
    headers: { Authorization: "Bearer " + token, ...(body && { "Content-Type": "application/json" }) },
    ...(body && { body: JSON.stringify(body) })
  });
  if ((query?.view === "template" || query?.format) && response.ok) return response.blob();
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error ?? "Data RKAP belum dapat dimuat.");
  return result;
}

export function downloadRkap(blob, fileName) {
  const href = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = fileName;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}
