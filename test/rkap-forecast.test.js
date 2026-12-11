import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { buildRkapForecast } from "../server/rkap-forecast-model.js";
import { blankPlan } from "../server/rkap-workbook.js";
import { rkapRequest } from "../api/rkap.js";

const unit = "4102300000";
const fuel = "PERTAMAX";
const months = ["2025-08-01","2025-09-01","2025-10-01","2025-11-01"];
const near = (a,b) => assert.ok(Math.abs(a-b)<1e-6,a+" vs "+b);
const assumption = (month,days,activity=null,tariff=null) => ({month,observed_days:days,planned_activity:activity,tariff,revision:1});

test("forecast keeps holdout values out of fit, separates price and activity, and exposes missing inputs", () => {
  const history = months.map((month,i)=>({month,liters:[100,200,300,500][i],cost:[1000,4000,9000,20000][i],revision:1}));
  const inputs = months.map((month,i)=>assumption(month,[10,10,20,25][i]));
  inputs.push(...Array.from({length:12},(_,i)=>assumption("2026-"+String(i+1).padStart(2,"0")+"-01",
    null,i===0?10:0,i===0?16000:null)));
  const raw = {year:2026,cutoff:"2025-12-01",lane:"sheets",unit,fuel,vehicle:null,history,inputs,budget:[]};
  const result = buildRkapForecast(raw);
  assert.equal(result.validated,true);
  assert.deepEqual(result.calibration.months,months.slice(1));
  const [check] = result.backtest.rows;
  assert.deepEqual(check.training,months.slice(0,3));
  assert.equal(check.forecast_liters,375);
  near(check.forecast_cost,8750);
  assert.equal(result.backtest.liters.mae,125);
  assert.equal(result.backtest.liters.bias,-125);
  near(result.backtest.liters.wape,.25);
  near(result.backtest.cost.bias,-11250);
  assert.equal(result.months[0].tariff_source,"assumption");
  near(result.months[0].liters,1000/55*10);
  near(result.months[0].cost,1000/55*10*16000);
  assert.equal(result.months[1].status,"zero_plan");
  assert.equal(result.months[1].liters,0);
  assert.equal(result.annual.liters,result.months[0].liters);
  assert.equal(buildRkapForecast({...raw,history:history.slice(0,3)}).months[0].status,"insufficient_history");
  const missing = buildRkapForecast({...raw,inputs:inputs.filter(row=>row.month!=="2026-02-01")});
  assert.equal(missing.months[1].status,"missing_activity");
  assert.equal(missing.annual.liters,null);
  const cut = buildRkapForecast({...raw,cutoff:"2026-02-01",history:[...history,
    {month:"2026-02-01",liters:35,cost:2000,revision:2}]});
  assert.equal(cut.months[0].status,"missing_actual");
  assert.equal(cut.months[1].liters,35);
  assert.equal(cut.months[1].close_revision,2);
  assert.equal(cut.annual.months_actual,1);
  assert.equal(cut.annual.liters,null);
});

test("per-km model requires verified paired volume, mapped activity, and separate holdout", () => {
  const history = months.map(month=>({month,liters:10,cost:163000,km:100,paired_liters:10,trips:1,
    unmapped_liters:0,has_vehicle_snapshot:true,has_odometer_snapshot:true,revision:1}));
  const raw = {year:2026,cutoff:"2025-12-01",lane:"pilot",unit,fuel,vehicle:randomUUID(),history,
    inputs:[assumption("2026-01-01",null,150)],budget:[{month:1,liters:12,cost:195600}]};
  const result = buildRkapForecast(raw);
  assert.equal(result.validated,true);
  assert.equal(result.calibration.liters_per_activity,.1);
  assert.equal(result.months[0].liters,15);
  assert.equal(result.months[0].cost,244500);
  assert.equal(result.months[0].tariff_source,"history");
  assert.equal(result.months[0].plan_liters,12);
  assert.equal(result.backtest.cost.wape,0);
  for (const invalid of [{paired_liters:8},{unmapped_liters:1},{has_odometer_snapshot:false}]) {
    const changed = {...raw,history:[...history.slice(0,3),{...history[3],...invalid}]};
    const unready = buildRkapForecast(changed);
    assert.equal(unready.validated,false);
    assert.equal(unready.months[0].liters,null);
    assert.equal(unready.history[3].eligible,false);
  }
});

test("forecast RPC uses closed evidence and planner assumptions, including verified odometer revisions", async t => {
  const db = new PGlite();
  t.after(()=>db.close());
  await db.exec("create role anon; create role authenticated; create role service_role bypassrls; " +
    "create schema auth; create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz," +
    "invited_at timestamptz,banned_until timestamptz,is_anonymous boolean not null default false); " +
    "create schema storage; create table storage.buckets(id text primary key,name text,public bool,file_size_limit int,allowed_mime_types text[]);");
  const migrations = new URL("../supabase/migrations/",import.meta.url);
  for (const file of (await readdir(migrations)).filter(name=>name.endsWith(".sql")).sort()) {
    await db.exec(await readFile(new URL(file,migrations),"utf8"));
  }
  const [planner,finance,reader,driver,outsider]=Array.from({length:5},()=>randomUUID());
  await db.query("insert into auth.users(id) values($1),($2),($3),($4),($5)",[planner,finance,reader,driver,outsider]);
  await db.query("insert into public.rkap_members values ('iw29',$1,'planner'),('iw29',$2,'approver'),('iw29',$3,'reader')",
    [planner,finance,reader]);
  await db.query("insert into public.odo_members(source,user_id,driver_name,active) values ('iw29',$1,'Uji',true)",[driver]);
  await db.exec("insert into public.rkap_unit_aliases values ('iw29','4102300000','Produksi','','2025-01-01',null); " +
    "insert into public.admin_master_sources(source) values('iw29'); " +
    "insert into public.admin_master_records(source,kind,domain,code,name,detail) "+
    "values('iw29','vehicles','BBM','V-FORECAST','DD 55 ST','Armada uji')");
  await db.exec("set role authenticated");
  await assert.rejects(db.query("select * from public.rkap_forecast_inputs"),/permission denied/);
  await assert.rejects(db.query("select * from public.rkap_forecast_odo_samples"),/permission denied/);
  await db.exec("set role service_role");

  const adapter = {auth:{getUser:async token=>({data:{user:{id:token}}})},rpc:async (procedure,parameters)=>{
    try {
      const placeholders = Object.keys(parameters).map((key,index)=>key+"=>$"+(index+1));
      const result = await db.query("select public."+procedure+"("+placeholders.join(",")+") as data",
        Object.values(parameters).map(value=>value&&typeof value==="object"?JSON.stringify(value):value));
      return {data:result.rows[0].data};
    } catch (error) { return {error}; }
  }};
  async function request(actor,query={},body,source="iw29") {
    const request={method:body?"POST":"GET",url:"/api/rkap?"+new URLSearchParams(query),
      headers:{authorization:"Bearer "+actor},body};
    const response={setHeader(){},status(){return this;},json(value){return value;},send(value){return value;}};
    return rkapRequest(request,response,adapter,source);
  }
  const post = (actor,action,data) => request(actor,{}, {action,...data});
  const errors = code => error=>error?.code===code || error?.status===Number(code.slice(2));
  const query = {view:"forecast",year:"2026",cutoff:"2025-12",unit,fuel,lane:"pilot"};
  const register = await post(planner,"vehicle-plate",{operation:"add",master:"V-FORECAST",plate:"DD 55 ST",from:"2025-01-01"});
  const vehicle = register.vehicle_id;
  const input=(actor,month,fields={})=>post(actor,"forecast-input",{month,unit,fuel,lane:"pilot",revision:0,...fields});
  const forecast=(actor=reader,fields={})=>request(actor,{...query,...fields});
  await assert.rejects(forecast(outsider),errors("PT403"));
  await assert.rejects(request(reader,query,undefined,"other"),errors("PT403"));
  await assert.rejects(forecast(reader,{lane:"sheets",vehicle}),errors("PT400"));
  await assert.rejects(forecast(reader,{year:"2099",cutoff:"2099-01"}),errors("PT400"));
  await assert.rejects(input(planner,"2025-08",{observed_days:20}),errors("PT409"));
  await assert.rejects(input(reader,"2026-01",{planned_activity:15}),errors("PT403"));
  const draft=await post(planner,"create",{year:2025});
  const lines=blankPlan(draft.catalog).map(row=>({...row,liters:0,rate:16300}));
  const saved=await post(planner,"save",{id:draft.id,revision:draft.revision,admin_pct:.07,lines});
  const submitted=await post(planner,"submit",{id:draft.id,revision:saved.revision});
  await post(finance,"publish",{id:draft.id,revision:submitted.revision,reason:"Uji"});

  const trips=[];
  for (const [i,month] of [...months,"2025-12-01"].entries()) {
    const ym=month.slice(0,7);
    const trip=randomUUID();
    trips.push(trip);
    await db.query("insert into public.odo_trips(source,id,driver_id,driver_name,vehicle_id,plate,destination,start_at,end_at,"+
      "status,final_start,final_end) values ('iw29',$1,$2,'Uji','V-FORECAST','DD 55 ST','Tujuan',$3,$4,'VERIFIED',0,100)",
      [trip,driver,ym+"-10T01:00:00Z",ym+"-10T04:00:00Z"]);
    await db.query("insert into public.bbm_realizations(source,request_id,actor_id,updated_by,status,origin,day,notif,sap_order,"+
      "sap_status,requester,unit,dept,category,fuel,liters,rate,rate_since,driver,plate,vehicle_type,destination,note,odo_trip_id,odo_trip_revision) "+
      "values ('iw29',$1,$2,$2,'TERCATAT','Manual',$3,$4,null,'','Uji','Unit A','Produksi','Dinas','Pertamax',10,"+
      "16300,$3,'Uji','DD 55 ST','Pool','Tujuan','',$5,$6)",
      [randomUUID(),planner,ym+"-10",String(i+1).padStart(6,"0"),trip,i===4?2:1]);
    const preview=await request(finance,{view:"close-preview",lane:"pilot",month:ym});
    await post(finance,"close-month",{month:ym,lane:"pilot",reconciled:true,reason:"Uji",token:preview.token});
    await input(planner,ym,{observed_days:20});
  }

  const p=await input(planner,"2026-01",{planned_activity:15,tariff:17000});
  await assert.rejects(input(planner,"2026-01",{planned_activity:18}),errors("PT409"));
  await assert.rejects(input(planner,"2026-02",{planned_activity:30}),errors("PT400"));
  assert.equal((await input(planner,"2026-01",{revision:p.revision,planned_activity:16,tariff:17000})).revision,2);
  const dept=await forecast();
  assert.equal(dept.validated,true);
  assert.equal(dept.months[0].liters,8);
  assert.equal(dept.months[0].cost,136000);
  assert.equal(dept.months[1].status,"missing_activity");
  assert.equal(dept.annual.cost,null);
  assert.equal(dept.backtest.rows.at(-1).month,"2025-12-01");
  await input(planner,"2026-01",{vehicle,planned_activity:150});
  const before=await forecast(reader,{vehicle});
  assert.equal(before.validated,true);
  assert.equal(before.history.at(-1).reason,"incomplete_km");
  assert.equal(before.history.at(-2).paired_liters,10);
  assert.equal(before.history.at(-2).km,100);
  assert.equal(before.months[0].liters,15);
  assert.equal(before.months[0].cost,244500);
  assert.match(await forecast(reader,{vehicle,format:"csv",fingerprint:before.fingerprint}),/"15","244500"/);
  await assert.rejects(forecast(reader,{vehicle,format:"csv",fingerprint:"stale"}),errors("PT409"));

  await db.exec("reset role");
  await db.query("update public.odo_trips set final_end=200,revision=2 where source='iw29' and id=$1",[trips[3]]);
  await db.exec("set role service_role");
  assert.deepEqual((await forecast(reader,{vehicle})).backtest,before.backtest);
});
