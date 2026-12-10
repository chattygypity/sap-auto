import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { build } from "vite";
import handler from "../api/pendamping.js";

test("reviewer membatalkan antrean pengguna lain dari baris riwayat", async (t) => {
  const moduleId = "\0iw29-companion-fixture";
  const bundle = await build({
    configFile: false, logLevel: "silent",
    plugins: [{
      name: "iw29-companion-fixture",
      resolveId(id) { if (id === "companion-fixture") return moduleId; },
      load(id) {
        if (id === moduleId) return `
          import React from "react";
          import { createRoot } from "react-dom/client";
          import Companion from "/src/Companion.jsx";
          createRoot(document.getElementById("app")).render(React.createElement(Companion, {
            session: { access_token: "reviewer-token" }, onImport() {}
          }));
        `;
      }
    }],
    build: { write: false, rollupOptions: { input: "companion-fixture" } }
  });

  const [actor, requester, pc, otherPc, jobId] = Array.from({ length: 5 },
    (_, i) => "00000000-0000-4000-8000-" + String(i + 1).padStart(12, "0"));
  const now = new Date().toISOString();
  const source = "iw29-fixture";
  const settings = { VITE_SUPABASE_URL: "https://supabase.example.test", SUPABASE_SECRET_KEY: "fixture-key", IW29_SAP_SOURCE: source };
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }

  const devices = [{ id: pc, label: "PC Reviewer", last_seen_at: now }, { id: otherPc, label: "PC ADMIN" }];
  let job = { id: jobId, requester_id: requester, device_id: otherPc, status: "WAITING",
    selected_on: now.slice(0, 10), created_at: now, updated_at: now };
  let cancellations = 0;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, settings.VITE_SUPABASE_URL);
    if (url.pathname === "/auth/v1/user") {
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer reviewer-token");
      return Response.json({ id: actor });
    }
    if (url.pathname === "/rest/v1/iw29_members") return Response.json({ role: "reviewer" });
    if (url.pathname === "/rest/v1/iw29_devices") return Response.json(devices);
    if (url.pathname === "/rest/v1/iw29_export_jobs") return Response.json([job]);
    assert.equal(url.pathname, "/rest/v1/rpc/iw29_cancel_export");
    assert.deepEqual(JSON.parse(init.body), { p_source: source, p_actor: actor, p_job: jobId, p_expected_status: "WAITING" });
    cancellations++;
    job = { ...job, status: "CANCELLED", cancelled_by: actor };
    return Response.json(job);
  });

  const { window } = new JSDOM('<div id="app"></div>', { url: "https://preview.example.test/", runScripts: "outside-only" });
  t.after(() => window.close());
  const errors = [];
  window.addEventListener("error", (event) => errors.push(event.message));
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  window.fetch = async (path, options) => {
    assert.equal(path, "/api/pendamping");
    const response = {
      setHeader() {},
      status(code) { this.code = code; return this; },
      json(value) {
        if (options.method === "POST") {
          assert.equal(value.job.cancelled_by, undefined);
          assert.equal(value.job.mine, false);
        }
        return Response.json(value, { status: this.code });
      }
    };
    const req = { method: options.method, headers: { authorization: options.headers.Authorization },
      body: options.body && JSON.parse(options.body) };
    return handler(req, response);
  };

  const findButton = (selector, label) => [...window.document.querySelectorAll(selector)]
    .find((button) => button.textContent.trim() === label);
  async function until(condition) {
    for (let i = 0; i < 80; i++) {
      assert.deepEqual(errors, []);
      if (condition()) return;
      await setTimeout(15);
    }
    assert.fail("Tampilan antrean belum diperbarui: " + window.document.body.textContent);
  }

  window.eval(bundle.output.find((item) => item.type === "chunk" && item.isEntry).code);
  const cancelButton = () => findButton(".export-job button", "Batalkan antrean");
  const requestButton = () => findButton("button", "Minta ekspor");
  await until(cancelButton);
  assert.equal(requestButton().disabled, true);
  assert.match(cancelButton().closest("li").textContent, /PC ADMIN/);
  cancelButton().click();
  const confirm = () => findButton("dialog[open] button", "Batalkan antrean");
  await until(confirm);
  assert.equal(cancellations, 0);
  confirm().click();
  await until(() => window.document.querySelector(".export-job").textContent.includes("Dibatalkan") && !requestButton().disabled);
  assert.equal(cancellations, 1);
  assert.equal(cancelButton(), undefined);
});
