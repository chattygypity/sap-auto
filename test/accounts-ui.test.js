import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { build } from "vite";

test("menu akun, editor peran, serta pemulihan kata sandi melalui browser", async () => {
  const moduleId = "\0accounts-auth";
  const bundle = await build({
    configFile: false, logLevel: "silent",
    define: {
      "import.meta.env.VITE_SUPABASE_URL": '"https://auth.example.test"',
      "import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY": '"test-key"'
    },
    plugins: [{
      name: "accounts-test-auth", enforce: "pre",
      resolveId(id) { if (id === "@supabase/supabase-js") return moduleId; },
      load(id) {
        if (id === moduleId) return `export function createClient(_url, _key, options) {
          return window.fixtureAuth(options.auth);
        }`;
      }
    }],
    build: { write: false, minify: false }
  });
  const entry = bundle.output.find(item => item.type === "chunk" && item.isEntry).code;
  const actor = { id: "admin-user", email: "admin@example.test" };
  const initialRoles = { iw29Role: null, driverName: null, odometerActive: false, odometerAdmin: false,
    dataAdmin: false, accountAdmin: false };

  async function render(path, signedIn, check) {
    const dom = new JSDOM('<div id="app"></div>', {
      url: "https://preview.example.test/" + path, runScripts: "outside-only"
    });
    const { window } = dom;
    const requests = [];
    const errors = [];
    let user = { id: "managed-user", email: "driver@example.test", confirmed: true, roles: initialRoles };
    const login = signedIn ? { user: actor, access_token: "session-token" } : null;
    const linked = { user: { id: user.id } };
    window.addEventListener("error", event => errors.push(event.message));
    window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    window.HTMLDialogElement.prototype.close = function () { this.open = false; };
    window.fixtureAuth = (options) => {
      const temporary = options.persistSession === false;
      return {
        auth: {
          onAuthStateChange(notify) {
            queueMicrotask(() => notify("INITIAL_SESSION", login));
            return { data: { subscription: { unsubscribe() {} } } };
          },
          async setSession(credentials) {
            assert.equal(temporary, true);
            assert.equal(options.detectSessionInUrl, false);
            requests.push({ action: "authorize", credentials });
            return { data: { session: linked } };
          },
          async getSession() { return { data: { session: temporary ? linked : login } }; },
          async verifyOtp(credentials) {
            assert.equal(temporary, true);
            requests.push({ action: "verify-otp", credentials });
            return { data: { session: linked } };
          },
          async updateUser(attributes) {
            requests.push({ action: "password", temporary, attributes: structuredClone(attributes) });
            return { data: { user: actor } };
          },
          async resetPasswordForEmail(email, options) {
            requests.push({ action: "forgot", email, ...options });
            return { data: {} };
          }
        }
      };
    };
    window.fetch = async (path, options) => {
      const url = new URL(path, window.location.href);
      if (url.pathname === "/api/admin-data") return Response.json({ allowed: false });
      if (url.pathname === "/api/iw29") return Response.json({ error: "Akses IW29 diperlukan." }, { status: 403 });
      assert.equal(url.pathname, "/api/accounts");
      if (options.method !== "POST") return Response.json(url.searchParams.has("view")
        ? { rows: [user], drivers: ["Pengemudi Uji"], more: false } : { allowed: true });
      const body = JSON.parse(options.body);
      requests.push(body);
      if (body.action === "save") {
        assert.deepEqual(body.expected, user.roles);
        user = { ...user, roles: body.roles };
        return Response.json({ roles: body.roles });
      }
      if (body.action === "invite") {
        user = { id: "new-user", email: body.email, confirmed: false, invited: true, roles: initialRoles };
        return Response.json({ id: user.id, email: user.email });
      }
      return Response.json({ sent: true });
    };
    const button = (label) => [...window.document.querySelectorAll("button")].find(element => element.textContent.trim() === label);
    async function until(condition) {
      for (let i = 0; i < 80; i++) {
        assert.deepEqual(errors, []);
        if (condition()) return;
        await setTimeout(15);
      }
      assert.fail("Tampilan belum tersedia: " + window.document.body.textContent);
    }
    const input = (name, value) => { window.document.querySelector('input[name="' + name + '"]').value = value; };
    try {
      window.eval(entry);
      await check({ window, button, input, until, requests });
    } finally { window.close(); }
  }

  await render("", true, async ({ window, button, input, until, requests }) => {
    await until(() => button("Atur akses"));
    assert.equal(button("Pengguna & Akses").getAttribute("aria-current"), "page");
    assert.equal(button("IW29"), undefined);
    button("Atur akses").click();
    await until(() => button("Simpan akses"));
    const checkboxes = [...window.document.querySelectorAll(".account-check input")];
    checkboxes[0].click();
    button("Simpan akses").click();
    await until(() => requests.some(item => item.action === "save" && item.roles.dataAdmin));
    await until(() => button("Atur akses"));
    button("Atur akses").click();
    await until(() => button("Kirim tautan reset"));
    button("Kirim tautan reset").click();
    await until(() => window.document.querySelector("dialog[open]"));
    button("Kirim tautan").click();
    await until(() => requests.some(item => item.action === "reset" && item.id === "managed-user"));
    await until(() => !button("Kembali ke daftar").disabled);
    button("Kembali ke daftar").click();
    await until(() => button("Undang pengguna"));
    input("email", "new@example.test");
    button("Undang pengguna").click();
    await until(() => window.document.body.textContent.includes("Undangan tertunda"));
    assert.ok(requests.some(item => item.action === "invite" && item.email === "new@example.test"));
  });

  await render("?auth=forgot", false, async ({ button, input, until, requests }) => {
    await until(() => button("Kirim tautan"));
    input("email", "driver@example.test");
    button("Kirim tautan").click();
    await until(() => requests.length === 1);
    assert.deepEqual(requests[0], {
      action: "forgot", email: "driver@example.test", redirectTo: "https://preview.example.test/?auth=finish"
    });
  });

  await render("?auth=change", true, async ({ button, input, until, requests }) => {
    await until(() => button("Simpan kata sandi") && !button("Simpan kata sandi").disabled);
    input("current", "password-fixture");
    input("password", "new-fixture-password");
    input("confirm", "new-fixture-password");
    button("Simpan kata sandi").click();
    await until(() => requests.length === 1);
    assert.deepEqual(requests[0], { action: "password", temporary: false,
      attributes: { password: "new-fixture-password", current_password: "password-fixture" } });
  });

  await render("?auth=finish#type=invite&access_token=fixture&refresh_token=fixture", true,
    async ({ window, button, input, until, requests }) => {
      await until(() => button("Simpan kata sandi") && window.location.hash === "");
      input("password", "invite-fixture-password");
      input("confirm", "invite-fixture-password");
      button("Simpan kata sandi").click();
      await until(() => requests.length === 2);
      assert.equal(requests[0].action, "authorize");
      assert.deepEqual(requests[1], { action: "password", temporary: true, attributes: { password: "invite-fixture-password" } });
    });

  await render("?auth=finish#error_code=otp_expired&type=recovery", true, async ({ window, button, until, requests }) => {
    await until(() => window.document.body.textContent.includes("Tautan tidak lengkap"));
    assert.equal(button("Simpan kata sandi"), undefined);
    assert.deepEqual(requests, []);
  });
});
