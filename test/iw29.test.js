import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { test } from "node:test";
import ExcelJS from "exceljs";
import { PGlite } from "@electric-sql/pglite";
import { parseWorkbook, reportMetadata, InvalidWorkbook } from "../server/iw29.js";

const migration = new URL("../supabase/migrations/20261205131241_iw29_import.sql", import.meta.url);
const user = "00000000-0000-4000-8000-000000000123";
const names = [
  "IW29_20261201_20261204T181000_WITA_abcdefabcdef.xlsx",
  "IW29_20261202_20261204T191000_WITA_abcdefabcdef.xlsx"
];
const header = ["Notif date", "Notification", "Order", "Description", "Sys status", "User status",
  "Cost center", "PLS", "Report by", "Sort field"];
const ready = ["01.12.2026", "00001234", "000012345", "Pengisian BBM", "OSNO", "APPR",
  "00042", "01", "Operator", "BBM PERTAMAX 12,5 LITER"];
const review = [46358, "00001235", "", "Pengisian", "OSNO", "APPR NOAP",
  "", "", "", "BBM SOLAR 3 L"];
const other = [new Date("2026-12-01T00:00:00Z"), "00001236", "000012347", "Baut", "OSNO", "APPR",
  "", "", "", ""];

async function xlsx(rows) {
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet("IW29");
  sheet.addRow(["Daftar notifikasi"]);
  sheet.addRow(header);
  sheet.addRows(rows);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

test("parse alias, tanggal, nomor teks, APPR/NOAP, liter, dan kelompok BBM", async () => {
  const parsed = await parseWorkbook(await xlsx([ready, review, other]));
  assert.equal(parsed[0].notif, "00001234");
  assert.equal(parsed[0].data.order, "000012345");
  assert.equal(parsed[0].data.day, "2026-12-01");
  assert.equal(parsed[0].data.liters, 12.5);
  assert.equal(parsed[0].snapshot_key, createHash("sha256").update([
    "00001234", "000012345", "2026-12-01", "Pertamax", "12.5", "APPR", "OSNO",
    "00042", "01", "Operator", "Pengisian BBM", "BBM PERTAMAX 12,5 LITER"
  ].join("\x1f")).digest("hex").slice(0, 32));
  assert.equal(parsed[0].status, "SIAP");
  assert.equal(parsed[1].status, "TINJAU");
  assert.match(parsed[1].reason, /Status SAP belum APPR/);
  assert.equal(parsed[2].indication, false);
  assert.equal(parsed[2].data.day, "2026-12-01");
  await assert.rejects(parseWorkbook(await xlsx([])), InvalidWorkbook);
  await assert.rejects(parseWorkbook(Buffer.from("bukan workbook")), InvalidWorkbook);
  assert.equal(reportMetadata(names[0]).exported, "2026-12-04T18:10:00+08:00");
  assert.throws(() => reportMetadata(names[0].replace("20261201", "20260231")), InvalidWorkbook);
});

test("impor dua periode, tanda terima retry, versi terbaru, dan akses database", async () => {
  const db = new PGlite();
  try {
    await db.exec(
      "create role anon; create role authenticated; create role service_role bypassrls; " +
      "create schema auth; create table auth.users(id uuid primary key); " +
      "create schema storage; create table storage.buckets(id text primary key, name text, public bool, file_size_limit int, allowed_mime_types text[]);"
    );
    await db.exec(await readFile(migration, "utf8"));
    await db.query("insert into auth.users values ($1)", [user]);
    await db.exec("set role service_role");
    const updated = [...ready];
    updated[9] = "BBM PERTAMAX 15 L";
    const fileA = await xlsx([ready, review, other, other]);
    const fileB = await xlsx([updated, review]);
    async function prepare(file, name) {
      const { rows } = await db.query(
        "insert into public.iw29_uploads (source,user_id,file_name,byte_size) values ('iw29',$1,$2,$3) returning id",
        [user, name, file.length]);
      return rows[0].id;
    }
    async function commit(upload, file, name) {
      const { selected, exported } = reportMetadata(name);
      const { rows } = await db.query("select public.iw29_commit_import($1,$2,$3,$4,$5,$6) as result", [
        upload, user, createHash("sha256").update(file).digest("hex"), selected, exported,
        JSON.stringify(await parseWorkbook(file))
      ]);
      return rows[0].result;
    }
    const uploadB = await prepare(fileB, names[1]);
    const b = await commit(uploadB, fileB, names[1]);
    assert.deepEqual(b.counts, { ready: 1, review: 1, other: 0, revisions: 0, duplicates: 0 });
    const uploadA = await prepare(fileA, names[0]);
    const a = await commit(uploadA, fileA, names[0]);
    assert.deepEqual(a.counts, { ready: 0, review: 0, other: 1, revisions: 1, duplicates: 2 });
    const retried = await commit(uploadA, fileA, names[0]);
    const secondUpload = await prepare(fileA, names[0]);
    const duplicate = await commit(secondUpload, fileA, names[0]);
    assert.equal(retried.id, a.id);
    assert.equal(duplicate.id, a.id);
    assert.equal(duplicate.already, true);
    const active = await db.query("select data->>'liters' as liters from public.iw29_candidates where notif = '00001234'");
    assert.deepEqual(active.rows, [{ liters: "15" }]);
    assert.equal((await db.query("select id from public.iw29_imports")).rows.length, 2);
    await db.exec("reset role; set role authenticated");
    await assert.rejects(db.query("select * from public.iw29_candidates"), /permission denied/);
    await assert.rejects(db.query("select public.iw29_commit_import(null,null,null,null,null,null)"), /permission denied/);
  } finally { await db.close(); }
});
