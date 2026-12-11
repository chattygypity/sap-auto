import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { build } from "vite";
import { blankPlan } from "../server/rkap-workbook.js";

test("menu RKAP memisahkan tindakan perencana, penyetuju, dan pembaca serta menjalankan pratinjau", async () => {
  const moduleId = "\0rkap-browser-auth";
  const buildResult = await build({
    configFile:false, logLevel:"silent",
    define: {
      "import.meta.env.VITE_SUPABASE_URL": '"https://fixture.example.test"',
      "import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY": '"fixture"'
    },
    plugins:[{
      name:"rkap-browser-auth", enforce:"pre",
      resolveId(id) { if (id === "@supabase/supabase-js") return moduleId; },
      load(id) { if (id === moduleId) return "export const createClient = () => window.fixtureClient;"; }
    }],
    build:{write:false,minify:false}
  });
  const code = buildResult.output.find(item => item.type === "chunk" && item.isEntry).code;
  const catalog = [{code:"4100",label:"Sarana",cost_center:"4100"}];
  const importedLines = blankPlan(catalog).map(row => ({...row,liters:100,rate:16000}));
  let version = {id:"fixture",year:2027,version:1,revision:1,state:"draft",catalog,admin_pct:null};
  let lines = blankPlan(catalog);
  let events = [];
  let uploaded = false;
  let monthClosed = false;
  let fleet = [];
  let allocations = [];
  let forecastInput = null;
  const calls = [];

  async function render(role, exercise) {
    const dom = new JSDOM('<div id="app"></div>', {url:"https://fixture.example.test",runScripts:"outside-only"});
    const {window} = dom;
    const failures = [];
    let downloaded = false;
    window.addEventListener("error", event => failures.push(event.message));
    window.URL.createObjectURL = () => "blob:fixture";
    window.URL.revokeObjectURL = () => {};
    window.HTMLAnchorElement.prototype.click = function () {
      downloaded = this.download.endsWith(".xlsx");
      if (this.download.endsWith(".csv")) calls.push({action:"downloadCSV",name:this.download});
    };
    window.fixtureClient = {
      auth: {
        onAuthStateChange(callback) {
          queueMicrotask(() => callback("INITIAL_SESSION",{user:{id:role,email:role+"@example.test"},access_token:role}));
          return {data:{subscription:{unsubscribe(){}}}};
        }
      },
      storage: {
        from(bucket) {
          assert.equal(bucket,"rkap-private");
          return { uploadToSignedUrl: async (path, token, blob) => {
            assert.equal(path,"file.xlsx");
            assert.equal(token,"signed");
            assert.equal(blob.type,"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
            uploaded = true;
            return {error:null};
          }};
        }
      }
    };
    window.fetch = async (path, options = {}) => {
      const url = new URL(path,window.location.href);
      if (url.pathname === "/api/iw29") return Response.json({error:"Hak akses IW29"}, {status:403});
      if (url.pathname !== "/api/rkap") return Response.json({allowed:false});
      const view = url.searchParams.get("view");
      if (!view && options.method === "GET") return Response.json({role});
      if (view === "list") return Response.json({role,catalog,versions:[version]});
      if (view === "version") return Response.json({version,lines,events});
      if (view === "template") return new Response("xlsx-fixture");
      if (view === "event") return Response.json({lines,prior_lines:blankPlan(catalog),prior_admin:null,admin_pct:.07});
      if (view === "vehicle-master") return Response.json({
        vehicles:fleet,candidates:[{master_key:"FLEET-01",plate:"DD 123 ST",label:"Pool",plate_count:1}]
      });
      if (view === "vehicle-plan") return Response.json({
        state:version.state,revision:version.revision,liters:100,rate:16000,rows:allocations,
        available:fleet.map(vehicle => ({vehicle_id:vehicle.id,plate:vehicle.plates[0].plate,label:vehicle.label}))
      });
      if (view === "vehicle-kpi") {
        const format = url.searchParams.get("format");
        if (format) {
          assert.equal(url.searchParams.get("fingerprint"),"fleet-fingerprint");
          return new Response("fleet,fixture");
        }
        return Response.json({state:"open",fingerprint:"fleet-fingerprint",detail_count:1,
          vehicle_options:[{vehicle_id:"registered-vehicle",plate:"DD 123 ST"}],
          totals:{count:1,unresolved:0,unallocated:0,outside_liters:0,outside_cost:0},
          vehicles:[{vehicle_id:"registered-vehicle",plate:"DD 123 ST",label:"Pool",unit_label:"Sarana",fuel:"PERTAMAX",
            allocation_liters:60,allocation_cost:960000,liters:70,cost:1120000,count:1}],
          balances:[{unit_code:"4100",label:"Sarana",fuel:"PERTAMAX",liters:100,allocated_liters:60,unallocated_liters:40,
            rupiah:1600000,allocated_cost:960000,unallocated_cost:640000}],
          rows:[{id:"fleet-ref",day:"2025-01-05",notif:"000011",plate:"DD 123 ST",dept:"Sarana",liters:70,cost:1120000,
            fuel:"PERTAMAX",vehicle_mapping:"matched"}]});
      }
      if (view === "forecast") {
        assert.equal(url.searchParams.get("unit"),"4100");
        assert.equal(url.searchParams.get("fuel"),"PERTAMAX");
        const year = url.searchParams.get("year");
        if (url.searchParams.has("format")) {
          assert.equal(url.searchParams.get("fingerprint"),"forecast-fingerprint");
          return new Response("forecast,fixture");
        }
        assert.equal(url.searchParams.get("lane"),"pilot");
        return Response.json({role,lane:"pilot",cutoff:url.searchParams.get("cutoff")+"-01",year,validated:false,
          annual:{months_actual:0,months_expected:0},calibration:null,version:null,history:[],
          months:[{month:year+"-12-01",input:forecastInput,status:"insufficient_history",activity:forecastInput?.planned_activity}],
          backtest:{rows:[]},fingerprint:"forecast-fingerprint"});
      }
      if (view === "kpi") {
        const month = url.searchParams.get("month") + "-01";
        const lane = url.searchParams.get("lane");
        assert.equal(lane,"pilot");
        const format = url.searchParams.get("format");
        if (format) {
          assert.equal(url.searchParams.get("fingerprint"),"report-fingerprint");
          assert.equal(format,"csv");
          return new Response("kpi,fixture");
        }
        const close = monthClosed && month === "2025-01-01";
        const summary = { month, state:close?"closed":"open", version:1, close_id:close?"close-1":null, version_id:"v1",
          close_version:close?"v1":null, revision:close?1:null, cutoff:month, plan_liters:1000, liters:1050,
          plan_cost:16300000, cost:17850000, plan_gross:17441000, count:1,
          unmapped:0,unbudgeted:0,zero_budget:0,exception_liters:0,exception_cost:0,
          mapped_liters:1050,mapped_cost:17850000 };
        return Response.json({month,lane,summary,trend:[summary],departments:[{...summary,code:"4100",label:"Sarana"}],
          ytd:{through:close?month:null,months_closed:close?1:0,liters:1050,cost:17850000},
          available_units:catalog,available_fuels:["PERTAMAX"],versions:[],
          closes:close?[{id:"close-1",closed_at:"2026-12-09T14:00:00Z",reason:"Cocok",revision:1}]:[],
          rows:[{id:"1",unit_code:"4100",unit:"Unit A",dept:"Sarana",notif:"000001",fuel:"PERTAMAX",liters:1050,cost:17850000}],
          detail_count:1,fingerprint:"report-fingerprint"});
      }
      if (view === "close-preview") {
        assert.equal(role,"approver");
        return Response.json({token:"preview-token",version:1,revision:1,cutoff:"2025-01-31",
          live:{count:1,liters:1050,cost:17850000,unmapped:0,pending:1}});
      }
      const body = JSON.parse(options.body);
      calls.push(body);
      if (body.action === "vehicle-plate") {
        assert.equal(body.master,"FLEET-01");
        fleet = [{id:"registered-vehicle",master_key:body.master,label:"Pool",
          plates:[{id:"plate-id",plate:body.plate,valid_from:body.from}]}];
      }
      if (body.action === "vehicle-save") {
        assert.deepEqual(body.rows,[{vehicle_id:"registered-vehicle",liters:60}]);
        allocations = [{vehicle_id:"registered-vehicle",liters:60,plate:"DD 123 ST",label:"Pool"}];
        version = {...version,revision:version.revision+1};
      }
      if (body.action === "forecast-input") {
        forecastInput = { ...body,revision:body.revision+1 };
      }
      if (body.action === "upload") return Response.json({upload:"upload-id",path:"file.xlsx",token:"signed"});
      if (body.action === "preview") {
        assert.ok(uploaded);
        return Response.json({id:"receipt-1",count:24,errors:[],summary:{liters:2400,cost:38400000,gross:41088000,groups:[]}});
      }
      if (body.action === "apply") {
        assert.equal(body.receipt,"receipt-1");
        lines = importedLines;
        version = {...version,revision:2,admin_pct:.07};
        events = [{id:1,action:"apply",occurred_at:"2026-12-09T14:00:00Z"}];
      }
      if (body.action === "submit") version = {...version,revision:version.revision+1,state:"submitted"};
      if (body.action === "publish") version = {...version,revision:version.revision+1,state:"published",published_at:"2026-12-09T14:00:00Z"};
      if (body.action === "close-month") {
        assert.equal(body.token,"preview-token");
        assert.equal(body.month,"2025-01");
        assert.equal(body.reconciled,true);
        assert.equal(body.includePending,true);
        monthClosed = true;
      }
      return Response.json(version);
    };
    const button = label => [...window.document.querySelectorAll("button")].find(node => node.textContent.trim() === label);
    async function waitFor(condition) {
      for (let attempt = 0; attempt < 80; attempt++) {
        assert.deepEqual(failures,[]);
        if (condition()) return;
        await setTimeout(15);
      }
      assert.fail("Tampilan RKAP belum tersedia " + window.document.body.textContent);
    }
    try {
      window.eval(code);
      await waitFor(() => button("Unduh versi ini"));
      assert.equal(button("RKAP BBM").getAttribute("aria-current"),"page");
      await exercise(window,button,waitFor,() => downloaded);
    } finally { window.close(); }
  }

  await render("planner", async (window,button,waitFor,downloaded) => {
    button("Unduh template kosong").click();
    await waitFor(downloaded);
    assert.equal(button("Terbitkan RKAP"),undefined);
    await waitFor(() => button("Periksa unggahan"));
    assert.ok(button("Ajukan ke Keuangan").disabled);
    const field = window.document.querySelector("input[type=file]");
    Object.defineProperty(field,"files",{value:[new window.File(["test"],"RKAP.xlsx")]});
    field.dispatchEvent(new window.Event("change",{bubbles:true}));
    await waitFor(() => !button("Periksa unggahan").disabled);
    button("Periksa unggahan").click();
    await waitFor(() => button("Ganti isi draf dengan hasil impor"));
    button("Ganti isi draf dengan hasil impor").click();
    await waitFor(() => button("Ajukan ke Keuangan") && !button("Ajukan ke Keuangan").disabled);
    button("Riwayat nopol kendaraan").click();
    await waitFor(() => button("Simpan nopol"));
    const master = [...window.document.querySelectorAll("label")]
      .find(label => label.textContent.startsWith("Master kendaraan BBM")).querySelector("select");
    master.value = "FLEET-01";
    master.dispatchEvent(new window.Event("change",{bubbles:true}));
    await waitFor(() => [...window.document.querySelectorAll("input")].some(input => input.value==="DD 123 ST"));
    button("Simpan nopol").click();
    await waitFor(() => button("Ganti nopol"));
    button("Riwayat nopol kendaraan").click();
    button("Alokasi pagu per kendaraan").click();
    await waitFor(() => button("Tambah alokasi"));
    const vehicle = [...window.document.querySelectorAll("label")]
      .find(label => label.textContent.startsWith("Kendaraan yang berlaku")).querySelector("select");
    vehicle.value = "registered-vehicle";
    vehicle.dispatchEvent(new window.Event("change",{bubbles:true}));
    await waitFor(() => !button("Tambah alokasi").disabled);
    button("Tambah alokasi").click();
    await waitFor(() => button("Ajukan ke Keuangan").disabled);
    const quantity = window.document.querySelector('input[aria-label="Liter alokasi DD 123 ST"]');
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,"value").set.call(quantity,"60");
    quantity.dispatchEvent(new window.Event("input",{bubbles:true}));
    await waitFor(() => !button("Simpan alokasi kendaraan").disabled);
    button("Simpan alokasi kendaraan").click();
    await waitFor(() => window.document.body.textContent.includes("Alokasi kendaraan disimpan."));
    button("Alokasi pagu per kendaraan").click();
    button("Lihat perubahan").click();
    await waitFor(() => window.document.body.textContent.includes("Liter lama"));
    button("Ajukan ke Keuangan").click();
    await waitFor(() => window.document.body.textContent.includes("v1 · Diajukan"));
    button("RKAP dan realisasi").click();
    await waitFor(() => button("Prognosa"));
    button("Prognosa").click();
    const select = label => [...window.document.querySelectorAll("label")].find(item =>
      item.firstChild?.nodeValue===label)?.querySelector("select");
    await waitFor(() => select("Departemen")?.querySelector('option[value="4100"]') &&
      [...(select("Jenis BBM")?.options??[])].some(option=>option.value==="PERTAMAX"));
    select("Departemen").value="4100";
    select("Departemen").dispatchEvent(new window.Event("change",{bubbles:true}));
    await waitFor(() => select("Departemen")?.value==="4100");
    select("Jenis BBM").value="PERTAMAX";
    select("Jenis BBM").dispatchEvent(new window.Event("change",{bubbles:true}));
    await waitFor(() => select("Jenis BBM")?.value==="PERTAMAX");
    const period = window.document.querySelector('.rkap-controls input[type="month"]');
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,"value").set.call(period,"2026-01");
    period.dispatchEvent(new window.Event("input",{bubbles:true}));
    await waitFor(() => window.document.body.textContent.includes("Prognosa BBM 2026"));
    const cutoff = [...window.document.querySelectorAll("label")].find(item => item.firstChild?.nodeValue==="Batas data")
      .querySelector("input");
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,"value").set.call(cutoff,"2025-12");
    cutoff.dispatchEvent(new window.Event("input",{bubbles:true}));
    await waitFor(() => button("Simpan asumsi"));
    assert.ok(window.document.body.textContent.includes("Uji balik"));
    button("Simpan asumsi").closest("details").open=true;
    const days = [...window.document.querySelectorAll("label")].find(item => item.firstChild?.nodeValue==="Rencana hari operasi").querySelector("input");
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,"value").set.call(days,"22");
    days.dispatchEvent(new window.Event("input",{bubbles:true}));
    await setTimeout(15);
    button("Simpan asumsi").click();
    await waitFor(() => forecastInput?.planned_activity===22);
    assert.equal(forecastInput.month,"2026-12");
  });

  await render("approver", async (window,button,waitFor) => {
    const reason = [...window.document.querySelectorAll("label")].find(label => label.textContent === "Alasan keputusan");
    assert.equal(button("Buat draf"),undefined);
    assert.ok(button("Terbitkan RKAP").disabled);
    const input = reason.querySelector("input");
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,"value").set.call(input,"Pagu tahun 2027");
    input.dispatchEvent(new window.Event("input",{bubbles:true}));
    await waitFor(() => !button("Terbitkan RKAP").disabled);
    button("Terbitkan RKAP").click();
    await waitFor(() => window.document.body.textContent.includes("v1 · Terbit"));
    button("RKAP dan realisasi").click();
    await waitFor(() => button("Unduh KPI CSV") && !button("Unduh KPI CSV").disabled);
    assert.ok(window.document.body.textContent.includes("Serapan"));
    button("Unduh KPI CSV").click();
    await waitFor(() => calls.some(item => item.action === "downloadCSV"));
    button("Per kendaraan").click();
    await waitFor(() => button("Unduh KPI kendaraan CSV") && !button("Unduh KPI kendaraan CSV").disabled);
    button("DD 123 ST").click();
    await waitFor(() => window.document.activeElement.textContent === "Rincian penyaluran kendaraan");
    button("Unduh KPI kendaraan CSV").click();
    await waitFor(() => calls.some(item => item.action === "downloadCSV" && item.name.includes("kendaraan")));
    button("Per departemen").click();
    const monthInput = window.document.querySelector("input[type=month]");
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,"value").set.call(monthInput,"2025-01");
    monthInput.dispatchEvent(new window.Event("input",{bubbles:true}));
    await waitFor(() => button("Siapkan tutup bulan"));
    button("Sarana").click();
    await waitFor(() => window.document.activeElement.textContent === "Rincian penyaluran");
    button("Siapkan tutup bulan").click();
    await waitFor(() => button("Tutup bulan"));
    assert.ok(button("Tutup bulan").disabled);
    const closeReason = [...window.document.querySelectorAll("label")]
      .find(label => label.textContent === "Alasan penutupan").querySelector("input");
    const checks = [...window.document.querySelectorAll(".rkap-check input")];
    assert.equal(checks.length,2);
    checks.forEach(check => check.click());
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,"value").set.call(closeReason,"Cocok");
    closeReason.dispatchEvent(new window.Event("input",{bubbles:true}));
    await waitFor(() => !button("Tutup bulan").disabled);
    button("Tutup bulan").click();
    await waitFor(() => button("Siapkan revisi tutup bulan"));
  });

  await render("reader", async (_window,button) => {
    assert.equal(button("Buat draf"),undefined);
    assert.equal(button("Terbitkan RKAP"),undefined);
    assert.equal(button("Periksa unggahan"),undefined);
  });
  assert.equal(calls.find(call => call.action === "publish").reason,"Pagu tahun 2027");
  assert.equal(calls.find(call => call.action === "close-month").reason,"Cocok");
});
