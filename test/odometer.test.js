import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PNG } from "pngjs";
import { odometerRequest, readTripPhotos } from "../api/odometer.js";
import { getReport } from "../api/bbm.js";
import { normalizeOdometerReading, odometerAiConfig, odometerReaderConfig, readConfiguredOdometerPhoto,
  readOdometerPhoto } from "../server/odometer-ai.js";
import { readLcdDigits } from "../server/odometer-lcd.js";
import { assessAiReadings } from "../src/odometer/review.js";

const folder = new URL("../supabase/migrations/", import.meta.url);
const id = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const [driver, admin, bbm, outsider] = [1, 2, 3, 4].map(id);
const source = "odometer-test";
const firstTrip = id(30);

function lcdPhoto(text, { lightInk = false, clipped = false, lowContrast = false } = {}) {
  const layout = ["abcdef", "bc", "abdeg", "abcdg", "bcfg", "acdfg", "acdefg", "abc", "abcdefg", "abcdfg"];
  const segments = {
    a: [4, 0, 29, 6], b: [25, 7, 32, 25], c: [25, 28, 32, 47],
    d: [4, 48, 29, 54], e: [0, 28, 7, 47], f: [0, 7, 7, 25], g: [4, 24, 29, 30]
  };
  const png = new PNG({ width: 10 + 40 * text.length, height: 66 });
  const background = lightInk ? 32 : 190;
  const foreground = lowContrast ? background - 18 : lightInk ? 220 : 35;
  for (let y = 0; y < png.height; y++) {
    for (let x = 0; x < png.width; x++) {
      const value = background + Math.round(18 * x / png.width);
      png.data.set([value, value, value, 255], 4 * (y * png.width + x));
    }
  }
  for (const [i, digit] of [...text].entries()) {
    const left = 5 + 40 * i;
    const rectangles = digit === "." ? [[12, 48, 18, 54]] : [...layout[Number(digit)]].map(key => segments[key]);
    for (const [x0, y0, x1, y1] of rectangles) {
      for (let y = y0 + (clipped ? 0 : 6); y < y1 + (clipped ? 0 : 6); y++) {
        for (let x = left + x0; x < left + x1; x++) {
          png.data.set([foreground, foreground, foreground, 255], 4 * (y * png.width + x));
        }
      }
    }
  }
  return PNG.sync.write(png);
}

function framedLcdPhoto(text, lightInk) {
  const source = PNG.sync.read(lcdPhoto(text, { lightInk }));
  const margin = 8;
  const bezel = 6;
  const screenWidth = source.width + 2 * margin;
  const png = new PNG({ width: screenWidth + bezel, height: source.height + bezel });
  const background = lightInk ? 32 : 208;
  const rim = lightInk ? 250 : 10;
  for (let y = 0; y < png.height; y++) {
    for (let x = 0; x < png.width; x++) {
      const from = x - margin + Math.round(0.16 * (y - source.height / 2));
      let light = background;
      if (x >= screenWidth || y >= source.height) light = rim;
      else if (from >= 0 && from < source.width) {
        const pixel = source.data[4 * (y * source.width + from)];
        const strength = 0.40 + 0.60 * from / source.width;
        light = Math.round(background + strength * (pixel - background));
      }
      png.data.set([light, light, light, 255], 4 * (y * png.width + x));
    }
  }
  return PNG.sync.write(png);
}

test("penugasan, pemulihan unggah foto privat, tinjauan, dan tautan BBM terverifikasi", async () => {
  const sql = new PGlite();
  try {
    await sql.exec("create role anon; create role authenticated; create role service_role bypassrls; " +
      "create schema auth; create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,invited_at timestamptz,banned_until timestamptz,is_anonymous boolean default false); create schema storage; " +
      "create table storage.buckets(id text primary key,name text,public bool,file_size_limit int,allowed_mime_types text[]);");
    for (const file of (await readdir(folder)).filter((name) => name.endsWith(".sql")).sort()) {
      await sql.exec(await readFile(new URL(file, folder), "utf8"));
    }
    const catalog = { units: [{ unit: "Sarana", dept: "Operasi" }],
      vehicles: [{ key: "DD1", plate: "DD 1" }, { key: "DD2", plate: "DD 2" }],
      drivers: [{ name: "Driver Uji" }], rates: [{ fuel: "Solar", day: "2020-01-01", rate: 10_000 }], mapping: [] };
    await sql.query("insert into auth.users values ($1),($2),($3),($4)", [driver, admin, bbm, outsider]);
    await sql.query("insert into public.odo_members(source,user_id,driver_name,admin) values ($1,$2,'Driver Uji',false),($1,$3,null,true)",
      [source, driver, admin]);
    await sql.query("insert into public.iw29_members values ($1,'operator')", [bbm]);
    await sql.query("insert into public.bbm_sheet_sync(id,source,workbook_hash,captured_at,expected_rows,catalog,report_month) " +
      "values($1,$2,$3,now(),1,$4,'2026-11-01')", [id(5), source, "f".repeat(64), JSON.stringify(catalog)]);
    await sql.query("insert into public.bbm_sheet_current(source,sync_id) values ($1,$2)", [source, id(5)]);
    const [{ public: publicBucket, file_size_limit: photoLimit }] = (await sql.query(
      "select public,file_size_limit from storage.buckets where id='odo-private'")).rows;
    assert.equal(publicBucket, false);
    assert.equal(photoLimit, 1_500_000);
    await sql.exec("set role service_role");

    let failCommit = true;
    const objects = new Map();
    async function rpc(name, args) {
      if (name === "odo_capture" && args.p_commit && failCommit) {
        failCommit = false;
        return { error: new Error("koneksi terputus setelah unggah") };
      }
      try {
        const keys = Object.keys(args);
        const parameters = keys.map((key, i) => key + "=>$" + (i + 1)).join(",");
        const values = keys.map(key => typeof args[key] === "object" ? JSON.stringify(args[key]) : args[key]);
        return { data: (await sql.query("select public." + name + "(" + parameters + ") result", values)).rows[0].result };
      } catch (error) { return { error }; }
    }
    const db = {
      rpc,
      auth: { getUser: async (token) => ({ data: { user: { id: token } } }) },
      storage: { from(bucket) {
        assert.equal(bucket, "odo-private");
        return {
          async upload(path, bytes, options) {
            assert.deepEqual(options, { contentType: "image/png", upsert: false });
            if (objects.has(path)) return { error: { status: 409, statusCode: "Duplicate" } };
            objects.set(path, bytes);
            return { data: {} };
          },
          async download(path) { return { data: new Blob([objects.get(path)]) }; },
          async createSignedUrl(path, expiry) {
            assert.ok(objects.has(path));
            assert.equal(expiry, 90);
            return { data: { signedUrl: "https://example.test/" + path } };
          }
        };
      } }
    };
    const request = (actor, action, input = {}) => odometerRequest({
      method: "POST", headers: { authorization: "Bearer " + actor }, body: { action, input }
    }, db, source);
    const png = await readFile(new URL("../public/odometer/icon-192.png", import.meta.url), "base64");
    const anotherPng = await readFile(new URL("../public/odometer/icon-512.png", import.meta.url), "base64");
    const start = { stage: "start", tripId: firstTrip, uploadId: id(31), vehicleId: "DD1", destination: "Lokasi Uji", png };
    const end = { stage: "end", tripId: firstTrip, uploadId: id(32), png: anotherPng };
    await assert.rejects(request(outsider, "state"), { code: "PT403" });
    await assert.rejects(request(driver, "assignVehicle", { id: id(8), driverId: driver, vehicleId: "DD1", hours: 2 }), { code: "PT403" });
    await assert.rejects(request(driver, "capture", { ...start, at: new Date().toISOString() }), { code: "PT403" });
    const pending = await request(driver, "requestVehicle", { id: id(8), vehicleId: "DD1" });
    assert.equal(pending.status, "PENDING");
    const approved = await request(admin, "decideAssignment", { id: pending.id, decision: "APPROVED", hours: 2 });
    assert.equal(approved.status, "APPROVED");
    start.at = new Date(Date.parse(approved.expiresAt) - 2 * 3_600_000 + 1).toISOString();
    end.at = new Date(Date.parse(start.at) + 1000).toISOString();
    await request(driver, "cancelAssignment", { id: pending.id, reason: "Sudah berangkat" });

    await assert.rejects(request(driver, "capture", { ...start, png: "AAAA" }), { status: 400 });
    await assert.rejects(request(driver, "capture", { ...end }), /foto awal/);
    await assert.rejects(request(driver, "capture", start), /koneksi terputus/);
    assert.equal(objects.size, 1);
    assert.equal((await request(driver, "state")).active.start, undefined);
    await assert.rejects(request(admin, "proof", { tripId: firstTrip, stage: "start" }), { code: "PT404" });
    const active = await request(driver, "capture", start);
    assert.equal(active.status, "ACTIVE");
    assert.equal(objects.size, 1);
    assert.deepEqual(await request(driver, "capture", start), active);
    await assert.rejects(request(driver, "capture", { ...start, uploadId: id(44) }), { code: "PT409" });
    await assert.rejects(request(driver, "capture", { ...end, png }), /foto akhir yang baru/);
    assert.equal((await request(driver, "capture", end)).status, "REVIEW");
    await assert.rejects(request(driver, "proof", { tripId: firstTrip, stage: "end" }), { code: "PT403" });
    assert.match((await request(admin, "proof", { tripId: firstTrip, stage: "end" })).url, /\.png$/);

    const config = { key: "test", model: "gemini-fixture" };
    const scope = (actor) => ({ p_source: source, p_actor: actor });
    let reads = 0;
    let allowEnd = false;
    const mockAI = async (_config, [image]) => {
      reads++;
      const first = image.toString("base64") === png;
      if (!first && !allowEnd) throw Object.assign(new Error("provider quota"), { status: 429 });
      return normalizeOdometerReading({ digits: first ? "001234" : "001280", display: "ODO", readable: true,
        unit: "KM", speedometerUnit: "UNKNOWN" });
    };
    await assert.rejects(readTripPhotos(db, scope(driver), firstTrip, config, mockAI), { code: "PT403" });
    assert.equal(reads, 0);
    assert.deepEqual(await readTripPhotos(db, scope(admin), firstTrip, config, mockAI), { ready: 1, failed: true });
    assert.equal(reads, 2);
    const beforeRetry = (await request(admin, "state")).adminTrips[0];
    assert.equal(beforeRetry.start.ai.read.raw, "001234");
    assert.equal(beforeRetry.end.ai.status, "FAILED");
    assert.equal(beforeRetry.finalStart, null);
    assert.equal(beforeRetry.revision, 3);
    allowEnd = true;
    assert.deepEqual(await readTripPhotos(db, scope(admin), firstTrip, config, mockAI), { ready: 1, failed: false });
    assert.deepEqual(await readTripPhotos(db, scope(admin), firstTrip, config, mockAI), { ready: 0, failed: false });
    assert.equal(reads, 3);

    const [review] = (await request(admin, "state")).adminTrips;
    assert.equal(review.status, "REVIEW");
    assert.equal(review.end.ai.read.value, 1280);
    assert.equal(assessAiReadings(review).canPrefill, false);
    await assert.rejects(getReport({ url: "/api/bbm?view=odometer&tripId=" + firstTrip },
      { status() { throw new Error("BBM returned an unverified journey"); } }, db, source, "operator", bbm),
    { code: "PT404" });
    const response = { status(code) { assert.equal(code, 200); return this; }, json: (result) => result };
    const witaDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Makassar" }).format(new Date(end.at));
    async function findTrips(day, actor = bbm, driverName = "Driver Uji", vehicle = "DD1") {
      const query = new URLSearchParams({ view: "odometerTrips", day, driver: driverName, vehicle });
      return getReport({ url: "/api/bbm?" + query }, response, db, source, "operator", actor);
    }
    assert.deepEqual((await findTrips(witaDay)).trips, []);
    const reviewInput = { tripId: firstTrip, revision: review.revision, start: 1234, end: 1280, reason: "Cocok foto" };
    await assert.rejects(request(driver, "review", reviewInput), { code: "PT403" });
    const verified = await request(admin, "review", reviewInput);
    assert.equal(verified.distance, 46);
    assert.equal(verified.start.ai.read.value, 1234);
    const proof = await getReport({ url: "/api/bbm?view=odometer&tripId=" + firstTrip }, response, db, source, "operator", bbm);
    await assert.rejects(findTrips(witaDay, driver), { code: "PT403" });
    await assert.rejects(findTrips("2026-02-30"), { status: 400 });
    const choices = await findTrips(witaDay);
    assert.deepEqual(choices.trips.map(({ id, revision }) => ({ id, revision })), [{ id: firstTrip, revision: verified.revision }]);
    assert.equal(choices.trips[0].destination, "Lokasi Uji");
    assert.ok(!Object.hasOwn(choices.trips[0], "start"));
    assert.deepEqual((await findTrips(witaDay, bbm, "Driver lainnya")).trips, []);
    assert.deepEqual((await findTrips(witaDay, bbm, "Driver Uji", "DD2")).trips, []);
    const nightTrip = id(80);
    await sql.query("insert into public.odo_trips(source,id,driver_id,driver_name,vehicle_id,plate,destination,start_at,end_at,status,final_start,final_end) " +
      "values($1,$2,$3,'Driver Uji','DD1','DD 1','Melewati tengah malam','2026-10-30T15:55:00Z','2026-10-30T16:10:00Z','VERIFIED',1110,1120)", [source,nightTrip,driver]);
    assert.deepEqual((await findTrips("2026-10-30")).trips.map(trip => trip.id), [nightTrip]);
    assert.deepEqual((await findTrips("2026-10-31")).trips.map(trip => trip.id), [nightTrip]);
    assert.deepEqual((await findTrips("2026-11-01")).trips, []);
    const revised = await request(admin, "review", { ...reviewInput, revision: verified.revision, end: 1281, reason: "Koreksi foto" });
    assert.equal(choices.trips[0].revision, proof.revision);
    const body = { requestId: id(33), odoTripId: choices.trips[0].id, odoTripRevision: choices.trips[0].revision, day: "2026-11-02",
      requester: "Uji", unit: "Sarana", category: "Dinas", fuel: "Solar", liters: 1,
      notif: "00000111", order: "0000111", destination: "Lokasi Uji", driver: "Driver Uji", vehicle: "DD1" };
    const post = async (args) => {
      const result = await rpc("bbm_post_with_odometer", { p_source: source, p_actor: bbm, p_action: "manual", p_args: args });
      if (result.error) throw result.error;
      return result.data;
    };
    await assert.rejects(post(body), /sudah dikoreksi/);
    await assert.rejects(post({ ...body, vehicle: "DD2", odoTripRevision: revised.revision }), /harus cocok/);
    const receipt = await post({ ...body, odoTripRevision: revised.revision, odoStart: 1, odoEnd: 2 });
    const [record] = (await sql.query("select odo_trip_id,odo_trip_revision,odo_start,odo_end from public.bbm_realizations")).rows;
    assert.deepEqual(record, { odo_trip_id: firstTrip, odo_trip_revision: revised.revision, odo_start: 1234, odo_end: 1281 });
    assert.equal((await post(body)).id, receipt.id);
    await request(admin, "review", { ...reviewInput, revision: revised.revision, end: 1282, reason: "Revisi lanjutan" });
    const linked = await getReport({ url: "/api/bbm?lane=pilot&month=2026-11" }, response, db, source, "operator", bbm);
    const [saved] = linked.rows;
    assert.deepEqual({ id: saved.id, trip: saved.odo_trip_id, revision: saved.odo_trip_revision, odoEnd: saved.odo_end },
      { id: receipt.id, trip: firstTrip, revision: revised.revision, odoEnd: 1281 });

    const lcdTripId = id(60);
    const lcdAssignment = await request(admin, "assignVehicle", { id: id(63), driverId: driver, vehicleId: "DD2", hours: 2 });
    const startedAt = new Date(Math.max(Date.parse(end.at), Date.parse(lcdAssignment.expiresAt) - 2 * 3_600_000) + 1).toISOString();
    const endedAt = new Date(Date.parse(startedAt) + 60_000).toISOString();
    await request(driver, "capture", { ...start, tripId: lcdTripId, vehicleId: "DD2", at: startedAt, uploadId: id(61),
      png: lcdPhoto("001270").toString("base64"), contextPng: png });
    await request(driver, "capture", { ...end, tripId: lcdTripId, at: endedAt, uploadId: id(62),
      png: lcdPhoto("001275").toString("base64"), contextPng: anotherPng });
    const lcdConfig = odometerReaderConfig({ ODO_LCD_PILOT: "1" });
    await assert.rejects(readTripPhotos(db, scope(driver), lcdTripId, lcdConfig), { code: "PT403" });
    assert.deepEqual(await readTripPhotos(db, scope(admin), lcdTripId, lcdConfig), { ready: 2, failed: false });
    const lcdTrip = (await request(admin, "state")).adminTrips.find(trip => trip.id === lcdTripId);
    assert.equal(lcdTrip.start.ai.read.reader, "seven-segment-v2");
    assert.equal(lcdTrip.start.ai.read.raw, "001270");
    assert.equal(lcdTrip.end.ai.read.raw, "001275");
    assert.equal(lcdTrip.start.ai.read.value, null);
    assert.equal(lcdTrip.finalStart, null);
    assert.equal(assessAiReadings(lcdTrip).canPrefill, false);

    // Pool trips originate in IW29 and use the same admin membership as photo review.
    await sql.exec("reset role");
    await sql.query("insert into public.iw29_imports(id,source,sha256,file_name,object_path,selected_on,exported_at) " +
      "values($1,$2,$3,'fixture','fixture','2026-11-02',now())", [id(70), source, "e".repeat(64)]);
    await sql.query("insert into public.iw29_cost_centers(cost_center,unit,dept) values ('42','Sarana','Operasi')");
    const notifications = ["00000112", "00000113", "00000114", "00000115", "00000116", "00000117"];
    for (const [index, notif] of notifications.entries()) {
      await sql.query("insert into public.iw29_snapshots values($1,$2,$3,now(),$4,$5,true,'TINJAU',false,'',$6)",
        [source, String(index + 1).repeat(32), id(70), index + 1, notif,
          JSON.stringify({ day: "2026-11-02", systemStatus: "NOPR ORAS", userStatus: "NOAP",
            ...(index !== 4 && { order: notif, reportedBy: "Pemohon SAP", costCenter: "42", fuel: "Solar", liters: 2 }),
            ...(index <= 1 || index === 3 ? { description: "PERMINTAAN KENDARAAN DINAS" }
              : index === 2 || index === 5 ? { description: "PERM. BBM KENDARAAN" } : {}) })]);
    }
    await sql.query("insert into public.bbm_sheet_rows values($1,3,'historical','2026-11-03',$2,'0000117'," +
      "'Sarana','Operasi','Dinas','Solar',1,10000,'DD 2','APPR','SAP')", [id(5), notifications[5]]);
    await sql.exec("set role service_role");
    const synced = await rpc("bbm_record_iw29", { p_source: source, p_actor: admin, p_import: id(70), p_rows: [] });
    assert.deepEqual(synced.data, { autoRecorded: 5, autoReview: 1 });
    async function pipeline(stage = "ALL", options = {}, actor = admin) {
      const reply = await rpc("iw29_pipeline", { p_source: source, p_actor: actor, p_status: "ALL",
        p_notif: "", p_stage: stage, p_offset: 0, p_limit: 30, ...options });
      if (reply.error) throw reply.error;
      return reply.data;
    }
    await assert.rejects(pipeline("ALL", {}, bbm), { code: "PT403" });
    const initialPipeline = await pipeline("ALL", { p_limit: 1 });
    assert.deepEqual(initialPipeline.counts, { ALL: 6, NEW: 0, WAITING: 0, ACTIVE: 0, ACTION: 4, DONE: 2 });
    assert.equal(initialPipeline.rows.length, 1);
    assert.equal(initialPipeline.more, true);
    assert.equal((await pipeline("DONE", { p_notif: notifications[5] })).rows[0].fuel_status, "TERCATAT");
    async function workflow(actor, args) {
      const reply = await rpc("bbm_process_request", { p_source: source, p_actor: actor, p_args: args });
      if (reply.error) throw reply.error;
      return reply.data;
    }
    async function realize(args) {
      const reply = await rpc("bbm_post", { p_source: source, p_actor: admin, p_action: "approve", p_args: args });
      if (reply.error) throw reply.error;
      return reply.data;
    }
    const assign = { operation: "save", requestType: "POOL", snapshot: "1".repeat(32), driverId: driver,
      vehicleId: "DD1", destination: "Makassar" };
    await assert.rejects(workflow(bbm, assign), { code: "PT403" });
    const pool = (await workflow(admin, assign)).trip;
    assert.equal(pool.status, "WAITING");
    assert.equal(pool.notif, notifications[0]);
    assert.equal(pool.startAt, null);
    assert.equal((await workflow(admin, assign)).trip.id, pool.id);
    assert.equal((await request(driver, "state")).pendingTrip.id, pool.id);
    assert.equal((await request(admin, "state")).adminTrips.some(trip => trip.id === pool.id), true);
    await assert.rejects(workflow(admin, { ...assign, snapshot: "2".repeat(32) }), { code: "PT409" });

    const fuel = { day: "2026-11-03", unit: "Sarana", requester: "Uji pool", category: "Dinas", fuel: "Solar",
      liters: 2, delivered: true, workflow: true, sapStatus: "NOAP" };
    await assert.rejects(realize({ ...fuel, requestId: id(71), snapshot: assign.snapshot }), { code: "PT409" });
    const [poolFuel] = (await sql.query("select id,status from public.bbm_realizations where source=$1 and notif=$2",
      [source, notifications[0]])).rows;
    assert.equal(poolFuel.status, "TERCATAT");
    const waitingPipeline = await pipeline("WAITING", { p_status: "BBM" });
    assert.equal(waitingPipeline.counts.WAITING, 1);
    assert.equal(waitingPipeline.counts.ACTION, 3);
    assert.equal(waitingPipeline.rows[0].next_action, null);
    assert.equal(waitingPipeline.rows[0].driver, "Driver Uji");
    const captureAt = new Date(Date.parse(pool.assignedAt) + 2_000).toISOString();
    await assert.rejects(request(driver, "capture", { tripId: pool.id, stage: "end", uploadId: id(74),
      pool: true, at: captureAt, png }), { code: "PT409" });
    const poolStart = { tripId: pool.id, stage: "start", uploadId: id(72), pool: true, at: captureAt, png };
    const enRoute = await request(driver, "capture", poolStart);
    assert.equal(enRoute.status, "ACTIVE");
    assert.equal((await pipeline("ACTIVE")).rows[0].notif, notifications[0]);
    assert.equal((await request(driver, "capture", poolStart)).revision, enRoute.revision);
    const manualEnd = { tripId: pool.id, stage: "end", revision: enRoute.revision, at: captureAt, km: 1330,
      reason: "Kamera driver rusak." };
    await assert.rejects(request(driver, "poolManual", manualEnd), { code: "PT403" });
    const returned = await request(admin, "poolManual", manualEnd);
    assert.equal(returned.status, "REVIEW");
    await assert.rejects(request(driver, "capture", { ...poolStart, stage: "end", png: anotherPng, uploadId: id(74) }),
      { code: "PT409" });
    const confirmed = await request(admin, "review", { tripId: pool.id, revision: returned.revision,
      start: 1280, end: 1330, reason: "Cek foto awal dan catatan akhir." });
    assert.equal(confirmed.distance, 50);
    const reportWithPool = await getReport({ url: "/api/bbm?lane=pilot&month=2026-11" }, response, db, source, "operator", admin);
    const poolRow = reportWithPool.rows.find(row => row.id === poolFuel.id);
    assert.deepEqual([poolRow.request_type, poolRow.odo_trip_id, poolRow.distance_km], ["POOL", pool.id, 50]);

    const second = { ...assign, snapshot: "2".repeat(32), destination: "" };
    const waiting = (await workflow(admin, second)).trip;
    assert.equal(waiting.destination, null);
    assert.equal((await workflow(admin, { ...second, operation: "cancel", revision: waiting.revision })).trip, null);
    const reassigned = (await workflow(admin, second)).trip;
    assert.notEqual(reassigned.id, waiting.id);
    const adminAt = new Date(Date.parse(reassigned.assignedAt) + 2_000).toISOString();
    const adminPhoto = await request(admin, "capture", { ...poolStart, tripId: reassigned.id, at: adminAt, uploadId: id(75) });
    assert.equal(adminPhoto.driverId, driver);
    const driverEnd = await request(driver, "capture", { ...poolStart, tripId: reassigned.id, stage: "end", at: adminAt,
      uploadId: id(76), png: anotherPng });
    assert.equal(driverEnd.status, "REVIEW");

    const onlyFuel = "3".repeat(32);
    const automatic = (await pipeline("DONE", { p_notif: notifications[2] })).rows[0];
    assert.deepEqual([automatic.request_type, automatic.next_action], ["BBM_ONLY", null]);
    const autoState = await rpc("bbm_request_state", { p_source: source, p_actor: admin, p_notif: notifications[2] });
    assert.deepEqual([autoState.data.requestType, autoState.data.suggestedRequestType], [null, "BBM_ONLY"]);
    await assert.rejects(realize({ ...fuel, requestId: id(77), snapshot: onlyFuel }), { code: "PT409" });
    const [fuelReceipt] = (await sql.query("select id,status from public.bbm_realizations where source=$1 and notif=$2",
      [source, notifications[2]])).rows;
    assert.equal(fuelReceipt.status, "TERCATAT");
    const [fuelOnlyRow] = (await sql.query("select driver,plate,odo_start,odo_end,sap_order,sap_status,sap_user_status,requester " +
      "from public.bbm_realizations where id=$1", [fuelReceipt.id])).rows;
    assert.deepEqual(fuelOnlyRow, { driver: null, plate: null, odo_start: null, odo_end: null, sap_order: notifications[2],
      sap_status: "NOPR ORAS", sap_user_status: "NOAP", requester: "Pemohon SAP" });

    const manualTrip = (await workflow(admin, { ...assign, snapshot: "4".repeat(32) })).trip;
    const manualAt = new Date(Date.parse(manualTrip.assignedAt) + 2_000).toISOString();
    const manual = { tripId: manualTrip.id, revision: manualTrip.revision, stage: "start", at: manualAt,
      km: 1500, reason: "HP driver mati." };
    const startedManually = await request(admin, "poolManual", manual);
    await assert.rejects(request(driver, "capture", { ...poolStart, tripId: manualTrip.id, at: manualAt,
      uploadId: id(78) }), { code: "PT409" });
    const completedManually = await request(admin, "poolManual", {
      ...manual, stage: "end", revision: startedManually.revision, km: 1555
    });
    assert.deepEqual([completedManually.status, completedManually.finalStart, completedManually.finalEnd, completedManually.distance],
      ["VERIFIED", 1500, 1555, 55]);
    assert.equal((await sql.query("select count(*)::integer count from public.odo_trip_events where source=$1 and trip_id=$2",
      [source, manualTrip.id])).rows[0].count, 2);
    const actionPipeline = await pipeline("ACTION", { p_limit: 1 });
    assert.deepEqual(actionPipeline.counts, { ALL: 6, NEW: 0, WAITING: 0, ACTIVE: 0, ACTION: 2, DONE: 4 });
    assert.equal(actionPipeline.more, true);
    const donePool = (await pipeline("DONE", { p_notif: "00000115" })).rows[0];
    assert.equal(donePool.request_type, "POOL");
    assert.equal(donePool.trip_status, "VERIFIED");
    assert.equal(donePool.fuel_status, "TERCATAT");

    await sql.exec("reset role; set role authenticated");
    await assert.rejects(sql.query("select * from public.odo_trips"), /permission denied/);
    await assert.rejects(sql.query("select public.odo_state($1,$2)", [source, driver]), /permission denied/);
    await assert.rejects(sql.query("select public.bbm_odometer_trips($1,$2,'Driver Uji','DD1','2026-10-31')", [source, bbm]), /permission denied/);
    await assert.rejects(sql.query("select public.iw29_pipeline($1,$2,'ALL','','ALL',0,30)", [source, admin]), /permission denied/);
  } finally { await sql.close(); }
});

test("LCD mengenali kedua polaritas dan menyimpan nol awal, dengan penolakan foto meragukan", () => {
  for (const lightInk of [true, false]) {
    assert.equal(readLcdDigits(lcdPhoto("01234567", { lightInk })), "01234567");
    assert.equal(readLcdDigits(lcdPhoto("008911", { lightInk })), "008911");
  }
  assert.equal(readLcdDigits(lcdPhoto("123.4")), "");
  assert.equal(readLcdDigits(lcdPhoto("2345", { clipped: true })), "");
  assert.equal(readLcdDigits(lcdPhoto("2345", { lowContrast: true })), "");
});

test("LCD menoleransi bingkai, kemiringan, dan kontras tidak merata tanpa menghapus desimal", () => {
  for (const lightInk of [true, false]) {
    assert.equal(readLcdDigits(framedLcdPhoto("076428", lightInk)), "076428");
    assert.equal(readLcdDigits(framedLcdPhoto("123.4", lightInk)), "");
  }
});

test("pilot LCD memakai Gemini bila potongan hilang atau digit gagal", async () => {
  assert.equal(odometerReaderConfig({ ODO_LCD_PILOT: "1", VERCEL_ENV: "production" }), null);
  assert.equal(odometerReaderConfig({ ODO_LCD_PILOT: "0" }), null);
  const config = odometerReaderConfig({ ODO_LCD_PILOT: "1", ODO_GEMINI_API_KEY: "fixture" });
  const crop = lcdPhoto("001237");
  const context = Buffer.from("fixture konteks panel");
  const result = await readConfiguredOdometerPhoto(config, [crop, context], () => assert.fail("Gemini dipanggil"));
  assert.equal(result.raw, "001237");
  assert.equal(result.value, null);
  assert.equal(result.unit, "UNKNOWN");

  let requests = 0;
  const mockGemini = async () => {
    requests++;
    return Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify({
      digits: "1237", display: "ODO", unit: "KM", readable: true, speedometerUnit: "UNKNOWN"
    }) }] } }] });
  };
  for (const images of [[crop], [lcdPhoto("123.4"), context]]) {
    const fallback = await readConfiguredOdometerPhoto(config, images, mockGemini);
    assert.equal(fallback.value, 1237);
    assert.equal(fallback.reader, config.gemini.model);
  }
  assert.equal(requests, 2);
  const manual = await readConfiguredOdometerPhoto(odometerReaderConfig({ ODO_LCD_PILOT: "1" }), [crop]);
  assert.equal(manual.value, null);
  assert.match(manual.reason, /memerlukan potongan/);
});

test("Gemini membaca potongan dan konteks, memisahkan satuan dan membatasi pengisian otomatis", async () => {
  const config = odometerAiConfig({ ODO_GEMINI_API_KEY: "fixture" });
  assert.equal(odometerAiConfig({}), null);
  assert.equal(odometerAiConfig({ ODO_GEMINI_API_KEY: "fixture", ODO_GEMINI_MODEL: "../other" }), null);
  const draft = { digits: "000072", readable: true, display: "ODO", unit: "KM", speedometerUnit: "UNKNOWN" };
  const read = await readOdometerPhoto(config, [Buffer.from("crop"), Buffer.from("context")], async (url, request) => {
    assert.equal(new URL(url).hostname, "generativelanguage.googleapis.com");
    assert.equal(request.headers["x-goog-api-key"], "fixture");
    assert.ok(!url.includes("fixture"));
    const body = JSON.parse(request.body);
    assert.equal(body.generationConfig.responseMimeType, "application/json");
    assert.deepEqual(body.contents[0].parts.slice(1).map((part) =>
      Buffer.from(part.inlineData.data, "base64").toString()), ["crop", "context"]);
    return Response.json({ candidates: [{ finishReason: "STOP", content: {
      parts: [{ thought: true, text: "ignore" }, { text: JSON.stringify(draft) }]
    } }] });
  });
  assert.equal(read.value, 72);
  assert.equal(read.raw, "000072");
  for (const change of [{ display: "TRIP" }, { unit: "MI" }, { digits: "7.2" }, { unit: "UNKNOWN", speedometerUnit: "DUAL" }]) {
    assert.equal(normalizeOdometerReading({ ...draft, ...change }).value, null);
  }
  const inferred = normalizeOdometerReading({ ...draft, unit: "UNKNOWN", speedometerUnit: "KMH" });
  assert.equal(inferred.inferredUnit, true);
  const reading = (value, inferredUnit = false) => ({ ai: { read: { value, inferredUnit } } });
  const trip = { startAt: "2026-12-06T05:00:00Z", endAt: "2026-12-06T05:05:00Z", start: reading(43_443), end: reading(43_450) };
  assert.equal(assessAiReadings(trip).canPrefill, true);
  assert.match(assessAiReadings({ ...trip, end: reading(76_428) }).warning, /durasi/);
  assert.match(assessAiReadings({ ...trip, end: reading(43_442) }).warning, /lebih kecil/);
  assert.match(assessAiReadings({ ...trip, end: reading(43_450, true) }).warning, /satuan/);
});
