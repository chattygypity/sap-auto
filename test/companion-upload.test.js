import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import ExcelJS from "exceljs";
import handler from "../api/pendamping.js";

test("Pendamping menyelesaikan impor dari unggahan yang sudah ada dengan ID yang sama", async (t) => {
  const source = "fixture-iw29";
  const fileName = "IW29_20261209_20261209T123502_WITA_aaaaaaaaaaaa.xlsx";
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("IW29");
  sheet.addRow(["Notif date", "Notification", "Order", "Description", "Sys status", "User status",
    "Cost center", "PLS", "Report by", "Sort Filed"]);
  sheet.addRow(["09.12.2026", "00001234", "000012345", "Pengisian BBM", "NOPR ORAS", "APPR",
    "00042", "01", "Operator", "BBM PERTAMAX 12,5 LITER"]);
  const bytes = Buffer.from(await workbook.xlsx.writeBuffer());
  const [id, claimId, uploadId, requesterId, deviceId, receiptId] = Array.from({ length: 6 },
    (_, index) => "00000000-0000-4000-8000-" + String(index + 1).padStart(12, "0"));
  const receipt = { id: receiptId, file_name: fileName, counts: { read: 1 } };
  const job = { id, status: "XLSX_READY", upload_id: uploadId, requester_id: requesterId };
  const upload = { id: uploadId, file_name: fileName, byte_size: bytes.length, import_id: null };
  let stored = false;
  let commits = 0;
  const storagePath = "/storage/v1/object";
  const objectKey = `iw29-private/${uploadId}.xlsx`;
  const signPath = `${storagePath}/upload/sign/${objectKey}`;
  const settings = { VITE_SUPABASE_URL: "https://storage.example.test", SUPABASE_SECRET_KEY: "test-key",
    IW29_SAP_SOURCE: source };
  const previous = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
  Object.assign(process.env, settings);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const { pathname, origin } = new URL(input);
    assert.equal(origin, settings.VITE_SUPABASE_URL);
    if (pathname === "/rest/v1/iw29_devices") return Response.json({ id: deviceId });
    if (pathname === "/rest/v1/iw29_uploads") return Response.json(upload);
    if (pathname === "/rest/v1/iw29_imports") return Response.json(receipt);
    if (pathname === signPath) {
      assert.equal(new Headers(init.headers).has("x-upsert"), false);
      return stored
        ? Response.json({ code: "KeyAlreadyExists", message: "The resource already exists" }, { status: 409 })
        : Response.json({ url: `/object/upload/sign/${objectKey}?token=test` });
    }
    if (pathname === `${storagePath}/${objectKey}` && stored) return new Response(bytes);
    const args = JSON.parse(init.body);
    if (pathname === "/rest/v1/rpc/iw29_commit_import") {
      assert.equal(args.p_upload, uploadId);
      assert.equal(args.p_user, requesterId);
      assert.equal(args.p_selected, "2026-12-09");
      assert.equal(args.p_exported, "2026-12-09T12:35:02+08:00");
      assert.equal(args.p_sha256, createHash("sha256").update(bytes).digest("hex"));
      assert.equal(args.p_read, 1);
      assert.equal(args.p_rows.length, 1);
      commits++;
      upload.import_id = receiptId;
      return Response.json(receipt);
    }
    assert.equal(pathname, "/rest/v1/rpc/iw29_pc_job");
    assert.equal(args.p_pc, deviceId);
    assert.equal(args.p_args.jobId, id);
    assert.equal(args.p_args.claimId, claimId);
    if (args.p_action === "finalize" && upload.import_id) {
      Object.assign(job, { status: "COMPLETED", receipt_id: receiptId });
    }
    return Response.json(job);
  });
  async function post(action) {
    const response = { setHeader() {}, status(code) { this.code = code; return this; }, json(body) { return body; } };
    const reply = await handler({ method: "POST", headers: { authorization: "Bearer iw29_pc_" + "a".repeat(64) },
      body: { action, jobId: id, claimId, name: fileName, size: bytes.length } }, response);
    assert.equal(response.code, 200, JSON.stringify(reply));
    return reply;
  }

  assert.match((await post("prepare")).upload.url, /token=test$/);
  stored = true;
  const recovered = await post("prepare");
  assert.equal(recovered.job.status, "COMPLETED");
  assert.equal(recovered.job.receipt_id, receiptId);
  assert.equal(recovered.receipt.id, receiptId);
  assert.equal((await post("prepare")).job.status, "COMPLETED");
  assert.equal((await post("process")).receipt.id, receiptId);
  assert.equal(commits, 1);
});
