import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { accountRedirect, accountsRequest } from "../api/accounts.js";
import { readAccountRoute } from "../src/account-auth.js";

const id = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const [admin, driver, other, invitation, sync] = [1, 2, 3, 4, 5].map(id);
const source = "accounts-test";
const folder = new URL("../supabase/migrations/", import.meta.url);
const previewOrigin = "https://app-preview.example.test";
const environment = {
  VERCEL_ENV: "preview", VERCEL_BRANCH_URL: "app-preview.example.test", VERCEL_PROJECT_PRODUCTION_URL: "app.example.test"
};

test("Admin Akun mengatur peran, mengaudit perubahan, dan mengirim undangan serta pemulihan", async () => {
  const sql = new PGlite();
  try {
    await sql.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth;
      create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,
        invited_at timestamptz,banned_until timestamptz,is_anonymous boolean default false);
      create schema storage;
      create table storage.buckets(id text primary key,name text,public bool,file_size_limit int,allowed_mime_types text[]);
    `);
    for (const file of (await readdir(folder)).filter((file) => file.endsWith(".sql")).sort()) {
      await sql.exec(await readFile(new URL(file, folder), "utf8"));
    }
    await sql.exec(`
      insert into auth.users(id,email,email_confirmed_at,invited_at) values
        ('${admin}','admin@example.test',now(),null),('${driver}','driver@example.test',now(),null),
        ('${other}','other@example.test',now(),null),('${invitation}','invited@example.test',null,now());
      insert into public.account_admin_members values ('${admin}');
      insert into public.iw29_members values ('${other}','reviewer');
      insert into public.admin_data_members values ('${source}','${other}'),('other-source','${driver}');
      insert into public.bbm_sheet_sync(id,source,workbook_hash,captured_at,expected_rows,catalog,report_month)
        values ('${sync}','${source}',repeat('a',64),now(),0,'{"drivers":[{"name":"Pengemudi Uji"}]}','2026-12-01');
      insert into public.bbm_sheet_current values ('${source}','${sync}');
      set role authenticated;
    `);
    await assert.rejects(sql.query("select public.account_admin_allowed($1)", [admin]), { code: "42501" });
    await assert.rejects(sql.query("select public.account_admin_save($1,$2,$3,'{}','{}')",
      [source, admin, driver]), { code: "42501" });
    await sql.exec("set role service_role");
    await assert.rejects(sql.query("select * from public.account_access_events"), { code: "42501" });
    const messages = [];
    const db = {
      auth: {
        getUser: async (token) => ({ data: { user: { id: token } } }),
        admin: {
          async inviteUserByEmail(email, options) {
            messages.push({ action: "invite", email, ...options });
            return { data: { user: { id: invitation, email } } };
          },
          async getUserById(user) {
            const { rows } = await sql.query("select email,email_confirmed_at from auth.users where id=$1", [user]);
            return { data: { user: rows[0] } };
          }
        },
        async resetPasswordForEmail(email, options) {
          messages.push({ action: "reset", email, ...options });
          return { data: {} };
        }
      },
      async rpc(name, args) {
        const signature = {
          account_admin_allowed: "$1", account_admin_directory: "$1,$2,$3,$4", account_admin_save: "$1,$2,$3,$4,$5"
        }[name];
        assert.ok(signature);
        const { rows } = await sql.query("select public." + name + "(" + signature + ") as payload", Object.values(args));
        return { data: rows[0].payload };
      }
    };
    // Simulate Supabase's user admin API using the test fixture, independent of the data API role.
    await sql.exec("reset role; grant usage on schema auth to service_role; grant select on auth.users to service_role; set role service_role");
    const request = (query = "", actor = admin, body) => accountsRequest({
      method: body ? "POST" : "GET", url: "/api/accounts" + query, body,
      headers: { host: "untrusted.example.test", ...(actor && { authorization: "Bearer " + actor }) }
    }, db, source, environment);
    const post = (body, actor) => request("", actor, body);
    const directory = (search) => request("?view=directory&search=" + encodeURIComponent(search ?? ""));

    await assert.rejects(request("", ""), { status: 401 });
    assert.deepEqual(await request("", other), { allowed: false });
    await assert.rejects(request("?view=directory", other), { status: 403 });
    await assert.rejects(post({ action: "invite", email: "new@example.test" }, other), { status: 403 });
    await assert.rejects(post({ action: "reset", id: admin }, other), { status: 403 });
    assert.equal(messages.length, 0);
    assert.deepEqual(await request(), { allowed: true });
    const { rows, drivers } = await directory();
    assert.equal(rows.length, 4);
    assert.deepEqual(drivers, ["Pengemudi Uji"]);
    const row = rows.find(row => row.id === driver);
    assert.equal(row.roles.dataAdmin, false);
    const prior = row.roles;
    const roles = { ...prior, iw29Role: "reviewer", driverName: "Pengemudi Uji", odometerActive: true, dataAdmin: true };
    const save = (user, fields, expected, actor) => post({ action: "save", id: user, roles: fields, expected }, actor);
    await assert.rejects(save(driver, roles, prior, other), { status: 403 });
    await assert.rejects(save(driver, { ...roles, driverName: "Tidak ada" }, prior), { code: "PT400" });
    assert.deepEqual(await save(driver, roles, prior), { roles });
    await assert.rejects(save(driver, prior, prior), { code: "PT409" });

    const otherRoles = rows.find(row => row.id === other).roles;
    await assert.rejects(save(other, { ...otherRoles, odometerActive: true, driverName: roles.driverName }, otherRoles),
      { code: "PT409" });
    await sql.query(`insert into public.odo_assignments(source,id,driver_id,vehicle_id,plate,status)
      values ($1,$2,$3,'V1','DD 1','APPROVED')`, [source, id(12), driver]);
    assert.deepEqual(await save(driver, prior, roles), { roles: prior });
    assert.equal((await sql.query("select active from public.odo_members where source=$1 and user_id=$2",
      [source, driver])).rows[0].active, false);

    const adminRoles = rows.find(row => row.id === admin).roles;
    await assert.rejects(save(admin, { ...adminRoles, accountAdmin: false }, adminRoles), { code: "PT409" });
    const inviteeRoles = rows.find(row => row.id === invitation).roles;
    await save(invitation, { ...inviteeRoles, accountAdmin: true }, inviteeRoles);
    await assert.rejects(save(admin, { ...adminRoles, accountAdmin: false }, adminRoles), { code: "PT409" });
    assert.deepEqual((await directory("DRIVER@")).rows.map(row => row.id), [driver]);

    await post({ action: "invite", email: " INVITED@EXAMPLE.TEST ", redirectTo: "https://untrusted.example.test" });
    await assert.rejects(post({ action: "reset", id: invitation }), { status: 409 });
    await post({ action: "reset", id: driver, email: "pretend@example.test" });
    assert.deepEqual(messages, [
      { action: "invite", email: "invited@example.test", redirectTo: previewOrigin + "/?auth=finish" },
      { action: "reset", email: "driver@example.test", redirectTo: previewOrigin + "/?auth=finish" }
    ]);
    await sql.exec("reset role");
    const { rows: [audit] } = await sql.query("select count(*)::int as n from public.account_access_events where actor_id=$1", [admin]);
    assert.equal(audit.n, 3);
    assert.equal((await sql.query("select 1 from public.admin_data_members where source='other-source' and user_id=$1",
      [driver])).rows.length, 1);
  } finally { await sql.close(); }
});

test("tautan akun dipisahkan dari sesi login biasa", () => {
  assert.deepEqual(readAccountRoute(previewOrigin + "/?auth=finish"), { mode: "finish", authorize: null });
  assert.deepEqual(readAccountRoute(previewOrigin + "/?auth=finish#error_code=otp_expired&type=recovery"),
    { mode: "finish", authorize: null });
  assert.deepEqual(readAccountRoute(previewOrigin + "/#type=invite&access_token=fixture&refresh_token=fixture"),
    { mode: "finish", authorize: { access_token: "fixture", refresh_token: "fixture" } });
  assert.deepEqual(readAccountRoute(previewOrigin + "/?token_hash=fixture&type=recovery"),
    { mode: "finish", authorize: { type: "recovery", token_hash: "fixture" } });
  assert.deepEqual(readAccountRoute(previewOrigin + "/?auth=change"), { mode: "change" });
  assert.equal(accountRedirect({ ...environment, VERCEL_ENV: "production" }), "https://app.example.test/?auth=finish");
  assert.throws(() => accountRedirect({ SAP_AUTO_ACCOUNT_ORIGIN: "http://external.example.test" }), { status: 503 });
});

test("pesan 429 membedakan kuota email bersama, jeda kirim ulang, dan batas permintaan umum", async () => {
  const cases = [
    { error: { status: 429, code: "over_email_send_rate_limit", message: "email rate limit exceeded" },
      match: /Kuota email proyek Supabase.*Undangan dan reset kata sandi berbagi kuota/ },
    { error: { status: 429, message: "Email rate limit exceeded" },
      match: /Kuota email proyek Supabase/ },
    { error: { status: 429, code: "over_email_send_rate_limit",
      message: "For security purposes, you can only request this after 37 seconds." }, match: /jeda 37 detik/ },
    { error: { status: 429, code: "over_request_rate_limit", message: "Request rate limit reached" },
      match: /membatasi permintaan/ }
  ];

  for (const { error, match } of cases) {
    const db = {
      rpc: async () => ({ data: true }),
      auth: {
        getUser: async () => ({ data: { user: { id: admin } } }),
        admin: {
          inviteUserByEmail: async () => ({ error }),
          getUserById: async () => ({ data: { user: { email: "driver@example.test", email_confirmed_at: "verified" } } })
        },
        resetPasswordForEmail: async () => ({ error })
      }
    };
    for (const body of [{ action: "invite", email: "driver@example.test" }, { action: "reset", id: driver }]) {
      await assert.rejects(accountsRequest({
        method: "POST", url: "/api/accounts", body, headers: { authorization: "Bearer session-test" }
      }, db, source, environment), { status: 429, message: match });
    }
  }
});
