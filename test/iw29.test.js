import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { test } from "node:test";
import ExcelJS from "exceljs";
import { PGlite } from "@electric-sql/pglite";
import { parseWorkbook, reportMetadata, InvalidWorkbook } from "../server/iw29.js";

const migrations = new URL("../supabase/migrations/", import.meta.url);
const user = "00000000-0000-4000-8000-000000000123";
const names = [
  "IW29_20261201_20261204T181000_WITA_abcdefabcdef.xlsx",
  "IW29_20261202_20261204T191000_WITA_abcdefabcdef.xlsx"
];
const header = ["Notif date", "Notification", "Order", "Description", "Sys status", "User status",
  "Cost center", "PLS", "Report by", "Sort Filed"];
const ready = ["01.12.2026", "00001234", "000012345", "Pengisian BBM", "   nopr   oras   ", "APPR",
  "00042", "01", "Operator", "BBM PERTAMAX 12,5 LITER"];
const review = [46358, "00001235", "", "Pengisian", "NOPR ORAS", "APPR NOAP",
  "", "", "", "BBM SOLAR 3 L"];
const other = [new Date("2026-12-01T00:00:00Z"), "00001236", "000012347", "Baut", "NOPR ORAS", "APPR",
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
  const withoutOrderStatus = ready.map((value, index) => index === 4 ? "NOPR" : value);
  const completed = ready.map((value, index) => index === 4 ? "  noco   oras  " : value);
  const { rows: parsed, read } = await parseWorkbook(await xlsx([ready, withoutOrderStatus, review, completed, other]));
  assert.equal(read, 5);
  assert.equal(parsed.length, 4);
  assert.equal(parsed[1].row_number, 5);
  assert.equal(parsed[2].data.systemStatus, "NOCO ORAS");
  assert.deepEqual(await parseWorkbook(await xlsx([withoutOrderStatus])), { rows: [], read: 1 });
  const ambiguous = ready.map((value, index) => index === 9 ? "PERTAMAX 10 L + DEXLITE 5 L" : value);
  assert.equal((await parseWorkbook(await xlsx([ambiguous]))).rows[0].data.liters, null);
  assert.equal(parsed[0].notif, "00001234");
  assert.equal(parsed[0].data.order, "000012345");
  assert.equal(parsed[0].data.day, "2026-12-01");
  assert.equal(parsed[0].data.liters, 12.5);
  assert.equal(parsed[0].snapshot_key, createHash("sha256").update([
    "00001234", "000012345", "2026-12-01", "Pertamax", "12.5", "APPR", "NOPR ORAS",
    "00042", "01", "Operator", "Pengisian BBM", "BBM PERTAMAX 12,5 LITER"
  ].join("\x1f")).digest("hex").slice(0, 32));
  assert.equal(parsed[0].status, "SIAP");
  assert.equal(parsed[1].status, "TINJAU");
  assert.match(parsed[1].reason, /Status SAP belum APPR/);
  assert.equal(parsed[3].indication, false);
  assert.equal(parsed[3].data.day, "2026-12-01");
  assert.deepEqual(await parseWorkbook(await xlsx([])), { rows: [], read: 0 });
  await assert.rejects(parseWorkbook(Buffer.from("bukan workbook")), InvalidWorkbook);
  assert.equal(reportMetadata(names[0]).exported, "2026-12-04T18:10:00+08:00");
  assert.equal(reportMetadata(names[0]).endOn, null);
  assert.deepEqual(reportMetadata(names[0].replace("20261201_", "20261201-20261231_")), {
    selected: "2026-12-01", endOn: "2026-12-31", exported: "2026-12-04T18:10:00+08:00"
  });
  assert.throws(() => reportMetadata(names[0].replace("20261201_", "20261201-20261130_")), InvalidWorkbook);
  assert.throws(() => reportMetadata(names[0].replace("20261201_", "20261201-20261232_")), InvalidWorkbook);
  assert.throws(() => reportMetadata(names[0].replace("20261201", "20260231")), InvalidWorkbook);
});

test("impor dua periode, tanda terima retry, versi terbaru, dan akses database", async () => {
  const db = new PGlite();
  try {
    await db.exec(
      "create role anon; create role authenticated; create role service_role bypassrls; " +
      "create schema auth; create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,invited_at timestamptz,banned_until timestamptz,is_anonymous boolean default false); " +
      "create schema storage; create table storage.buckets(id text primary key, name text, public bool, file_size_limit int, allowed_mime_types text[]);"
    );
    const files = (await readdir(migrations)).filter(name => name.endsWith(".sql")).sort();
    const historical = files.find(name => name.endsWith("_iw29_historical_bbm_volume.sql"));
    const officialRates = files.find(name => name.endsWith("_bbm_official_fuel_rates.sql"));
    for (const migration of files.filter(name => name !== historical && name !== officialRates)) {
      await db.exec(await readFile(new URL(migration, migrations), "utf8"));
    }
    await db.query("insert into auth.users values ($1)", [user]);
    await db.exec(`insert into public.iw29_cost_centers(cost_center,unit,dept) values('42','Unit SAP','Departemen SAP');
      insert into public.bbm_sheet_sync(id,source,workbook_hash,captured_at,expected_rows,catalog,report_month)
        values ('00000000-0000-4000-8000-000000000321','iw29',repeat('a',64),now(),1,
        '{"units":[],"rates":[{"fuel":"Pertamax","day":"2026-11-01","rate":10000},{"fuel":"Pertamax","day":"2026-12-05","rate":12000}]}','2026-12-01');
      insert into public.bbm_sheet_current values ('iw29','00000000-0000-4000-8000-000000000321');
      insert into public.bbm_sheet_rows values
        ('00000000-0000-4000-8000-000000000321',3,'existing','2026-12-01','00001236','000012347','Unit Lama',
          'Departemen Lama','Dinas','Pertamax',6,60000,'DD 01','APPR','SAP');`);
    await db.exec("set role service_role");
    const updated = [...ready];
    updated[9] = "BBM PERTAMAX 15 L";
    const fileA = await xlsx([ready, review, other, other]);
    const invalid = [...ready];
    invalid[4] = "NOCO";
    const fileB = await xlsx([updated, review, invalid]);
    const emptyFile = await xlsx([invalid]);
    async function prepare(file, name) {
      const { rows } = await db.query(
        "insert into public.iw29_uploads (source,user_id,file_name,byte_size) values ('iw29',$1,$2,$3) returning id",
        [user, name, file.length]);
      return rows[0].id;
    }
    async function commit(upload, file, name, oldFilter = false) {
      const { selected, exported } = reportMetadata(name);
      const parsed = await parseWorkbook(file);
      const { rows } = await db.query("select public.iw29_commit_import($1,$2,$3,$4,$5,$6,$7) as result", [
        upload, user, createHash("sha256").update(file).digest("hex"), selected, exported,
        JSON.stringify(oldFilter ? parsed.rows.filter(row => row.data.systemStatus === "NOPR ORAS") : parsed.rows), parsed.read
      ]);
      return rows[0].result;
    }
    const uploadB = await prepare(fileB, names[1]);
    const b = await commit(uploadB, fileB, names[1]);
    assert.deepEqual(b.counts, { ready: 1, review: 1, other: 0, revisions: 0, duplicates: 0, read: 3, eligible: 2, skipped: 1, autoRecorded: 1, autoReview: 1 });
    const uploadA = await prepare(fileA, names[0]);
    const a = await commit(uploadA, fileA, names[0]);
    assert.deepEqual(a.counts, { ready: 0, review: 0, other: 1, revisions: 1, duplicates: 2, read: 4, eligible: 4, skipped: 0, autoRecorded: 1, autoReview: 2 });
    const retried = await commit(uploadA, fileA, names[0]);
    const secondUpload = await prepare(fileA, names[0]);
    const duplicate = await commit(secondUpload, fileA, names[0]);
    assert.equal(retried.id, a.id);
    assert.equal(duplicate.id, a.id);
    assert.equal(duplicate.already, true);
    const active = await db.query("select data->>'liters' as liters from public.iw29_candidates where notif = '00001234'");
    assert.deepEqual(active.rows, [{ liters: "15" }]);
    assert.equal((await db.query("select id from public.iw29_imports")).rows.length, 2);
    const totals = async (lane) => (await db.query(
      "select public.bbm_report('iw29',$1,'2026-12-01','','','',0,50) as report", [lane])).rows[0].report;
    assert.deepEqual((await totals("combined")).summary, { count: 2, liters: 21, cost: 210000 });
    assert.deepEqual((await totals("pilot")).summary, { count: 1, liters: 15, cost: 150000 });
    const revision = [...ready];
    revision[4] = "NOCO ORAS";
    revision[5] = "NOAP";
    revision[9] = "PERTAMAX 16,5 LITER";
    const revisionFile = await xlsx([revision]);
    const revisionName = "IW29_20261201_20261204T211000_WITA_abcdefabcdee.xlsx";
    const revised = await commit(await prepare(revisionFile, revisionName), revisionFile, revisionName);
    assert.equal(revised.counts.autoRecorded, 1);
    assert.deepEqual((await totals("combined")).summary, { count: 2, liters: 22.5, cost: 225000 });
    assert.equal((await totals("combined")).vehicles.reduce((sum, row) => sum + Number(row.cost), 0), 225000);
    const row = (await db.query("select sap_status,sap_user_status,revision from public.bbm_realizations")).rows[0];
    assert.deepEqual(row, { sap_status: "NOCO ORAS", sap_user_status: "NOAP", revision: 2 });
    const emptyName = "IW29_20261203_20261204T201000_WITA_abcdefabcdee.xlsx";
    const emptyUpload = await prepare(emptyFile, emptyName);
    const unacceptable = { data: { systemStatus: "NOCO" } };
    await assert.rejects(db.query("select public.iw29_commit_import($1,$2,$3,$4,$5,$6,$7)",
      [emptyUpload, user, "e".repeat(64), "2026-12-03", "2026-12-04T20:10:00+08:00",
        JSON.stringify([unacceptable]), 1]), { code: "PT400" });
    const zero = await commit(emptyUpload, emptyFile, emptyName);
    assert.equal(zero.counts.eligible, 0);
    assert.equal(zero.counts.skipped, 1);
    assert.equal((await commit(emptyUpload, emptyFile, emptyName)).id, zero.id);
    const previousClientUpload = await prepare(emptyFile, emptyName);
    const fromPreviousClient = (await db.query("select public.iw29_commit_import($1,$2,$3,$4,$5,$6) as result",
      [previousClientUpload, user, "f".repeat(64), "2026-12-03", "2026-12-04T20:10:00+08:00",
        JSON.stringify([unacceptable])])).rows[0].result;
    assert.deepEqual([fromPreviousClient.counts.read, fromPreviousClient.counts.eligible, fromPreviousClient.counts.skipped], [1, 0, 1]);
    const missed = ["02.12.2026", "00001239", "000012349", "Permintaan BBM", "NOCO ORAS", "APPR",
      "42", "01", "Operator", "PERTAMAX 10 LITER"];
    const recoveryFile = await xlsx([ready, missed]);
    const recoveryName = "IW29_20261202_20261204T221000_WITA_abcdefabcdee.xlsx";
    const old = await commit(await prepare(recoveryFile, recoveryName), recoveryFile, recoveryName, true);
    assert.deepEqual([old.counts.eligible, old.counts.skipped], [1, 1]);
    assert.equal((await totals("pilot")).summary.count, 1);
    const recovered = await commit(await prepare(recoveryFile, recoveryName), recoveryFile, recoveryName);
    assert.equal(recovered.id, old.id);
    assert.equal(recovered.reprocessed, true);
    assert.deepEqual([recovered.counts.eligible, recovered.counts.skipped], [2, 0]);
    assert.deepEqual((await totals("pilot")).summary, { count: 2, liters: 26.5, cost: 265000 });
    const replay = await commit(await prepare(recoveryFile, recoveryName), recoveryFile, recoveryName);
    assert.equal(replay.already, true);
    assert.equal(replay.reprocessed, undefined);
    assert.deepEqual((await totals("pilot")).summary, { count: 2, liters: 26.5, cost: 265000 });
    const september = ["29.09.2026", "00009999", "000099999", "Permintaan kendaraan/BBM", "NOCO ORAS", "APPR",
      "42", "01", "Operator", "BBM DEXLITE 35 LITER"];
    const septemberFile = await xlsx([september]);
    const septemberName = "IW29_20260929_20261210T132242_WITA_abcdefabcdee.xlsx";
    const receipt = await commit(await prepare(septemberFile, septemberName), septemberFile, septemberName);
    assert.deepEqual([receipt.counts.autoRecorded, receipt.counts.autoReview], [0, 1]);
    await db.exec("reset role");
    await db.exec(await readFile(new URL(historical, migrations), "utf8"));
    await db.exec("set role service_role");

    const historicalReport = async () => (await db.query(
      "select public.bbm_pilot_report('iw29','2026-09-01','','','',0,50) as report")).rows[0].report;
    const pending = await historicalReport();
    assert.deepEqual(pending.summary, { count: 1, liters: 35, cost: 0, unpriced: 1 });
    assert.equal(pending.rows[0].cost, null);
    assert.equal((await db.query("select count(*)::int as n from public.iw29_bbm_review where reason like 'Tarif%'")).rows[0].n, 0);
    const retry = await commit(await prepare(septemberFile, septemberName), septemberFile, septemberName);
    assert.equal(retry.id, receipt.id);
    assert.deepEqual([retry.counts.autoRecorded, retry.counts.autoReview], [1, 0]);
    assert.deepEqual((await historicalReport()).summary, pending.summary);

    const august = ["21.08.2026", "00009998", "000099998", "Permintaan BBM", "NOPR ORAS", "APPR",
      "42", "01", "Operator", "BBM DEXLITE 18 LITER"];
    const augustFile = await xlsx([august]);
    const augustName = "IW29_20260821_20261210T140000_WITA_abcdefabcdee.xlsx";
    assert.equal((await commit(await prepare(augustFile, augustName), augustFile, augustName)).counts.autoRecorded, 1);

    async function publish(id, rates) {
      await db.exec("reset role");
      await db.query("insert into public.bbm_sheet_sync(id,source,workbook_hash,captured_at,expected_rows,catalog,report_month)" +
        " values ($1,'iw29',$2,now(),0,$3,'2026-12-01')", [id, createHash("sha256").update(id).digest("hex"), { units: [], rates }]);
      await db.query("update public.bbm_sheet_current set sync_id=$1 where source='iw29'", [id]);
      await db.exec("set role service_role");
    }
    const tariff = (rate) => ({ fuel: "Dexlite", day: "2026-09-01", rate });
    await publish("00000000-0000-4000-8000-000000000401", [tariff(12500), tariff(12600)]);
    assert.deepEqual((await historicalReport()).summary, pending.summary);
    await publish("00000000-0000-4000-8000-000000000402", [tariff(12500)]);
    const priced = await historicalReport();
    assert.deepEqual(priced.summary, { count: 1, liters: 35, cost: 437500 });
    assert.equal(priced.rows[0].id, pending.rows[0].id);
    assert.equal(priced.rows[0].cost, 437500);
    assert.equal((await db.query("select cost from public.bbm_realizations where notif='00009998'")).rows[0].cost, null);
    assert.equal((await totals("pilot")).summary.cost, 265000);
    await db.exec("reset role; set role authenticated");
    await assert.rejects(db.query("select * from public.iw29_candidates"), /permission denied/);
    await assert.rejects(db.query("select public.iw29_commit_import(null,null,null,null,null,null)"), /permission denied/);
  } finally { await db.close(); }
});
