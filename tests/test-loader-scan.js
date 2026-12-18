"use strict";

/**
 * 3PL Loader → Scan resi — unit tests (no DB, no browser):
 *   - server/loader/scan.js: resi rules, Jakarta date, Loader template rows
 *     (header detection, phone columns dropped, double / invalid resi), the
 *     Loader hooks, processed vs not processed, export = Sheet1 with the 41 TEMPLATE 3PL
 *     columns (compared with ./tmp/TEMPLATE 3PL*.xlsx when that file exists)
 *   - src/lib/loaderScan.ts: wilayah → cabang cascade, scan lock
 *   - permissions + migration 027 in sync, i18n keys
 *
 *   node tests/test-loader-scan.js
 */

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const XLSX = require("xlsx");
const esbuild = require("esbuild");
const S = require("../server/loader/scan");
const registry = require("../server/permissionRegistry");

const ROOT = path.join(__dirname, "..");
function bundle(entry) {
  const out = esbuild.buildSync({ entryPoints: [path.join(ROOT, entry)], bundle: true, platform: "node", format: "cjs", write: false, target: "node14", logLevel: "silent" });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}
const L = bundle("src/lib/loaderScan.ts");

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL ${name}\n       ${String(err.message).split("\n").join("\n       ")}`);
  }
}
const section = (t) => console.log(t);
const xlsxOf = (aoa, sheet = "Sheet1") => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), sheet);
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
};

// =============================================================================
section("Resi rules");
test("scanner input is normalised: spaces removed, upper case", () => {
  assert.strictEqual(S.normalizeResi(" 0045 1234 5678\t"), "004512345678");
  assert.strictEqual(S.normalizeResi("jp1234567890"), "JP1234567890");
});
test("valid resi: letters, digits, '-', 6–40 characters", () => {
  for (const ok of ["004512345678", "JP1234567890", "CGK-123456"]) assert.ok(S.isValidResi(ok), ok);
  for (const bad of ["", "12345", "ABC/123456", "A".repeat(41), "RESI#1234"]) assert.ok(!S.isValidResi(bad), bad);
});
test("paste: lines, commas, semicolons and spaces all split; empties dropped (server and client agree)", () => {
  const text = "0045123\n  jp999999 ,CGK-1234;\n\nabc123";
  assert.deepStrictEqual(S.splitResiInput(text), ["0045123", "JP999999", "CGK-1234", "ABC123"]);
  assert.deepStrictEqual(L.splitResi(text), S.splitResiInput(text));
  assert.strictEqual(L.isValidResi("JP999999"), true);
  assert.strictEqual(L.isValidResi("12"), false);
});
test("operational date = Asia/Jakarta (UTC+7): 18:30 UTC is already the next day", () => {
  assert.strictEqual(S.jakartaDate(new Date("2026-12-17T18:30:00Z")), "2026-12-18");
  assert.strictEqual(S.jakartaDate(new Date("2026-12-17T16:59:00Z")), "2026-12-17");
  assert.strictEqual(L.jakartaToday(new Date("2026-12-17T18:30:00Z")), "2026-12-18");
  assert.ok(S.isValidDate("2026-02-28") && !S.isValidDate("2026-02-30") && !S.isValidDate("18-12-2026"));
});

// =============================================================================
section("Loader template → processed resi");
test("template table: columns by name, phone numbers never kept, numbers stay numbers, double / invalid resi skipped", () => {
  const rows = S.templateRows({
    headers: ["Resi", "Berat", "No HP Penerima", "Kota_Tujuan", "Kolom Lain", "No HP Pengirim"],
    rows: [
      ["004512345678", 2.5, "081234567890", "Kab. Ciamis", "x", "08111"],
      ["jp0000000001", 1, "0822", "Kota Tasikmalaya", "", ""],
      ["004512345678", 9, "", "", "", ""],
      ["??", 1, "", "", "", ""],
    ],
  });
  assert.deepStrictEqual(rows, [
    { resi: "004512345678", data: { Berat: 2.5, Kota_Tujuan: "Kab. Ciamis" } },
    { resi: "JP0000000001", data: { Berat: 1, Kota_Tujuan: "Kota Tasikmalaya" } },
  ]);
  assert.deepStrictEqual(S.templateRows(null), []);
  assert.deepStrictEqual(S.templateRows({ headers: ["Nomor"], rows: [["1"]] }), []);
});
test("template .xlsx: header row found below a title, zero-padded resi kept as shown", () => {
  const ws = XLSX.utils.aoa_to_sheet([["Laporan 3PL"], ["Resi", "Berat", "No HP Penerima"], [4512345678, 2, "0812"]]);
  ws.A3.z = "000000000000";
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
  const rows = S.templateRowsFromBuffer(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
  assert.deepStrictEqual(rows, [{ resi: "004512345678", data: { Berat: 2 } }]);
});
test("the Loader marks processed resi (file mode route + API job)", () => {
  const route = fs.readFileSync(path.join(ROOT, "server/routes/loader.js"), "utf8");
  const jobs = fs.readFileSync(path.join(ROOT, "server/loader/jobs.js"), "utf8");
  assert.ok(/scan\.markProcessed\(scan\.templateRowsFromBuffer\(template\.buffer\)/.test(route), "file mode");
  assert.ok(/markProcessed\(require\("\.\/scan"\)\.templateRows\(job\.table\)/.test(jobs), "API mode");
});

// =============================================================================
section("Processed vs not processed");
test("scanned only → not processed; processed in the Loader Kodepos → processed", () => {
  assert.strictEqual(S.itemState({ scanned_at: "2026-12-18 01:00:00", processed_at: null }), "unprocessed");
  assert.strictEqual(S.itemState({ scanned_at: "2026-12-18 01:00:00", processed_at: "2026-12-18 03:00:00" }), "processed");
});
test("SQL filters match those rules", () => {
  assert.strictEqual(S.statusCondition("processed"), "p.resi IS NOT NULL");
  assert.strictEqual(S.statusCondition("unprocessed"), "p.resi IS NULL");
  assert.strictEqual(S.statusCondition("anything"), "1 = 1");
});

// =============================================================================
section("Export (.xlsx) = TEMPLATE 3PL");
const exported = XLSX.read(
  S.buildExportWorkbook([
    { resi: "004512345678", data: { Berat: 2.5, Kota_Tujuan: "Kab. Ciamis", "No HP Penerima": "0812", "Max X Days (EDD)": "3" } },
    { resi: "JP0000000001", data: {} },
  ]),
  { type: "buffer" }
);
const aoa = XLSX.utils.sheet_to_json(exported.Sheets.Sheet1, { header: 1, defval: "" });
test("one sheet named Sheet1 with the 41 headers in order", () => {
  assert.deepStrictEqual(exported.SheetNames, ["Sheet1"]);
  assert.strictEqual(aoa[0].length, 41);
  assert.deepStrictEqual(aoa[0], S.TEMPLATE_HEADERS);
  assert.deepStrictEqual([aoa[0][0], aoa[0][13], aoa[0][40]], ["Resi", "No HP Penerima", "Max X Days (EDD)"]);
});
test("Resi + known columns filled, numbers kept, phone columns always empty, unknown empty", () => {
  const col = (name) => S.TEMPLATE_HEADERS.indexOf(name);
  assert.strictEqual(aoa[1][col("Resi")], "004512345678");
  assert.strictEqual(aoa[1][col("Berat")], 2.5);
  assert.strictEqual(aoa[1][col("Kota_Tujuan")], "Kab. Ciamis");
  assert.strictEqual(aoa[1][col("No HP Penerima")], "");
  assert.strictEqual(aoa[1][col("Max X Days (EDD)")], "3");
  assert.deepStrictEqual(aoa[2].slice(1), new Array(40).fill(""));
});
test("headers equal the sample TEMPLATE 3PL.xlsx (only when ./tmp has it)", () => {
  const dir = path.join(ROOT, "tmp");
  const file = fs.existsSync(dir) && fs.readdirSync(dir).find((f) => /^TEMPLATE 3PL.*\.xlsx$/i.test(f));
  if (!file) return console.log("        (no ./tmp/TEMPLATE 3PL*.xlsx here — built-in header list used)");
  const wb = XLSX.readFile(path.join(dir, file), { sheetRows: 1 });
  assert.ok(wb.SheetNames.includes("Sheet1"));
  assert.deepStrictEqual(XLSX.utils.sheet_to_json(wb.Sheets.Sheet1, { header: 1 })[0], S.TEMPLATE_HEADERS);
});
test("export file name: wilayah, cabang, date and filter", () => {
  const b = { wilayah_name: "Tasikmalaya", kota_name: "Ciamis", op_date: "2026-12-18" };
  assert.strictEqual(S.exportFileName(b, "all"), "3PL Tasikmalaya Ciamis 2026-12-18.xlsx");
  assert.strictEqual(S.exportFileName(b, "unprocessed"), "3PL Tasikmalaya Ciamis 2026-12-18 - belum diproses.xlsx");
});

// =============================================================================
section("Wilayah → cabang (client rules)");
const OPTIONS = [
  { id: 1, name: "Subang", cabang: [{ id: 11, name: "Kalijati" }, { id: 12, name: "Kartini" }] },
  { id: 2, name: "Tasikmalaya", cabang: [{ id: 21, name: "Banjar" }, { id: 22, name: "Ciamis" }] },
  { id: 4, name: "Garut", cabang: [{ id: 41, name: "Kota Garut" }] },
];
const NONE = { wilayahId: null, kotaId: null };
test("cabang options come from the chosen wilayah only", () => {
  assert.deepStrictEqual(L.cabangOptions(OPTIONS, 2).map((c) => c.name), ["Banjar", "Ciamis"]);
  assert.deepStrictEqual(L.cabangOptions(OPTIONS, null), []);
});
test("Tasikmalaya then Ciamis; switching wilayah clears the cabang; a single cabang is picked", () => {
  let s = L.selectWilayah(OPTIONS, NONE, 2);
  assert.deepStrictEqual(s, { wilayahId: 2, kotaId: null });
  s = L.selectCabang(OPTIONS, s, 22);
  assert.deepStrictEqual(s, { wilayahId: 2, kotaId: 22 });
  assert.deepStrictEqual(L.selectWilayah(OPTIONS, s, 1), { wilayahId: 1, kotaId: null }, "Ciamis is not in Subang");
  assert.deepStrictEqual(L.selectWilayah(OPTIONS, s, 2), s, "same wilayah keeps the cabang");
  assert.deepStrictEqual(L.selectWilayah(OPTIONS, s, 4), { wilayahId: 4, kotaId: 41 });
  assert.deepStrictEqual(L.selectWilayah(OPTIONS, s, null), NONE);
});
test("a cabang of another wilayah is refused", () => {
  const s = { wilayahId: 2, kotaId: 22 };
  assert.deepStrictEqual(L.selectCabang(OPTIONS, s, 11), s);
  assert.deepStrictEqual(L.selectCabang(OPTIONS, { wilayahId: null, kotaId: null }, 22), NONE);
});
test("scan is locked until wilayah AND cabang are chosen (then: finished / permission)", () => {
  assert.strictEqual(L.scanBlock(NONE), "wilayah");
  assert.strictEqual(L.scanBlock({ wilayahId: 2, kotaId: null }), "cabang");
  assert.strictEqual(L.scanBlock({ wilayahId: 2, kotaId: 22 }), null);
  assert.strictEqual(L.scanBlock({ wilayahId: 2, kotaId: 22 }, { closed: true }), "closed");
  assert.strictEqual(L.scanBlock({ wilayahId: 2, kotaId: 22 }, { canScan: false }), "permission");
});

// =============================================================================
section("Permissions, migration, i18n");
test("four permissions, module loader, in the registry and in migration 027 (super_admin has them)", () => {
  const keys = ["scan_resi.view", "scan_resi.scan", "scan_resi.export", "scan_resi.delete"];
  for (const k of keys) assert.ok(registry.isValidKey(k), k);
  assert.ok(keys.every((k) => registry.computeEffectivePermissions(["super_admin"], new Map()).has(k)));
  assert.strictEqual(registry.computeEffectivePermissions(["staff"], new Map()).has("scan_resi.scan"), false);
  const sql = fs.readFileSync(path.join(ROOT, "database/migrations/027_loader_scan.sql"), "utf8");
  for (const p of registry.PERMISSIONS.filter((x) => keys.includes(x.key))) {
    assert.ok(sql.includes(`('${p.key}',`) && sql.includes(`'${p.module}', '${p.feature}'`) && sql.includes(`'${p.description}'`), `${p.key} in sync`);
  }
  const rollback = fs.readFileSync(path.join(ROOT, "database/migrations/027_rollback.sql"), "utf8");
  assert.ok(keys.every((k) => rollback.includes(`'${k}'`)) && rollback.includes("DROP TABLE IF EXISTS `loader_scan_items`") && rollback.includes("DROP TABLE IF EXISTS `loader_processed_resi`"));
});
test("UI labels in both languages (Semua / Sudah Diproses / Belum Diproses)", () => {
  const { setLocale, t } = bundle("src/i18n/index.ts");
  setLocale("id");
  assert.deepStrictEqual(["loaderScan.filterAll", "loaderScan.filterProcessed", "loaderScan.filterUnprocessed"].map((k) => t(k)), ["Semua", "Sudah Diproses", "Belum Diproses"]);
  assert.ok(t("loaderScan.blockWilayah").includes("Pilih wilayah dulu"));
  setLocale("en");
  assert.strictEqual(t("loaderScan.filterUnprocessed"), "Not processed");
});

// =============================================================================
section("Scan card, read-only date, leaderHub scope (migration 028)");
const SC = require("../server/loader/scanScope");
const OPTS = [
  { id: 1, name: "Subang", cabang: [{ id: 11, name: "Kalijati" }, { id: 12, name: "Kartini" }, { id: 13, name: "Subang Barat" }] },
  { id: 2, name: "Tasikmalaya", cabang: [{ id: 21, name: "Banjar" }, { id: 22, name: "Ciamis" }] },
  { id: 3, name: "Garut", cabang: [{ id: 31, name: "Kota Garut" }] },
];
test("scan card hidden until wilayah AND cabang are chosen; never for a leader hub without wilayah", () => {
  assert.strictEqual(L.scanCardVisible({ wilayahId: null, kotaId: null }), false);
  assert.strictEqual(L.scanCardVisible({ wilayahId: 2, kotaId: null }), false);
  assert.strictEqual(L.scanCardVisible({ wilayahId: 2, kotaId: 22 }), true);
  assert.strictEqual(L.scanCardVisible({ wilayahId: 2, kotaId: 22 }, { mode: "missing" }), false);
  // switching wilayah clears a foreign cabang → card hides again
  const switched = L.selectWilayah(OPTS, { wilayahId: 2, kotaId: 22 }, 1);
  assert.strictEqual(L.scanCardVisible(switched), false);
});
test("scan page: card + recap behind v-if, date input readonly (no date picker), server sets the scan date", () => {
  const vue = fs.readFileSync(path.join(ROOT, "src/views/LoaderScanView.vue"), "utf8");
  assert.ok(/<div v-if="cardVisible"[^>]*>\s*<!-- 2\. Scan -->/.test(vue), "scan card inside v-if=cardVisible");
  const date = vue.match(/<input\s+id="scan-date"[\s\S]*?\/>/)[0];
  assert.ok(/\sreadonly\s/.test(date) && /type="text"/.test(date) && !/v-model/.test(date), date);
  const route = fs.readFileSync(path.join(ROOT, "server/routes/loaderScan.js"), "utf8");
  assert.ok(/resolveContext\(\{ \.\.\.\(req\.body \|\| \{\}\), date: undefined \}\)/.test(route), "POST /scan ignores the client date");
});
test("scope rules: super_admin / other roles free, leader hub limited, leader hub without row blocked", () => {
  const row = { wilayah_id: 1, wilayah_name: "Subang", kota_ids: null };
  assert.deepStrictEqual(SC.scopeFor(["super_admin", "leader_hub"], row), { mode: "all" });
  assert.deepStrictEqual(SC.scopeFor(["operational"], row), { mode: "all" }, "row ignored without the role");
  assert.deepStrictEqual(SC.scopeFor(["leader_hub"], null), { mode: "missing" });
  assert.deepStrictEqual(SC.scopeFor(["leader_hub"], row), { mode: "scoped", wilayahId: 1, wilayahName: "Subang", kotaIds: null });
  assert.deepStrictEqual(SC.scopeFor(["leader_hub"], { ...row, kota_ids: "13, 11,11,x" }).kotaIds, [11, 13]);
  assert.strictEqual(SC.formatKotaIds([13, 11, 11]), "11,13");
  assert.strictEqual(SC.formatKotaIds([]), null);
});
test("scope check (backend): own wilayah ok, other wilayah / cabang → 403", () => {
  const all = SC.scopeFor(["leader_hub"], { wilayah_id: 1, kota_ids: null });
  const some = SC.scopeFor(["leader_hub"], { wilayah_id: 1, kota_ids: "11" });
  SC.assertAllowed({ mode: "all" }, 2, 22);
  SC.assertAllowed(all, 1, 12);
  SC.assertAllowed(some, 1, 11);
  const code = (fn) => { try { fn(); return null; } catch (e) { assert.strictEqual(e.status, 403); return e.code; } };
  assert.strictEqual(code(() => SC.assertAllowed(all, 2, 22)), "SCOPE_WILAYAH");
  assert.strictEqual(code(() => SC.assertAllowed(some, 1, 12)), "SCOPE_CABANG");
  assert.strictEqual(code(() => SC.assertAllowed({ mode: "missing" }, 1, 11)), "SCOPE_MISSING");
});
test("options narrowed to the scope: Subang only (all or listed cabang); nothing when missing", () => {
  assert.strictEqual(SC.filterOptions(OPTS, { mode: "all" }), OPTS);
  const subang = SC.filterOptions(OPTS, SC.scopeFor(["leader_hub"], { wilayah_id: 1, kota_ids: null }));
  assert.deepStrictEqual(subang.map((w) => `${w.name}:${w.cabang.length}`), ["Subang:3"]);
  const two = SC.filterOptions(OPTS, SC.scopeFor(["leader_hub"], { wilayah_id: 1, kota_ids: "11,13" }));
  assert.deepStrictEqual(two[0].cabang.map((c) => c.name), ["Kalijati", "Subang Barat"]);
  assert.deepStrictEqual(SC.filterOptions(OPTS, { mode: "missing" }), []);
});
test("leader hub page: wilayah Subang fixed and locked, only the cabang to choose (saved cabang kept)", () => {
  const scope = { mode: "scoped", wilayahId: 1, wilayahName: "Subang", kotaIds: null };
  const opts = SC.filterOptions(OPTS, { ...scope });
  assert.strictEqual(L.wilayahLocked(scope), true);
  assert.strictEqual(L.wilayahLocked({ mode: "all" }), false);
  assert.deepStrictEqual(L.initialSelection(opts, scope, null), { wilayahId: 1, kotaId: null });
  assert.deepStrictEqual(L.initialSelection(opts, scope, { wilayahId: 2, kotaId: 12 }), { wilayahId: 1, kotaId: 12 }, "saved other wilayah ignored, own cabang kept");
  assert.deepStrictEqual(L.initialSelection(opts, scope, { wilayahId: 2, kotaId: 22 }), { wilayahId: 1, kotaId: null }, "foreign cabang dropped");
  // a leader hub limited to one cabang gets it picked automatically → card shows right away
  const one = { ...scope, kotaIds: [12] };
  const sel = L.initialSelection(SC.filterOptions(OPTS, one), one, null);
  assert.deepStrictEqual(sel, { wilayahId: 1, kotaId: 12 });
  assert.strictEqual(L.scanCardVisible(sel, one), true);
  // other users: saved choice when it still exists
  assert.deepStrictEqual(L.initialSelection(OPTS, { mode: "all" }, { wilayahId: 2, kotaId: 22 }), { wilayahId: 2, kotaId: 22 });
  assert.deepStrictEqual(L.initialSelection(OPTS, { mode: "all" }, { wilayahId: 99, kotaId: 22 }), { wilayahId: null, kotaId: null });
  assert.deepStrictEqual(L.initialSelection(OPTS, { mode: "missing" }, { wilayahId: 2, kotaId: 22 }), { wilayahId: null, kotaId: null });
});
test("migration 028: role leader_hub with the 3 scan permissions, scope table, rollback", () => {
  const sql = fs.readFileSync(path.join(ROOT, "database/migrations/028_leader_hub_scope.sql"), "utf8");
  assert.ok(sql.includes("CREATE TABLE IF NOT EXISTS `user_scan_scope`") && sql.includes("('leader_hub',"));
  assert.ok(sql.includes("'scan_resi.view', 'scan_resi.scan', 'scan_resi.export'") && sql.includes("WHERE r.`name` = 'leader_hub'"));
  const rb = fs.readFileSync(path.join(ROOT, "database/migrations/028_rollback.sql"), "utf8");
  assert.ok(rb.includes("DROP TABLE IF EXISTS `user_scan_scope`") && rb.includes("WHERE `name` = 'leader_hub'"));
});
test("i18n: leader hub / read-only date texts in both languages", () => {
  const { setLocale, t } = bundle("src/i18n/index.ts");
  setLocale("id");
  assert.ok(t("loaderScan.wilayahLockedHint").includes("cukup pilih cabang"));
  assert.ok(t("loaderScan.dateHint").includes("tidak bisa diubah"));
  assert.ok(t("errors.server.scanScopeWilayah").includes("wilayahnya sendiri"));
  setLocale("en");
  assert.ok(t("loaderScan.stepTitle").includes("Wilayah & Cabang"));
});

// =============================================================================
section("Scan Resi 3PL in Access Management (module scan_resi)");
const KEYS = ["scan_resi.view", "scan_resi.scan", "scan_resi.export", "scan_resi.delete"];
test("own module 'Scan Resi 3PL' in the registry: view / create / export / delete, nothing left under loader", () => {
  const mine = registry.PERMISSIONS.filter((p) => p.module === "scan_resi");
  assert.deepStrictEqual(mine.map((p) => [p.key, p.action]), [["scan_resi.view", "view"], ["scan_resi.scan", "create"], ["scan_resi.export", "export"], ["scan_resi.delete", "delete"]]);
  assert.strictEqual(registry.MODULE_LABELS.scan_resi, "Scan Resi 3PL");
  assert.ok(!registry.PERMISSIONS.some((p) => /^loader\.scan/.test(p.key)), "old loader.scan_* keys gone");
  for (const k of KEYS) assert.ok(registry.isValidKey(k), k);
});
test("super_admin has every scan_resi key by default; other roles only what is granted", () => {
  const all = registry.computeEffectivePermissions(["super_admin"], new Map());
  assert.ok(KEYS.every((k) => all.has(k)));
  assert.ok(KEYS.every((k) => !registry.computeEffectivePermissions(["operational"], new Map()).has(k)));
  const granted = registry.computeEffectivePermissions(["operational"], new Map([["operational", new Set(["scan_resi.view"])]]));
  assert.deepStrictEqual(KEYS.filter((k) => granted.has(k)), ["scan_resi.view"]);
});
test("backend: mount needs scan_resi.view; every write route its own key", () => {
  const index = fs.readFileSync(path.join(ROOT, "server/index.js"), "utf8");
  assert.ok(/app\.use\("\/api\/loader-scan", auth\.requireAuth, requirePermission\("scan_resi\.view"\)/.test(index));
  const route = fs.readFileSync(path.join(ROOT, "server/routes/loaderScan.js"), "utf8");
  assert.ok(/router\.post\("\/scan", requirePermission\("scan_resi\.scan"\)/.test(route));
  assert.ok(/router\.post\(`\/batches\/:id\/\$\{path\}`, requirePermission\("scan_resi\.scan"\)/.test(route), "close / reopen");
  assert.ok(/router\.get\("\/batches\/:id\/export", requirePermission\("scan_resi\.export"\)/.test(route));
  assert.ok(/router\.post\("\/batches\/:id\/delete-processed", requirePermission\("scan_resi\.delete"\)/.test(route));
});
test("frontend: route, menu, landing and buttons use the scan_resi keys", () => {
  const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
  assert.ok(/name: 'loader-scan'[\s\S]{0,120}permission: 'scan_resi\.view'/.test(read("src/router/index.ts")));
  assert.ok(read("src/layouts/OpsLayout.vue").includes("name: 'loader-scan', label: 'nav.loaderScan', icon: ScanLine, permission: 'scan_resi.view'"));
  assert.ok(read("src/router/landing.ts").includes("authStore.can('scan_resi.view')"));
  const view = read("src/views/LoaderScanView.vue");
  for (const k of ["scan_resi.scan", "scan_resi.export", "scan_resi.delete"]) assert.ok(view.includes(`authStore.can('${k}')`), k);
});
test("migration 027: module scan_resi; grants of old loader.scan_* keys moved to scan_resi.*, old keys dropped", () => {
  const sql = fs.readFileSync(path.join(ROOT, "database/migrations/027_loader_scan.sql"), "utf8");
  assert.ok(sql.includes("ON DUPLICATE KEY UPDATE `module` = VALUES(`module`)"));
  for (const [o, n] of [["loader.scan_view", "scan_resi.view"], ["loader.scan", "scan_resi.scan"], ["loader.scan_export", "scan_resi.export"], ["loader.scan_delete", "scan_resi.delete"]]) {
    assert.ok(new RegExp(`WHEN '${o.replace(".", "\\.")}'\\s+THEN '${n.replace(".", "\\.")}'`).test(sql), o);
  }
  const copy = sql.indexOf("INSERT IGNORE INTO `role_permissions`");
  const drop = sql.indexOf("DELETE FROM `permissions` WHERE `permission_key` IN ('loader.scan_view'");
  assert.ok(sql.indexOf("INSERT INTO `permissions`") < copy && copy < drop, "insert new → copy grants → drop old");
});
test("i18n: module + every scan_resi permission labelled in both languages; audit module Scan Resi 3PL", () => {
  const { setLocale, t, hasKey } = bundle("src/i18n/index.ts");
  for (const loc of ["en", "id"]) {
    setLocale(loc);
    assert.strictEqual(t("permissions.modules.scan_resi"), "Scan Resi 3PL");
    for (const k of ["view", "scan", "export", "delete"]) {
      assert.ok(hasKey(`permissions.keys.scan_resi.${k}.feature`) && hasKey(`permissions.keys.scan_resi.${k}.description`), `${loc} ${k}`);
    }
  }
  setLocale("id");
  assert.strictEqual(t("permissions.keys.scan_resi.delete.feature"), "Hapus resi yang sudah diproses");
  setLocale("en");
  const audit = require("../server/audit");
  const moduleOf = audit.moduleOf || audit._moduleOf;
  if (moduleOf) {
    assert.strictEqual(moduleOf("loader.scan_recorded"), "scan_resi");
    assert.strictEqual(moduleOf("loader.processed"), "loader");
  }
  const src = fs.readFileSync(path.join(ROOT, "server/audit.js"), "utf8");
  assert.ok(src.includes('["loader.scan_*", "scan_resi"]') && src.includes('scan_resi: "Scan Resi 3PL"'));
});

// =============================================================================
section("Delete processed resi");
test("route: POST /batches/:id/delete-processed needs scan_resi.delete + scope; SQL only ever joins processed rows", () => {
  const route = fs.readFileSync(path.join(ROOT, "server/routes/loaderScan.js"), "utf8");
  assert.ok(/router\.post\("\/batches\/:id\/delete-processed", requirePermission\("scan_resi\.delete"\)/.test(route));
  const body = route.slice(route.indexOf("/batches/:id/delete-processed"), route.indexOf('router.get("/batches/:id/export"'));
  assert.ok(body.includes("await allowed(req, batch.wilayah_id, batch.kota_id)") && body.includes('"loader.scan_items_deleted"'));
  const src = fs.readFileSync(path.join(ROOT, "server/loader/scan.js"), "utf8");
  const fn = src.slice(src.indexOf("async function deleteProcessedItems"), src.indexOf("module.exports"));
  assert.ok(/DELETE i FROM loader_scan_items i JOIN loader_processed_resi p ON p\.resi = i\.resi/.test(fn), "delete only joined (processed) rows");
  assert.ok(!/DELETE FROM loader_processed_resi/.test(fn), "processed marks stay");
});
test("migration 028: leader_hub gets scan_resi.delete; an old 'koordinator' role is renamed (assignments kept)", () => {
  const sql = fs.readFileSync(path.join(ROOT, "database/migrations/028_leader_hub_scope.sql"), "utf8");
  assert.ok(sql.includes("'scan_resi.export', 'scan_resi.delete')"));
  assert.ok(/UPDATE `roles` SET `name` = 'leader_hub'[\s\S]*WHERE `name` = 'koordinator'/.test(sql));
  assert.ok(sql.indexOf("UPDATE `roles`") < sql.indexOf("INSERT IGNORE INTO `roles`"), "rename before insert");
});
test("i18n: delete texts in both languages", () => {
  const { setLocale, t } = bundle("src/i18n/index.ts");
  setLocale("id");
  assert.strictEqual(t("loaderScan.deleteProcessed", { count: "3" }), "Hapus yang sudah diproses (3)");
  assert.ok(t("loaderScan.deleteConfirm", { count: "3" }).includes("belum diproses tetap ada"));
  assert.strictEqual(t("loaderScan.leaderHubBadge"), "Leader Hub");
  setLocale("en");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
