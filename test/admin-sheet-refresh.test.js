import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { adminDataRequest } from "../api/admin-data.js";
import { adminSheetRefresh } from "../server/admin-sheet-refresh.js";

const folder = new URL("../supabase/migrations/", import.meta.url);
const id = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const [admin, reader, original, requestId] = [1, 2, 3, 4].map(id);
const source = "sheets-test";
const hash = "a".repeat(64);
const catalog = {
  units: [{ unit: "Uji", dept: "Operasi" }], vehicles: [{ key: "V1", plate: "DD 1", type: "Truk" }],
  drivers: [{ name: "Pengemudi Uji" }], rates: [{ fuel: "Solar", day: "2026-10-01", rate: 10000 }],
  mapping: [{ center: "0042", section: "PS", unit: "Uji" }]
};

function snapshot(capturedAt) {
  return {
    workbook_hash: hash, captured_at: capturedAt, report_month: "2026-11-01", catalog,
    rows: [
      [3, "a", "2026-11-20", "000020", "00032", "Uji", "Operasi", "Dinas", "Solar", 0.1, 1000, "DD 1", "", "SAP"],
      [4, "b", "2026-11-20", "000020", "00032", "Uji", "Operasi", "Dinas", "Solar", 0.2, 2000, "DD 1", "", "SAP"]
    ],
    totals: { "2026-11": [2, "0.30", "3000.00"] }
  };
}

test("impor snapshot Sheets memeriksa ringkasan dan versi aktif sebelum aktivasi", async () => {
  const sql = new PGlite();
  try {
    await sql.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth; create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,invited_at timestamptz,banned_until timestamptz,is_anonymous boolean default false);
      create schema storage;
      create table storage.buckets(id text primary key,name text,public bool,file_size_limit int,allowed_mime_types text[]);
    `);
    for (const file of (await readdir(folder)).filter((file) => file.endsWith(".sql")).sort()) {
      await sql.exec(await readFile(new URL(file, folder), "utf8"));
    }
    await sql.exec(`
      insert into auth.users values ('${admin}'),('${reader}');
      insert into public.admin_data_members values ('${source}','${admin}');
      insert into public.iw29_members values ('${reader}','reviewer');
      insert into public.bbm_sheet_sync(id,source,workbook_hash,captured_at,expected_rows,catalog,report_month)
        values ('${original}','${source}','${hash}','2026-11-01T08:00:00+08:00',1,'{}','2026-10-01');
      insert into public.bbm_sheet_rows values ('${original}',3,'old','2026-10-31','000010','00011',
        'Uji','Operasi','Dinas','Solar',1,9000,'DD 1','APPR','SAP');
      select public.bbm_publish_sheet_snapshot('${original}');
      insert into public.bbm_realizations(source,request_id,actor_id,updated_by,status,origin,day,notif,sap_order,
        sap_status,requester,unit,dept,category,fuel,liters,rate,rate_since,note)
        values ('${source}','${requestId}','${reader}','${reader}','TERCATAT','Manual','2026-11-20','000021','00032',
          '','Uji','Uji','Operasi','Dinas','Solar',1,10000,'2026-10-01','');
      set role authenticated;
    `);
    await assert.rejects(sql.query("select public.bbm_admin_sheet_import($1,$2,'inspect',$3,null,null,null)",
      [source, admin, original]), { code: "42501" });
    await sql.exec("set role service_role");
    const files = new Map();
    const downloads = [];
    const db = {
      auth: { getUser: async (token) => ({ data: { user: { id: token } } }) },
      from(table) {
        assert.equal(table, "admin_data_members");
        const filters = {};
        return {
          select() { return this; },
          eq(key, value) { filters[key] = value; return this; },
          async maybeSingle() {
            return { data: (await sql.query("select user_id from public.admin_data_members where source=$1 and user_id=$2",
              [filters.source, filters.user_id])).rows[0] };
          }
        };
      },
      storage: {
        from(bucket) {
          assert.equal(bucket, "bbm-snapshot-private");
          return {
            async createSignedUploadUrl(path) {
              assert.match(path, new RegExp("^[a-f0-9]{64}/" + admin + "/[a-f0-9-]{36}\\.json$"));
              return { data: { token: "test" } };
            },
            async download(path) {
              downloads.push(path);
              return files.has(path) ? { data: files.get(path) } : { error: { status: 404 } };
            },
            async remove(paths) {
              for (const path of paths) files.delete(path);
              return { data: paths };
            }
          };
        }
      },
      async rpc(name, args) {
        assert.equal(name, "bbm_admin_sheet_import");
        try {
          const { rows } = await sql.query(`select public.bbm_admin_sheet_import(
            $1,$2,$3,$4,$5,$6,$7) as result`,
          [args.p_source, args.p_actor, args.p_action, args.p_id, args.p_file, args.p_current, args.p_overlap]);
          return { data: rows[0].result };
        } catch (error) { return { error }; }
      }
    };

    const request = (body, actor) => adminDataRequest({
      method: "POST", url: "/api/admin-data", body, headers: actor ? { authorization: "Bearer " + actor } : {}
    }, db, source);
    const post = (body, actor = admin, dataset = source) => adminSheetRefresh(db, dataset, actor, body);
    const prepare = async (file) => {
      const blob = new Blob([JSON.stringify(file)], { type: "application/json" });
      const upload = await post({ action: "sheetsPrepare", size: blob.size });
      files.set(upload.path, blob);
      return upload;
    };
    const inspect = (id) => post({ action: "sheetsPreview", id });
    const publish = (preview) => post({ action: "sheetsPublish", id: preview.id,
      currentId: preview.currentId, overlap: preview.overlap });
    const current = async () => (await sql.query("select sync_id from public.bbm_sheet_current where source=$1", [source])).rows[0].sync_id;

    await assert.rejects(request({ action: "sheetsPrepare", size: 1 }, ""), { status: 401 });
    for (const action of ["sheetsPrepare", "sheetsPreview", "sheetsPublish"]) {
      await assert.rejects(request({ action, size: 1 }, admin), { status: 400 });
    }
    await assert.rejects(post({ action: "sheetsPrepare", size: 1 }, reader), { status: 403 });
    await assert.rejects(post({ action: "sheetsPrepare", size: 1 }, admin, "other"), { status: 403 });
    await assert.rejects(post({ action: "sheetsPrepare", size: 10485761 }), { status: 400 });
    const bad = await prepare({ ...snapshot("2026-11-28T08:00:00+08:00"), totals: { "2026-11": [2, "0.31", "3000"] } });
    await assert.rejects(inspect(bad.id), { code: "PT409" });
    assert.equal((await sql.query("select id from public.bbm_sheet_sync where id=$1", [bad.id])).rows.length, 0);
    assert.equal(await current(), original);

    const wrong = await prepare({ ...snapshot("2026-11-28T08:00:00+08:00"), workbook_hash: "b".repeat(64) });
    const wrongPreview = await inspect(wrong.id);
    assert.match(wrongPreview.blockedReason, /Workbook berbeda/);
    await assert.rejects(publish(wrongPreview), { code: "PT409" });
    const upload = await prepare(snapshot("2026-11-29T08:00:00+08:00"));
    const preview = await inspect(upload.id);
    assert.equal(preview.currentId, original);
    assert.equal(preview.rows, 2);
    assert.equal(preview.overlap, 1);
    assert.deepEqual(preview.periods, [
      { period: "2026-11", incoming: [2, "0.3", "3000"], current: [0, "0", "0"] },
      { period: "2026-10", incoming: [0, "0", "0"], current: [1, "1", "9000"] }
    ]);
    assert.equal(files.has(upload.path), false);
    const previousDownloads = downloads.length;
    assert.deepEqual(await inspect(upload.id), preview);
    assert.equal(downloads.length, previousDownloads);
    assert.equal(await current(), original);
    assert.equal((await publish(preview)).active, true);
    assert.equal((await publish(preview)).active, true);
    assert.equal(await current(), upload.id);

    const older = await inspect((await prepare(snapshot("2026-11-30T08:00:00+08:00"))).id);
    const newer = await inspect((await prepare(snapshot("2026-12-01T08:00:00+08:00"))).id);
    await publish(older);
    await assert.rejects(publish(newer), { code: "PT409" });
    const checkedAgain = await inspect(newer.id);
    assert.equal(checkedAgain.currentId, older.id);
    await assert.rejects(publish({ ...checkedAgain, overlap: checkedAgain.overlap - 1 }), { code: "PT409" });
    await publish(checkedAgain);
    assert.equal(await current(), newer.id);
    await assert.rejects(publish(preview), { code: "PT409" });
    const { rows: [verified] } = await sql.query(
      "select count(*)::int as rows, sum(cost)::text as cost from public.bbm_sheet_rows where sync_id=$1", [newer.id]);
    assert.deepEqual(verified, { rows: 2, cost: "3000" });
  } finally {
    await sql.close();
  }
});
