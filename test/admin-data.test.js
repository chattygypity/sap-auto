import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { adminDataRequest } from "../api/admin-data.js";

const folder = new URL("../supabase/migrations/", import.meta.url);
const id = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const [admin, reviewer, batch, otherBatch, trip, assignment, sync] = [1, 2, 3, 4, 5, 6, 7].map(id);
const snapshot = "a".repeat(32);
const source = "test-admin";

test("Admin Data membaca inventaris dan relasi satu dataset tanpa mengubah data", async () => {
  const sql = new PGlite();
  try {
    await sql.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth; create table auth.users(id uuid primary key);
      create schema storage;
      create table storage.buckets(id text primary key,name text,public bool,file_size_limit int,allowed_mime_types text[]);
    `);
    for (const file of (await readdir(folder)).filter((file) => file.endsWith(".sql")).sort()) {
      await sql.exec(await readFile(new URL(file, folder), "utf8"));
    }
    await sql.exec(`
      insert into auth.users values ('${admin}'),('${reviewer}');
      insert into public.admin_data_members values ('${source}','${admin}');
      insert into public.iw29_members values ('${reviewer}','reviewer');
      insert into public.odo_members(source,user_id,driver_name,admin)
        values ('${source}','${reviewer}','Pengemudi Uji',true);
      insert into public.iw29_imports(id,source,sha256,file_name,object_path,selected_on,exported_at)
        values ('${batch}','${source}',repeat('a',64),'demo.xlsx','a.xlsx','2026-12-07',now()),
          ('${otherBatch}','other',repeat('a',64),'privat.xlsx','b.xlsx','2026-12-07',now());
      insert into public.iw29_imports(source,sha256,file_name,object_path,selected_on,exported_at)
        select '${source}',repeat(md5(n::text),2),n||'.xlsx',n||'.xlsx','2026-12-06',now()
        from generate_series(1,25) n;
      insert into public.iw29_snapshots(source,snapshot_key,import_id,exported_at,row_number,notif,valid_notif,status,indication,reason,data)
        values ('${source}','${snapshot}','${batch}',now(),1,'000042',true,'SIAP',true,'','{"order":"00042"}'),
          ('${source}',repeat('b',32),'${batch}',now(),2,'000042',true,'TINJAU',true,'','{}');
      insert into public.bbm_requests(source,notif,request_type,snapshot_key,processed_by)
        values ('${source}','000042','POOL','${snapshot}','${reviewer}');
      insert into public.odo_assignments(source,id,driver_id,vehicle_id,plate,status)
        values ('${source}','${assignment}','${reviewer}','V1','DD 1','APPROVED');
      insert into public.odo_trips(source,id,driver_id,driver_name,vehicle_id,plate,destination,start_at,bbm_notif,assignment_id,assigned_at)
        values ('${source}','${trip}','${reviewer}','Pengemudi Uji','V1','DD 1','Lokasi uji','2026-12-06T16:00:00Z',
          '000042','${assignment}','2026-12-06T14:00:00Z');
      insert into public.odo_photos(source,trip_id,stage,upload_id,captured_at,digest,context_digest,stored_at)
        values ('${source}','${trip}','start','${id(8)}',now(),repeat('a',64),repeat('b',64),now()),
          ('${source}','${trip}','end','${id(9)}',now(),repeat('c',64),null,null);
      insert into public.bbm_realizations(source,request_id,actor_id,updated_by,status,origin,day,notif,sap_order,
        sap_status,requester,unit,dept,category,fuel,liters,rate,rate_since,note,version_snapshot,odo_trip_id,odo_trip_revision)
        values ('${source}','${id(10)}','${reviewer}','${reviewer}','DISETUJUI','SAP','2026-12-07','000042','00042',
          'APPR','Uji','Uji','Operasi','Dinas','Solar',10,1000,'2026-12-01','','${snapshot}','${trip}',1);
      insert into public.bbm_sheet_sync(id,source,workbook_hash,captured_at,expected_rows,catalog,report_month)
        values ('${sync}','${source}',repeat('d',64),now(),1,'{}','2026-12-01');
      insert into public.bbm_sheet_current values ('${source}','${sync}');
      insert into public.bbm_sheet_rows values ('${sync}',3,'bbm-1','2026-12-01','000099','00042',
        'Uji','Operasi','Dinas','Solar',10,10000,'DD 1','APPR','Manual');
      set role authenticated;
    `);
    await assert.rejects(sql.query("select public.admin_data_preview($1,$2,'imports',null,null,0,null)", [source, admin]),
      { code: "42501" });
    await assert.rejects(sql.query("select * from public.admin_data_members"), { code: "42501" });
    await sql.exec("set role service_role");
    await assert.rejects(sql.query("insert into public.admin_data_members values ($1,$2)", [source, reviewer]), { code: "42501" });
    const db = {
      auth: { getUser: async (token) => ({ data: { user: { id: token } } }) },
      from(table) {
        const filters = {};
        return {
          select() { return this; },
          eq(key, value) { filters[key] = value; return this; },
          async maybeSingle() {
            assert.equal(table, "admin_data_members");
            return { data: (await sql.query("select user_id from public.admin_data_members where source=$1 and user_id=$2",
              [filters.source, filters.user_id])).rows[0] };
          }
        };
      },
      async rpc(name, args) {
        assert.equal(name, "admin_data_preview");
        const { rows } = await sql.query("select public.admin_data_preview($1,$2,$3,$4,$5,$6,$7) as payload", Object.values(args));
        return { data: rows[0].payload };
      }
    };
    const request = (query = "", actor = admin, method = "GET", dataset = source) => adminDataRequest({
      method, url: "/api/admin-data" + query, headers: actor ? { authorization: "Bearer " + actor } : {}
    }, db, dataset);
    await assert.rejects(request("", ""), { status: 401 });
    await assert.rejects(request("", admin, "POST"), { status: 405 });
    assert.deepEqual(await request(), { allowed: true });
    assert.deepEqual(await request("", reviewer), { allowed: false });
    await assert.rejects(request("?kind=imports", reviewer), { code: "PT403" });
    await assert.rejects(request("?kind=imports", admin, "GET", "other"), { code: "PT403" });
    await assert.rejects(request("?kind=imports&id=" + otherBatch), { code: "PT404" });
    await assert.rejects(request("?kind=trips&from=2026-02-30"), { status: 400 });
    await assert.rejects(request("?kind=trips&from=2026-12-07&to=2026-12-06"), { status: 400 });
    const first = await request("?kind=imports&source=other");
    assert.equal(first.rows[0].label, "demo.xlsx");
    assert.equal(first.rows.length, 25);
    assert.equal(first.more, true);
    assert.equal((await request("?kind=imports&page=1")).rows.length, 1);
    const impact = await request("?kind=imports&id=" + batch);
    assert.deepEqual(impact.counts, {
      versions: 2, notifications: 1, currentCandidates: 1, exportJobs: 0, requests: 1, trips: 1,
      openTrips: 1, photos: 2, pendingPhotos: 1, tripEvents: 0, realizations: 1, sheetRows: 1
    });
    assert.equal(impact.realizations[0].notif, "000042");
    const tripList = await request("?kind=trips&from=2026-12-07&to=2026-12-07");
    assert.equal(tripList.rows[0].id, trip);
    const tripImpact = await request("?kind=trips&id=" + trip);
    assert.equal(tripImpact.counts.versions, 0);
    assert.equal(tripImpact.counts.requests, 1);
    assert.equal(tripImpact.counts.realizations, 1);
    assert.equal(tripImpact.target.day, "2026-12-07");

    await sql.exec("reset role");
    await sql.query("delete from public.admin_data_members where source=$1 and user_id=$2", [source, admin]);
    await sql.exec("set role service_role");
    await assert.rejects(request("?kind=trips&id=" + trip), { code: "PT403" });
  } finally {
    await sql.close();
  }
});
