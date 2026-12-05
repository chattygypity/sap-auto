import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { build } from "vite";

test("berpindah dari riwayat impor ke kandidat dan revisi saat respons masih tertunda", async () => {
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
  const countFields = { ready: 1, review: 0, other: 0, revisions: 0, duplicates: 0 };
  const oldRow = { snapshot_key: "old", exported_at: "2026-12-05T13:00:00Z", notif: "990000610001",
    valid_notif: true, status: "SIAP", indication: true, data: { day: "2026-12-03",
      order: "99000610001", fuel: "Pertamax", liters: 12.5, description: "Data uji" } };
  const latestRow = { ...oldRow, snapshot_key: "new", exported_at: "2026-12-05T13:01:00Z",
    data: { ...oldRow.data, liters: 15 } };
  const reply = (rows) => new Response(JSON.stringify({ role: "reviewer", rows, more: false }));
  window.fetch = async (path) => {
    const request = new URL(path, window.location.href);
    if (request.pathname === "/api/pendamping") return new Response(JSON.stringify({ devices: [], jobs: [] }));
    const mode = request.searchParams.get("view");
    if (mode === "imports") {
      return reply([{ id: "receipt", file_name: "IW29_sintetis.xlsx",
        imported_at: "2026-12-05T13:00:00Z", counts: countFields }]);
    }
    return new Promise((resolve) => pending.set(mode, resolve));
  };
  const bodyText = () => window.document.body.textContent;
  const button = (label) => [...window.document.querySelectorAll("button")].find((b) => b.textContent === label);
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
    await until(() => bodyText().includes("IW29_sintetis.xlsx"));
    button("Kandidat SAP").click();
    await until(() => pending.has("candidates") && bodyText().includes("Memuat data"));
    assert.ok(!bodyText().includes("IW29_sintetis.xlsx"));
    pending.get("candidates")(reply([latestRow]));
    await until(() => button("990000610001") && bodyText().includes("15 L"));
    button("990000610001").click();
    await until(() => pending.has("history") && bodyText().includes("Memuat data"));
    assert.equal(window.document.querySelector("tbody"), null);
    pending.get("history")(reply([latestRow, oldRow]));
    await until(() => bodyText().includes("12,5 L") && bodyText().includes("15 L"));
    assert.equal(window.document.querySelectorAll("tbody tr").length, 2);
  } finally {
    window.close();
  }
});
