import { Readable } from "node:stream";
import { posix } from "node:path";
import readExcelFile from "read-excel-file/node";
import writeExcelFile from "write-excel-file/node";
import { Parser } from "saxen";
import { checkArchive } from "./iw29.js";
import { HttpError } from "./iw29-http.js";

export const RKAP_MAX_BYTES = 2 * 1024 * 1024;
export const RKAP_BUCKET = "rkap-private";
export const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const fuels = ["PERTAMAX", "DEXLITE"];
const headers = ["bulan", "kode_unit_rkap", "cost_center", "unit_rkap",
  "jenis_bbm", "liter_rkap", "tarif_rp_liter", "rupiah_rkap"];
const key = (row) => [row.month, row.unit_code, row.fuel].join("|");
const numberIn = (value, max, digits) => typeof value === "number" && Number.isFinite(value) &&
  value >= 0 && value <= max && Number(value.toFixed(digits)) === value;

export function blankPlan(catalog) {
  return Array.from({ length: 12 }, (_, index) =>
    catalog.flatMap(unit => fuels.map(fuel => ({
      month: index + 1, unit_code: unit.code, fuel, liters: null, rate: null
    })))).flat();
}

export function summarizePlan(lines, admin) {
  const result = { liters: 0, cost: 0, gross: null, incomplete: 0, groups: [] };
  const groups = new Map();
  for (const { month, fuel, liters, rate } of lines) {
    const id = month + "|" + fuel;
    if (!groups.has(id)) groups.set(id, { month, fuel, liters: 0, cost: 0 });
    const group = groups.get(id);
    if (liters == null || rate == null) result.incomplete++;
    group.liters += liters ?? 0;
    group.cost += (liters ?? 0) * (rate ?? 0);
    result.liters += liters ?? 0;
    result.cost += (liters ?? 0) * (rate ?? 0);
  }
  result.groups = [...groups.values()].sort((a,b) => a.month - b.month || a.fuel.localeCompare(b.fuel));
  if (admin != null) result.gross = result.cost * (1 + admin);
  return result;
}

export function validatePlan(catalog, lines, admin, complete) {
  const errors = [];
  const add = (cell, message) => errors.push({ cell, message });
  const units = new Map(catalog.map(unit => [unit.code, unit]));
  const seen = new Set();
  if ((admin != null || complete) && !numberIn(admin, 1, 6)) add("Petunjuk!C7", "Isi biaya admin sebagai persen 0–100%.");
  if (!Array.isArray(lines)) {
    add("RKAP_BBM", "Daftar anggaran tidak valid.");
    return errors;
  }
  for (const [index,row] of lines.entries()) {
    const loc = "RKAP_BBM!";
    const n = row?.source_row ?? index + 6;
    if (!row || !Number.isInteger(row.month) || row.month < 1 || row.month > 12) {
      add(loc + "B" + n, "Isi bulan dengan angka 1–12.");
    }
    if (!row) continue;
    if (!units.has(row.unit_code)) add(loc + "C" + n, "Kode unit tidak ditemukan pada master draf.");
    if (!fuels.includes(row.fuel)) add(loc + "F" + n, "Jenis BBM harus Pertamax atau Dexlite.");
    if ((row.liters != null || complete) && !numberIn(row.liters, 100000000, 9)) {
      add(loc + "G" + n, "Isi liter dengan angka nonnegatif, maksimal 9 desimal.");
    }
    if (((row.rate != null || complete) && !numberIn(row.rate, 10000000, 0)) || (row.liters > 0 && row.rate === 0)) {
      add(loc + "H" + n, "Isi tarif bulat Rp/L. Tarif harus positif untuk liter positif.");
    }
    const id = key(row);
    if (seen.has(id)) add(loc + "B" + n, "Kombinasi bulan, unit dan BBM muncul lebih dari sekali.");
    seen.add(id);
  }
  const missing = blankPlan(catalog).filter(row => !seen.has(key(row)));
  if (missing.length) add("RKAP_BBM", missing.length + " kombinasi belum ada. Contoh: " + key(missing[0]) + ".");
  return errors;
}

export async function rkapWorkbook(year, catalog, lines = blankPlan(catalog), admin = null) {
  const unitByCode = new Map(catalog.map(unit => [unit.code, unit]));
  const header = value => ({ value, fontWeight: "bold", backgroundColor: "#DBE8F0" });
  const input = (value, format) => ({ value, type: Number, format, backgroundColor: "#FFF4CC" });
  const guide = [
    [], [null, header("Template RKAP BBM")], [], [],
    [null, "template_version", 1], [null, "tahun", year], [null, "admin_pct", input(admin, "0.0%")],
    [], [null, "Isi biaya admin, liter, dan tarif. Pertahankan kode, bulan, dan jenis BBM."],
    [null, "Isi 0 untuk target nihil. Gunakan nilai angka pada kolom input."],
    [null, "Simpan sebagai .xlsx, lalu unggah di menu RKAP BBM."]
  ];
  const detail = [[], [null, header("Anggaran BBM bulanan")], [], [], [null, ...headers.map(header)],
    ...lines.map((row, index) => {
      const unit = unitByCode.get(row.unit_code);
      const n = index + 6;
      return [null, row.month, row.unit_code, unit.cost_center, unit.label, row.fuel,
        input(row.liters, "#,##0.00"), input(row.rate, "#,##0"),
        { type: "Formula", value: '=IF(COUNT(G' + n + ':H' + n + ')=2,G' + n + '*H' + n + ',"")', format: "#,##0" }];
    })];
  return writeExcelFile([
    { sheet: "Petunjuk", data: guide, columns: [{ width: 3 }, { width: 28 }, { width: 22 }] },
    { sheet: "RKAP_BBM", data: detail, stickyRowsCount: 5,
      columns: [3, 8, 21, 16, 37, 15, 17, 18, 18].map(width => ({ width })) }
  ]).toBuffer();
}

function readXml(xml, open, close = () => {}) {
  const parser = new Parser();
  parser.on("openTag", (name, attributes, decode) => open(name.split(":").at(-1), attributes, decode));
  parser.on("closeTag", name => close(name.split(":").at(-1)));
  parser.parse(xml);
}

async function captureWorkbookXml(zip, entry, files) {
  if (!/^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|worksheets\/[^/]+\.xml)$/.test(entry.fileName)) return;
  if (files.has(entry.fileName)) throw new Error("Duplicate XLSX entry");
  const stream = await new Promise((resolve, reject) =>
    zip.openReadStream(entry, (error, opened) => error ? reject(error) : resolve(opened)));
  const chunks = [];
  for await (const part of stream) chunks.push(part);
  files.set(entry.fileName, Buffer.concat(chunks).toString("utf8"));
}

function verifyInputCells(files, maxRows, errors) {
  const relations = new Map();
  const parts = new Map();
  readXml(files.get("xl/_rels/workbook.xml.rels"), (tag, read, decode) => {
    if (tag !== "Relationship") return;
    const { Id, Target, TargetMode } = read();
    if (Target && TargetMode !== "External") {
      const path = decode(Target);
      relations.set(Id, posix.normalize(path.startsWith("/") ? path.slice(1) : "xl/" + path));
    }
  });
  readXml(files.get("xl/workbook.xml"), (tag, read, decode) => {
    if (tag !== "sheet") return;
    const attrs = read();
    const name = decode(attrs.name);
    if (!["Petunjuk", "RKAP_BBM"].includes(name)) return;
    const relation = Object.keys(attrs).find(key => key.endsWith(":id"));
    if (parts.has(name)) throw new Error("Duplicate worksheet");
    parts.set(name, relations.get(attrs[relation]));
  });
  for (const [sheet, path] of parts) {
    const xml = files.get(path);
    if (!xml || !path.startsWith("xl/worksheets/")) throw new Error("Missing worksheet XML");
    let cell = "";
    readXml(xml, (tag, read, decode) => {
      if (tag === "c") {
        cell = decode(read().r ?? "");
        const address = /^([A-Z]|A[A-Z])([1-9]\d*)$/.exec(cell);
        if (!address ||
            Number(address[2]) > (sheet === "Petunjuk" ? 128 : maxRows)) {
          throw new Error("Worksheet cells exceed RKAP bounds");
        }
      }
      if (tag !== "f") return;
      const ref = read().ref;
      const output = sheet === "Petunjuk" ? /^C1[5-9]$/.test(cell) : /^I(?:[6-9]|[1-9]\d+)$/.test(cell);
      if (!output || ref && ref !== cell) errors.push({ cell: sheet + "!" + cell,
        message: "Kolom input harus berisi nilai, tanpa rumus." });
    }, tag => { if (tag === "c") cell = ""; });
  }
}

export async function readRkapWorkbook(bytes, year, catalog) {
  if (bytes.length < 1 || bytes.length > RKAP_MAX_BYTES) throw new HttpError(400, "Pilih file XLSX maksimal 2 MiB.");
  const errors = [];
  let sheets = [];
  try {
    const files = new Map();
    await checkArchive(bytes, (zip, entry) => captureWorkbookXml(zip, entry, files));
    verifyInputCells(files, catalog.length * 24 + 55, errors);
    sheets = await readExcelFile(Readable.from([bytes]), { sheets: ["Petunjuk", "RKAP_BBM"] });
  } catch (error) {
    if (error.name === "SheetNotFoundError") {
      return { errors: [{ cell: "Petunjuk / RKAP_BBM", message: "Gunakan template RKAP BBM versi 1." }],
        lines: [], admin_pct: null, valid_count: 0 };
    }
    throw new HttpError(400, "Isi XLSX tidak dapat dibaca atau melebihi batas pemrosesan.");
  }
  const guide = sheets.find(item => item.sheet === "Petunjuk")?.data;
  const data = sheets.find(item => item.sheet === "RKAP_BBM")?.data;
  if (!guide || !data || guide[4]?.[1] !== "template_version" || guide[4]?.[2] !== 1 ||
      guide[5]?.[1] !== "tahun" || guide[6]?.[1] !== "admin_pct" ||
      headers.some((head,i) => data[4]?.[i + 1] !== head)) {
    return { errors: [...errors, { cell: "Petunjuk / RKAP_BBM", message: "Gunakan template RKAP BBM versi 1." }],
      lines: [], admin_pct: null, valid_count: 0 };
  }
  if (guide[5]?.[2] !== year) errors.push({ cell: "Petunjuk!C6", message: "Tahun XLSX berbeda dari tahun draf." });
  const admin = guide[6]?.[2] ?? null;
  const unitByCode = new Map(catalog.map(unit => [unit.code, unit]));
  const lines = [];
  for (const [index,row] of data.slice(5).entries()) {
    if (!row.slice(1, 8).some(value => value != null)) continue;
    const [, month, rawCode, center, , rawFuel, liters, rate] = row;
    const unit_code = typeof rawCode === "string" ? rawCode.trim().toUpperCase() : "";
    const fuel = typeof rawFuel === "string" ? rawFuel.trim().toUpperCase() : "";
    const source_row = index + 6;
    const unit = unitByCode.get(unit_code);
    if (unit && (center ?? null) !== unit.cost_center) {
      errors.push({ cell: "RKAP_BBM!D" + source_row, message: "Cost center berbeda dari master unit." });
    }
    lines.push({ month: month ?? null, unit_code, fuel, liters: liters ?? null, rate: rate ?? null, source_row });
  }
  errors.push(...validatePlan(catalog, lines, admin, true));
  const invalidRows = new Set(errors.map(error => Number(/^RKAP_BBM![A-Z]+(\d+)$/.exec(error.cell)?.[1])));
  const valid_count = lines.filter(row => !invalidRows.has(row.source_row)).length;
  return { errors, lines: errors.length ? [] : lines, admin_pct: numberIn(admin, 1, 6) ? admin : null, valid_count };
}
