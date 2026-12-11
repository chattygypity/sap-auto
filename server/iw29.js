import { createHash } from "node:crypto";
import { Readable } from 'node:stream';
import readExcelFile from 'read-excel-file/node';
import yauzl from "yauzl";

export const MAX_BYTES = 10 * 1024 * 1024;
const MAX_ROWS = 15000;
const MAX_EXPANDED_BYTES = 40 * 1024 * 1024;
const FIELDS = ["NOTIFDATE", "NOTIFICATION", "ORDER", "DESCRIPTION", "SYSTEMSTATUS",
  "USERSTATUS", "COSTCENTER", "PLANTSECTION", "REPORTEDBY", "SORTFIELD"];
const ALIASES = { SYSSTATUS: "SYSTEMSTATUS", PLS: "PLANTSECTION", REPORTBY: "REPORTEDBY", SORTFILED: "SORTFIELD" };
const FUELS = { PERTAMAX: "Pertamax", DEXLITE: "Dexlite", PERTALITE: "Pertalite",
  PREMIUM: "Premium", SOLAR: "Solar", "BIO SOLAR": "Biosolar", BIOSOLAR: "Biosolar",
  "PERTAMINA DEX": "Pertamina Dex" };
const INDICATION = /\b(BBM|BHN\s+BAKAR|BAHAN\s+BAKAR|PERTAMAX|PERTALITE|DEXLITE|PREMIUM|BIOSOLAR|SOLAR|PERTAMINA\s+DEX)\b/;
const QUANTITY = /\b(PERTAMINA\s+DEX|PERTAMAX|PERTALITE|DEXLITE|PREMIUM|BIO\s*SOLAR|SOLAR)\s*[:=\-]?\s*([0-9]+(?:[.,][0-9]+)?)\s*(?:LITER|L)\b/g;
const NOTIF = /^[0-9]{6,20}$/;

export class InvalidWorkbook extends Error {}

function clean(value) {
  if (value == null) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "object") {
    if ("result" in value || "formula" in value || "sharedFormula" in value) return clean(value.result);
    if (value.richText) return clean(value.richText.map(({ text }) => text).join(""));
    return clean(value.text ?? value.error);
  }
  return String(value).trim().replace(/\s+/gu, " ");
}

const identifier = (value) => clean(value).replace(/\.0+$/, "");

function isoDay(value) {
  let text = clean(value);
  if (/^\d{8}$/.test(text)) text = text.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
  else if (/^\d{2}[./-]\d{2}[./-]\d{4}$/.test(text)) {
    text = text.replace(/^(\d{2})[./-](\d{2})[./-](\d{4})$/, "$3-$2-$1");
  } else if (/^\d{5}(?:\.\d+)?$/.test(text)) {
    text = new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(text)) * 86400000).toISOString().slice(0, 10);
  }
  if (!/^20\d\d-\d\d-\d\d$/.test(text)) return "";
  const date = new Date(text);
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === text ? text : "";
}

export function validISODate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    value >= "0001-01-01" && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value;
}

export function reportMetadata(name) {
  const match = /^IW29_(\d{8})(?:-(\d{4})(\d{2})(\d{2}))?_(\d{8})T(\d{2})(\d{2})(\d{2})_WITA_[a-f0-9]{12}\.xlsx$/.exec(name);
  const selected = match && isoDay(match[1]);
  const endOn = match?.[2] ? match.slice(2, 5).join("-") : null;
  const day = match && isoDay(match[5]);
  if (!selected || !day || (endOn && (!validISODate(endOn) || endOn < selected)) ||
      +match[6] > 23 || +match[7] > 59 || +match[8] > 59) {
    throw new InvalidWorkbook("Pilih file XLSX IW29 asli dari Laporan lokal SAP-AUTO Portable.");
  }
  return { selected, endOn, exported: [day, "T", match[6], ":", match[7], ":", match[8], "+08:00"].join("") };
}

function normalize(number, values) {
  const [rawDay, rawNotif, rawOrder, description, system, user, rawCenter, rawSection, reportedBy, sortField] =
    values.map(clean);
  const day = isoDay(rawDay);
  const notif = identifier(rawNotif);
  const order = identifier(rawOrder);
  const costCenter = identifier(rawCenter);
  const plantSection = identifier(rawSection);
  const systemStatus = system.toUpperCase();
  const userStatus = user.toUpperCase();
  const tokens = userStatus.split(" ");
  const indication = INDICATION.test([sortField, description].join(" ").toUpperCase());
  const quantities = [...sortField.toUpperCase().matchAll(QUANTITY)];
  const quantity = quantities.length === 1 ? quantities[0] : null;
  const fuel = FUELS[quantity?.[1]] ?? "";
  const litersValue = quantity ? Number(quantity[2].replace(",", ".")) : NaN;
  const liters = Number.isFinite(litersValue) ? litersValue : null;
  const validNotif = NOTIF.test(notif);
  const reasons = [];
  if (!day || !validNotif) reasons.push("Tanggal/nomor notif perlu dikoreksi di SAP");
  if (!/^[0-9]{5,20}$/.test(order)) reasons.push("Nomor order belum tersedia");
  if (!tokens.includes("APPR") || tokens.includes("NOAP")) reasons.push("Status SAP belum APPR");
  if (!fuel || liters === null || liters <= 0) reasons.push("Jenis/liter belum terbaca pada Sort field");
  const reason = indication ? reasons.join(" · ") : "Tanpa indikasi BBM pada ekspor SAP";
  const litersKey = liters !== null && liters > 0 && liters < 0.0001
    ? liters.toExponential().replace(/e-(\d)$/, "e-0$1") : clean(liters);
  const key = createHash("sha256").update([
    notif, order, day, fuel, litersKey, userStatus, systemStatus, costCenter, plantSection,
    reportedBy, description, sortField
  ].join("\x1f")).digest("hex").slice(0, 32);
  return { snapshot_key: key, row_number: number, notif, valid_notif: validNotif,
    status: indication && !reason ? "SIAP" : "TINJAU", indication, reason,
    data: { day, order, fuel, liters, userStatus, systemStatus, costCenter, plantSection,
      reportedBy, description, sortField } };
}

export function checkArchive(bytes, inspectEntry) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, zip) => {
      if (error) return reject(error);
      let expandedBytes = 0;
      zip.once("error", reject);
      zip.once("end", resolve);
      zip.on("entry", (entry) => {
        expandedBytes += entry.uncompressedSize;
        if (expandedBytes > MAX_EXPANDED_BYTES || zip.entryCount > 1000) {
          zip.close();
          reject(new InvalidWorkbook("Isi Excel melebihi batas pemrosesan."));
          return;
        }
        if (inspectEntry) {
          Promise.resolve().then(() => inspectEntry(zip, entry)).then(() => zip.readEntry(), failure => {
            zip.close();
            reject(failure);
          });
        } else {
          zip.readEntry();
        }
      });
      zip.readEntry();
    });
  });
}

const ELIGIBLE_SYSTEM_STATUS = new Set(["NOPR ORAS", "NOCO ORAS"]);

export async function parseWorkbook(bytes) {
  if (!bytes.length || bytes.length > MAX_BYTES) throw new InvalidWorkbook("Ukuran XLSX maksimal 10 MiB.");
  let sheets;
  try {
    await checkArchive(bytes);
    sheets = await readExcelFile(Readable.from([bytes]));
  } catch (error) {
    if (error instanceof InvalidWorkbook) throw error;
    throw new InvalidWorkbook("File Excel tidak bisa dibaca.");
  }
  let closest = FIELDS;
  for (const { data } of sheets.slice(0, 20)) {
    for (let index = 0; index < Math.min(30, data.length); index++) {
      const names = data[index].map((value) => {
        const name = clean(value).toUpperCase().replace(/[^A-Z0-9]/g, "");
        return ALIASES[name] ?? name;
      });
      const missing = FIELDS.filter((field) => !names.includes(field));
      if (missing.length < closest.length) closest = missing;
      if (missing.length) continue;
      const columns = FIELDS.map((field) => names.indexOf(field));
      const rows = [];
      const statusColumn = names.indexOf("SYSTEMSTATUS");
      let read = 0;
      for (let item = index + 1; item < data.length; item++) {
        const values = data[item];
        if (!values.some((value) => clean(value))) continue;
        if (++read > MAX_ROWS) throw new InvalidWorkbook("Satu file boleh memuat sampai 15.000 baris IW29.");
        if (!ELIGIBLE_SYSTEM_STATUS.has(clean(values[statusColumn]).toUpperCase())) continue;
        const normalized = normalize(item + 1, columns.map((column) => values[column]));
        if (Object.values(normalized.data).some((value) => typeof value === "string" && value.length > 4000)
          || normalized.notif.length > 4000) throw new InvalidWorkbook("Ada isi kolom IW29 melebihi 4.000 karakter.");
        rows.push(normalized);
      }
      return { rows, read };
    }
  }
  throw new InvalidWorkbook("Layout IW29 tidak cocok. Kolom yang belum ditemukan: " + closest.join(", "));
}
