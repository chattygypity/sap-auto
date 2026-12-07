import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { build } from "vite";

test("alur BBM membawa kandidat, menjaga peran dan mencocokkan filter CSV", async () => {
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
          + "queueMicrotask(() => callback('INITIAL_SESSION', { user: { id: localStorage.getItem('fixture-role'),"
          + "email: 'user@example.test' }, access_token: 'session-test' }));"
          + "return { data: { subscription: { unsubscribe() {} } } }; } } }; }";
      }
    }],
    build: { write: false, minify: false }
  });
  const code = bundled.output.find((file) => file.type === "chunk" && file.isEntry).code;
  const row = {
    snapshot_key: "a".repeat(32), exported_at: "2026-12-05T13:00:00Z", notif: "00000042",
    valid_notif: true, status: "SIAP", indication: true, data: {
      day: "2026-12-03", order: "0000042", fuel: "Solar", liters: 3.5, userStatus: "APPR",
      description: "Data uji", costCenter: "CC", plantSection: "PS"
    }
  };
  const master = { today: "2026-12-06", report_month: "2026-11-01", catalog: {
    units: [{ unit: "Sarana", dept: "Operasi" }], vehicles: [{ key: "DD01", plate: "DD 01" }],
    drivers: [{ name: "Pengemudi Uji" }], rates: [{ fuel: "Solar" }],
    mapping: [{ center: "CC", section: "PS", unit: "Sarana" }]
  } };
  const summary = { count: 1, liters: 3.5, cost: 43000 };
  const trip = { id: "00000000-0000-4000-8000-000000000042", vehicleId: "DD01", plate: "DD 01",
    driver: "Pengemudi Uji", odoStart: 1010, odoEnd: 1035, revision: 4, destination: "Perjalanan Uji",
    endAt: "2026-12-05T17:00:00Z" };
  const transaction = { id: "test-row", notif: "00000042", day: "2026-12-06", status: "SAP_MENYUSUL", revision: 1,
    odo_start: trip.odoStart, odo_end: trip.odoEnd, odo_trip_id: trip.id, odo_trip_revision: trip.revision };
  const report = { summary, capturedAt: "2026-12-05T13:00:00Z", departmentsAvailable: ["Operasi"],
    fuelsAvailable: ["Solar"], categoriesAvailable: ["Dinas"], more: false,
    departments: [{ name: "Operasi", ...summary, dinas: 3.5, pribadi: 0, pertamax: 0, dexlite: 0 }],
    units: [], trend: [], rows: [transaction] };

  async function render(role, run) {
    const dom = new JSDOM('<div id="app"></div>', { url: "https://test.example", runScripts: "outside-only" });
    const { window } = dom;
    const errors = [];
    const requests = [];
    const posts = [];
    const downloads = [];
    let staleCsv = false;
    window.localStorage.setItem("fixture-role", role);
    window.addEventListener("error", (event) => errors.push(event.message));
    window.URL.createObjectURL = () => "blob:csv-fixture";
    window.URL.revokeObjectURL = () => {};
    window.HTMLAnchorElement.prototype.click = function () { downloads.push(this.download); };
    window.fetch = async (path, options) => {
      const request = new URL(path, window.location.href);
      const query = request.searchParams;
      if (request.pathname === "/api/iw29") return Response.json({ role, rows: [row], more: false });
      if (request.pathname === "/api/pendamping") return Response.json({ devices: [], jobs: [] });
      if (options.method === "POST") {
        posts.push(JSON.parse(options.body));
        if (posts.length === 1) return Response.json({ error: "Pengiriman belum terkonfirmasi." }, { status: 503 });
        return Response.json({ id: transaction.id, status: "DISETUJUI", cost: 43000 });
      }
      if (query.get("view") === "master") return Response.json(master);
      if (query.get("view") === "odometerTrips") {
        assert.equal(query.get("day"), "2026-12-06");
        assert.equal(query.get("driver"), trip.driver);
        assert.equal(query.get("vehicle"), trip.vehicleId);
        return Response.json({ trips: [trip], more: false });
      }
      if (query.get("view") === "odometer") {
        assert.equal(query.get("tripId"), trip.id);
        return Response.json(trip);
      }
      requests.push(Object.fromEntries(query));
      if (query.get("format") === "csv") return new Response("data CSV fixture", {
        headers: { "X-BBM-Report-Summary": JSON.stringify({
          ...summary, capturedAt: report.capturedAt, count: staleCsv ? 2 : summary.count
        }) }
      });
      return Response.json(report);
    };
    const button = (text) => [...window.document.querySelectorAll("button")].find((entry) => entry.textContent.trim() === text);
    async function until(check) {
      for (let i = 0; i < 100; i++) {
        assert.deepEqual(errors, []);
        if (check()) return;
        await setTimeout(15);
      }
      assert.fail("Tampilan tidak ditemukan: " + window.document.body.textContent);
    }
    try {
      window.eval(code);
      await until(() => button("BBM"));
      await run(window, button, until, { requests, posts, downloads, drift: () => { staleCsv = true; } });
    } finally { window.close(); }
  }

  await render("reviewer", async (window, button, until, logs) => {
    const action = window.document.querySelector('[aria-label="Catat realisasi untuk 00000042"]');
    assert.ok(action);
    action.click();
    await until(() => button("Simpan realisasi pilot"));
    assert.equal(button("Pilot Supabase").getAttribute("aria-pressed"), "true");

    const form = window.document.querySelector(".bbm-entry-form form");
    const fields = form.elements;
    assert.equal(fields.notif.value, "00000042");
    assert.equal(fields.notif.readOnly, true);
    assert.equal(fields.order.value, "0000042");
    assert.equal(fields.order.readOnly, true);
    assert.equal(fields.liters.value, "3.5");
    assert.equal(fields.liters.readOnly, true);
    assert.equal(fields.unit.value, "Sarana");
    fields.requester.value = "Pemohon Uji";
    fields.category.value = "Dinas";
    fields.driver.value = "Pengemudi Uji";
    fields.vehicle.value = "DD01";
    fields.destination.value = "Lokasi Uji";
    fields.delivered.checked = true;
    fields.odoStart.value = "20";
    fields.odoEnd.value = "10";
    button("Simpan realisasi pilot").click();
    await until(() => fields.odoEnd.getAttribute("aria-invalid") === "true");
    assert.equal(logs.posts.length, 0);

    fields.odoEnd.value = "25";
    const tripInput = [...form.querySelectorAll("label")].find((label) =>
      label.textContent === "ID perjalanan Odometer").querySelector("input");
    const enterTrip = () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(tripInput, trip.id);
      tripInput.dispatchEvent(new window.Event("input", { bubbles: true }));
      button("Ambil dari perjalanan").click();
    };
    button("Cari perjalanan terverifikasi").click();
    await until(() => form.querySelector("select option[value='" + trip.id + "']"));
    const selector = form.querySelector("select option[value='" + trip.id + "']").parentElement;
    selector.value = trip.id;
    selector.dispatchEvent(new window.Event("change", { bubbles: true }));
    await until(() => fields.odoStart.readOnly);
    assert.equal(fields.odoStart.value, "1010");
    assert.equal(fields.odoEnd.value, "1035");
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(fields.day, "2026-12-05");
    fields.day.dispatchEvent(new window.Event("input", { bubbles: true }));
    await until(() => !fields.odoStart.readOnly);
    assert.equal(fields.odoStart.value, "20");
    assert.equal(fields.odoEnd.value, "25");
    assert.equal(form.querySelector("select option[value='" + trip.id + "']"), null);
    fields.day.value = "2026-12-06";
    enterTrip();
    await until(() => fields.odoStart.readOnly);
    button("Simpan realisasi pilot").click();
    await until(() => window.document.body.textContent.includes("Pengiriman belum terkonfirmasi."));
    assert.equal(logs.posts[0].snapshot, row.snapshot_key);
    assert.equal(logs.posts[0].notif, row.notif);
    assert.equal(logs.posts[0].delivered, true);
    assert.equal(logs.posts[0].odoTripId, trip.id);
    assert.equal(logs.posts[0].odoTripRevision, trip.revision);
    button("Simpan realisasi pilot").click();
    await until(() => button("Lihat rincian bulan penyaluran"));
    assert.equal(logs.posts[0].requestId, logs.posts[1].requestId);

    button("Lihat rincian bulan penyaluran").click();
    await until(() => window.document.querySelector(".bbm-table tbody"));
    assert.equal(window.document.activeElement.id, "bbm-report-title");
    assert.equal(button("Rincian transaksi").getAttribute("aria-pressed"), "true");
    assert.equal(window.document.querySelector(".bbm-filters input").value, "2026-12");
    assert.equal(window.document.querySelector(".bbm-odo-reference code").textContent, trip.id);
    assert.match(window.document.querySelector(".bbm-odo-reference").textContent, /Revisi 4/);

    button("Salinan Google Sheets").click();
    await until(() => window.document.querySelector(".bbm-filters input")?.value === "2026-11"
      && window.document.querySelector(".bbm-filters select[name=dept] option[value=Operasi]"));
    const dept = window.document.querySelector(".bbm-filters select[name=dept]");
    dept.value = "Operasi";
    dept.dispatchEvent(new window.Event("change", { bubbles: true }));
    button("Terapkan filter").click();
    await until(() => logs.requests.some((entry) => entry.lane === "sheets" && entry.dept === "Operasi")
      && button("Unduh rincian CSV") && !button("Unduh rincian CSV").disabled);
    button("Unduh rincian CSV").click();
    await until(() => logs.downloads.length === 1);
    assert.equal(logs.downloads[0], "bbm-sheets-2026-11.csv");
    const csv = logs.requests.findLast((entry) => entry.format === "csv");
    const applied = logs.requests.findLast((entry) => !entry.format && entry.lane === "sheets");
    assert.deepEqual(csv, { ...Object.fromEntries(Object.entries(applied).filter(([key]) => key !== "page")), format: "csv" });

    logs.drift();
    button("Unduh rincian CSV").click();
    await until(() => window.document.body.textContent.includes("Data laporan berubah."));
    assert.equal(logs.downloads.length, 1);

    button("Pilot Supabase").click();
    await until(() => window.document.querySelector(".bbm-filters input")?.value === "2026-12" && button("Lengkapi SAP"));
    button("Salinan Google Sheets").click();
    await until(() => window.document.querySelector(".bbm-filters select[name=dept]")?.value === "Operasi");
    assert.equal(button("Input realisasi"), undefined);
  });

  await render("operator", async (window, button, until) => {
    assert.equal(window.document.querySelector('[aria-label="Catat realisasi untuk 00000042"]'), null);
    button("BBM").click();
    await until(() => button("Pilot Supabase"));
    button("Pilot Supabase").click();
    await until(() => button("Input realisasi") && button("Rincian transaksi"));
    button("Rincian transaksi").click();
    await until(() => window.document.querySelector(".bbm-table tbody"));
    assert.equal(button("Lengkapi SAP"), undefined);
    button("Input realisasi").click();
    await until(() => button("Simpan realisasi pilot"));
    assert.equal(window.document.querySelector(".bbm-entry-form input[name=notif]").readOnly, false);
  });
});
