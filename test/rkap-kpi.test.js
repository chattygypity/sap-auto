import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { rkapRequest } from "../api/rkap.js";
import { blankPlan } from "../server/rkap-workbook.js";
import { rkapMetric } from "../shared/rkap-kpi.js";

const migrations = new URL("../supabase/migrations/", import.meta.url);

test("KPI distinguishes zero, missing, open, and fully reconciled data", () => {
  assert.equal(rkapMetric(null,1000,false).percentage,null);
  assert.equal(rkapMetric(0,1000,true).percentage,0);
  assert.equal(rkapMetric(15,0,true).status,"Realisasi pada pagu nol");
  assert.equal(rkapMetric(15,null,true).status,"Belum ada RKAP");
  assert.equal(rkapMetric(110,100,false).status,"Sementara");
  assert.equal(rkapMetric(110,100,true).status,"Melebihi pagu");
  assert.equal(rkapMetric(1050,1000,true).delta,50);
  assert.equal(rkapMetric(17850000,16300000,true).remaining,-1550000);
});

test("KPI reconciles source totals, pins closed values and exports the displayed filters", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec("create role anon; create role authenticated; create role service_role bypassrls; " +
    "create schema auth; create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz," +
    "invited_at timestamptz,banned_until timestamptz,is_anonymous boolean not null default false); " +
    "create schema storage; create table storage.buckets(id text primary key,name text,public bool,file_size_limit int,allowed_mime_types text[]);");
  for (const file of (await readdir(migrations)).filter(value => value.endsWith(".sql")).sort()) {
    await db.exec(await readFile(new URL(file,migrations),"utf8"));
  }
  const [planner,finance,reader,outsider] = Array.from({length:4},() => randomUUID());
  const snap = randomUUID();
  await db.query("insert into auth.users(id) values($1),($2),($3),($4)",[planner,finance,reader,outsider]);
  await db.query("insert into public.rkap_members values ('iw29',$1,'planner'),('iw29',$2,'approver'),('iw29',$3,'reader')",
    [planner,finance,reader]);
  await db.exec("insert into public.rkap_unit_aliases values " +
    "('iw29','4102300000','Produksi lama','','2025-01-01',null)," +
    "('iw29','4102400000','Dept Campuran','','2025-01-01',null)," +
    "('iw29','4102300000','Dept Campuran','Pool','2025-01-01',null)," +
    "('iw29','4102400000','Ambigu','','2025-01-01',null)," +
    "('iw29','4102300000','Ambigu','','2025-02-01',null)");
  await db.query("insert into public.bbm_sheet_sync values ($1,'iw29',$2,'2025-04-01T01:00:00Z',6,'{}','2025-03-01',now())",
    [snap,"c".repeat(64)]);
  await db.query("insert into public.bbm_sheet_current values ('iw29',$1)",[snap]);

  const sheet = [
    [3,"a","2025-01-13","000001","00010","Unit A","Produksi lama","Pertamax",1050,17850000],
    [4,"b","2025-01-14","000002","00011","Unit B","Produksi lama","Dexlite",10,242000],
    [5,"c","2025-01-15","000003","00012","Unit C","Belum dipetakan","Pertamax",20,326000],
    [6,"d","2025-01-17","000004","00013","Pool","Dept Campuran","Solar",30,300000],
    [7,"e","2025-02-01","000005","00014","Unit A","Produksi lama","Pertamax",700,11410000],
    [8,"f","2025-03-02","000006","00015","Unit A","Ambigu","Pertamax",2,32600]
  ];
  for (const row of sheet) await db.query("insert into public.bbm_sheet_rows values " +
    "($1,$2,$3,$4,$5,$6,$7,$8,'Dinas',$9,$10,$11,'DD 1 ST','APPR','SAP')",[snap,...row]);
  await db.query("insert into public.bbm_realizations(source,request_id,actor_id,updated_by,status,origin,day,notif,sap_order,"+
    "sap_status,requester,unit,dept,category,fuel,liters,rate,rate_since,driver,plate,vehicle_type,destination,note) "+
    "values('iw29',$1,$2,$2,'SAP_MENYUSUL','Manual','2025-01-13','000001',null,'','User','Unit A','Produksi lama',"+
    "'Dinas','Pertamax',55,16000,'2025-01-01','','DD 2 ST','Kendaraan','Tujuan','')",[randomUUID(),planner]);
  await db.exec("set role authenticated");
  await assert.rejects(db.query("select * from public.rkap_period_closes"),/permission denied/);
  await assert.rejects(db.query("select public.rkap_actual_facts('iw29','pilot',null,'2025-01-01','2025-02-01')"),/permission denied/);
  await db.exec("set role service_role");

  const adapter = {
    auth:{getUser:async token => ({data:{user:{id:token}}})},
    rpc:async (procedure, parameters) => {
      try {
        const placeholders = Object.keys(parameters).map((key,index) => key + "=>$" + (index+1));
        const result = await db.query("select public."+procedure+"("+placeholders.join(",")+") as data",
          Object.values(parameters).map(value => value && typeof value === "object" ? JSON.stringify(value) : value));
        return {data:result.rows[0].data};
      } catch (error) { return {error}; }
    }
  };
  async function request(actor,{query={},body,source="iw29"}={}) {
    const request = {method:body?"POST":"GET",url:"/api/rkap?"+new URLSearchParams(query),
      headers:{authorization:"Bearer "+actor},body};
    const response = {setHeader(){},status(){return this;},json(value){return value;},send(value){return value;}};
    return rkapRequest(request,response,adapter,source);
  }
  const kpi = (filters={},actor=reader) => request(actor,{query:{view:"kpi",month:"2025-01",lane:"sheets",...filters}});
  const post = (actor,action,data) => request(actor,{body:{action,...data}});
  const closePreview = (month,lane="sheets",actor=finance) =>
    request(actor,{query:{view:"close-preview",month,lane}});
  const close = (month,preview,lane="sheets",options={}) => post(finance,"close-month",
    {month,lane,token:preview.token,reconciled:true,reason:"Rekonsiliasi bulan",...options});
  const errorCode = code => error => error?.code === code || error?.status === Number(code.slice(2));

  async function publish(firstLiter, parent) {
    const draft = await post(planner,"create",{year:2025,parent});
    const lines = blankPlan(draft.catalog).map(row => ({...row,rate:row.fuel==="PERTAMAX"?16300:24200,
      liters:row.unit_code==="4102300000" && row.fuel==="PERTAMAX" ? firstLiter : 0}));
    const saved = await post(planner,"save",{id:draft.id,revision:draft.revision,lines,admin_pct:.07});
    const submitted = await post(planner,"submit",{id:draft.id,revision:saved.revision});
    return post(finance,"publish",{id:draft.id,revision:submitted.revision,reason:"Pagu uji"});
  }

  const before = await kpi();
  assert.equal(before.summary.plan_cost,null);
  assert.equal(before.summary.count,4);
  assert.equal(before.summary.unbudgeted,3);
  await assert.rejects(closePreview("2025-01"),errorCode("PT409"));
  await assert.rejects(kpi({},outsider),errorCode("PT403"));
  await assert.rejects(request(reader,{source:"other",query:{view:"kpi",month:"2025-01"}}),errorCode("PT403"));
  const original = await publish(1000);
  const opened = await kpi();
  assert.equal(opened.summary.state,"open");
  assert.equal(opened.summary.plan_gross,17441000);
  assert.equal(opened.summary.unmapped,1);
  assert.equal(opened.summary.unbudgeted,1);
  assert.equal(opened.summary.zero_budget,1);
  assert.equal(opened.rows.find(row => row.id==="d").unit_code,"4102300000");
  assert.equal(opened.summary.exception_liters,60);
  assert.equal(opened.ytd.through,null);
  const scoped = await kpi({unit:"4102300000",fuel:"PERTAMAX"});
  assert.equal(scoped.summary.liters,1050);
  assert.equal(scoped.departments[0].volume_delta,815000);
  assert.equal(scoped.departments[0].rate_delta,735000);
  assert.equal(rkapMetric(scoped.summary.cost,scoped.summary.plan_cost,false).percentage,17850000/16300000);

  const pilotReport = await request(reader,{query:{view:"kpi",month:"2025-01"}});
  assert.equal(pilotReport.lane,"pilot");
  const operationalReport = await adapter.rpc("bbm_report",{p_source:"iw29",p_lane:"pilot",p_month:"2025-01-01",p_dept:"",
    p_fuel:"",p_category:"",p_offset:0,p_limit:50});
  for (const key of ["count","liters","cost"]) assert.equal(pilotReport.summary[key],operationalReport.data.summary[key]);
  assert.equal(opened.summary.cost,18718000);
  const unmapped = await kpi({exception:"unmapped"});
  assert.equal(unmapped.detail_count,1);
  assert.equal(unmapped.summary.count,4);
  const other = await kpi({month:"2025-03",exception:"unmapped"});
  assert.equal(other.rows[0].mapping,"ambiguous");
  assert.equal((await kpi({unit:"4102400000"})).summary.liters,null);
  const csv = await kpi({unit:"4102300000",fuel:"PERTAMAX",format:"csv",fingerprint:scoped.fingerprint});
  assert.match(csv,/"1000","1050","105","50","-50"/);
  const tx = await kpi({exception:"unmapped",format:"transactions",fingerprint:unmapped.fingerprint});
  assert.match(tx,/"'000003"/);
  assert.doesNotMatch(tx,/"'000001"/);

  await assert.rejects(closePreview("2025-01","sheets",reader),errorCode("PT403"));
  await assert.rejects(closePreview("2099-01"),errorCode("PT409"));
  const pilot = await closePreview("2025-01","pilot");
  assert.equal(pilot.live.pending,1);
  await assert.rejects(close("2025-01",pilot,"pilot"),errorCode("PT409"));
  await close("2025-01",pilot,"pilot",{includePending:true});
  const december = await kpi({month:"2025-12",lane:"pilot",unit:"4102400000"});
  assert.equal(december.summary.state,"open");
  assert.equal(december.ytd.liters,0);
  assert.equal(december.ytd.plan_liters,0);

  const initial = await closePreview("2025-01");
  await assert.rejects(close("2025-01",initial,"sheets",{reconciled:false}),errorCode("PT400"));
  const firstClose = await close("2025-01",initial);
  await assert.rejects(close("2025-01",initial),errorCode("PT409"));
  const jan = await kpi();
  assert.equal(jan.summary.state,"closed");
  assert.equal(jan.summary.close_id,firstClose.id);
  assert.equal(jan.ytd.through,"2025-01-01");
  assert.equal((await kpi({unit:"4102400000"})).summary.liters,0);
  await close("2025-03",await closePreview("2025-03"));
  assert.equal((await kpi({month:"2025-03"})).ytd.through,"2025-01-01");
  await close("2025-02",await closePreview("2025-02"));
  const ytd = (await kpi({month:"2025-03",unit:"4102300000",fuel:"PERTAMAX"})).ytd;
  assert.equal(ytd.through,"2025-03-01");
  assert.equal(ytd.liters,1750);
  assert.equal(ytd.plan_liters,3000);
  assert.equal(ytd.annual_liters,12000);

  // Simulate a new source correction and a new published RKAP after January was closed.
  await db.exec("reset role");
  await db.query("update public.bbm_sheet_rows set liters=1000 where sync_id=$1 and sheet_row=3",[snap]);
  await db.exec("update public.rkap_unit_aliases set unit_code='4102400000' where source='iw29' and actual_department='Produksi lama'");
  await db.exec("set role service_role");
  const successor = await publish(2000,original.id);
  const old = await kpi();
  assert.equal(old.summary.version_id,original.id);
  assert.equal(old.summary.liters,1110);
  assert.equal(old.rows.find(row => row.id==="a").unit_code,"4102300000");
  const alternate = await kpi({version:successor.id});
  assert.equal(alternate.summary.plan_liters,2000);
  assert.equal(alternate.summary.liters,1110);
  await assert.rejects(kpi({format:"csv",fingerprint:opened.fingerprint}),errorCode("PT409"));
  const revised = await close("2025-01",await closePreview("2025-01"));
  assert.equal(revised.revision,2);
  assert.equal((await kpi()).summary.liters,1060);
  const archived = await kpi({close:firstClose.id});
  assert.equal(archived.summary.version_id,original.id);
  assert.equal(archived.summary.liters,1110);
  assert.equal(archived.closes.length,2);
});
