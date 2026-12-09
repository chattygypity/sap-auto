import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { createClient } from "@supabase/supabase-js";
import { adminDataRequest } from "../api/admin-data.js";
import { runOdoRetentionProbe } from "../server/admin-odo-retention.js";

const folder = new URL("../supabase/migrations/", import.meta.url);
const source = "iw29";

test("batch pembersihan memakai Storage API, mengulang gagal parsial, dan hanya menghapus dua file sintetis", async () => {
  const evidence = "foto-yang-dilindungi.png";
  const objects = new Map([[evidence, Buffer.from("bukti lama")]]);
  const deletes = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = Buffer.concat(chunks);
    const route = decodeURI(new URL(req.url, "http://localhost").pathname);
    const respond = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "POST" && route === "/storage/v1/object/list/odo-private") {
      const { prefix } = JSON.parse(payload);
      return respond(200,[...objects].filter(([key])=>key.startsWith(prefix+"/"))
        .map(([key,content])=>({name:key.slice(prefix.length+1),metadata:{size:content.length}})));
    }
    if (req.method === "POST" && route.startsWith("/storage/v1/object/odo-private/")) {
      const key = route.slice("/storage/v1/object/odo-private/".length);
      objects.set(key,payload);
      return respond(200,{Key:"odo-private/"+key,Id:randomUUID()});
    }
    if (req.method === "DELETE" && route === "/storage/v1/object/odo-private") {
      const { prefixes } = JSON.parse(payload);
      deletes.push(prefixes);
      if (deletes.length === 1) {
        objects.delete(prefixes[0]);
        return respond(500,{message:"gagal setelah satu file terhapus"});
      }
      prefixes.forEach(key=>objects.delete(key));
      return respond(200,prefixes.map(name=>({name})));
    }
    return respond(404,{message:"jalur tidak dikenal"});
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  try {
    const db = createClient("http://127.0.0.1:"+server.address().port,"fixture-key");
    const result = await runOdoRetentionProbe(db.storage.from("odo-private"));
    assert.equal(result.files,2);
    assert.equal(result.remaining,0);
    assert.equal(deletes.length,2);
    assert.deepEqual(deletes[0],["retention-probe/"+result.probeId+"/angka.png",
      "retention-probe/"+result.probeId+"/panel.png"]);
    assert.deepEqual(deletes[1],[deletes[0][1]]);
    assert.deepEqual([...objects.keys()],[evidence]);
  } finally {
    await new Promise(resolve=>server.close(resolve));
  }
});

test("inventaris memisahkan kandidat dari cadangan, bukti aktif, dan unggahan yang hilang", async () => {
  const db = new PGlite();
  const admin = randomUUID();
  const driver = randomUUID();
  const backup = randomUUID();
  const expectedName = (id, panel = false) => id + (panel ? "-panel.png" : ".png");
  async function object(id, { days = 200, panel = false, versioned = false, size = 100 } = {}) {
    await db.query("insert into storage.objects values('odo-private',$1,now()-make_interval(days=>$2)," +
      "now()-make_interval(days=>$2),jsonb_build_object('size',$3::integer),$4,false,null)",
    [expectedName(id,panel),days,size,versioned]);
  }
  async function trip({ status = "VERIFIED", days = 200, verification = true, context = false,
    stored = true, hasObject = true, panel = true, versioned = false } = {}) {
    const id = randomUUID();
    const upload = randomUUID();
    await db.query("insert into public.odo_trips(source,id,driver_id,driver_name,vehicle_id,plate,destination,start_at,end_at,status,final_start,final_end)" +
      " values($1,$2,$3,'Driver Uji','V-01','DD 01 UJI','Uji', now()-make_interval(days=>$4)-interval '1 hour',now()-make_interval(days=>$4),$5,10,20)",
    [source,id,driver,days,status]);
    await db.query("insert into public.odo_photos(source,trip_id,stage,upload_id,captured_at,digest,context_digest,stored_at)" +
      " values($1,$2,'end',$3,now()-make_interval(days=>$4),repeat('a',64),case when $5 then repeat('b',64) end," +
      " case when $6 then now()-make_interval(days=>$4) end)",
    [source,id,upload,days,context,stored]);
    if (verification) await db.query("insert into public.odo_trip_events(source,trip_id,revision,actor_id,created_at,action,reason) " +
      "values($1,$2,1,$3,now()-make_interval(days=>$4),'review','Verifikasi uji')", [source,id,admin,days]);
    if (hasObject) await object(upload,{days,versioned});
    if (hasObject && context && panel) await object(upload,{days,panel:true});
    return { id, upload };
  }

  try {
    await db.exec("create role anon; create role authenticated; create role service_role bypassrls; " +
      "create schema auth; create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,invited_at timestamptz,banned_until timestamptz,is_anonymous boolean default false); " +
      "create schema storage; create table storage.buckets(id text primary key,name text,public bool,file_size_limit int,allowed_mime_types text[]); " +
      "create table storage.objects(bucket_id text,name text,created_at timestamptz,updated_at timestamptz,metadata jsonb,is_versioned bool,is_delete_marker bool,archived_at timestamptz); " +
      "grant usage on schema storage to service_role; grant select on storage.objects to service_role; " +
      "create schema sap_pilot_reset_backup; create table sap_pilot_reset_backup.reset_20261209_iw29(table_name text,rows jsonb);");
    await db.query("insert into sap_pilot_reset_backup.reset_20261209_iw29 values ('odo_photos',$1)",
      [JSON.stringify([{ source, upload_id: backup }])]);
    for (const file of (await readdir(folder)).filter(file => file.endsWith(".sql")).sort()) {
      await db.exec(await readFile(new URL(file, folder), "utf8"));
    }
    await db.query("insert into auth.users(id) values($1),($2)", [admin,driver]);
    await db.query("insert into public.admin_data_members values($1,$2)", [source,admin]);
    await db.query("insert into public.odo_members(source,user_id,driver_name,admin,active) values($1,$2,'Driver Uji',false,true)",
      [source,driver]);

    const eligible = await trip({context:true});
    await trip({status:"REVIEW",verification:false});
    await trip({days:10});
    await trip({verification:false});
    await trip({context:true,panel:false});
    await trip({stored:false,verification:false});
    await trip({versioned:true});
    const ai = await trip();
    await trip({hasObject:false});
    await object(backup);
    await object(randomUUID());
    await db.query("insert into public.odo_ai_reads(source,trip_id,stage,claim_id,requested_by,model,status,started_at,lease_until)" +
      " values($1,$2,'end',$3,$4,'uji','RUNNING',now(),now()+interval '1 minute')", [source,ai.id,randomUUID(),admin]);
    await db.exec("set role service_role");
    const rpc = async (name, params) => {
      const values = Object.values(params);
      const variables = values.map((_, index) => "$" + (index + 1)).join(",");
      try { return { data: (await db.query("select public." + name + "(" + variables + ") value", values)).rows[0].value }; }
      catch (error) { return { error }; }
    };
    const request = (query="", body, actor=admin) => adminDataRequest({
      method: body ? "POST" : "GET", url: "/api/admin-data?kind=photos" + query,
      headers: {authorization:"Bearer example"}, body
    }, { rpc, auth: { getUser: async () => ({data:{user:{id:actor}}}) } }, source);

    await assert.rejects(request("", undefined, driver), /Akses Administrasi/);
    const report = await request();
    assert.equal(report.objects, 11);
    assert.deepEqual(report.counts, { eligible:3, missing:2, versioned:1, backup:1, unlinked:1,
      in_use:1, recent:1, no_verification:1, upload:1, ai:1 });
    assert.equal(report.candidateBytes, 300);
    assert.equal((await request("&filter=eligible")).total, 3);
    assert.equal((await request("&filter=eligible&days=365")).total, 0);

    await request("", {action:"hold",tripId:eligible.id,active:true,reason:"Audit uji"});
    assert.equal((await request()).counts.hold, 2);
    assert.equal((await request()).candidateBytes, 100);
    await request("", {action:"hold",tripId:eligible.id,active:false,reason:"Audit selesai"});
    assert.equal((await request()).candidateBytes, 300);
    const history = (await db.query("select count(*)::integer as count from public.odo_retention_holds")).rows[0];
    assert.equal(history.count, 2);
    assert.equal((await request()).objects, report.objects);
    await assert.rejects(request("", {action:"delete",tripId:eligible.id}), /Pilih trip/);
  } finally {
    await db.close();
  }
});
