import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import ExcelJS from "exceljs";
import { rkapRequest } from "../api/rkap.js";
import { blankPlan, readRkapWorkbook, rkapWorkbook, summarizePlan } from "../server/rkap-workbook.js";
import { HttpError } from "../server/iw29-http.js";

const migration = new URL("../supabase/migrations/20261209154914_rkap_bbm.sql", import.meta.url);
const tinyCatalog = [{ code:"00001234", cost_center:"00001234", label:"Sarana" }];
const fixture = catalog => blankPlan(catalog).map((row, index) =>
  ({ ...row, liters: index ? 0 : 1000.123456789, rate: row.fuel === "PERTAMAX" ? 16300 : 24200 }));

test("XLSX RKAP mempertahankan kode teks, liter desimal, nol, dan posisi kesalahan", async () => {
  const lines = fixture(tinyCatalog);
  const bytes = await rkapWorkbook(2027, tinyCatalog, lines, .07);
  const parsed = await readRkapWorkbook(bytes, 2027, tinyCatalog);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.lines.map(({source_row,...row}) => row), lines);
  assert.equal(parsed.admin_pct, .07);
  assert.equal((await readRkapWorkbook(bytes, 2028, tinyCatalog)).errors[0].cell, "Petunjuk!C6");
  const empty = await readRkapWorkbook(await rkapWorkbook(2027,tinyCatalog), 2027, tinyCatalog);
  assert.ok(empty.errors.some(error => error.cell === "RKAP_BBM!G6"));

  const book = new ExcelJS.Workbook();
  await book.xlsx.load(bytes);
  const plan = book.getWorksheet("RKAP_BBM");
  plan.getCell("G6").value = { formula:"1+1", result:2 };
  plan.getCell("D7").value = "00005678";
  plan.getCell("F7").value = "PERTAMAX";
  const errors = (await readRkapWorkbook(Buffer.from(await book.xlsx.writeBuffer()), 2027, tinyCatalog)).errors;
  assert.ok(errors.some(error => error.cell === "RKAP_BBM!G6" && /rumus/.test(error.message)));
  assert.ok(errors.some(error => error.cell === "RKAP_BBM!D7" && /Cost center/.test(error.message)));
  assert.ok(errors.some(error => error.cell === "RKAP_BBM!B7" && /lebih dari sekali/.test(error.message)));
  assert.ok(errors.some(error => /kombinasi belum ada/.test(error.message)));
});

test("API RKAP menguji draf, tanda terima idempoten, otorisasi, dan publikasi versi", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec("create role anon; create role authenticated; create role service_role bypassrls; " +
    "create schema auth; create table auth.users(id uuid primary key); " +
    "create schema storage; create table storage.buckets(id text primary key,name text,public bool,file_size_limit int,allowed_mime_types text[]);");
  await db.exec(await readFile(migration, "utf8"));
  const [planner, finance, reader, outsider] = Array.from({ length: 4 }, () => randomUUID());
  await db.query("insert into auth.users values($1),($2),($3),($4)", [planner, finance, reader, outsider]);
  await db.query("insert into public.rkap_members values ('iw29',$1,'planner'),('iw29',$2,'approver'),('iw29',$3,'reader')",
    [planner,finance,reader]);
  const bucket = (await db.query("select public from storage.buckets where id='rkap-private'")).rows[0];
  assert.equal(bucket.public,false);
  await db.exec("set role authenticated");
  await assert.rejects(db.query("select * from public.rkap_plan_lines"), /permission denied/);
  await assert.rejects(db.query("select public.rkap_catalog('iw29')"), /permission denied/);
  await db.exec("set role service_role");

  const files = new Map();
  const adapter = {
    auth:{ getUser: async token => ({data:{user:{id:token}}}) },
    storage:{ from: name => {
      assert.equal(name,"rkap-private");
      return {
        createSignedUploadUrl: async path => ({data:{token:path}}),
        download: async path => files.has(path) ? {data:new Blob([files.get(path)])} : {error:{message:"missing"}}
      };
    }},
    rpc: async (_name, args) => {
      try {
        const result = await db.query("select public.rkap_workflow($1,$2,$3,$4) as body",
          [args.p_source,args.p_actor,args.p_action,JSON.stringify(args.p_input)]);
        return {data:result.rows[0].body};
      } catch (error) { return {error}; }
    }
  };
  async function request(actor, options = {}) {
    const {source = "iw29", query = {}, body} = options;
    const req = { method:body ? "POST" : "GET", url:"/api/rkap?" + new URLSearchParams(query),
      headers:actor ? {authorization:"Bearer " + actor} : {}, body };
    const headers = new Map();
    const res = { setHeader:(name,value) => headers.set(name,value), status() { return this; },
      json(value) { return value; }, send(value) { return value; } };
    const result = await rkapRequest(req,res,adapter,source);
    assert.equal(headers.get("Cache-Control"),"private, no-store");
    return result;
  }
  const get = (actor, view, params) => request(actor,{query:{view,...params}});
  const post = (actor, action, input) => request(actor,{body:{action,...input}});
  const update = (actor, action, version, input) => post(actor,action,{id:version.id,revision:version.revision,...input});
  const build = parent => post(planner,"create",{year:2027,parent});
  const rkapError = status => error => error instanceof HttpError && error.status === status || error?.code === "PT" + status;

  await assert.rejects(request(null), rkapError(401));
  assert.equal((await request(outsider)).role,null);
  await assert.rejects(get(outsider,"list",{year:2027}), rkapError(403));
  await assert.rejects(request(planner,{source:"elsewhere",query:{view:"list",year:2027}}), rkapError(403));
  const listed = await get(planner,"list",{year:2027});
  assert.equal(listed.catalog.length,15);
  assert.equal(listed.catalog.filter(row=>row.cost_center == null).length,2);
  const emptyBook = await get(planner,"template",{year:2027});
  assert.ok(Buffer.isBuffer(emptyBook));
  const draft = await build();
  await assert.rejects(get(reader,"version",{id:draft.id}), rkapError(404));
  await assert.rejects(update(planner,"submit",draft), rkapError(400));
  const lines = fixture(listed.catalog);
  const uploaded = await rkapWorkbook(2027,listed.catalog,lines,.07);
  const prepare = async (actor,version) => {
    const result = await update(actor,"upload",version,{name:"rk2027.xlsx",size:uploaded.length});
    files.set(result.path,uploaded);
    return result;
  };
  const first = await prepare(planner,draft);
  const other = await prepare(planner,draft);
  const inspect = (v, upload) => post(planner,"preview",{id:v.id,upload:upload.upload});
  const one = await inspect(draft,first);
  const two = await inspect(draft,other);
  assert.equal(one.id,two.id);
  assert.equal(one.count,360);
  assert.equal(one.summary.liters,summarizePlan(lines,.07).liters);
  assert.equal((await get(planner,"version",{id:draft.id})).lines[0].liters,null);
  const saved = await post(planner,"apply",{id:draft.id,receipt:one.id});
  assert.equal(saved.revision,2);
  assert.equal((await post(planner,"apply",{id:draft.id,receipt:one.id})).already,true);
  const repeated = await inspect(draft,first);
  assert.equal(repeated.already,true);
  assert.equal(repeated.id,one.id);
  await assert.rejects(update(planner,"save",draft,{lines,admin_pct:.07}), rkapError(409));
  const currentDraft = (await get(planner,"version",{id:draft.id})).version;
  const third = await prepare(planner,currentDraft);
  assert.equal((await inspect(currentDraft,third)).id, one.id);
  const approvedInput = lines.map((row,index) => index ? row : {...row,liters:999});
  const edited = await update(planner,"save",currentDraft,{lines:approvedInput,admin_pct:.07});
  const submitted = await update(planner,"submit",edited);
  await assert.rejects(update(planner,"publish",submitted,{reason:"uji"}), rkapError(403));
  const returned = await update(finance,"return",submitted,{reason:"Cek alternatif"});
  const ready = await update(planner,"submit",returned);
  const competing = await update(planner,"submit",await update(planner,"save",await build(),{lines,admin_pct:.07}));
  const started = await Promise.allSettled([
    update(finance,"publish",ready,{reason:"Disetujui"}),
    update(finance,"publish",competing,{reason:"Versi lainnya"})
  ]);
  assert.equal(started.filter(result => result.status === "fulfilled").length,1);
  assert.ok(rkapError(409)(started.find(result => result.status === "rejected").reason));
  const active = started.find(result => result.status === "fulfilled").value;
  const published = await get(reader,"version",{id:active.id});
  assert.equal(published.version.state,"published");
  const editedEvent = published.events.find(event => event.action === "save");
  const changes = await get(reader,"event",{id:active.id,event:editedEvent.id});
  assert.equal(changes.lines.length,360);
  await assert.rejects(get(reader,"event",{id:active.id,event:999999}), rkapError(404));
  const successor = await build(active.id);
  const copied = await get(planner,"version",{id:successor.id});
  assert.deepEqual(copied.lines.map(({source_row,...row})=>row),published.lines.map(({source_row,...row})=>row));
  const superseding = await update(finance,"publish",await update(planner,"submit",successor),{reason:"Revisi disetujui"});
  assert.equal(superseding.state,"published");
  const archived = await get(reader,"version",{id:active.id});
  assert.equal(archived.version.state,"archived");
  assert.equal(archived.lines.length,360);
  assert.equal((await get(reader,"list",{year:2027})).versions.length,2);
  const sums = await db.query("select count(*)::int as n,sum(rupiah)::float8 as cost from public.rkap_plan_lines where version_id=$1",
    [superseding.id]);
  assert.equal(sums.rows[0].n,360);
  assert.equal(sums.rows[0].cost,summarizePlan(copied.lines,.07).cost);

  const oldMaster = await build(superseding.id);
  const pending = await inspect(oldMaster,await prepare(planner,oldMaster));
  await db.exec("reset role; update public.rkap_units set label='Dekom Baru' where source='iw29' and code='4106000000'; set role service_role");
  await assert.rejects(post(planner,"apply",{id:oldMaster.id,receipt:pending.id}), rkapError(409));
  assert.equal((await get(planner,"version",{id:oldMaster.id})).version.revision,oldMaster.revision);
});
