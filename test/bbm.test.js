import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { buildDailyReportPayload, getReport } from "../api/bbm.js";
import { adminDataRequest } from "../api/admin-data.js";

const dir = new URL("../supabase/migrations/", import.meta.url);
const source = "fixture";
const id = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const [reviewer, operator, outsider] = [id(1),id(2),id(3)];
const month = "2026-11-01";
const catalog = { units: [{ unit:"Sarana",dept:"Operasi" }], vehicles:[{ key:"DD01",plate:"DD 01",type:"Mobil" }],
  drivers:[{ name:"Pengemudi Uji" }], rates:[{fuel:"Solar",day:"2026-10-01",rate:10000},
    {fuel:"Solar",day:"2026-11-01",rate:12345}], mapping:[] };
const record = { day:"2026-11-03", notif:"00000031", order:"0000031", requester:"Uji", unit:"Sarana", category:"Dinas",
  fuel:"Solar", liters:"1.5", driver:"Pengemudi Uji", vehicle:"DD01", destination:"Lokasi Uji", odoStart:20, odoEnd:25 };
const oldRow = [3,"legacy1","2026-10-03","00000001","0000001","Sarana","Operasi","Dinas","Solar",2.5,25000,"DD 01","APPR","SAP"];
const currentRow = [4,"legacy2","2026-11-03","00000001","0000001","Sarana","Operasi","Dinas","Solar",10,123450,"DD 01","APPR","SAP"];
const lastYearRow = [5,"legacy3","2025-11-03","00000002","0000002","Sarana","Operasi","Pribadi","Solar",4,40000,"DD 01","","Manual"];

test("salinan lengkap, laporan historis, penyaluran pilot, dan pelengkapan SAP", async () => {
  const db = new PGlite();
  try {
    await db.exec("create role anon; create role authenticated; create role service_role bypassrls; " +
      "create schema auth; create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,invited_at timestamptz,banned_until timestamptz,is_anonymous boolean default false); create schema storage; " +
      "create table storage.buckets(id text primary key,name text,public bool,file_size_limit int,allowed_mime_types text[]);");
    for (const name of (await readdir(dir)).filter((name)=>name.endsWith(".sql")).sort()) {
      await db.exec(await readFile(new URL(name,dir),"utf8"));
    }
    await db.query("insert into auth.users values ($1),($2),($3)", [reviewer,operator,outsider]);
    await db.query("insert into public.iw29_members values ($1,'reviewer'),($2,'operator')", [reviewer,operator]);
    const sync = id(4);
    await db.query("insert into public.bbm_sheet_sync(id,source,workbook_hash,captured_at,expected_rows,catalog,report_month) values($1,$2,$3,now(),3,$4,$5)",
      [sync,source,"f".repeat(64),JSON.stringify(catalog),month]);
    await assert.rejects(db.query("select public.bbm_publish_sheet_snapshot($1)",[sync]), /belum lengkap/);
    for (const row of [oldRow,currentRow,lastYearRow]) {
      await db.query("insert into public.bbm_sheet_rows values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)",[sync,...row]);
    }
    const published = (await db.query("select public.bbm_publish_sheet_snapshot($1) result",[sync])).rows[0].result;
    assert.equal(published.rows, 3);
    await db.query("insert into public.iw29_imports(id,source,sha256,file_name,object_path,selected_on,exported_at) values($1,$2,$3,'fixture','fixture','2026-11-03','2026-11-03T12:00:00Z')",[id(12),source,"e".repeat(64)]);
    await db.query("insert into public.iw29_cost_centers(cost_center,unit,dept) values ('4104100000','Unit SAP Uji','Departemen SAP Uji')");
    const sap = { day:"2026-11-03", order:"", fuel:"Solar", liters:3, systemStatus:"NOPR ORAS", userStatus:"NOAP",
      costCenter:"0004104100000.0" };
    await db.query("insert into public.iw29_snapshots values($1,$2,$3,'2026-11-03T12:00:00Z',2,'00000042',true,'TINJAU',true,'', $4)",
      [source,"a".repeat(32),id(12),JSON.stringify(sap)]);
    await db.exec("set role service_role");
    const report = async(lane,dept="",fuel="",category="") => (await db.query(
      "select public.bbm_report($1,$2,$3,$4,$5,$6,0,50) result",[source,lane,month,dept,fuel,category])).rows[0].result;
    async function post(actor,action,body) {
      return (await db.query("select public.bbm_post($1,$2,$3,$4) result",[source,actor,action,JSON.stringify(body)])).rows[0].result;
    }
    const old = await report("sheets");
    assert.deepEqual(old.summary,{count:1,liters:10,cost:123450});
    assert.deepEqual(old.departmentsYtd,[{name:"Operasi",count:2,liters:12.5,cost:148450}]);
    assert.equal(old.units[0].last_liters,2.5);
    assert.equal(old.units[0].year_liters,4);
    assert.equal(old.units[0].mom,3);
    assert.equal(old.trend[10].liters,10);
    assert.equal((await report("sheets","","","Pribadi")).summary.count,0);
    assert.equal(old.rows[0].notif,"00000001");

    await assert.rejects(post(outsider,"manual",{...record,requestId:id(5)}), /Peran/);
    const live = await post(operator,"manual",{...record,requestId:id(5)});
    assert.equal(live.cost,18518);
    assert.equal((await post(operator,"manual",{...record,requestId:id(5)})).id,live.id);
    await assert.rejects(post(operator,"manual",{...record,requestId:id(7)}),/Supabase/);
    await assert.rejects(post(operator,"approve",{...record,requestId:id(8),delivered:true}),/Peran/);
    await assert.rejects(post(reviewer,"approve",{...record,requestId:id(8),snapshot:"b".repeat(32),delivered:true}),/Kandidat/);
    const inputs = {...record,requestId:id(8),snapshot:"a".repeat(32),order:"",liters:3,sapStatus:"NOAP",unit:"Unit SAP Uji"};
    await assert.rejects(post(reviewer,"approve",inputs), /disalurkan/);
    await assert.rejects(post(reviewer,"approve",{...inputs,delivered:true,unit:"Unit Tidak Terdaftar"}), /Pilih unit/);
    const pending = await post(reviewer,"approve",{...inputs,delivered:true});
    assert.equal(pending.status,"SAP_MENYUSUL");
    const completion = { id: pending.id, revision: 1, order: "0000042",
      sapStatus: "NOPR ORAS", sapUserStatus: "APPR" };
    const completed = await post(reviewer,"complete",completion);
    assert.deepEqual(completed,{id:pending.id,revision:2,status:"DISETUJUI"});
    assert.equal((await post(reviewer,"complete",completion)).already,true);
    const storedStatuses = await db.query("select sap_status,sap_user_status,unit,dept from public.bbm_realizations where id=$1", [pending.id]);
    assert.deepEqual(storedStatuses.rows, [{ sap_status: "NOPR ORAS", sap_user_status: "APPR", unit: "Unit SAP Uji", dept: "Departemen SAP Uji" }]);
    const pilot = await report("pilot");
    assert.deepEqual(pilot.summary,{count:2,liters:4.5,cost:55553});
    assert.deepEqual((await report("sheets")).summary,old.summary);
    {
      const lane = "pilot";
      await assert.rejects(getReport({ url: "/api/bbm?lane=sheets&month=2026-11" }, {}, {}, source, "reviewer"),
        /Sumber laporan BBM yang tersedia adalah Supabase/);
      const rpc = async (fn, args) => {
        const params = [args.p_source, args.p_month, args.p_dept, args.p_fuel, args.p_category, args.p_offset, args.p_limit];
        assert.equal(fn, args.p_lane ? "bbm_report" : "bbm_pilot_report");
        const reply = args.p_lane
          ? await db.query("select public.bbm_report($1,$2,$3,$4,$5,$6,$7,$8) result",
            [params[0], args.p_lane, ...params.slice(1)])
          : await db.query("select public.bbm_pilot_report($1,$2,$3,$4,$5,$6,$7) result", params);
        return { data: reply.rows[0].result };
      };
      async function read(extra = "") {
        const headers = new Map();
        const res = {
          setHeader: (name, value) => headers.set(name, value),
          status(code) { assert.equal(code, 200); return this; },
          json: (body) => ({ body, headers }),
          send: (body) => ({ body, headers })
        };
        return getReport({ url: "/api/bbm?lane=" + lane + "&month=2026-11&dept=Operasi&fuel=Solar&category=Dinas" + extra },
          res, { rpc }, source, "reviewer");
      }
      const filtered = await read();
      const csv = await read("&format=csv");
      const details = filtered.body.rows.find((value) => value.id === live.id);
      assert.equal(details.odo_start, 20);
      assert.equal(details.odo_end, 25);
      assert.equal(details.odo_trip_id, null);
      const [header, ...data] = csv.body.trimStart().split("\r\n");
      assert.match(header, /"Liter","Biaya Rp"/);
      assert.equal(data.length, filtered.body.summary.count);
      const totals = data.reduce((result, line) => {
        const columns = line.split(",").map((field) => field.slice(1, -1));
        assert.match(columns[1], /^'000000\d+$/);
        return { count: result.count + 1, liters: result.liters + Number(columns[7]), cost: result.cost + Number(columns[8]) };
      }, { count: 0, liters: 0, cost: 0 });
      assert.deepEqual(totals, filtered.body.summary);
      assert.deepEqual(JSON.parse(csv.headers.get("X-BBM-Report-Summary")),
        { ...totals, capturedAt: filtered.body.capturedAt });
    }
    const fromHistoricalCopy = await post(operator,"manual",{
      ...record,requestId:id(6),notif:"00000091",order:"0000001"
    });
    const orderInPilot = await db.query("select sap_order from public.bbm_realizations where id=$1",[fromHistoricalCopy.id]);
    assert.deepEqual(orderInPilot.rows,[{sap_order:"0000001"}]);
    assert.deepEqual((await report("sheets")).summary,old.summary);
    assert.equal((await report("pilot")).summary.count,pilot.summary.count+1);
    await assert.rejects(post(operator,"manual",{
      ...record,requestId:id(7),notif:"00000092",order:"0000001"
    }),/Supabase/);

    await db.exec("reset role");
    await db.query("insert into public.admin_data_members(source,user_id) values($1,$2)", [source, reviewer]);
    const days = ["2026-11-01","2026-11-14","2026-11-15","2026-11-24","2026-11-25","2026-12-01"];
    for (const [index, day] of days.entries()) {
      await db.query(
        `insert into public.bbm_realizations(source,request_id,actor_id,updated_by,status,origin,day,notif,
          sap_order,sap_status,requester,unit,dept,category,fuel,liters,note,sap_automatic)
         values($1,$2,$3,$3,'TERCATAT','SAP',$4,$5,$6,'NOCO ORAS','Uji','Sarana','Operasi','Dinas','Pertamax',20,'',true)`,
        [source,id(80+index),reviewer,day,String(420000+index),String(520000+index)]
      );
    }
    await db.exec("set role service_role");
    const apiDb = {
      auth: { getUser: async token => ({ data: { user: { id: token } } }) },
      async rpc(fn,args) {
        const values = Object.values(args);
        const params = values.map((_, index) => "$"+(index+1)).join(",");
        try {
          return {data:(await db.query(`select public.${fn}(${params}) as result`,values)).rows[0].result};
        } catch (error) { return {error}; }
      }
    };
    const requestRates = (actor, body) => adminDataRequest({
      method: body ? "POST" : "GET", body, url: "/api/admin-data?kind=fuelRates",
      headers: {authorization:"Bearer "+actor}
    },apiDb,source);
    const saveRate = (effectiveOn,rate,revision=0,actor=reviewer) => requestRates(actor,{
      action:"saveFuelRate",fuel:"Pertamax",effectiveOn,rate,reference:"SK BBM Uji "+effectiveOn,revision
    });
    await assert.rejects(requestRates(operator), { code: "PT403" });
    await assert.rejects(saveRate("2026-11-01","10000",0,operator), { code: "PT403" });
    await assert.rejects(saveRate("2026-11-31","10000"), { status: 400 });
    await assert.rejects(saveRate("2026-11-01","0"), { status: 400 });
    assert.equal((await saveRate("2026-12-01","15000")).repriced,1);
    assert.equal((await saveRate("2026-11-01","10000")).repriced,5);
    assert.equal((await saveRate("2026-11-15","12000")).repriced,3);
    assert.equal((await saveRate("2026-11-25","11000")).repriced,1);
    assert.equal((await saveRate("2026-11-15","12000")).already,true);
    await assert.rejects(saveRate("2026-11-15","12500"), { code: "PT409" });
    const newManual = await post(operator,"manual",{
      ...record,requestId:id(7),notif:"00000093",order:"0000003",fuel:"Pertamax",day:"2026-11-15"
    });
    assert.equal(newManual.cost,18000);
    assert.equal((await saveRate("2026-11-15","12500",1)).repriced,2);
    const official = await requestRates(reviewer);
    assert.equal(official.rates.find(row=>row.effective_on==="2026-11-15").next_effective_on,"2026-11-25");
    assert.equal(official.history[0].previous.rate,12000);
    assert.equal(official.history[0].current_value.rate,12500);
    assert.deepEqual((await db.query(
      "select rate::int,cost::int from public.bbm_realizations where source=$1 and sap_automatic order by day",[source]
    )).rows,[
      {rate:10000,cost:200000},{rate:10000,cost:200000},{rate:12500,cost:250000},
      {rate:12500,cost:250000},{rate:11000,cost:220000},{rate:15000,cost:300000}
    ]);
    assert.equal((await db.query("select cost::int as cost from public.bbm_realizations where id=$1",
      [newManual.id])).rows[0].cost,18000);
    assert.equal((await db.query("select rate from public.bbm_rate_on($1,null,'Pertamax','2026-10-31')",
      [source])).rows[0].rate,null);

    await db.exec("reset role; set role authenticated");
    await assert.rejects(db.query("select * from public.bbm_realizations"), /permission denied/);
    await assert.rejects(db.query("select * from public.bbm_official_rates"), /permission denied/);
    await assert.rejects(db.query("select public.bbm_report(null,null,null,null,null,null,null,null)"), /permission denied/);
  } finally { await db.close(); }
});

test("laporan harian menghitung tren harian sebulan, DoD, realisasi tanggal & s.d. tanggal, dan kendaraan", () => {
  const sample = [
    { id: "r1", day: "2026-03-10", notif: "100001", unit: "Sarana", dept: "Operasi", category: "Dinas", fuel: "Pertamax", liters: 20, cost: 260000, plate: "DD 10 AA", status: "DISETUJUI" },
    { id: "r2", day: "2026-12-07", notif: "100002", unit: "Sarana", dept: "Operasi", category: "Dinas", fuel: "Pertamax", liters: 10, cost: 130000, plate: "DD 10 AA", status: "DISETUJUI" },
    { id: "r3", day: "2026-12-08", notif: "100003", unit: "Sarana", dept: "Operasi", category: "Dinas", fuel: "Pertamax", liters: 15, cost: 195000, plate: "DD 10 AA", status: "DISETUJUI" },
    { id: "r4", day: "2026-12-08", notif: "100004", unit: "Gardu", dept: "Pemeliharaan", category: "Pribadi", fuel: "Dexlite", liters: 5, cost: 70000, plate: "DD 20 BB", status: "TERCATAT" },
    { id: "r5", day: "2026-12-09", notif: "100005", unit: "Gardu", dept: "Pemeliharaan", category: "Dinas", fuel: "Dexlite", liters: 30, cost: 420000, plate: "DD 20 BB", status: "TERCATAT" }
  ];
  const daily = buildDailyReportPayload(sample, "2026-12-08");
  assert.equal(daily.day, "2026-12-08");
  assert.equal(daily.month, "2026-12");
  assert.deepEqual(daily.summary, { count: 2, liters: 20, cost: 265000 });
  assert.equal(daily.dailyTrend.length, 31);
  assert.equal(daily.dailyTrend[7].day, "2026-12-08");
  assert.equal(daily.dailyTrend[7].liters, 20);
  assert.equal(daily.dailyTrend[7].pertamax, 15);
  assert.equal(daily.dailyTrend[7].dexlite, 5);
  assert.equal(daily.dailyTrend[7].dod, 1);
  assert.equal(daily.dailyTrend[8].liters, 30);
  // MTD through Dec 8 includes only 1..8 Dec (r2, r3, r4), excluding Mar 10 (r1) and Dec 9 (r5)
  assert.deepEqual(daily.departmentsMtd, [
    { name: "Operasi", count: 2, liters: 25, cost: 325000 },
    { name: "Pemeliharaan", count: 1, liters: 5, cost: 70000 }
  ]);
  assert.deepEqual(daily.departmentsYtd, daily.departmentsMtd);
  assert.equal(daily.vehicles[0].plate, "DD 10 AA");
  assert.equal(daily.rows.length, 2);
});
