import { Readable } from "node:stream";
import readExcelFile from "read-excel-file/node";
import writeExcelFile from "write-excel-file/node";
import { checkArchive } from "./iw29.js";
import { checked, HttpError, UUID } from "./iw29-http.js";
import { filterMasterRows, masterKinds } from "../shared/master-data.js";

const format = "SAP Auto Master Data v1";
const headers = ["ID", "Versi", "Cakupan", "Kode", "Nama / Pelat", "Jenis Kendaraan", "Kode Induk", "Status", "Aksi"];
const kindBySheet = new Map(Object.entries(masterKinds).map(([key, name]) => [name, key]));
const actionByCell = new Map([["TAMBAH", "add"], ["UBAH", "edit"], ["ARSIPKAN", "archive"], ["PULIHKAN", "restore"]]);
const maxBytes = 2 * 1024 * 1024;
const maxRows = 1500;
const actions = new Set(["add", "edit", "archive", "restore", "delete"]);

export async function masterWorkbook(rows, kinds) {
  const guide = [
    [format],
    ["TAMBAH: kosongkan ID dan Versi. UBAH, ARSIPKAN, PULIHKAN: pertahankan ID, Versi dan Kode."],
    ["Kode dan Kode Induk berupa teks. Cakupan BBM digunakan kendaraan dan driver. Cost Center memakai IW29."],
    ["Kode Induk untuk Unit Kerja adalah kode Departemen. Cost Center memakai kode Unit Kerja IW29."],
    ["Kendaraan dan driver dapat memakai kode Unit Kerja BBM. Kolom Status menampilkan status pada saat ekspor."],
    ["Hapus baris dari Excel jika data itu tidak perlu diproses. Arsipkan lewat kolom Aksi."]
  ];
  const sheetRows = rows.length ? rows : [{ id: "", code: "", revision: null }];
  const sheets = kinds.map(kind => ({
    sheet: masterKinds[kind], stickyRowsCount: 1,
    columns: [40, 9, 13, 23, 45, 28, 22, 14, 16].map(width => ({ width })),
    data: [
      headers.map(value => ({ value, fontWeight: "bold", textColor: "#FFFFFF", backgroundColor: "#235477" })),
      ...sheetRows.filter(item => !item.kind || item.kind === kind).map(row =>
        [row.id, row.revision, row.domain, row.code, row.name, row.detail, row.parent_code,
          row.active === undefined ? "" : row.active ? "Aktif" : "Diarsipkan", row.id ? "UBAH" : ""]
          .map((value, column) => column === 3 || column === 6 ? { value: value ?? "", type: String, format: "@" } : value ?? null))
    ]
  }));
  return writeExcelFile([{ sheet: "Petunjuk", data: guide, columns: [{ width: 105 }] }, ...sheets]).toBuffer();
}

async function inspectExcelEntry(zip, entry) {
  if (!/^xl\/worksheets\/[^/]+\.xml$/i.test(entry.fileName)) return;
  const stream = await new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, opened) => error ? reject(error) : resolve(opened));
  });
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  if (/<(?:[\w.-]+:)?f(?=[\s/>])/.test(Buffer.concat(chunks).toString("utf8"))) {
    throw new HttpError(400, "Workbook memuat rumus. Tempel sebagai nilai sebelum mengimpor.");
  }
}

export async function readMasterWorkbook(encoded, mode) {
  if (typeof encoded !== "string" || encoded.length > Math.ceil(maxBytes / 3) * 4
      || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || !["add", "upsert"].includes(mode)) {
    throw new HttpError(400, "Pilih XLSX maksimal 2 MiB dan mode impor yang tersedia.");
  }
  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length || bytes.length > maxBytes) throw new HttpError(400, "Ukuran Excel maksimal 2 MiB.");
  let sheets;
  try {
    await checkArchive(bytes, inspectExcelEntry);
    sheets = await readExcelFile(Readable.from([bytes]));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "Isi XLSX tidak dapat dibaca atau melebihi batas pemrosesan.");
  }
  if (sheets.find(sheet => sheet.sheet === "Petunjuk")?.data[0]?.[0] !== format
      || sheets.some(sheet => sheet.sheet !== "Petunjuk" && !kindBySheet.has(sheet.sheet))) {
    throw new HttpError(400, "Gunakan templat atau hasil ekspor Master Data SAP Auto versi 1.");
  }

  const changes = [];
  const errors = [];
  for (const { sheet, data } of sheets.filter(item => kindBySheet.has(item.sheet))) {
    const kind = kindBySheet.get(sheet);
    if (data.length > maxRows + 1 || data.some(row => row.length > headers.length)
        || headers.some((title, index) => data[0]?.[index] !== title)) {
      throw new HttpError(400, "Header, jumlah kolom, atau ukuran sheet " + sheet + " tidak sesuai.");
    }
    data.slice(1).forEach((row, index) => {
      const rowNumber = index + 2;
      const values = headers.map((_, column) => row[column] ?? null);
      if (values.every(value => value === null || value === "")) return;
      const [id, revision, domain, code, name, detail, parentCode, , rawAction] = values;
      const location = { row: rowNumber, status: "error", kind, code: typeof code === "string" ? code : "" };
      const action = actionByCell.get(typeof rawAction === "string" ? rawAction.trim().toUpperCase() : "");
      if (values.some(value => value !== null && typeof value !== "string" && typeof value !== "number")
          || typeof code !== "string" || (parentCode && typeof parentCode !== "string")) {
        errors.push({ ...location, message: "Kode dan kode induk harus berupa teks. Gunakan nilai sel biasa." });
        return;
      }
      if (!action || (mode === "add" && action !== "add")) {
        errors.push({ ...location, message: "Pilih aksi yang sesuai dengan mode impor." });
        return;
      }
      try {
        changes.push(normalizeChange({ action, id, revision: revision === null ? null : Number(revision), kind,
          domain, code, name, detail, parentCode, row: rowNumber }));
      } catch (error) {
        errors.push({ ...location, message: error.message });
      }
    });
  }
  if (changes.length + errors.length > maxRows) throw new HttpError(400, "Satu workbook maksimal 1.500 baris data.");
  if (!changes.length && !errors.length) throw new HttpError(400, "Isi setidaknya satu baris data.");
  return { changes, errors };
}

function normalizeChange(input) {
  if (!input || !actions.has(input.action) || !Object.hasOwn(masterKinds, input.kind)
      || !["IW29", "BBM"].includes(input.domain)) {
    throw new HttpError(400, "Pilih aksi, jenis master, dan cakupan yang valid.");
  }
  const { action, id, revision, kind, domain, code, name, detail, parentCode, row } = input;
  if (action === "add" ? Boolean(id || revision) : typeof id !== "string" || !UUID.test(id)
      || !Number.isInteger(revision) || revision < 1 || revision > 2147483647) {
    throw new HttpError(400, "Untuk tambah, kosongkan ID dan versi. Untuk entri lama, gunakan ID dan versi hasil ekspor.");
  }
  if (![code, name, detail, parentCode].every(value => value == null || (typeof value === "string" && value.length <= 160))) {
    throw new HttpError(400, "Panjang atau tipe nilai kolom tidak valid.");
  }
  return { action, kind, domain, id: id || null, revision: revision || null, row: row ?? null,
    code: code?.trim() ?? "", name: name?.trim() ?? "", detail: detail?.trim() ?? "", parentCode: parentCode?.trim() ?? "" };
}

export async function adminMasterRequest(db, source, actor, req, params) {
  const scope = { p_source: source, p_actor: actor };
  if (req.method === "GET") {
    const recordId = params.get("recordId");
    if (recordId) {
      if (!UUID.test(recordId)) throw new HttpError(400, "ID master tidak valid.");
      return checked(await db.rpc("admin_master_history", { ...scope, p_record: recordId }));
    }
    const data = checked(await db.rpc("admin_master_list", scope));
    const exportType = params.get("export");
    if (!exportType) return data;
    const kind = params.get("entity");
    if (exportType === "filtered" && !Object.hasOwn(masterKinds, kind)) throw new HttpError(400, "Pilih jenis master.");
    if (!["filtered", "all", "template"].includes(exportType)) throw new HttpError(400, "Pilih cakupan ekspor yang valid.");
    const kinds = exportType === "filtered" ? [kind] : Object.keys(masterKinds);
    const rows = exportType === "template" ? [] : exportType === "all" ? data.rows : filterMasterRows(data.rows, {
      kind, domain: params.get("domain"), state: params.get("state"), search: params.get("search") ?? ""
    });
    return { workbook: await masterWorkbook(rows, kinds),
      fileName: exportType === "template" ? "Templat-Master-Data.xlsx" : "Master-Data-SAP-Auto.xlsx" };
  }
  const { action, input, workbook, mode, requestId } = req.body ?? {};
  if (action === "masterInitialize") {
    checked(await db.rpc("admin_master_authorize", scope));
    checked(await db.rpc("admin_master_seed", { p_source: source }));
    return { initialized: true };
  }
  if (!UUID.test(typeof requestId === "string" ? requestId : "")) throw new HttpError(400, "ID batch tidak valid.");
  if (action === "masterChange") {
    return checked(await db.rpc("admin_master_batch", { ...scope, p_request: requestId,
      p_changes: [normalizeChange(input)], p_apply: true }));
  }
  if (action !== "masterPreview" && action !== "masterApply") throw new HttpError(400, "Tindakan master tidak tersedia.");
  checked(await db.rpc("admin_master_authorize", scope));
  const { changes, errors } = await readMasterWorkbook(workbook, mode);
  const parsed = changes.length ? checked(await db.rpc("admin_master_batch", { ...scope, p_request: requestId,
    p_changes: changes, p_apply: action === "masterApply" && errors.length === 0 })) : { rows: [], counts: {}, errors: 0 };
  return { ...parsed, requestId, errors: parsed.errors + errors.length,
    counts: { ...parsed.counts, error: parsed.errors + errors.length },
    rows: [...parsed.rows, ...errors].sort((first, second) => first.kind?.localeCompare(second.kind ?? "") || first.row - second.row) };
}
