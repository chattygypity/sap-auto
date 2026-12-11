import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import ExcelJS from "exceljs";
import { adminDataRequest } from "../api/admin-data.js";
import { masterWorkbook, readMasterWorkbook } from "../server/admin-master-data.js";

const folder = new URL("../supabase/migrations/", import.meta.url);
const admin = randomUUID();
const driver = randomUUID();
const source = "fixture";

test("Excel round-trip mempertahankan kode teks dan menolak formula", async () => {
  const bytes = await masterWorkbook([{ id: admin, revision: 4, active: true, domain: "IW29",
    kind: "costCenters", code: "000123", name: "Contoh", parent_code: "U-1" }], ["costCenters"]);
  const result = await readMasterWorkbook(bytes.toString("base64"), "upsert");
  assert.equal(result.errors.length, 0);
  assert.deepEqual(result.changes[0], { action: "edit", kind: "costCenters", domain: "IW29",
    id: admin, revision: 4, row: 2, code: "000123", name: "Contoh", detail: "", parentCode: "U-1" });
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes);
  workbook.getWorksheet("Cost Center").getCell("D2").value = { formula: "1+1", result: 2 };
  await assert.rejects(readMasterWorkbook(Buffer.from(await workbook.xlsx.writeBuffer()).toString("base64"), "upsert"),
    /memuat rumus/);
});

test("master pilot menjaga lookup, menolak konflik, dan menerapkan batch secara atomik", async () => {
  const db = new PGlite();
  async function value(query, parameters = []) {
    return (await db.query(query, parameters)).rows[0]?.value;
  }
  const batch = (rows, apply = true, request = randomUUID(), actor = admin) => value(
    "select public.admin_master_batch($1,$2,$3,$4,$5) value", [source, actor, request, JSON.stringify(rows), apply]);
  const list = () => value("select public.admin_master_list($1,$2) value", [source, admin]);
  const add = (kind, code, name, parentCode) => ({ action: "add", domain: "IW29", kind, code, name, parentCode });
  const change = (old, action, fields = {}) => ({ action, kind: old.kind, code: old.code, name: old.name,
    domain: old.domain, id: old.id, revision: old.revision, parentCode: old.parent_code, ...fields });

  try {
    await db.exec("create role anon; create role authenticated; create role service_role bypassrls; " +
      "create schema auth; create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,invited_at timestamptz,banned_until timestamptz,is_anonymous boolean default false); " +
      "create schema storage; create table storage.buckets(id text primary key,name text,public bool,file_size_limit int,allowed_mime_types text[]);");
    for (const file of (await readdir(folder)).filter(file => file.endsWith(".sql")).sort()) {
      await db.exec(await readFile(new URL(file, folder), "utf8"));
    }
    await db.query("insert into auth.users(id) values($1),($2)", [admin,driver]);
    await db.query("insert into public.admin_data_members(source,user_id) values($1,$2)", [source,admin]);
    await db.query("insert into public.odo_members(source,user_id,driver_name,admin,active) values($1,$2,'Driver Lama',false,true)",
      [source,driver]);
    const snapshot = randomUUID();
    const catalog = { vehicles: [{key:"DD01",plate:"DD 01",type:"Mobil"}], drivers: [{name:"Driver Lama"}],
      units: [{unit:"Sarana",dept:"Operasi"}], rates: [], mapping: [] };
    await db.query("insert into public.bbm_sheet_sync(id,source,workbook_hash,captured_at,expected_rows,catalog,report_month,published_at)" +
      " values($1,$2,$3,now(),1,$4,'2026-12-01',now())", [snapshot,source,"0".repeat(64),JSON.stringify(catalog)]);
    await db.query("insert into public.bbm_sheet_current(source,sync_id) values($1,$2)", [source,snapshot]);
    await db.query("insert into public.iw29_cost_centers(cost_center,unit,dept) values('900','Sarana','Operasi SAP')");
    await db.query("insert into public.odo_trips(source,id,driver_id,driver_name,vehicle_id,plate,destination,status)" +
      " values($1,$2,$3,'Driver Lama','DD01','DD 01','Uji','WAITING')", [source,randomUUID(),driver]);

    await db.exec("set role service_role");
    assert.equal((await list()).initialized, false);
    await db.query("select public.admin_master_seed($1)", [source]);
    assert.equal((await list()).operational, false);
    const initial = (await list()).rows;
    assert.equal(initial.length, 7);
    assert.equal(await value("select unit value from public.master_cost_centers($1) where cost_center='900'", [source]), "Sarana");
    assert.equal(await value("select id value from public.odo_vehicles($1)", [source]), "DD01");
    const existingVehicle = initial.find(row => row.kind === "vehicles");
    const existingDriver = initial.find(row => row.kind === "drivers");
    assert.match((await batch([change(existingVehicle, "archive")])).rows[0].message, /penugasan atau perjalanan/);
    assert.match((await batch([change(existingDriver, "archive")])).rows[0].message, /akun odometer/);

    const rows = [add("costCenters","000123","Contoh","U-NEW"), add("units","U-NEW","Unit Baru","D-NEW"),
      add("departments","D-NEW","Dept Baru")];
    await assert.rejects(batch(rows, true, randomUUID(), driver), /Akses Administrasi/);
    const preview = await batch(rows, false);
    assert.equal(preview.errors, 0);
    assert.equal(preview.applied, false);
    assert.equal((await list()).rows.length, initial.length);
    const invalid = await batch([...rows, add("costCenters","00123","Tumpang tindih","U-NEW")]);
    assert.equal(invalid.applied, false);
    assert.equal((await list()).rows.length, initial.length);

    const request = randomUUID();
    assert.equal((await batch(rows, true, request)).applied, true);
    assert.equal((await batch(rows, true, request)).alreadyApplied, true);
    assert.equal(await value("select dept value from public.master_cost_centers($1) where cost_center='123'", [source]), undefined);
    await db.query("update public.admin_master_sources set catalog_enabled=true where source=$1", [source]);
    assert.equal((await list()).operational, true);
    assert.equal(await value("select dept value from public.master_cost_centers($1) where cost_center='123'", [source]), "Dept Baru");
    const newDept = (await list()).rows.find(row => row.code === "D-NEW");
    assert.equal((await batch([change(newDept, "archive")])).errors, 1);
    assert.equal((await batch([change(newDept, "edit", {name:"Dept Baru Direvisi"})])).applied, true);
    assert.match((await batch([change(newDept, "edit", {name:"Versi lama"})])).rows[0].message, /Versi sudah berubah/);
    assert.equal(await value("select dept value from public.master_cost_centers($1) where cost_center='123'", [source]), "Dept Baru Direvisi");
    assert.equal(await value("select plate value from public.odo_trips where source=$1", [source]), "DD 01");

    const [newVehicle] = (await batch([{action:"add",kind:"vehicles",domain:"BBM",code:"DD02",name:"DD 02"}])).rows;
    const created = (await list()).rows.find(row => row.id === newVehicle.id);
    assert.equal((await batch([change(created,"archive")])).applied, true);
    let archived = (await list()).rows.find(row => row.id === newVehicle.id);
    assert.equal((await batch([change(archived,"restore")])).applied, true);
    const restored = (await list()).rows.find(row => row.id === newVehicle.id);
    assert.equal((await batch([change(restored,"archive")])).applied, true);
    archived = (await list()).rows.find(row => row.id === newVehicle.id);
    assert.equal((await batch([change(archived,"delete")])).applied, true);
    assert.equal((await list()).rows.some(row => row.id === newVehicle.id), false);
    const history = await value("select public.admin_master_history($1,$2,$3) value", [source,admin,newVehicle.id]);
    assert.equal(history.length, 5);

    const apiClient = {
      auth: { getUser: async () => ({ data: { user: { id: admin } } }) },
      rpc: async (name, params) => {
        const values = Object.values(params).map(item => Array.isArray(item) ? JSON.stringify(item) : item);
        const args = values.map((_, index) => "$" + (index + 1)).join(",");
        try {
          return { data: await value("select public." + name + "(" + args + ") value", values) };
        } catch (error) {
          return { error };
        }
      }
    };
    const requestMaster = (query, body) => adminDataRequest({
      method: body ? "POST" : "GET", url: "/api/admin-data?kind=master" + query,
      headers: { authorization: "Bearer test-user" }, body
    }, apiClient, source);
    const exported = await requestMaster("&entity=units&domain=IW29&state=active&search=U-NEW&export=filtered");
    const edited = new ExcelJS.Workbook();
    await edited.xlsx.load(exported.workbook);
    assert.equal(edited.getWorksheet("Unit Kerja").rowCount, 2);
    edited.getWorksheet("Unit Kerja").getCell("E2").value = "Unit Baru dari Excel";
    const upload = { workbook: Buffer.from(await edited.xlsx.writeBuffer()).toString("base64"),
      requestId: randomUUID(), mode: "upsert" };
    assert.equal((await requestMaster("", { ...upload, action: "masterPreview" })).counts.edit, 1);
    assert.equal(await value("select unit value from public.master_cost_centers($1) where cost_center='123'", [source]), "Unit Baru");
    assert.equal((await requestMaster("", { ...upload, action: "masterApply" })).applied, true);
    assert.equal(await value("select unit value from public.master_cost_centers($1) where cost_center='123'", [source]), "Unit Baru dari Excel");
    assert.equal((await requestMaster("", { ...upload, action: "masterApply" })).alreadyApplied, true);
  } finally {
    await db.close();
  }
});
