"use strict";

/**
 * Time zone tests — the app runs on WIB (Asia/Jakarta, GMT+7):
 *   - server: DB_TIMEZONE default "+07:00" and its MySQL time_zone value
 *   - UI (src/i18n/index.ts): server timestamps "YYYY-MM-DD HH:mm:ss" are read
 *     as WIB and every date is shown in WIB — checked with the process time
 *     zone (= the "browser" zone) set to UTC, Asia/Jakarta and America/New_York,
 *     so the result never depends on the viewer's machine
 *   - the Data Warrior / Account Management formatters no longer read server
 *     times as UTC (that showed uploads 7 hours late)
 * No database needed.
 *
 *   node tests/test-timezone.js
 */

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");

// --- child: one "browser" time zone ---------------------------------------------------------
if (process.argv[2] === "--child") {
  process.env.TZ = process.argv[3]; // honoured by Node >= 13 on Linux/macOS and by Node 22 on Windows
  const esbuild = require("esbuild");
  const out = esbuild.buildSync({
    stdin: { contents: "export * from './src/i18n/index'", resolveDir: ROOT, loader: "ts" },
    bundle: true, platform: "node", format: "cjs", write: false, target: "node14", logLevel: "silent",
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  const i18n = mod.exports;
  i18n.setLocale("en");
  const r = {
    zone: process.env.TZ,
    offset: new Date(Date.UTC(2026, 11, 3, 12)).getTimezoneOffset(),
    naive: i18n.toDate("2026-12-03 15:10:39").toISOString(),
    naiveT: i18n.toDate("2026-12-03T15:10:39").toISOString(),
    iso: i18n.toDate("2026-12-03T08:10:39.000Z").toISOString(),
    shown: i18n.formatDateTime("2026-12-03 15:10:39"),
    shownIso: i18n.formatDateTime("2026-12-03T08:10:39Z"),
    lateNight: i18n.formatDateTime("2026-12-03 23:30:00"),
    dateOnly: i18n.formatDate("2026-12-03 23:30:00"),
  };
  i18n.setLocale("id");
  r.shownId = i18n.formatDateTime("2026-12-03 15:10:39");
  process.stdout.write(JSON.stringify(r));
  process.exit(0);
}

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok    ${name}`); } catch (err) { failed++; console.log(`  FAIL  ${name}\n        ${err.message}`); }
}

console.log("Server");
test("DB time zone defaults to WIB (+07:00); MySQL session value derived from it", () => {
  const saved = process.env.DB_TIMEZONE;
  delete process.env.DB_TIMEZONE;
  delete require.cache[require.resolve("../server/config")];
  const { config } = require("../server/config");
  if (saved === undefined) assert.strictEqual(config.db.timezone, "+07:00");
  if (saved !== undefined) process.env.DB_TIMEZONE = saved;
  const { sqlTimeZone } = require("../server/db");
  assert.strictEqual(sqlTimeZone("+07:00"), "+07:00");
  assert.strictEqual(sqlTimeZone("Z"), "+00:00");
  assert.strictEqual(sqlTimeZone("local"), "SYSTEM");
});
test("every pool connection sets the session time zone", () => {
  const src = fs.readFileSync(path.join(ROOT, "server", "db.js"), "utf8");
  assert.ok(/pool\.on\("connection"[\s\S]*SET time_zone = \?/.test(src));
});

console.log("UI (any browser zone → WIB)");
const zones = ["UTC", "Asia/Jakarta", "America/New_York"];
const results = zones.map((zone) => {
  const run = spawnSync(process.execPath, [__filename, "--child", zone], { env: { ...process.env, TZ: zone }, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`child ${zone} failed: ${run.stderr}`);
  return JSON.parse(run.stdout);
});
const emulated = new Set(results.map((r) => r.offset)).size === zones.length;
if (!emulated) console.log(`  note  this Node (${process.version}, ${process.platform}) ignores TZ — the browser-zone checks below only cover the machine zone; Node 22 runs all three`);
else console.log(`  note  browser zones emulated: ${results.map((r) => `${r.zone} (UTC${r.offset <= 0 ? "+" : "-"}${Math.abs(r.offset / 60)})`).join(", ")}`);
test("server timestamp '2026-12-03 15:10:39' = 15:10 WIB = 08:10 UTC, in every browser zone", () => {
  for (const r of results) {
    assert.strictEqual(r.naive, "2026-12-03T08:10:39.000Z", r.zone);
    assert.strictEqual(r.naiveT, "2026-12-03T08:10:39.000Z", r.zone);
    assert.strictEqual(r.iso, "2026-12-03T08:10:39.000Z", `${r.zone}: zoned ISO kept`);
  }
});
test("shown in WIB whatever the browser zone (no +7 h shift, no day change at night)", () => {
  for (const r of results) {
    assert.strictEqual(r.shown, "Dec 03, 2026, 03:10 PM", r.zone);
    assert.strictEqual(r.shownIso, "Dec 03, 2026, 03:10 PM", r.zone);
    assert.strictEqual(r.lateNight, "Dec 03, 2026, 11:30 PM", r.zone);
    assert.strictEqual(r.dateOnly, "December 3, 2026", r.zone);
    assert.ok(/03 Des 2026,? 15[.:]10/.test(r.shownId), `${r.zone}: ${r.shownId}`);
  }
});
test("Data Warrior / Account Management formatters no longer read server times as UTC", () => {
  for (const f of ["src/lib/storageApi.ts", "src/views/AccountManagementView.vue"]) {
    const src = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert.ok(!/includes\('Z'\) \? '' : 'Z'/.test(src), `${f} still appends Z`);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
