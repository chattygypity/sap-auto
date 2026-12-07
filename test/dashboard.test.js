import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { build } from "vite";

test("membuka revisi IW29 dan mengembalikan filter, halaman, serta fokus kandidat", async () => {
  const auth = "\0test-supabase";
  const bundled = await build({
    configFile: false,
    logLevel: "silent",
    define: {
      "import.meta.env.VITE_SUPABASE_URL": JSON.stringify("https://test.example"),
      "import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY": JSON.stringify("publishable-test")
    },
    plugins: [{
      name: "test-supabase-auth",
      enforce: "pre",
      resolveId(id) { if (id === "@supabase/supabase-js") return auth; },
      load(id) {
        if (id !== auth) return;
        return "export function createClient() { return { auth: { onAuthStateChange(callback) {"
          + "queueMicrotask(() => callback('INITIAL_SESSION', { user: { id: 'reviewer',"
          + "email: 'reviewer@example.test' }, access_token: 'session-test' }));"
          + "return { data: { subscription: { unsubscribe() {} } } }; } } }; }";
      }
    }],
    build: { write: false, minify: false }
  });
  const code = bundled.output.find((file) => file.type === "chunk" && file.isEntry).code;
  const dom = new JSDOM('<div id="app"></div>', { url: "https://test.example", runScripts: "outside-only" });
  const { window } = dom;
  const errors = [];
  window.addEventListener("error", (event) => errors.push(event.message));
  const pending = new Map();
  const candidateRequests = [];
  const countFields = { ready: 1, review: 0, other: 0, revisions: 0, duplicates: 0 };
  const oldRow = { snapshot_key: "old", exported_at: "2026-12-05T13:00:00Z", notif: "990000610001",
    valid_notif: true, status: "SIAP", indication: true, data: { day: "2026-12-03",
      order: "99000610001", fuel: "Pertamax", liters: 12.5, description: "Data uji" } };
  const latestRow = { ...oldRow, snapshot_key: "new", exported_at: "2026-12-05T13:01:00Z",
    data: { ...oldRow.data, liters: 15 } };
  const reply = (rows, more = false) => new Response(JSON.stringify({ role: "reviewer", rows, more }));
  const receiptId = "19a7bda6-6bed-4bdb-96a0-6a0d607c07db";
  const receipt = { id: receiptId, file_name: "IW29_sintetis.xlsx",
    imported_at: "2026-12-05T13:00:00Z", counts: countFields };
  const receiptQueries = [];
  const recoveryRequests = [];
  window.localStorage.setItem("iw29:pending:reviewer", JSON.stringify({ uploadId: "pending-id", name: receipt.file_name }));
  window.fetch = async (path, options) => {
    const request = new URL(path, window.location.href);
    if (request.pathname === "/api/bbm") {
      return new Response(JSON.stringify({ today: "2026-12-05", catalog: {}, summary: { count: 0, liters: 0, cost: 0 },
        departments: [], units: [], trend: [], rows: [], vehicles: [] }));
    }
    if (request.pathname === "/api/pendamping") {
      const base = { device_id: "pc", selected_on: "2026-12-05", updated_at: "2026-12-05T13:00:00Z" };
      return new Response(JSON.stringify({ devices: [{ id: "pc", label: "PC Uji", last_seen_at: null }], jobs: [
        { ...base, id: "stalled", status: "CHECK_REQUIRED", mine: true },
        { ...base, id: "other", status: "AWAITING_SAP_DECISION", mine: false, decision_expires_at: "2099-01-01T00:00:00Z" },
        { ...base, id: "done", status: "COMPLETED", receipt_id: receiptId }
      ] }));
    }
    if (options.method === "POST") {
      recoveryRequests.push(JSON.parse(options.body));
      return new Response(JSON.stringify(receipt));
    }
    const mode = request.searchParams.get("view");
    if (mode === "imports") {
      const key = request.searchParams.get("receipt");
      if (key) {
        receiptQueries.push(key);
        return reply(key === receiptId ? [receipt] : []);
      }
      return reply([{ id: "receipt", file_name: "IW29_sintetis.xlsx",
        imported_at: "2026-12-05T13:00:00Z", counts: countFields }]);
    }
    const key = [mode, request.searchParams.get("page") ?? "", request.searchParams.get("status") ?? ""].join(":");
    if (mode === "candidates") candidateRequests.push(key);
    return new Promise((resolve) => pending.set(key, resolve));
  };
  const bodyText = () => window.document.body.textContent;
  const button = (label) => [...window.document.querySelectorAll("button")].find((b) => b.textContent === label);
  const currentQuery = (mode, page = "0", status = "BBM") => mode + ":" + page + ":" + status;
  async function until(check) {
    for (let attempt = 0; attempt < 100; attempt++) {
      assert.deepEqual(errors, []);
      if (check()) return;
      await setTimeout(15);
    }
    assert.fail("Tampilan yang diharapkan tidak muncul: " + bodyText());
  }

  try {
    window.eval(code);
    const firstPage = currentQuery("candidates");
    await until(() => pending.has(firstPage));
    assert.ok(bodyText().includes("Memuat data IW29"));
    const staleCandidates = pending.get(firstPage);

    button("Riwayat impor").click();
    await until(() => button("IW29"));
    button("IW29").click();
    await until(() => bodyText().includes("IW29_sintetis.xlsx"));
    staleCandidates(reply([oldRow]));
    assert.equal(button("990000610001"), undefined);

    pending.delete(firstPage);
    button("Kandidat SAP").click();
    await until(() => pending.has(firstPage) && bodyText().includes("Memuat data IW29"));
    assert.ok(!window.document.querySelector(".iw29-report").textContent.includes("IW29_sintetis.xlsx"));
    pending.get(firstPage)(reply([latestRow], true));
    await until(() => button("990000610001"));

    const [status] = window.document.querySelectorAll(".iw29-filters select");
    status.value = "SIAP";
    status.dispatchEvent(new window.Event("change", { bubbles: true }));
    await until(() => pending.has(currentQuery("candidates", "0", "SIAP")));
    pending.get(currentQuery("candidates", "0", "SIAP"))(reply([latestRow], true));
    await until(() => button("Berikutnya"));
    button("Berikutnya").click();
    await until(() => pending.has(currentQuery("candidates", "1", "SIAP")));
    pending.get(currentQuery("candidates", "1", "SIAP"))(reply([latestRow]));
    await until(() => button("990000610001") && bodyText().includes("Halaman 2"));

    const notification = button("990000610001");
    notification.click();
    const revisions = currentQuery("history", "0", "");
    await until(() => pending.has(revisions) && bodyText().includes("Memuat riwayat revisi"));
    assert.equal(window.document.activeElement.id, "notification-title");
    assert.equal(notification.getAttribute("aria-expanded"), "true");
    assert.equal(window.document.querySelectorAll(".candidate-table tbody tr").length, 1);
    assert.equal(window.document.querySelector(".revision-list"), null);
    pending.get(revisions)(reply([latestRow, oldRow]));
    await until(() => window.document.querySelectorAll(".revision-list li").length === 2);
    assert.ok(bodyText().includes("12,5 L"));

    button("Kembali ke kandidat").click();
    await until(() => window.document.activeElement === notification);
    assert.equal(notification.getAttribute("aria-expanded"), "false");
    assert.equal(window.document.querySelector("#notification-detail"), null);
    assert.equal(status.value, "SIAP");
    assert.ok(bodyText().includes("Halaman 2"));
    assert.equal(candidateRequests.filter((query) => query === currentQuery("candidates", "1", "SIAP")).length, 1);

    button("Ekspor SAP").click();
    await until(() => window.document.querySelector(".export-page:not([hidden]) h1")?.textContent === "Ekspor SAP");
    assert.equal(window.document.querySelector(".iw29-workspace").hidden, true);
    assert.equal(window.document.querySelector(".app-nav [aria-current='page']").textContent, "Ekspor SAP");
    assert.ok(bodyText().includes("PC offline"));
    assert.ok(bodyText().includes(".\\PENDAMPING-WEB.cmd --recover"));
    assert.equal(button("Minta ekspor").disabled, true);
    assert.equal(button("Tutup setelah pemeriksaan").disabled, false);
    assert.equal(button("Akhiri sesi lama"), undefined);

    const receiptDetails = window.document.querySelector(".job-receipt");
    receiptDetails.open = true;
    await until(() => receiptDetails.textContent.includes("IW29_sintetis.xlsx"));
    assert.equal(receiptQueries.length, 1);
    button("Periksa hasil").click();
    await until(() => window.document.querySelector(".export-upload .receipt"));
    assert.deepEqual(recoveryRequests, [{ action: "process", uploadId: "pending-id" }]);
    assert.equal(window.localStorage.getItem("iw29:pending:reviewer"), null);
  } finally {
    window.close();
  }
});
