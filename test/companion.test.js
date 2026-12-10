import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const migrations = new URL("../supabase/migrations/", import.meta.url);
const ids = Array.from({ length: 12 }, (_, i) => "00000000-0000-4000-8000-" + String(i + 1).padStart(12, "0"));
const [reviewer, second, pc, otherPc, requestId, secondRequest, claim, otherClaim, decisionId] = ids;
const day = "2025-06-01";
const source = "fixture-iw29";
const file = "IW29_20250601_20250601T105001_WITA_aaaaaaaaaa12.xlsx";
const reportRows = [{
  snapshot_key: "d".repeat(32), row_number: 2, notif: "00000123", valid_notif: true,
  status: "SIAP", indication: true, reason: "", data: { order: "0012345", liters: 10, systemStatus: "NOPR ORAS" }
}];

async function withQueue(check) {
  const db = new PGlite();
  try {
    await db.exec(
      "create role anon; create role authenticated; create role service_role bypassrls; " +
      "create schema auth; create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,invited_at timestamptz,banned_until timestamptz,is_anonymous boolean default false); " +
      "create schema storage; create table storage.buckets(id text primary key, name text, public bool, file_size_limit int, allowed_mime_types text[]);"
    );
    for (const name of (await readdir(migrations)).filter((name) => name.endsWith(".sql")).sort()) {
      await db.exec(await readFile(new URL(name, migrations), "utf8"));
    }
    await db.query("insert into auth.users values ($1),($2)", [reviewer, second]);
    await db.query("insert into public.iw29_members values ($1,'reviewer'),($2,'reviewer')", [reviewer, second]);
    await db.exec("set role service_role");
    await db.query("insert into public.iw29_devices(id,source,label,token_hash) values ($1,$2,'PC A',$3),($4,$2,'PC B',$5)",
      [pc, source, "a".repeat(64), otherPc, "b".repeat(64)]);
    async function call(kind, actor, action, args = {}) {
      const { rows } = await db.query("select public.iw29_" + kind + "_job($1,$2,$3,$4) as result",
        [source, actor, action, JSON.stringify(args)]);
      return rows[0].result;
    }
    async function commit(upload, digest) {
      const { rows } = await db.query("select public.iw29_commit_import($1,$2,$3,$4,$5,$6) as result",
        [upload.upload_id, reviewer, digest, day, "2025-06-01T10:50:01+08:00", JSON.stringify(reportRows)]);
      return rows[0].result;
    }
    await check({ db, call, commit });
  } finally { await db.close(); }
}

test("antrean perangkat, sesi ganda, pemulihan file dan tanda terima impor", () => (
  withQueue(async ({ db, call, commit }) => {
    const request = { deviceId: pc, requestId, date: day };
    const queued = await call("web", reviewer, "enqueue", request);
    assert.equal(queued.status, "WAITING");
    assert.equal((await call("web", reviewer, "enqueue", request)).id, queued.id);
    await assert.rejects(call("web", reviewer, "enqueue", { ...request, requestId: secondRequest }), /ekspor aktif/);
    assert.equal(await call("pc", otherPc, "claim", { claimId: otherClaim }), null);
    const claimed = await call("pc", pc, "claim", { claimId: claim });
    assert.equal(claimed.status, "RUNNING");
    assert.equal(claimed.selected_on, day);
    assert.equal((await call("pc", pc, "claim", { claimId: claim })).id, queued.id);
    assert.equal(await call("pc", pc, "claim", { claimId: otherClaim }), null);
    const scoped = { jobId: queued.id, claimId: claim };
    await assert.rejects(call("pc", otherPc, "read", scoped), /tidak diklaim/);
    assert.equal((await call("pc", pc, "waitDuplicateLogin", { ...scoped, decisionId })).status, "AWAITING_SAP_DECISION");
    await assert.rejects(call("web", second, "decide", { ...scoped, decisionId, decision: "terminate" }), /reviewer peminta/);
    await call("web", reviewer, "decide", { ...scoped, decisionId, decision: "terminate" });
    assert.equal((await call("pc", pc, "waitDuplicateLogin", { ...scoped, decisionId })).decision, "terminate");
    assert.equal((await call("pc", pc, "finish", { ...scoped, result: "interrupted" })).status, "CHECK_REQUIRED");
    const xlsx = { ...scoped, name: file, size: 2000, date: day };
    const upload = await call("pc", pc, "prepare", xlsx);
    assert.equal(upload.status, "XLSX_READY");
    assert.equal((await call("pc", pc, "prepare", xlsx)).upload_id, upload.upload_id);
    await assert.rejects(call("pc", pc, "prepare", { ...xlsx, size: 2100 }), /XLSX asli/);
    await assert.rejects(call("pc", pc, "finalize", scoped), /Tanda terima impor belum tersedia/);

    const receipt = await commit(upload, "f".repeat(64));
    const done = await call("pc", pc, "finalize", scoped);
    assert.equal(done.status, "COMPLETED");
    assert.equal(done.receipt_id, receipt.id);
    assert.equal((await call("pc", pc, "finalize", scoped)).receipt_id, receipt.id);

    const range = { ...request, deviceId: otherPc, requestId: ids[9], endDate: "2025-06-30" };
    await assert.rejects(call("web", reviewer, "enqueue", range), /Perbarui dan jalankan ulang/);
    await call("pc", otherPc, "ping", { supportsEndDate: true });
    await assert.rejects(call("web", reviewer, "enqueue", { ...range, endDate: "2025-05-31" }), /Tanggal akhir/);
    const ranged = await call("web", reviewer, "enqueue", range);
    assert.equal(ranged.end_on, "2025-06-30");
    assert.equal(await call("pc", otherPc, "claim", { claimId: otherClaim }), null);
    const claimedRange = await call("pc", otherPc, "claim", { claimId: otherClaim, supportsEndDate: true });
    assert.equal(claimedRange.id, ranged.id);
    assert.equal(claimedRange.end_on, "2025-06-30");
    const rangeUpload = { ...xlsx, jobId: ranged.id, claimId: otherClaim };
    await assert.rejects(call("pc", otherPc, "prepare", rangeUpload), /Tanggal pilihan/);
    await assert.rejects(call("pc", otherPc, "prepare", { ...rangeUpload, endDate: "2025-06-29" }), /Tanggal pilihan/);
    const acceptedRange = await call("pc", otherPc, "prepare", { ...rangeUpload, endDate: range.endDate,
      name: file.replace("20250601_", "20250601-20250630_") });
    assert.equal(acceptedRange.status, "XLSX_READY");
    await call("pc", otherPc, "finish", { jobId: ranged.id, claimId: otherClaim, result: "invalid_xlsx" });

    const pending = await call("web", reviewer, "enqueue", { ...request, requestId: secondRequest });
    await call("web", reviewer, "revoke", { deviceId: pc });
    await assert.rejects(call("pc", pc, "claim", { claimId: claim }), /Kunci Pendamping tidak berlaku/);
    assert.equal((await db.query("select status from public.iw29_export_jobs where id=$1", [pending.id])).rows[0].status,
      "CANCELLED");

    await db.exec("reset role; set role authenticated");
    await assert.rejects(db.query("select * from public.iw29_devices"), /permission denied/);
    await assert.rejects(db.query("select public.iw29_pc_job(null,null,null,null)"), /permission denied/);
  })
));

test("reviewer membatalkan antrean PC lain dengan status terkini dan menjaga impor", () => (
  withQueue(async ({ db, call, commit }) => {
    const cancel = async (id, status, actor = second, target = source) => {
      const { rows } = await db.query("select public.iw29_cancel_export($1,$2,$3,$4) as result",
        [target, actor, id, status]);
      return rows[0].result;
    };
    const waiting = await call("web", reviewer, "enqueue", { deviceId: pc, requestId, date: day });
    await assert.rejects(cancel(waiting.id, "WAITING", ids[9]), /peran reviewer/);
    await assert.rejects(cancel(waiting.id, "WAITING", second, "other-source"), /tidak ditemukan/);
    const cancelled = await cancel(waiting.id, "WAITING");
    assert.equal(cancelled.status, "CANCELLED");
    assert.equal(cancelled.cancelled_by, second);
    assert.equal(cancelled.requester_id, reviewer);
    assert.equal((await cancel(waiting.id, "WAITING", reviewer)).cancelled_by, second);
    assert.equal(await call("pc", pc, "claim", { claimId: claim }), null);

    const next = await call("web", reviewer, "enqueue", { deviceId: otherPc, requestId: secondRequest, date: day });
    const scoped = { jobId: next.id, claimId: otherClaim };
    assert.equal((await call("pc", otherPc, "claim", scoped)).status, "RUNNING");
    await assert.rejects(cancel(next.id, "WAITING"), /Status ekspor sudah berubah/);
    await assert.rejects(cancel(next.id, "RUNNING"), /Pendamping masih merespons/);
    const upload = await call("pc", otherPc, "prepare", { ...scoped, name: file, size: 2000, date: day });
    await db.query("update public.iw29_export_jobs set last_seen_at=null, updated_at=now()-interval '3 minutes' where id=$1",
      [next.id]);
    await assert.rejects(cancel(next.id, "XLSX_READY"), /Pendamping masih merespons/);
    await db.query("update public.iw29_devices set last_seen_at=now()-interval '3 minutes' where id=$1", [otherPc]);
    assert.equal((await cancel(next.id, "XLSX_READY")).status, "CANCELLED");
    await assert.rejects(commit(upload, "a".repeat(64)), /Antrean ekspor sudah dibatalkan/);
    assert.equal((await db.query("select count(*)::int as n from public.iw29_imports")).rows[0].n, 0);
    assert.equal((await call("pc", otherPc, "finish", { ...scoped, result: "interrupted" })).status, "CANCELLED");

    const reviewed = await call("web", reviewer, "enqueue", { deviceId: pc, requestId: ids[10], date: day });
    const reviewArgs = { jobId: reviewed.id, claimId: claim };
    await call("pc", pc, "claim", reviewArgs);
    await call("pc", pc, "finish", { ...reviewArgs, result: "interrupted" });
    assert.equal((await cancel(reviewed.id, "CHECK_REQUIRED")).status, "CANCELLED");

    const last = await call("web", reviewer, "enqueue", { deviceId: pc, requestId: ids[11], date: day });
    const lastArgs = { jobId: last.id, claimId: decisionId };
    await call("pc", pc, "claim", lastArgs);
    const uploaded = await call("pc", pc, "prepare", { ...lastArgs, name: file, size: 2000, date: day });
    const committed = await commit(uploaded, "a".repeat(64));
    await db.query("update public.iw29_export_jobs set last_seen_at=null, updated_at=now()-interval '3 minutes' where id=$1",
      [last.id]);
    await db.query("update public.iw29_devices set last_seen_at=now()-interval '3 minutes' where id=$1", [pc]);
    const reconciled = await cancel(last.id, "XLSX_READY");
    assert.equal(reconciled.status, "COMPLETED");
    assert.equal(reconciled.receipt_id, committed.id);
    assert.equal(reconciled.cancelled_by, null);
    assert.equal((await db.query("select count(*)::int as n from public.iw29_devices where revoked_at is null")).rows[0].n, 2);

    await db.exec("reset role; set role authenticated");
    await assert.rejects(cancel(waiting.id, "WAITING"), /permission denied/);
  })
));
