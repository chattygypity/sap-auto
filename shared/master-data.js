export const masterKinds = {
  vehicles: "Kendaraan",
  drivers: "Driver",
  departments: "Departemen",
  units: "Unit Kerja",
  costCenters: "Cost Center"
};

export const masterActions = {
  add: "Tambah", edit: "Ubah", archive: "Arsipkan", restore: "Pulihkan",
  delete: "Hapus permanen", same: "Tanpa perubahan", error: "Perlu perbaikan"
};

export function masterDomains(kind) {
  if (kind === "vehicles" || kind === "drivers") return ["BBM"];
  if (kind === "costCenters") return ["IW29"];
  return ["BBM", "IW29"];
}

export function filterMasterRows(rows, { kind, domain, state, search = "" }) {
  const query = search.trim().toLowerCase();
  return rows.filter(row => (!kind || row.kind === kind)
    && (!domain || row.domain === domain)
    && (!state || row.active === (state === "active"))
    && [row.code, row.name, row.detail, row.parent_name].some(value => value?.toLowerCase().includes(query)));
}
