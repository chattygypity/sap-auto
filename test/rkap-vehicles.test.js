import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { rkapRequest } from "../api/rkap.js";
import { blankPlan } from "../server/rkap-workbook.js";

const migrations = new URL("../supabase/migrations/", import.meta.url);
const production = "4102300000";
const maintenance = "4102400000";

test("vehicle allocation follows the parent budget and closes preserve the mapping by date", async t => {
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
    "('iw29','4102300000','Produksi','','2025-01-01',null)," +
    "('iw29','4102400000','Pemeliharaan','','2025-01-01',null)");
  const vehicles = [
    {key:"V-A",plate:"DD 10 ST",type:"Pool"},
    {key:"V-B",plate:"DD 20 ST",type:"Unit"},
    {key:"V-C",plate:"DD 30 ST",type:"Cadangan"},
    {key:"V-D",plate:"DD 10 ST",type:"Duplikat"},
    {key:"V-X",plate:"DD XXXX ST",type:"Sementara"}
  ];
  await db.query("insert into public.bbm_sheet_sync values ($1,'iw29',$2,'2025-04-01T01:00:00Z',8,$3,'2025-03-01',now())",
    [snap,"d".repeat(64),JSON.stringify({vehicles})]);
  await db.query("insert into public.bbm_sheet_current values ('iw29',$1)",[snap]);
  await db.exec("insert into public.admin_master_sources(source) values('iw29'); " +
    "insert into public.admin_master_records(source,kind,domain,code,name,detail) "+
    "values('iw29','vehicles','BBM','V-ADMIN','DD 55 ST','Armada baru')");
  const sourceRows = [
    ["2025-01-10","DD-10 ST","Produksi",50],
    ["2025-01-25","DD 11 ST","Produksi",40],
    ["2025-01-12","DD 10 ST","Pemeliharaan",20],
    ["2025-01-15","DD 20 ST","Produksi",30],
    ["2025-01-17","DD 30 ST","Produksi",10],
    ["2025-01-18","","Produksi",5],
    ["2025-01-22","DD XXXX ST","Produksi",6],
    ["2025-01-23","DD 88 ST","Produksi",5]
  ];
  for (const [index,[date,plate,dept,liters]] of sourceRows.entries()) {
    await db.query("insert into public.bbm_sheet_rows values " +
      "($1,$2,$3,$4,$5,'00011','Pool',$6,'Dinas','Pertamax',$7,$7::numeric*16300,$8,'APPR','SAP')",
      [snap,index+3,"trx-"+index,date,String(index+1).padStart(6,"0"),dept,liters,plate]);
  }
  await db.query("insert into public.bbm_realizations(source,request_id,actor_id,updated_by,status,origin,day,notif,sap_order,"+
    "sap_status,requester,unit,dept,category,fuel,liters,rate,rate_since,driver,plate,vehicle_type,destination,note) "+
    "values('iw29',$1,$2,$2,'SAP_MENYUSUL','Manual','2025-01-15','000001',null,'','User','Pool','Produksi',"+
    "'Dinas','Pertamax',8,16000,'2025-01-01','','DD10ST','Pool','Tujuan','')",[randomUUID(),planner]);
  await db.exec("set role authenticated");
  await assert.rejects(db.query("select * from public.rkap_vehicle_allocations"),/permission denied/);
  await assert.rejects(db.query("select * from public.rkap_vehicle_period_facts"),/permission denied/);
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
    const req = {method:body?"POST":"GET",url:"/api/rkap?"+new URLSearchParams(query),
      headers:{authorization:"Bearer "+actor},body};
    const res = {setHeader(){},status(){return this;},json(value){return value;},send(value){return value;}};
    return rkapRequest(req,res,adapter,source);
  }
  const get = (actor,view,input) => request(actor,{query:{view,...input}});
  const post = (actor,action,input) => request(actor,{body:{action,...input}});
  const errorCode = code => error => error?.code===code || error?.status===Number(code.slice(2));
  const register = (master,plate,fields={}) =>
    post(planner,"vehicle-plate",{operation:"add",master,plate,from:"2025-01-01",...fields});
  const allocate = (id,revision,rows,fields={}) =>
    post(planner,"vehicle-save",{id,revision,rows,month:1,unit:production,fuel:"PERTAMAX",...fields});
  const plan = (actor,id,fields={}) => get(actor,"vehicle-plan",{id,month:1,unit:production,fuel:"PERTAMAX",...fields});
  const kpi = (filters={}) => get(reader,"vehicle-kpi",{month:"2025-01",lane:"sheets",...filters});
  const preview = () => get(finance,"close-preview",{month:"2025-01",lane:"sheets"});
  const close = token => post(finance,"close-month",{month:"2025-01",lane:"sheets",token,
    reconciled:true,reason:"Penutupan kendaraan uji"});

  const master = await get(planner,"vehicle-master");
  assert.equal(master.candidates.filter(row => row.plate_count>1).length,2);
  assert.ok(master.candidates.some(row => row.master_key==="V-ADMIN" && row.label==="Armada baru"));
  await assert.rejects(get(outsider,"vehicle-master"),errorCode("PT403"));
  await assert.rejects(post(reader,"vehicle-plate",{operation:"add",master:"V-A",plate:"DD 10 ST",from:"2025-01-01"}),
    errorCode("PT403"));
  const alias = await register("V-A","DD 10 ST");
  await assert.rejects(register("V-D","DD.10-ST"),errorCode("PT409"));
  await assert.rejects(register("V-X","DD XXXX ST"),errorCode("PT400"));
  const b = (await register("V-B","DD 20 ST")).vehicle_id;
  const c = (await register("V-C","DD 30 ST")).vehicle_id;
  const a = alias.vehicle_id;

  const draft = await post(planner,"create",{year:2025});
  await assert.rejects(plan(reader,draft.id),errorCode("PT404"));
  await assert.rejects(allocate(draft.id,draft.revision,[{vehicle_id:a,liters:10}]),errorCode("PT409"));
  const lines = blankPlan(draft.catalog).map(row => ({...row,rate:row.fuel==="PERTAMAX"?16300:24200,
    liters:[production,maintenance].includes(row.unit_code)&&row.fuel==="PERTAMAX"?100:0}));
  const base = await post(planner,"save",{id:draft.id,revision:draft.revision,admin_pct:.07,lines});
  await assert.rejects(allocate(draft.id,base.revision,[{vehicle_id:a,liters:100.01}]),errorCode("PT409"));
  await assert.rejects(allocate(draft.id,base.revision,[{vehicle_id:a,liters:1},{vehicle_id:a,liters:2}]),errorCode("PT400"));
  const first = await allocate(draft.id,base.revision,[{vehicle_id:a,liters:60},{vehicle_id:b,liters:0}]);
  assert.equal(first.remaining,40);
  await assert.rejects(allocate(draft.id,base.revision,[]),errorCode("PT409"));
  const saved = await allocate(draft.id,first.revision,[{vehicle_id:a,liters:25}],{unit:maintenance});
  const reduced = lines.map(row => row.month===1&&row.unit_code===production&&row.fuel==="PERTAMAX" ?
    {...row,liters:50} : row);
  await assert.rejects(post(planner,"save",{id:draft.id,revision:saved.revision,admin_pct:.07,lines:reduced}),errorCode("PT409"));
  const persisted = await plan(planner,draft.id);
  assert.equal(persisted.liters,100);
  assert.equal(persisted.rows.length,2);
  assert.equal(persisted.revision,saved.revision);
  const submitted = await post(planner,"submit",{id:draft.id,revision:saved.revision});
  const published = await post(finance,"publish",{id:draft.id,revision:submitted.revision,reason:"Uji pagu"});
  assert.equal((await plan(reader,published.id)).allocated,60);
  await assert.rejects(allocate(published.id,published.revision,[]),errorCode("PT409"));

  const prepared = await preview();
  const replacement = await post(planner,"vehicle-plate",{operation:"replace",vehicle:a,previous:alias.id,
    plate:"DD 11 ST",from:"2025-01-20"});
  assert.equal(replacement.vehicle_id,a);
  await assert.rejects(close(prepared.token),errorCode("PT409"));
  const opened = await kpi({fuel:"PERTAMAX"});
  assert.equal(opened.state,"open");
  assert.equal(opened.totals.liters,166);
  assert.equal(opened.totals.count,8);
  assert.equal(opened.totals.unresolved,3);
  const pool = opened.vehicles.filter(row => row.vehicle_id===a);
  assert.equal(pool.length,2);
  const poolProd = pool.find(row => row.unit_code===production);
  assert.equal(poolProd.liters,90);
  assert.equal(poolProd.allocation_liters,60);
  assert.equal(poolProd.allocation_cost,978000);
  assert.match(poolProd.plate,/DD 10 ST, DD 11 ST/);
  assert.equal(opened.vehicles.find(row => row.vehicle_id===b).allocation_liters,0);
  assert.equal(opened.vehicles.find(row => row.vehicle_id===c).allocation_liters,null);
  assert.ok(opened.vehicles.some(row => row.vehicle_mapping==="missing_plate"));
  assert.ok(opened.vehicles.some(row => row.vehicle_mapping==="invalid_plate"));
  assert.ok(opened.vehicles.some(row => row.vehicle_mapping==="unmapped_plate"));
  const total = opened.balances.find(row => row.unit_code===production);
  assert.equal(total.allocated_liters+total.unallocated_liters,total.liters);
  assert.equal(total.allocated_cost+total.unallocated_cost,total.rupiah);
  const filtered = await kpi({vehicle:a});
  assert.equal(filtered.detail_count,3);
  assert.equal(filtered.totals.liters,110);
  assert.equal((await kpi({vehicle:"unresolved"})).detail_count,3);
  const pilot = await kpi({lane:"pilot",vehicle:a});
  assert.equal(pilot.totals.liters,8);
  assert.equal(pilot.rows[0].vehicle_mapping,"matched");
  assert.equal(pilot.rows[0].status,"SAP_MENYUSUL");
  const csv = await kpi({vehicle:a,format:"csv",fingerprint:filtered.fingerprint});
  assert.match(csv,/"978000"/);
  assert.match(csv,/"Pagu departemen"/);
  const transactionCsv = await kpi({vehicle:a,format:"transactions",fingerprint:filtered.fingerprint});
  assert.match(transactionCsv,/"'000001"/);
  assert.doesNotMatch(transactionCsv,/"'000004"/);
  const closed = await close((await preview()).token);
  assert.equal(closed.revision,1);
  assert.equal((await kpi()).frozen,true);

  const revision = await post(planner,"create",{year:2025,parent:published.id});
  const copied = await plan(planner,revision.id);
  assert.equal(copied.allocated,60);
  assert.equal(copied.rows.find(row => row.vehicle_id===a).plate,"DD 11 ST");
  const proposal = await get(planner,"vehicle-suggestion",{id:revision.id,month:2,unit:production,fuel:"PERTAMAX",
    history:"2025-01",lane:"sheets"});
  assert.equal(proposal.historic_liters,146);
  assert.equal(proposal.rows.length,3);
  assert.equal(proposal.rows.find(row => row.vehicle_id===a).liters,61.643835616);
  assert.ok(proposal.remaining>10);
  assert.equal((await plan(planner,revision.id,{month:2})).allocated,0);

  await db.exec("reset role");
  await db.query("update public.bbm_sheet_rows set liters=51 where sync_id=$1 and sheet_row=3",[snap]);
  await db.exec("set role service_role");
  await post(planner,"vehicle-plate",{operation:"replace",vehicle:a,previous:replacement.id,plate:"DD 12 ST",from:"2025-01-24"});
  const frozen = await kpi({vehicle:a});
  assert.equal(frozen.totals.liters,110);
  assert.equal(frozen.rows.find(row => row.id==="trx-1").vehicle_id,a);
  const revised = await close((await preview()).token);
  assert.equal(revised.revision,2);
  assert.equal((await kpi({vehicle:a})).totals.liters,71);
  assert.equal((await kpi({close:closed.id,vehicle:a})).totals.liters,110);

  // This fixture represents a close created before the vehicle snapshot was available.
  await db.exec("reset role");
  await db.query("delete from public.rkap_vehicle_period_facts where close_id=$1",[closed.id]);
  await db.exec("set role service_role");
  const priorFormat = await kpi({close:closed.id});
  assert.equal(priorFormat.frozen,false);
  assert.equal(priorFormat.totals.liters,166);
  assert.ok(priorFormat.rows.every(row => row.vehicle_mapping==="before_vehicle_close" && row.vehicle_id==null));
});
