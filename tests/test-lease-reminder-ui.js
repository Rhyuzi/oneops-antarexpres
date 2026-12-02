"use strict";

/**
 * Lease reminder UI — unit + component tests (no browser):
 *   - src/lib/leaseReminder.ts helpers (template parts, labels, H-n / overdue)
 *   - LeaseReminderFeed.vue: sent by "System" (avatar + label), Delete-requests
 *     look (bold details, unread highlight + dot, relative time, slot label),
 *     a close (×) button on EVERY reminder that emits 'dismiss' and nothing else
 *   - no new bell icon: the layout and the new asset components import no Bell*
 * The real .vue files are compiled with @vue/compiler-sfc, bundled with esbuild
 * and rendered with @vue/server-renderer.
 *
 *   node tests/test-lease-reminder-ui.js
 */

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const esbuild = require("esbuild");
const { parse, compileScript } = require("@vue/compiler-sfc");

const ROOT = path.join(__dirname, "..");
const vuePlugin = {
  name: "vue-sfc",
  setup(build) {
    build.onLoad({ filter: /\.vue$/ }, (args) => {
      const { descriptor } = parse(fs.readFileSync(args.path, "utf8"), { filename: args.path });
      const id = Buffer.from(args.path).toString("hex").slice(-8);
      const script = compileScript(descriptor, { id, inlineTemplate: true });
      return { contents: script.content, loader: "ts", resolveDir: path.dirname(args.path) };
    });
  },
};
async function load() {
  const result = await esbuild.build({
    stdin: {
      contents: `
        export { default as LeaseReminderFeed } from './src/components/assets/LeaseReminderFeed.vue'
        export * as lr from './src/lib/leaseReminder'
        export { setLocale } from './src/i18n'
      `,
      resolveDir: ROOT,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
    target: "node14",
    logLevel: "silent",
    external: ["vue", "@vue/server-renderer", "lucide-vue-next", "axios"],
    plugins: [vuePlugin],
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", result.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (err) { failed++; console.log(`  FAIL ${name}\n       ${String(err.message).split("\n").join("\n       ")}`); }
}

const { createSSRApp, h } = require("vue");
const { renderToString } = require("@vue/server-renderer");
const render = async (Comp, props) => (await renderToString(createSSRApp({ render: () => h(Comp, props) }))).replace(/<!--[\s\S]*?-->/g, "");
const count = (html, id) => (html.match(new RegExp(`data-testid="${id}"`, "g")) || []).length;

const REMINDERS = [
  { id: 41, asset_id: 1, vendor_name: "PT Maju Jaya", asset_type: "mobil", plate_no: "B 1234 XY", location: "Jakarta Timur", end_date: "2026-12-07", days_left: 7, slot: "10:00", unread: true, created_at: "2026-11-30 10:00:00", age_seconds: 30, source: "system" },
  { id: 40, asset_id: 2, vendor_name: "CV Gudang Prima", asset_type: "gudang", plate_no: null, location: "Bekasi", end_date: "2026-12-10", days_left: 10, slot: "login", unread: false, created_at: "2026-11-30 08:00:00", age_seconds: 7200, source: "system" },
];

(async () => {
  const M = await load();
  const L = M.lr;
  M.setLocale("en");

  console.log("Lease reminder helpers");
  await test("templateParts highlights every known placeholder (any order), unknown stay text", () => {
    assert.deepStrictEqual(L.templateParts("{a} x {b}.", { a: "A", b: "B" }), [
      { text: "A", role: "a" }, { text: " x ", role: null }, { text: "B", role: "b" }, { text: ".", role: null },
    ]);
    assert.deepStrictEqual(L.templateParts("{b}{zz}", { b: "B" }), [{ text: "B", role: "b" }, { text: "{zz}", role: null }]);
  });
  await test("asset label 'Vendor - Mobil/Gudang' + H-n / today / overdue follow the language", () => {
    M.setLocale("id");
    assert.strictEqual(L.assetLabel("PT Maju", "mobil"), "PT Maju - Mobil");
    assert.strictEqual(L.assetLabel("CV Prima", "gudang"), "CV Prima - Gudang");
    assert.strictEqual(L.dueLabel(7), "H-7");
    assert.strictEqual(L.dueLabel(0), "Jatuh tempo hari ini");
    assert.strictEqual(L.dueLabel(-3), "Lewat 3 hari");
    assert.strictEqual(L.slotLabel("12:00"), "Pengingat 12:00 WIB");
    assert.strictEqual(L.slotLabel("login"), "Pengingat saat login");
    M.setLocale("en");
    assert.strictEqual(L.assetLabel("PT Maju", "mobil"), "PT Maju - Car");
    assert.strictEqual(L.dueLabel(10), "H-10");
    assert.strictEqual(L.slotLabel("15:00"), "15:00 WIB reminder");
  });
  await test("reminder text is sent by System; Mobil shows No Pol, Gudang does not", () => {
    const text = (r) => L.reminderParts(r).map((p) => p.text).join("");
    M.setLocale("id");
    const car = text(REMINDERS[0]);
    assert.ok(car.startsWith("System: sewa PT Maju Jaya - Mobil (B 1234 XY) di Jakarta Timur berakhir pada "), car);
    assert.ok(car.endsWith("— H-7."), car);
    const wh = text(REMINDERS[1]);
    assert.ok(wh.startsWith("System: sewa CV Gudang Prima - Gudang di Bekasi berakhir pada ") && !wh.includes("("), wh);
    M.setLocale("en");
    assert.deepStrictEqual(L.reminderParts(REMINDERS[0]).filter((p) => p.role).map((p) => p.role), ["system", "asset", "plate", "location", "date", "days"]);
  });

  console.log("LeaseReminderFeed.vue");
  await test("System sender: avatar + header; asset icon per type (car / warehouse)", async () => {
    const html = await render(M.LeaseReminderFeed, { reminders: REMINDERS });
    assert.strictEqual(count(html, "lr-item"), 2);
    assert.strictEqual(count(html, "lr-avatar"), 2);
    assert.ok(/data-testid="lr-avatar"[^>]*title="System"/.test(html), "System avatar");
    assert.ok(html.includes("Sent automatically by System"), "header names System");
    const icons = [...html.matchAll(/data-testid="lr-type-icon" data-icon="(\w+)"/g)].map((m) => m[1]);
    assert.deepStrictEqual(icons, ["mobil", "gudang"]);
  });
  await test("details in bold like Delete requests: System, asset, No Pol, location, end date, H-n", async () => {
    const html = await render(M.LeaseReminderFeed, { reminders: REMINDERS });
    const bold = [...html.matchAll(/<strong[^>]*data-role="(\w+)"[^>]*>([^<]*)<\/strong>/g)].map((m) => [m[1], m[2]]);
    const first = bold.slice(0, 6);
    assert.deepStrictEqual(first.map((b) => b[0]), ["system", "asset", "plate", "location", "date", "days"]);
    assert.deepStrictEqual(first.filter((b) => b[0] !== "date").map((b) => b[1]), ["System", "PT Maju Jaya - Car", "B 1234 XY", "Jakarta Timur", "H-7"]);
    assert.ok(/December 7, 2026/.test(first[4][1]), first[4][1]);
    assert.ok(!bold.slice(6).some((b) => b[0] === "plate"), "Gudang has no No Pol");
  });
  await test("unread highlight + dot + count; slot label and relative time", async () => {
    const html = await render(M.LeaseReminderFeed, { reminders: REMINDERS });
    assert.strictEqual(count(html, "lr-unread-dot"), 1);
    assert.strictEqual((html.match(/data-unread="true"/g) || []).length, 1);
    assert.ok(/data-testid="lr-unread-count"[^>]*>1</.test(html));
    assert.ok(html.includes("10:00 WIB reminder") && html.includes("Sign-in reminder"));
    assert.ok(html.includes(">just now<") && /2 hr/.test(html), "relative times");
    const allRead = await render(M.LeaseReminderFeed, { reminders: REMINDERS.map((r) => ({ ...r, unread: false })) });
    assert.strictEqual(count(allRead, "lr-unread-dot"), 0);
    assert.ok(!allRead.includes('data-testid="lr-unread-count"'));
  });
  await test("close (×) on every reminder, labelled per language, disabled while closing", async () => {
    const html = await render(M.LeaseReminderFeed, { reminders: REMINDERS, busyId: 40 });
    assert.strictEqual(count(html, "lr-close"), 2);
    assert.strictEqual((html.match(/aria-label="Close reminder"/g) || []).length, 2);
    assert.ok(/<button[^>]*disabled[^>]*data-testid="lr-close"/.test(html), "busy one disabled");
    M.setLocale("id");
    const id = await render(M.LeaseReminderFeed, { reminders: REMINDERS });
    assert.strictEqual((id.match(/aria-label="Tutup pengingat"/g) || []).length, 2);
    M.setLocale("en");
  });
  await test("× emits 'dismiss' with the reminder id only (no 'read'), click on unread emits 'read'", async () => {
    // Inspect the compiled render: the close button stops propagation and emits dismiss(r.id).
    const src = fs.readFileSync(path.join(ROOT, "src/components/assets/LeaseReminderFeed.vue"), "utf8");
    const btn = src.slice(src.indexOf("<button"), src.indexOf("</button>"));
    assert.ok(/@click\.stop="emit\('dismiss', r\.id\)"/.test(btn), "close button: @click.stop → dismiss");
    assert.ok(/@click="r\.unread && emit\('read', r\.id\)"/.test(src), "item click → read (unread only)");
  });

  console.log("No new bell icon");
  await test("app shell, layout and the new asset components import no Bell* icon; the shell mounts the System reminders", () => {
    const files = ["src/App.vue", "src/layouts/OpsLayout.vue", ...fs.readdirSync(path.join(ROOT, "src/components/assets")).map((f) => `src/components/assets/${f}`), "src/views/AssetsView.vue"];
    for (const f of files) {
      const src = fs.readFileSync(path.join(ROOT, f), "utf8");
      assert.ok(!/\bBell\w*\b/.test(src), `${f} uses a bell icon`);
    }
    const shell = fs.readFileSync(path.join(ROOT, "src/App.vue"), "utf8");
    assert.ok(/<LeaseReminderCenter v-if="authStore\.state\.user && !route\.meta\.public"/.test(shell), "reminder center on every signed-in page (incl. /no-access), never on login pages");
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
