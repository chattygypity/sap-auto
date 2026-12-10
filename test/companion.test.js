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

test("antrean perangkat, sesi ganda, pemulihan file dan tanda terima impor", async () => {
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

    const receipt = (await db.query("select public.iw29_commit_import($1,$2,$3,$4,$5,$6) as result",
      [upload.upload_id, reviewer, "f".repeat(64), day, "2025-06-01T10:50:01+08:00", JSON.stringify([
        { snapshot_key: "d".repeat(32), row_number: 2, notif: "00000123", valid_notif: true,
          status: "SIAP", indication: true, reason: "", data: { order: "0012345", liters: 10, systemStatus: "NOPR ORAS" } }
      ])])).rows[0].result;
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
  } finally { await db.close(); }
});
