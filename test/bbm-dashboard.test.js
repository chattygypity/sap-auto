import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { build } from "vite";

test("operasi BBM, filter CSV, dan navigasi Administrasi mengikuti hak akses", async () => {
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
          + "return { data: { subscription: { unsubscribe() {} } } }; } }, "
          + "storage: { from(bucket) { return { uploadToSignedUrl(path, token, blob) {"
          + "return window.testSignedUpload(bucket, path, token, blob); } }; } } }; }";
      }
    }],
    build: { write: false, minify: false }
  });
  const code = bundled.output.find((file) => file.type === "chunk" && file.isEntry).code;
  const poolCandidate = {
    snapshot_key: "a".repeat(32), exported_at: "2026-12-05T13:00:00Z", notif: "00000042",
    valid_notif: true, status: "SIAP", indication: true, data: {
      day: "2026-12-03", order: "0000042", fuel: "Solar", liters: 3.5, systemStatus: "NOPR ORAS", userStatus: "APPR",
      description: "PERMINTAAN KENDARAAN KE MAKASSAR", reportedBy: "Pemohon Uji", costCenter: "4101200000", plantSection: "PS"
    }
  };
  const master = { today: "2026-12-06", report_month: "2026-11-01", catalog: {
    units: [{ unit: "Sarana", dept: "Operasi" }], vehicles: [{ key: "DD01", plate: "DD 01", type: "Tipe Kendaraan Uji" }],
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
    units: [], trend: [], rows: [transaction],
    vehicles: [{ plate: trip.plate, count: 1, liters: 3.5, cost: 43000, primaryFuel: "Solar", dept: "Operasi", unit: "Sarana" }] };

  async function render(role, run, search = "", dataAdmin = role === "data-admin", bbmOnly = false, completed = false) {
    const row = { ...poolCandidate,
      ...(bbmOnly && { data: { ...poolCandidate.data, description: "PERMINTAAN BBM KENDARAAN" } }),
      ...(completed && { sap_completed: true, request_type: bbmOnly ? "BBM_ONLY" : "POOL" }) };
    const dom = new JSDOM('<div id="app"></div>', { url: "https://test.example/" + search, runScripts: "outside-only" });
    const { window } = dom;
    const errors = [];
    const requests = [];
    const posts = [];
    const downloads = [];
    const pipelineQueries = [];
    let staleCsv = false;
    let archive = null;
    let sheetUploaded = false;
    let sheetPreviewed = false;
    let sheetPublished = false;
    const sheetDraft = "00000000-0000-4000-8000-000000000051";
    const oldSheet = "00000000-0000-4000-8000-000000000052";
    const poolDriver = "00000000-0000-4000-8000-000000000011";
    let workflow = { requestType: null, suggestedRequestType: bbmOnly ? "BBM_ONLY" : "POOL", realized: completed, drivers: [{ id: poolDriver, name: trip.driver }],
      vehicles: [{ id: trip.vehicleId, plate: trip.plate }] };
    window.localStorage.setItem("fixture-role", role);
    window.addEventListener("error", (event) => errors.push(event.message));
    window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    window.HTMLDialogElement.prototype.close = function () { this.open = false; };
    window.URL.createObjectURL = () => "blob:csv-fixture";
    window.URL.revokeObjectURL = () => {};
    window.HTMLAnchorElement.prototype.click = function () { downloads.push(this.download); };
    window.testSignedUpload = async (bucket, path, token, blob) => {
      assert.equal(bucket, "bbm-snapshot-private");
      assert.equal(path, sheetDraft + ".json");
      assert.equal(token, "signed-test");
      assert.equal(blob.type, "application/json");
      sheetUploaded = true;
      return {};
    };
    window.fetch = async (path, options) => {
      const request = new URL(path, window.location.href);
      const query = request.searchParams;
      if (request.pathname === "/api/admin-data") {
        assert.equal(options.headers.Authorization, "Bearer session-test");
        if (options.method === "POST") {
          const action = JSON.parse(options.body);
          if (action.action === "sheetsPrepare") {
            assert.ok(action.size > 0);
            return Response.json({ id: sheetDraft, path: sheetDraft + ".json", token: "signed-test" });
          }
          if (action.action === "sheetsPreview" || action.action === "sheetsPublish") {
            assert.equal(action.id, sheetDraft);
            assert.equal(sheetUploaded, true);
            if (action.action === "sheetsPublish") {
              assert.equal(sheetPreviewed, true);
              assert.equal(action.currentId, oldSheet);
              assert.equal(action.overlap, 1);
              sheetPublished = true;
            }
            sheetPreviewed = true;
            return Response.json({ id: sheetDraft, capturedAt: "2026-12-07T04:00:00Z", rows: 2, currentId: oldSheet,
              currentCapturedAt: "2026-12-06T04:00:00Z", currentRows: 1, active: sheetPublished, overlap: 1,
              periods: [{ period: "2026-12", incoming: [2, "22", "200000"], current: [1, "10", "100000"] }] });
          }
          if (action.action === "archive") {
            assert.equal(action.id, trip.id);
            assert.equal(action.demo, true);
            assert.equal(action.reason, "Trip demo");
            archive = {
              id: trip.id, archiveId: action.requestId, label: trip.driver, plate: trip.plate, day: "2026-12-06",
              archivedAt: "2026-12-07T06:00:00Z", archiveReason: action.reason, counts: { photos: 2 }
            };
          } else {
            assert.equal(action.id, archive.archiveId);
            assert.equal(action.reason, "Pulihkan bukti");
            archive.restoredAt = "2026-12-07T06:30:00Z";
            archive.restoreReason = action.reason;
          }
          return Response.json({ archiveId: archive.archiveId, restored: Boolean(archive.restoredAt) });
        }
        if (!query.has("kind")) return Response.json({ allowed: dataAdmin });
        assert.equal(dataAdmin, true);
        if (query.get("view") === "archive") return Response.json({ rows: archive ? [archive] : [], more: false });
        const target = query.get("kind") === "trips"
          ? { id: trip.id, label: trip.driver, day: "2026-12-06", status: "VERIFIED", plate: trip.plate }
          : { id: poolDriver, label: "IW29-uji.xlsx", day: "2026-12-06" };
        if (!query.has("id")) return Response.json({ rows: [target], more: false });
        assert.equal(query.get("id"), target.id);
        const linked = query.get("kind") === "imports";
        return Response.json({ target, counts: { versions: 2, notifications: 1, currentCandidates: 1, exportJobs: 1,
          requests: Number(linked), trips: 1, openTrips: 0, photos: 2, pendingPhotos: 0, tripEvents: 1,
          realizations: Number(linked), sheetRows: 0 }, realizations: linked ? [transaction] : [] });
      }
      if (request.pathname === "/api/odometer" && role === "data-admin") assert.fail("Admin Data diarahkan ke PWA");
      if (request.pathname === "/api/iw29") {
        if (role === "data-admin") return Response.json({ error: "Akses IW29 diperlukan." }, { status: 403 });
        const access = { role, workflowAdmin: role === "reviewer", row, more: false };
        if (query.get("view") === "pipeline") {
          pipelineQueries.push(Object.fromEntries(query));
          return Response.json({ ...access,
            counts: { ALL: 65, NEW: 60, WAITING: workflow.trip ? 1 : 0, ACTIVE: 2, ACTION: 1, DONE: 2 },
            rows: [{ ...row, request_type: workflow.requestType, trip_status: workflow.trip?.status,
              driver: workflow.trip?.driverName, plate: workflow.trip?.plate,
              fuel_status: workflow.realization?.status ?? "NOT_RECORDED", next_action: workflow.trip ? null : completed ? (bbmOnly ? null : "ASSIGN") : "CLASSIFY" }] });
        }
        return Response.json({ ...access, rows: [row] });
      }
      if (request.pathname === "/api/pendamping") return Response.json({ devices: [], jobs: [] });
      if (options.method === "POST") {
        const payload = JSON.parse(options.body);
        posts.push(payload);
        if (payload.action === "processRequest") {
          assert.equal(payload.requestType, "POOL");
          assert.equal(payload.driverId, poolDriver);
          assert.equal(payload.vehicleId, trip.vehicleId);
          assert.equal(payload.destination, "Makassar");
          workflow = { ...workflow, requestType: "POOL", trip: { ...trip, status: "WAITING", driverName: trip.driver } };
          return Response.json(workflow);
        }
        if (posts.length === 2) return Response.json({ error: "Pengiriman belum terkonfirmasi." }, { status: 503 });
        if (payload.action === "approve") {
          workflow = { ...workflow, realized: true, realization: transaction };
          return Response.json({ id: transaction.id, status: transaction.status, revision: 1 });
        }
        assert.equal(payload.action, "complete");
        assert.equal(payload.revision, 1);
        workflow = { ...workflow, realization: { ...transaction, status: "DISETUJUI", revision: 2 } };
        return Response.json({ id: transaction.id, status: "DISETUJUI", revision: 2 });
      }
      if (query.get("view") === "master") {
        const mapped = query.get("costCenter") === row.data.costCenter;
        return Response.json({ ...master,
          costCenterUnit: mapped ? (bbmOnly ? "Unit SAP Uji" : "  SARANA  ") : null,
          costCenterDept: mapped && bbmOnly ? "Departemen SAP Uji" : null });
      }
      if (query.get("view") === "request") return Response.json(workflow);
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
      await until(() => button(role === "data-admin" ? "Administrasi" : "Laporan BBM"));
      await run(window, button, until, { requests, pipelineQueries, posts, downloads, drift: () => { staleCsv = true; } });
    } finally { window.close(); }
  }

  await render("reviewer", async (window, button, until, logs) => {
    assert.equal(button("Dashboard").getAttribute("aria-current"), "page");
    await until(() => window.document.querySelector(".dash-kpi-grid") && window.document.querySelector(".dash-vehicles-card"));
    assert.match(window.document.querySelector(".dash-vehicles-card").textContent, /DD 01/);
    const dashRequests = logs.requests.length;
    button("IW29").click();
    await until(() => window.document.querySelector(".pipeline-table"));
    assert.equal(button("Pipeline").getAttribute("aria-pressed"), "true");
    assert.equal(window.document.querySelector('.pipeline-stage-controls button[aria-pressed=true] .pipeline-count').textContent, "65");
    button(poolCandidate.notif).click();
    await until(() => window.document.querySelector("#notification-title"));
    const action = window.document.querySelector("#notification-detail .detail-action");
    assert.equal(action.closest("#notification-detail")?.id, "notification-detail");
    action.click();
    await until(() => window.document.querySelector(".bbm-operation select"));
    const modal = window.document.querySelector("dialog[open]");
    const type = modal.querySelector("select");
    assert.equal(type.value, "POOL");
    assert.equal(window.document.activeElement.id, "operation-title");
    assert.equal(button("IW29").getAttribute("aria-current"), "page");
    assert.equal(logs.requests.length, dashRequests);
    const assignment = type.form.elements;
    assert.equal(assignment.destination.value, "MAKASSAR");
    assignment.driverId.selectedIndex = 1;
    assignment.driverId.dispatchEvent(new window.Event("change", { bubbles: true }));
    await until(() => button("Tugaskan driver dan kendaraan"));
    modal.dispatchEvent(new window.Event("cancel", { cancelable: true }));
    await until(() => button("Lanjut mengisi"));
    assert.equal(modal.open, true);
    button("Lanjut mengisi").click();
    assignment.vehicleId.value = trip.vehicleId;
    assignment.destination.value = "Makassar";
    button("Tugaskan driver dan kendaraan").click();
    await until(() => button("Catat penyaluran BBM"));
    assert.match(modal.querySelector(".operation-summary").textContent, /Menunggu berangkat/);
    assert.equal(modal.querySelector("input[name=liters]"), null);
    button("Catat penyaluran BBM").click();
    await until(() => button("Simpan penyaluran"));

    const form = window.document.querySelector("[aria-labelledby=bbm-fuel-entry-title] form");
    const fields = form.elements;
    assert.equal(fields.notif.value, "00000042");
    assert.equal(fields.notif.readOnly, true);
    assert.equal(fields.order.value, "0000042");
    assert.equal(fields.order.readOnly, true);
    assert.equal(fields.liters.value, "3.5");
    assert.equal(fields.liters.readOnly, true);
    assert.equal(fields.unit.value, "Sarana");
    assert.equal(fields.requester.value, "Pemohon Uji");
    assert.equal(fields.category.value, "Dinas");
    assert.equal(fields.sapStatus.value, "NOPR ORAS");
    fields.delivered.checked = true;
    assert.equal(fields.driver, undefined);
    assert.equal(fields.odoStart, undefined);
    assert.equal(button("Cari perjalanan terverifikasi"), undefined);
    button("Simpan penyaluran").click();
    await until(() => window.document.body.textContent.includes("Pengiriman belum terkonfirmasi."));
    assert.equal(logs.posts[1].snapshot, poolCandidate.snapshot_key);
    assert.equal(logs.posts[1].notif, poolCandidate.notif);
    assert.equal(logs.posts[1].delivered, true);
    assert.equal(logs.posts[1].odoTripId, undefined);
    button("Simpan penyaluran").click();
    await until(() => button("Lengkapi SAP"));
    assert.equal(logs.posts[1].requestId, logs.posts[2].requestId);
    assert.match(modal.textContent, /Penyaluran tersimpan/);
    button("Lengkapi SAP").click();
    await until(() => button("Simpan perubahan"));
    modal.querySelector("input[name=order]").value = poolCandidate.data.order;
    assert.equal(modal.querySelector("input[name=sapStatus]").value, "NOPR ORAS");
    assert.equal(modal.querySelector("input[name=sapUserStatus]").value, "APPR");
    button("Simpan perubahan").click();
    await until(() => modal.textContent.includes("Data SAP diperbarui"));
    assert.equal(logs.posts.at(-1).action, "complete");
    button("Tutup").click();
    await until(() => !window.document.querySelector("dialog[open]"));
    assert.equal(window.document.activeElement, action);
    assert.ok(window.document.querySelector("#notification-title"));
    await until(() => logs.pipelineQueries.length > 1
      && window.document.querySelector('.pipeline-table')?.textContent.includes("Menunggu berangkat"));
    button("Kembali ke kandidat").click();
    await until(() => button("Menunggu berangkat1"));
    button("Menunggu berangkat1").click();
    await until(() => logs.pipelineQueries.some(query => query.stage === "WAITING"));
    assert.equal(logs.pipelineQueries.at(-1).page, "0");
    await until(() => window.document.querySelector(".pipeline-table"));
    button("Laporan BBM").click();
    await until(() => button("Pilot Supabase"));
    assert.equal(button("Pilot Supabase").getAttribute("aria-pressed"), "true");
    assert.equal(button("Realisasi BBM"), undefined);
    button("Rincian transaksi").click();
    await until(() => window.document.querySelector(".bbm-odo-reference code"));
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
    await until(() => button("Unduh rincian CSV") && !button("Unduh rincian CSV").disabled);
    button("Unduh rincian CSV").click();
    await until(() => window.document.body.textContent.includes("Data laporan berubah."));
    assert.equal(logs.downloads.length, 1);

    button("Pilot Supabase").click();
    await until(() => window.document.querySelector(".bbm-filters input")?.value === "2026-12" && window.document.querySelector(".bbm-table tbody"));
    button("Salinan Google Sheets").click();
    await until(() => window.document.querySelector(".bbm-filters select[name=dept]")?.value === "Operasi");
    assert.equal(window.document.querySelector(".bbm input[name=notif], .bbm button[aria-label*=Proses]"), null);
  });

  await render("reviewer", async (window, button, until, logs) => {
    button("IW29").click();
    const action = () => window.document.querySelector('[aria-label="Proses notifikasi 00000042"]');
    await until(action);
    action().click();
    await until(() => button("Simpan penyaluran"));
    const form = window.document.querySelector("dialog[open] .bbm-form");
    const fields = form.elements;
    assert.equal(fields.unit.value, "Unit SAP Uji");
    assert.equal(fields.vehicle.required, false);
    assert.equal(fields.vehicle.value, "");
    assert.equal(fields.driver, undefined);
    fields.vehicle.value = "DD01";
    fields.vehicle.dispatchEvent(new window.Event("change", { bubbles: true }));
    await until(() => [...form.querySelectorAll("input[readonly]")].some(input => input.value === "Tipe Kendaraan Uji"));
    fields.vehicle.value = "";
    fields.vehicle.dispatchEvent(new window.Event("change", { bubbles: true }));
    await until(() => !form.textContent.includes("Tipe kendaraan"));
    fields.delivered.checked = true;
    button("Simpan penyaluran").click();
    await until(() => form.isConnected === false);
    assert.equal(logs.posts.length, 1);
    assert.equal(logs.posts[0].action, "approve");
    assert.equal(logs.posts[0].vehicle, "");
    assert.equal(logs.posts[0].unit, "Unit SAP Uji");
  }, "", false, true);

  await render("reviewer", async (window, button, until, logs) => {
    button("IW29").click();
    await until(() => window.document.querySelector(".pipeline-table"));
    const pipeline = window.document.querySelector(".pipeline-table");
    assert.equal(pipeline.textContent.includes("Penyaluran BBM"), false);
    assert.equal(pipeline.querySelector('[aria-label="Proses notifikasi 00000042"]'), null);
    button("Daftar SAP").click();
    await until(() => window.document.querySelector(".candidate-table"));
    const row = window.document.querySelector(".candidate-table tbody tr");
    assert.match(row.textContent, /Selesai/);
    assert.equal(row.querySelector('[aria-label="Proses notifikasi 00000042"]'), null);
    assert.equal(logs.posts.length, 0);
  }, "", false, true, true);

  await render("operator", async (window, button, until) => {
    assert.equal(button("Administrasi"), undefined);
    assert.equal(button("Dashboard").getAttribute("aria-current"), "page");
    button("IW29").click();
    await until(() => button("Input penyaluran manual"));
    assert.equal(button("Pipeline"), undefined);
    assert.equal(window.document.querySelector('[aria-label="Proses notifikasi 00000042"]'), null);
    button("Input penyaluran manual").click();
    await until(() => button("Simpan penyaluran"));
    assert.equal(window.document.querySelector("dialog input[name=notif]").readOnly, false);
    button("Tutup").click();
    await until(() => !window.document.querySelector("dialog[open]"));
    button("Laporan BBM").click();
    await until(() => button("Pilot Supabase"));
    button("Pilot Supabase").click();
    button("Rincian transaksi").click();
    await until(() => window.document.querySelector(".bbm-table tbody"));
    assert.equal(button("Lengkapi SAP"), undefined);
    assert.equal(window.document.querySelector(".bbm form input[name=notif]"), null);
  });

  await render("reviewer", async (window, button, until) => {
    await until(() => window.document.querySelector("dialog[open] #operation-title"));
    assert.match(window.document.querySelector("#operation-title").textContent, /00000042/);
    assert.equal(button("IW29").getAttribute("aria-current"), "page");
  }, "?aksi=proses&notif=00000042");

  await render("data-admin", async (window, button, until) => {
    assert.equal(button("Laporan BBM"), undefined);
    assert.equal(button("Administrasi").getAttribute("aria-current"), "page");
    await until(() => button("Lihat dampak"));
    button("Lihat dampak").click();
    await until(() => window.document.querySelector(".admin-impact-target")?.textContent.includes("IW29-uji.xlsx"));
    assert.match(window.document.querySelector(".admin-data-panel").textContent, /Arsip diblokir/);
    assert.equal(button("Arsipkan data demo"), undefined);
    assert.match(window.document.querySelector(".admin-data-panel table").textContent, /00000042/);
    assert.equal(window.document.activeElement.textContent, "Lihat dampak");
    button("Kembali ke daftar").click();
    await until(() => window.document.querySelector(".admin-data-filters"));
    const form = window.document.querySelector(".admin-data-filters");
    form.elements.kind.value = "trips";
    form.elements.from.value = "2026-12-06";
    button("Tampilkan").click();
    await until(() => window.document.querySelector(".admin-data-panel table")?.textContent.includes(trip.driver));
    button("Lihat dampak").click();
    await until(() => window.document.querySelector(".admin-impact-target")?.textContent.includes(trip.plate));
    assert.equal(window.document.querySelector(".admin-impact-target code").textContent, trip.id);
    button("Arsipkan data demo").click();
    await until(() => button("Arsipkan"));
    assert.equal(button("Arsipkan").disabled, true);
    function fillReason(value) {
      const field = window.document.querySelector("dialog[open] textarea");
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set.call(field, value);
      field.dispatchEvent(new window.Event("input", { bubbles: true }));
    }
    fillReason("Trip demo");
    assert.equal(button("Arsipkan").disabled, true);
    window.document.querySelector('dialog[open] input[type="checkbox"]').click();
    await until(() => !button("Arsipkan").disabled);
    button("Arsipkan").click();
    await until(() => button("Pulihkan") && !window.document.querySelector("dialog[open]"));
    assert.match(window.document.querySelector(".admin-data-panel").textContent, /Trip demo/);
    button("Pulihkan").click();
    await until(() => window.document.querySelector("dialog[open] textarea"));
    fillReason("Pulihkan bukti");
    const confirm = window.document.querySelector("dialog[open] .fiori-msgbox-footer .primary");
    await until(() => !confirm.disabled);
    confirm.click();
    await until(() => window.document.querySelector(".admin-data-panel table")?.textContent.includes("Dipulihkan"));
    assert.match(window.document.querySelector(".admin-data-panel").textContent, /Pulihkan bukti/);

    button("Impor ulang").click();
    await until(() => button("Periksa snapshot"));
    assert.equal(button("Buka Ekspor SAP"), undefined);
    assert.equal(button("Aktifkan salinan"), undefined);
    const file = window.document.querySelector("#reimport-sheets + p + form input");
    Object.defineProperty(file, "files", {
      value: [new window.File(['{"catalog":{}}'], "uji.json", { type: "application/json" })]
    });
    file.dispatchEvent(new window.Event("change", { bubbles: true }));
    await until(() => !button("Periksa snapshot").disabled);
    button("Periksa snapshot").click();
    await until(() => button("Aktifkan salinan"));
    assert.match(window.document.querySelector(".admin-sheet-table").textContent, /Rekonsiliasi per bulan/);
    assert.match(window.document.querySelector('[aria-labelledby="reimport-sheets"]').textContent, /Benturan dengan Supabase/);
    button("Aktifkan salinan").click();
    await until(() => button("Aktifkan"));
    button("Aktifkan").click();
    await until(() => window.document.body.textContent.includes("Snapshot ini aktif di laporan BBM."));
    assert.equal(window.localStorage.getItem("bbm:pending-sheet-snapshot:data-admin"), null);
  });

  await render("reviewer", async (window, button, until) => {
    await until(() => button("Administrasi"));
    button("Administrasi").click();
    await until(() => button("Impor ulang"));
    button("Impor ulang").click();
    await until(() => button("Buka Ekspor SAP"));
    button("Buka Ekspor SAP").click();
    await until(() => button("Ekspor SAP").getAttribute("aria-current") === "page");
    assert.equal(window.document.querySelector(".export-page").hidden, false);
  }, "", true);
});
