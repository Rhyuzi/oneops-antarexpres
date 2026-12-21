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
const GOOD_RESI = ["004512345678", "000000000000", "999999999999"];
const BAD_RESI = ["", "   ", "12345", "00451234567", "0045123456789", "JP1234567890", "00451234567A", "0045-1234567", "0045.1234567", "١٢٣٤٥٦٧٨٩٠١٢", "+04512345678", "004512345678\n1"];
test("scan resi = exactly 12 digits 0-9 (server): < 12, > 12, letters, symbols, empty → invalid", () => {
  for (const ok of GOOD_RESI) assert.ok(S.isValidResi(ok), ok);
  for (const bad of BAD_RESI) assert.ok(!S.isValidResi(bad), JSON.stringify(bad));
  assert.ok(!S.isValidResi(null) && !S.isValidResi(undefined) && !S.isValidResi(4512345678));
  assert.strictEqual(String(S.SCAN_RESI_RE), "/^\\d{12}$/");
});
test("scan resi (browser, lib/loaderScan.ts): same rule; trims; tells WHY (empty / not_number / length)", () => {
  for (const ok of GOOD_RESI) assert.strictEqual(L.resiProblem(ok), null, ok);
  for (const bad of BAD_RESI) assert.strictEqual(L.resiProblem(bad) === null, S.isValidResi(bad), `client = server for ${JSON.stringify(bad)}`);
  assert.strictEqual(L.resiProblem("  004512345678  "), null, "trimmed");
  assert.strictEqual(L.resiProblem(""), "empty");
  assert.strictEqual(L.resiProblem("   "), "empty");
  assert.strictEqual(L.resiProblem(null), "empty");
  assert.strictEqual(L.resiProblem("JP1234567890"), "not_number");
  assert.strictEqual(L.resiProblem("0045-1234567"), "not_number");
  assert.strictEqual(L.resiProblem("12345"), "length");
  assert.strictEqual(L.resiProblem("0045123456789"), "length");
  assert.strictEqual(L.resiProblem(4512345678), "length", "an Excel number without its leading zeros");
  assert.strictEqual(L.resiProblem(904512345678), null);
});
test("Loader templates keep the lenient resi rule for marking processed", () => {
  for (const ok of ["004512345678", "JP1234567890", "CGK-123456"]) assert.ok(S.isTemplateResi(ok), ok);
  for (const bad of ["", "12345", "ABC/123456", "A".repeat(41)]) assert.ok(!S.isTemplateResi(bad), bad);
});
test("paste: lines, commas, semicolons and spaces all split; empties dropped (server and client agree)", () => {
  const text = "0045123\n  jp999999 ,CGK-1234;\n\nabc123";
  assert.deepStrictEqual(S.splitResiInput(text), ["0045123", "JP999999", "CGK-1234", "ABC123"]);
  assert.deepStrictEqual(L.splitResi(text), S.splitResiInput(text));
  assert.deepStrictEqual(L.splitResi(" 004512345678 \t\n004512345679 "), ["004512345678", "004512345679"]);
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
const KEYS = ["scan_resi.view", "scan_resi.scan", "scan_resi.export", "scan_resi.delete", "scan_resi.delete_unprocessed", "scan_resi.history", "scan_resi.history_delete_all"];
test("own module 'Scan Resi 3PL' in the registry: view / create / export / delete / delete_unprocessed / history / history_delete_all, nothing left under loader", () => {
  const mine = registry.PERMISSIONS.filter((p) => p.module === "scan_resi");
  assert.deepStrictEqual(mine.map((p) => [p.key, p.action]), [["scan_resi.view", "view"], ["scan_resi.scan", "create"], ["scan_resi.export", "export"], ["scan_resi.delete", "delete"], ["scan_resi.delete_unprocessed", "delete"], ["scan_resi.history", "view"], ["scan_resi.history_delete_all", "delete"]]);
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
  assert.ok(/router\.post\("\/batches\/:id\/delete-unprocessed", requirePermission\("scan_resi\.delete_unprocessed"\)/.test(route));
});
test("frontend: route, menu, landing and buttons use the scan_resi keys", () => {
  const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
  assert.ok(/name: 'loader-scan'[\s\S]{0,120}permission: 'scan_resi\.view'/.test(read("src/router/index.ts")));
  assert.ok(read("src/lib/navigation.ts").includes("{ name: 'loader-scan', label: 'nav.loaderScan', icon: ScanLine, requires: ['scan_resi.view'] }"));
  assert.ok(read("src/router/landing.ts").includes("authStore.can('scan_resi.view')"));
  const view = read("src/views/LoaderScanView.vue");
  for (const k of ["scan_resi.scan", "scan_resi.export", "scan_resi.delete", "scan_resi.delete_unprocessed"]) assert.ok(view.includes(`authStore.can('${k}')`), k);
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
    for (const k of ["view", "scan", "export", "delete", "delete_unprocessed", "history", "history_delete_all"]) {
      assert.ok(hasKey(`permissions.keys.scan_resi.${k}.feature`) && hasKey(`permissions.keys.scan_resi.${k}.description`), `${loc} ${k}`);
    }
  }
  setLocale("id");
  assert.strictEqual(t("permissions.keys.scan_resi.delete.feature"), "Hapus resi yang sudah diproses");
  assert.strictEqual(t("permissions.keys.scan_resi.delete_unprocessed.feature"), "Hapus resi yang belum diproses");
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
test("route: POST /batches/:id/delete-unprocessed needs scan_resi.delete_unprocessed + scope; SQL only ever removes not processed rows", () => {
  const route = fs.readFileSync(path.join(ROOT, "server/routes/loaderScan.js"), "utf8");
  const body = route.slice(route.indexOf('router.post("/batches/:id/delete-unprocessed"'), route.indexOf('router.get("/batches/:id/export"'));
  assert.ok(body.includes("await allowed(req, batch.wilayah_id, batch.kota_id)") && body.includes('"loader.scan_unprocessed_deleted"'));
  assert.ok(body.includes("scan.deleteUnprocessedItems("));
  const src = fs.readFileSync(path.join(ROOT, "server/loader/scan.js"), "utf8");
  const fn = src.slice(src.indexOf("async function deleteUnprocessedItems"), src.indexOf("function deleteIds"));
  assert.ok(/DELETE i FROM loader_scan_items i LEFT JOIN loader_processed_resi p ON p\.resi = i\.resi\s+WHERE i\.batch_id = \? AND p\.resi IS NULL/.test(fn), "delete re-checks not processed");
  assert.ok(/WHERE i\.batch_id = \? AND p\.resi IS NULL/.test(fn.slice(0, fn.indexOf("DELETE"))), "select only not processed");
  assert.ok(!/DELETE FROM loader_processed_resi/.test(fn));
});
test("migration 029: scan_resi.delete_unprocessed in sync with the registry; rollback removes it", () => {
  const sql = fs.readFileSync(path.join(ROOT, "database/migrations/029_scan_delete_unprocessed.sql"), "utf8");
  const p = registry.PERMISSIONS.find((x) => x.key === "scan_resi.delete_unprocessed");
  assert.ok(sql.includes(`('${p.key}', '${p.module}', '${p.feature}', '${p.action}', '${p.description}')`));
  const rb = fs.readFileSync(path.join(ROOT, "database/migrations/029_rollback.sql"), "utf8");
  assert.ok(rb.includes("DELETE FROM `permissions` WHERE `permission_key` = 'scan_resi.delete_unprocessed'"));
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
  assert.strictEqual(t("loaderScan.deleteUnprocessed", { count: "2" }), "Hapus yang belum diproses (2)");
  assert.ok(t("loaderScan.deleteUnprocessedConfirm", { count: "2" }).includes("sudah diproses tetap ada"));
  assert.ok(t("loaderScan.deleteConfirm", { count: "3" }).includes("belum diproses tetap ada"));
  assert.strictEqual(t("loaderScan.leaderHubBadge"), "Leader Hub");
  setLocale("en");
});

// =============================================================================
section("Scan history (scan_resi.history, migration 030)");
test("historyFilter: no date → today; one date → that day; order + 92-day limit; bad ids / dates → 400", () => {
  const T = "2026-12-21";
  assert.deepStrictEqual(S.historyFilter({}, T), { dateFrom: T, dateTo: T, wilayahId: null, kotaId: null, status: "all", q: "" });
  assert.deepStrictEqual([S.historyFilter({ dateFrom: "2026-12-01" }, T).dateTo, S.historyFilter({ dateTo: "2026-12-02" }, T).dateFrom], ["2026-12-01", "2026-12-02"]);
  const f = S.historyFilter({ dateFrom: "2026-11-01", dateTo: "2026-12-20", wilayahId: "3", kotaId: 7, status: "rescanned", q: " 0046 " }, T);
  assert.deepStrictEqual([f.wilayahId, f.kotaId, f.status, f.q], [3, 7, "rescanned", "0046"]);
  assert.strictEqual(S.historyFilter({ status: "weird" }, T).status, "all");
  const code = (input) => { try { S.historyFilter(input, T); return null; } catch (e) { return [e.status, e.code]; } };
  assert.deepStrictEqual(code({ dateFrom: "2026-12-10", dateTo: "2026-12-09" }), [400, "DATE_RANGE"]);
  assert.deepStrictEqual(code({ dateFrom: "2026-02-30" }), [400, "DATE_INVALID"]);
  assert.strictEqual(code({ dateFrom: "2026-01-01", dateTo: "2026-04-02" }), null, "92 days (the limit)");
  assert.deepStrictEqual(code({ dateFrom: "2026-01-01", dateTo: "2026-04-03" }), [400, "DATE_RANGE_TOO_LONG"], "93 days");
  assert.deepStrictEqual(code({ wilayahId: "x" }), [400, "WILAYAH_UNKNOWN"]);
  assert.deepStrictEqual(code({ kotaId: -1 }), [400, "CABANG_MISMATCH"]);
});
test("scopeConditions: all → none; leader hub without wilayah → no row; scoped → wilayah (+ cabang)", () => {
  assert.deepStrictEqual(S.scopeConditions({ mode: "all" }), { where: [], params: [] });
  assert.deepStrictEqual(S.scopeConditions({ mode: "missing" }), { where: ["1 = 0"], params: [] });
  assert.deepStrictEqual(S.scopeConditions({ mode: "scoped", wilayahId: 4, kotaIds: null }), { where: ["b.wilayah_id = ?"], params: [4] });
  assert.deepStrictEqual(S.scopeConditions({ mode: "scoped", wilayahId: 4, kotaIds: [8, 9] }), { where: ["b.wilayah_id = ?", "b.kota_id IN (?, ?)"], params: [4, 8, 9] });
});
test("historyFileName: day or range, wilayah / cabang, status suffix", () => {
  const f = (o) => ({ dateFrom: "2026-12-20", dateTo: "2026-12-20", status: "all", ...o });
  assert.strictEqual(S.historyFileName(f()), "3PL Riwayat 2026-12-20.xlsx");
  assert.strictEqual(S.historyFileName(f({ dateFrom: "2026-12-01", status: "unprocessed" }), { wilayah: "Tasikmalaya", cabang: "Ciamis" }), "3PL Riwayat 2026-12-01 sd 2026-12-20 Tasikmalaya Ciamis - belum diproses.xlsx");
  assert.strictEqual(S.historyFileName(f({ status: "rescanned" }), { wilayah: "A/B" }), "3PL Riwayat 2026-12-20 A B - scan ulang.xlsx");
});
test("client: presets, shiftDate (month / year edge), range problems like the server", () => {
  assert.strictEqual(L.shiftDate("2026-03-01", -1), "2026-02-28");
  assert.strictEqual(L.shiftDate("2026-12-31", 1), "2027-01-01");
  const T = "2026-12-21";
  assert.deepStrictEqual(L.historyPresetRange("yesterday", T), { dateFrom: "2026-12-20", dateTo: "2026-12-20" });
  assert.deepStrictEqual(L.historyPresetRange("last7", T), { dateFrom: "2026-12-15", dateTo: T });
  assert.deepStrictEqual(L.historyPresetRange("last30", T), { dateFrom: "2026-11-22", dateTo: T });
  assert.strictEqual(L.activePreset("2026-12-20", "2026-12-20", T), "yesterday");
  assert.strictEqual(L.activePreset("2026-12-01", "2026-12-20", T), null);
  assert.strictEqual(L.historyRangeProblem("2026-12-02", "2026-12-01"), "order");
  assert.strictEqual(L.historyRangeProblem("", T), "invalid");
  assert.strictEqual(L.historyRangeProblem("2026-09-21", T), null);
  assert.strictEqual(L.historyRangeProblem("2026-09-20", T), "too_long");
  assert.strictEqual(L.HISTORY_MAX_DAYS, S.HISTORY_MAX_DAYS);
});
test("history delete plan: one call per batch + kind; rows without the right key skipped; no duplicates", () => {
  const rows = [
    { id: 1, batchId: 10, state: "processed" },
    { id: 2, batchId: 10, state: "unprocessed" },
    { id: 3, batchId: 11, state: "unprocessed" },
    { id: 4, batchId: 10, state: "unprocessed" },
    { id: 4, batchId: 10, state: "unprocessed" },
  ];
  assert.deepStrictEqual(L.planHistoryDelete(rows, { processed: true, unprocessed: true }), {
    calls: [
      { batchId: 10, kind: "processed", itemIds: [1] },
      { batchId: 10, kind: "unprocessed", itemIds: [2, 4] },
      { batchId: 11, kind: "unprocessed", itemIds: [3] },
    ],
    skipped: 0,
  });
  assert.deepStrictEqual(L.planHistoryDelete(rows, { processed: false, unprocessed: true }).skipped, 1);
  assert.deepStrictEqual(L.planHistoryDelete(rows, { processed: true, unprocessed: false }), { calls: [{ batchId: 10, kind: "processed", itemIds: [1] }], skipped: 4 });
  assert.deepStrictEqual(L.planHistoryDelete([], { processed: true, unprocessed: true }), { calls: [], skipped: 0 });
});
test("history page: delete offered per key like the scan page, via the per-batch endpoints (server rules + audit unchanged)", () => {
  const view = fs.readFileSync(path.join(ROOT, "src/views/LoaderScanHistoryView.vue"), "utf8");
  for (const k of ["scan_resi.delete", "scan_resi.delete_unprocessed"]) assert.ok(view.includes(`authStore.can('${k}')`), k);
  assert.ok(view.includes("deleteHistoryItems(rows, { processed: canDelete.value, unprocessed: canDeleteUnprocessed.value })"));
  const api = fs.readFileSync(path.join(ROOT, "src/lib/loaderScanApi.ts"), "utf8");
  const fn = api.slice(api.indexOf("export async function deleteHistoryItems"));
  assert.ok(fn.includes("deleteProcessedItems(c.batchId, c.itemIds)") && fn.includes("deleteUnprocessedItems(c.batchId, c.itemIds)"));
});
test("history 'Hapus semua': POST /history/delete = history + its own key history_delete_all; same filter + scope as the list; audited once", () => {
  const route = fs.readFileSync(path.join(ROOT, "server/routes/loaderScan.js"), "utf8");
  const body = route.slice(route.indexOf('router.post("/history/delete"'), route.indexOf("function sendXlsx"));
  assert.ok(body.startsWith('router.post("/history/delete", requirePermission("scan_resi.history"), requirePermission("scan_resi.history_delete_all")'));
  assert.ok(body.includes("scan.deleteHistory(req.body || {}, scope, { processed: true, unprocessed: true })") && body.includes('"loader.scan_history_deleted"'));
  const src = fs.readFileSync(path.join(ROOT, "server/loader/scan.js"), "utf8");
  const fn = src.slice(src.indexOf("async function deleteHistory"), src.indexOf("function historyFileName"));
  assert.ok(fn.includes("historyWhere(f, scope, true)"), "same WHERE as the list (scope, dates, wilayah, cabang, status, search)");
  assert.ok(fn.includes('if (can[kind]) kinds[kind].push(r);') && fn.includes('" AND p.resi IS NULL"'), "kind per key, re-checked in the DELETE");
  assert.ok(fn.includes("rows.length > HISTORY_EXPORT_MAX"));
  assert.ok(!/loader_processed_resi\s+WHERE|DELETE FROM loader_processed_resi|DELETE p/.test(fn), "the Loader mark is never deleted");
  assert.ok(fs.readFileSync(path.join(ROOT, "server/audit.js"), "utf8").includes('case "loader.scan_history_deleted":'), "audit summary");
  const view = fs.readFileSync(path.join(ROOT, "src/views/LoaderScanHistoryView.vue"), "utf8");
  assert.ok(view.includes('data-testid="history-delete-all"') && view.includes("await deleteScanHistory(query.value)"), "sends the page's filter");
  assert.ok(view.includes('v-if="deleteAllCount > 0 && !rangeProblem && !confirmAll && !confirmBulk"'));
  assert.ok(view.includes("const canDeleteAll = computed(() => authStore.can('scan_resi.history_delete_all'))") && view.includes("(canDeleteAll.value ? total.value : 0)"), "button only with the key");
  const sql = fs.readFileSync(path.join(ROOT, "database/migrations/031_scan_history_delete_all.sql"), "utf8");
  const p = registry.PERMISSIONS.find((x) => x.key === "scan_resi.history_delete_all");
  assert.ok(sql.includes(`('${p.key}', '${p.module}', '${p.feature}', '${p.action}', '${p.description}')`), "migration 031 in sync with the registry");
  assert.ok(!/role_permissions/.test(sql), "031 grants no role (super admin has it; others via Access Management)");
  assert.ok(fs.readFileSync(path.join(ROOT, "database/migrations/031_rollback.sql"), "utf8").includes("DELETE FROM `permissions` WHERE `permission_key` = 'scan_resi.history_delete_all'"));
  const scanView = fs.readFileSync(path.join(ROOT, "src/views/LoaderScanView.vue"), "utf8");
  assert.ok(!scanView.includes("deleteAll"), "the scan page keeps its own delete buttons");
});
test("routes: /history needs scan_resi.history (+ view mount) and uses the caller's scope; export needs history + export, audited", () => {
  const route = fs.readFileSync(path.join(ROOT, "server/routes/loaderScan.js"), "utf8");
  assert.ok(/router\.get\("\/history", requirePermission\("scan_resi\.history"\)/.test(route));
  assert.ok(/router\.get\("\/history\/export", requirePermission\("scan_resi\.history"\), requirePermission\("scan_resi\.export"\)/.test(route));
  const body = route.slice(route.indexOf('router.get("/history"'), route.indexOf("function sendXlsx"));
  assert.strictEqual((body.match(/scanScope\.scopeOfUser\(req\.user\)/g) || []).length, 3, "list, export and delete-all narrowed to the scope");
  assert.ok(body.includes('"loader.scan_history_exported"') && body.includes("scan.buildExportWorkbook(items)"));
  assert.ok(fs.readFileSync(path.join(ROOT, "server/audit.js"), "utf8").includes('case "loader.scan_history_exported":'), "audit summary");
});
test("frontend: route + menu need scan_resi.history (menu also view), scan page links to it; leader hub not granted by 030", () => {
  const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
  assert.ok(/name: 'loader-scan-history'[\s\S]{0,160}permission: 'scan_resi\.history'/.test(read("src/router/index.ts")));
  assert.ok(read("src/lib/navigation.ts").includes("{ name: 'loader-scan-history', label: 'nav.loaderScanHistory', icon: History, requires: ['scan_resi.view', 'scan_resi.history'] }"));
  assert.ok(read("src/views/LoaderScanView.vue").includes("authStore.can('scan_resi.history')"));
  assert.ok(read("src/views/LoaderScanView.vue").includes("announceScan()"), "scan page tells the history tab");
  const sql = read("database/migrations/030_scan_history.sql");
  const p = registry.PERMISSIONS.find((x) => x.key === "scan_resi.history");
  assert.ok(sql.includes(`('${p.key}', '${p.module}', '${p.feature}', '${p.action}', '${p.description}')`), "in sync with the registry");
  assert.ok(sql.includes("r.`name` <> 'leader_hub'") && sql.includes("v.`permission_key` = 'scan_resi.view'"), "granted to scan roles except leader hub");
  assert.ok(read("database/migrations/030_rollback.sql").includes("DELETE FROM `permissions` WHERE `permission_key` = 'scan_resi.history'"));
});
test("i18n: history page in both languages; its server errors localized", () => {
  const out = esbuild.buildSync({
    stdin: { contents: "export * from './src/i18n/index'\nexport { localizeMessage } from './src/i18n/systemMessages'", resolveDir: ROOT, loader: "ts" },
    bundle: true, platform: "node", format: "cjs", write: false, target: "node14", logLevel: "silent",
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  const { setLocale, t, localizeMessage } = mod.exports;
  setLocale("id");
  assert.strictEqual(localizeMessage("The start date must be on or before the end date."), "Tanggal awal harus sama atau sebelum tanggal akhir.");
  assert.strictEqual(localizeMessage("Choose at most 92 days."), "Pilih paling banyak 92 hari.");
  assert.strictEqual(localizeMessage("The export has more than 50000 rows. Narrow the filter."), "Ekspor lebih dari 50000 baris. Persempit filternya.");
  assert.strictEqual(t("nav.loaderScanHistory"), "Riwayat scan resi");
  assert.strictEqual(t("permissions.keys.scan_resi.history.feature"), "Riwayat scan");
  assert.strictEqual(t("loaderScanHistory.listRange", { from: "1", to: "2" }), "Hasil scan 1 – 2");
  setLocale("en");
  assert.strictEqual(t("loaderScanHistory.filterRescanned"), "Scanned again");
  setLocale("id");
  assert.strictEqual(t("loaderScanHistory.deleteSelected", { count: "2" }), "Hapus terpilih (2)");
  assert.ok(t("loaderScanHistory.deleteDoneSkipped", { count: "1", skipped: "1" }).includes("dilewati"));
  assert.strictEqual(t("loaderScanHistory.deleteAll", { count: "7" }), "Hapus semua (7)");
  assert.strictEqual(t("permissions.keys.scan_resi.history_delete_all.feature"), "Hapus semua di riwayat scan");
  assert.ok(t("loaderScanHistory.deleteAllConfirmDay", { count: "7", date: "x" }).includes("SEMUA 7 resi") && t("loaderScanHistory.deleteAllConfirmRange", { count: "7", from: "a", to: "b" }).includes("semua halaman"));
  assert.strictEqual(localizeMessage("More than 50000 resi match. Narrow the filter."), "Lebih dari 50000 resi cocok. Persempit filternya.");
  setLocale("en");
});

// =============================================================================
section("Scan sounds (src/lib/scanSound.ts, fake browser APIs) — the cabang name is ALWAYS said");
const SND = bundle("src/lib/scanSound.ts");
const SSRV = require("../server/loader/scanSounds");
/**
 * Fake Web Audio (decode + buffer source + filters + compressor), <audio>,
 * fetch, speechSynthesis and localStorage that record everything.
 */
function fakeEnv(opts = {}) {
  const log = [];
  const store = new Map();
  const fetched = [];
  const param = (name) => ({ value: 0, setValueAtTime: (v) => log.push([name, v]), linearRampToValueAtTime: () => {} });
  const node = (kind, extra = {}) => ({ kind, connect: (n) => { log.push(["connect", kind, n && n.kind ? n.kind : "destination"]); return n; }, disconnect: () => {}, ...extra });
  const samples = opts.samples || new Float32Array([0, 0.05, -0.05, 0.05, -0.05, 0]); // a quiet recording
  const ctx = {
    currentTime: 0,
    state: "suspended",
    destination: { kind: "destination" },
    resume: () => { log.push(["resume"]); return opts.resumeRejects ? Promise.reject(new Error("autoplay")) : Promise.resolve(); },
    createOscillator: () => { const o = node("osc", { type: "", frequency: param("freq"), start: () => log.push(["start", o.type]), stop: (t) => { if (t === undefined) log.push(["stop-osc"]); } }); return o; },
    createGain: () => node("gain", { gain: param("gain") }),
    ...(opts.noDecode ? {} : {
      decodeAudioData: (data) => (opts.decodeFails ? Promise.reject(new Error("EncodingError")) : Promise.resolve({ numberOfChannels: 1, length: samples.length, getChannelData: () => samples, src: data.src })),
      createBufferSource: () => { const s = node("source", { buffer: null, start: () => log.push(["play-buffer", s.buffer && s.buffer.src]), stop: () => log.push(["stop-buffer"]) }); return s; },
      createBiquadFilter: () => { const f = node("filter", { type: "", frequency: { value: 0 }, gain: { value: 0 }, Q: { value: 0 } }); log.push(["filter", f]); return f; },
      createDynamicsCompressor: () => { const c = node("compressor", { threshold: { value: 0 }, knee: { value: 0 }, ratio: { value: 0 }, attack: { value: 0 }, release: { value: 0 } }); log.push(["compressor", c]); return c; },
    }),
  };
  const speech = {
    speak: (u) => log.push(["speak", u.text, u.lang, u.voice ? u.voice.name : null, u.rate, u.volume]),
    cancel: () => log.push(["cancel-speech"]),
    getVoices: () => opts.voices || [],
    speaking: true,
  };
  const env = {
    audioContext: () => (opts.noAudio ? null : ctx),
    audio: (src) => {
      return { currentTime: 5, volume: 0.3, preload: "", load: () => {}, pause: () => log.push(["pause", src]), play: () => { log.push(["play-element", src]); return opts.elementFails ? Promise.reject(new Error("NotAllowedError")) : Promise.resolve(); } };
    },
    fetchAudio: (src) => { fetched.push(src); return opts.fetchFails ? Promise.reject(new Error("HTTP 404")) : Promise.resolve({ src }); },
    speech: () => (opts.noSpeech ? null : speech),
    utterance: (text) => (opts.noSpeech ? null : { text, lang: "", rate: 0, pitch: 0, volume: 0 }),
    storage: () => ({ getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) }),
  };
  return { env, log, store, fetched };
}
const asyncTests = [];
const testAsync = (name, fn) => asyncTests.push([name, fn]);
const freqs = (log) => log.filter((l) => l[0] === "freq").map((l) => l[1]);
const waves = (log) => log.filter((l) => l[0] === "start").map((l) => l[1]);
const said = (log) => log.filter((l) => l[0] === "speak").map((l) => l[1]);
const KARTINI = { kartini: "/api/loader-scan/sounds/kartini.mp3?v=1" };

testAsync('scan OK at "Kartini" → the recording kartini.mp3 is played (Web Audio), nothing else', async () => {
  const { env, log, fetched } = fakeEnv();
  const s = SND.createScanSound(env, { branchSounds: KARTINI });
  assert.strictEqual(await s.success("Kartini"), "file");
  assert.deepStrictEqual(fetched, [KARTINI.kartini]);
  assert.deepStrictEqual(log.filter((l) => l[0] === "play-buffer"), [["play-buffer", KARTINI.kartini]]);
  assert.deepStrictEqual([said(log), freqs(log)], [[], []], "no speech, no chime");
  await s.success("Kartini");
  assert.strictEqual(fetched.length, 1, "decoded once, then reused");
});
testAsync("recording is levelled + crisp: gain to the target loudness, high-pass 120 Hz, presence 3 kHz, compressor", async () => {
  const { env, log } = fakeEnv();
  await SND.createScanSound(env, { branchSounds: KARTINI }).success("Kartini");
  const gain = log.find((l) => l[0] === "gain")[1];
  assert.ok(Math.abs(gain - 4) < 1e-5, `quiet file (rms 0.05) lifted ×4 to rms 0.2: ${gain}`);
  const filters = log.filter((l) => l[0] === "filter").map((l) => [l[1].type, l[1].frequency.value, l[1].gain.value]);
  assert.deepStrictEqual(filters, [["highpass", 120, 0], ["peaking", 3000, 4]]);
  const comp = log.find((l) => l[0] === "compressor")[1];
  assert.deepStrictEqual([comp.threshold.value, comp.ratio.value], [-18, 4]);
  const chain = log.filter((l) => l[0] === "connect").map((l) => `${l[1]}→${l[2]}`);
  assert.deepStrictEqual(chain, ["source→filter", "filter→filter", "filter→gain", "gain→compressor", "compressor→destination"]);
});
testAsync("loudnessGain: quiet lifted, loud lowered, peaks never clip, silence ignored, a whisper capped", async () => {
  const near = (a, b) => Math.abs(a - b) < 1e-5;
  assert.ok(near(SND.loudnessGain([new Float32Array([0.05, -0.05])]), 4), "quiet ×4");
  assert.ok(near(SND.loudnessGain([new Float32Array([0.5, -0.5, 0.5])]), 0.4), "loud ×0.4");
  const spiky = new Float32Array(100).map((_, i) => (i % 2 ? 0.03 : -0.03)); spiky[0] = 0.9; // quiet voice, one loud click
  assert.ok(near(SND.loudnessGain([spiky]), 0.98 / 0.9), "peak limit wins: no clipping");
  const padded = new Float32Array(1000); padded.set([0.05, -0.05, 0.05], 500);
  assert.ok(near(SND.loudnessGain([padded]), 4), "lead-in / tail silence does not count");
  assert.strictEqual(SND.loudnessGain([new Float32Array([0.021, -0.021])]), SND.LOUDNESS.maxGain, "whisper capped");
  assert.strictEqual(SND.loudnessGain([new Float32Array(10)]), 1, "silent file untouched");
  assert.strictEqual(SND.loudnessGain([]), 1);
});
testAsync("lead-in silence is skipped: playback starts 20 ms before the voice", async () => {
  const ch = new Float32Array(48000); ch[24000] = 0.5; // voice starts at 0.5 s
  assert.ok(Math.abs(SND.leadInSeconds([ch], 48000) - 0.48) < 1e-9);
  assert.strictEqual(SND.leadInSeconds([new Float32Array([0.5, 0.1])], 48000), 0, "starts at once");
  assert.strictEqual(SND.leadInSeconds([new Float32Array(10)], 48000), 0, "silent file");
  assert.strictEqual(SND.leadInSeconds([ch], 0), 0, "unknown rate");
  const samples = new Float32Array(2400); samples.fill(0.1, 1200); // 24 kHz, voice at 0.05 s
  const { env, log } = fakeEnv({ samples });
  const real = env.audioContext;
  env.audioContext = () => { const c = real(); const dec = c.decodeAudioData; c.decodeAudioData = (d) => dec(d).then((b) => ({ ...b, sampleRate: 24000 })); const mk = c.createBufferSource; c.createBufferSource = () => { const s = mk(); s.start = (when, offset) => log.push(["start-at", when, offset]); return s; }; return c; };
  await SND.createScanSound(env, { branchSounds: KARTINI }).success("Kartini");
  const at = log.find((l) => l[0] === "start-at");
  assert.ok(at && at[1] === 0 && Math.abs(at[2] - 0.03) < 1e-9, JSON.stringify(at));
});
testAsync("mapping: 'Kab. KARTINI', ' kartini ' → same file; list from the server via setBranchSounds()", async () => {
  assert.strictEqual(SND.branchKey(" Kab. KARTINI "), "kartini");
  assert.strictEqual(SND.branchKey("Subang Barat"), "subang-barat");
  assert.strictEqual(SND.branchSoundUrl(KARTINI, "Kab. Kartini"), KARTINI.kartini);
  assert.strictEqual(SND.branchSoundUrl(KARTINI, "Kalijati"), null);
  assert.strictEqual(SND.branchSoundUrl(KARTINI, "constructor"), null, "no prototype keys");
  const { env, log } = fakeEnv();
  const s = SND.createScanSound(env);
  s.setBranchSounds(KARTINI);
  assert.strictEqual(await s.success(" KARTINI "), "file");
  assert.ok(log.some((l) => l[0] === "play-buffer"));
});
testAsync('no recording for the cabang → the NAME is still said ("Kalijati"), by the most natural Indonesian voice', async () => {
  const voices = [
    { lang: "en-US", name: "Microsoft Aria Online (Natural)" },
    { lang: "id-ID", name: "Microsoft Andika - Indonesian", localService: true },
    { lang: "id-ID", name: "Microsoft Gadis Online (Natural) - Indonesian", localService: false },
    { lang: "id-ID", name: "Google Bahasa Indonesia", localService: false },
  ];
  const { env, log } = fakeEnv({ voices });
  assert.strictEqual(await SND.createScanSound(env, { branchSounds: KARTINI }).success("Kab. Kalijati"), "speech");
  assert.deepStrictEqual(log.filter((l) => l[0] === "speak"), [["speak", "Kalijati", "id-ID", "Microsoft Gadis Online (Natural) - Indonesian", 0.9, 1]]);
  assert.deepStrictEqual(freqs(log), [], "never a chime instead of the name");
  assert.strictEqual(SND.pickVoice(voices.filter((v) => !/Natural/.test(v.name))).name, "Google Bahasa Indonesia");
  assert.strictEqual(SND.pickVoice([{ lang: "en-US", name: "x" }]), null, "no Indonesian voice → browser default, lang id-ID");
});
testAsync("recording cannot load (404 / broken) → <audio> tried → name spoken; every rejection caught", async () => {
  const seen = [];
  const onUnhandled = (e) => seen.push(e);
  process.on("unhandledRejection", onUnhandled);
  let f = fakeEnv({ fetchFails: true, elementFails: true });
  assert.strictEqual(await SND.createScanSound(f.env, { branchSounds: KARTINI }).success("Kartini"), "speech");
  assert.deepStrictEqual(said(f.log), ["Kartini"]);
  assert.ok(f.log.some((l) => l[0] === "play-element"), "<audio> tried first");
  f = fakeEnv({ decodeFails: true });
  assert.strictEqual(await SND.createScanSound(f.env, { branchSounds: KARTINI }).success("Kartini"), "file", "undecodable → the browser plays the file itself");
  assert.deepStrictEqual(f.log.filter((l) => l[0] === "play-element"), [["play-element", KARTINI.kartini]]);
  f = fakeEnv({ noDecode: true });
  assert.strictEqual(await SND.createScanSound(f.env, { branchSounds: KARTINI }).success("Kartini"), "file", "no Web Audio decoding → <audio>");
  await new Promise((r) => setTimeout(r, 20));
  process.removeListener("unhandledRejection", onUnhandled);
  assert.deepStrictEqual(seen, []);
});
testAsync("a failed load is retried next scan (file added / network back)", async () => {
  let fail = true;
  const { env, fetched } = fakeEnv();
  const real = env.fetchAudio;
  env.fetchAudio = (src) => (fail ? Promise.reject(new Error("offline")) : real(src));
  const s = SND.createScanSound(env, { branchSounds: KARTINI });
  await s.success("Kartini");
  await new Promise((r) => setTimeout(r, 0));
  fail = false;
  assert.strictEqual(await s.success("Kartini"), "file");
  assert.strictEqual(fetched.length, 1);
});
testAsync("device can neither play nor speak → chime as the very last resort; nothing at all → silent, no throw", async () => {
  let f = fakeEnv({ noSpeech: true });
  assert.strictEqual(await SND.createScanSound(f.env).success("Kartini"), "chime");
  assert.deepStrictEqual(freqs(f.log), SND.OK_TONES.map((t) => t.freq));
  f = fakeEnv({ noSpeech: true, noAudio: true });
  assert.strictEqual(await SND.createScanSound(f.env).success("Kartini"), "none");
  const broken = { audio: () => { throw new Error("x"); }, audioContext: () => { throw new Error("x"); }, speech: () => { throw new Error("x"); }, storage: () => { throw new Error("x"); } };
  assert.strictEqual(await SND.createScanSound(broken, { branchSounds: KARTINI }).success("Kartini"), "none");
  assert.strictEqual(SND.createScanSound(broken).failure(), "none");
});
testAsync('failure = "tet tot": two loud square-wave tones, high then low; stops the cabang voice first', async () => {
  const { env, log } = fakeEnv();
  const s = SND.createScanSound(env, { branchSounds: KARTINI });
  await s.success("Kartini");
  log.length = 0;
  assert.strictEqual(s.failure(), "tone");
  assert.deepStrictEqual(log[0], ["stop-buffer"], "recording stopped");
  assert.deepStrictEqual(freqs(log), [988, 440]);
  assert.deepStrictEqual(waves(log), ["square", "square"]);
  await s.success("Kalijati");
  log.length = 0;
  s.failure();
  assert.deepStrictEqual(log[0], ["cancel-speech"], "spoken name stopped");
});
testAsync("fast scanning: only the latest sound plays; each new one stops the previous", async () => {
  const { env, log } = fakeEnv();
  const s = SND.createScanSound(env, { branchSounds: KARTINI });
  const a = s.success("Kartini");
  const b = s.success("Kartini");
  assert.deepStrictEqual(await Promise.all([a, b]), ["none", "file"], "the older one gave way while loading");
  assert.strictEqual(log.filter((l) => l[0] === "play-buffer").length, 1);
  await s.success("Kartini");
  assert.strictEqual(log.filter((l) => l[0] === "stop-buffer").length, 1, "previous play stopped");
  s.failure();
  s.failure();
  assert.strictEqual(log.filter((l) => l[0] === "stop-osc").length, 2, "first tet-tot stopped by the second");
});
testAsync("preload(cabang) decodes the recording ahead → the first scan needs no fetch", async () => {
  const { env, fetched } = fakeEnv();
  const s = SND.createScanSound(env, { branchSounds: KARTINI });
  s.preload("Kalijati");
  s.preload("Kartini");
  await new Promise((r) => setTimeout(r, 0));
  assert.deepStrictEqual(fetched, [KARTINI.kartini]);
  await s.success("Kartini");
  assert.strictEqual(fetched.length, 1);
});
testAsync("autoplay blocked for Web Audio (resume() rejects) → no unhandled rejection", async () => {
  const seen = [];
  const onUnhandled = (e) => seen.push(e);
  process.on("unhandledRejection", onUnhandled);
  const { env } = fakeEnv({ resumeRejects: true });
  const s = SND.createScanSound(env);
  s.unlock();
  s.failure();
  await new Promise((r) => setTimeout(r, 20));
  process.removeListener("unhandledRejection", onUnhandled);
  assert.deepStrictEqual(seen, []);
});
testAsync("mute: no recording, no voice, no tet-tot; stored in localStorage; unmute plays again", async () => {
  const { env, log, store } = fakeEnv();
  const s = SND.createScanSound(env, { branchSounds: KARTINI });
  s.setMuted(true);
  assert.strictEqual(store.get(SND.MUTE_KEY), "1");
  assert.strictEqual(SND.MUTE_KEY, "oneops.loaderScan.muted");
  assert.ok(SND.createScanSound(env).isMuted(), "another tab / page sees it");
  log.length = 0;
  assert.strictEqual(await s.success("Kartini"), "muted");
  assert.strictEqual(await s.success("Kalijati"), "muted");
  assert.strictEqual(s.failure(), "muted");
  assert.deepStrictEqual(log, []);
  s.setMuted(false);
  assert.strictEqual(await s.success("Kartini"), "file");
});

test("server folder listing: kartini.mp3, 'Subang Barat.wav', aliases.json; other files / empty / too big ignored", () => {
  const os = require("os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scan-sounds-"));
  try {
    const put = (name, bytes) => fs.writeFileSync(path.join(dir, name), Buffer.alloc(bytes, 1));
    put("Kartini.mp3", 100);
    put("kartini.wav", 100); // .mp3 wins
    put("Subang Barat.wav", 100);
    put("Kab. Garut.OGG", 100);
    put("notes.txt", 10);
    put("README.md", 10);
    put("empty.mp3", 0);
    put("huge.mp3", SSRV.MAX_BYTES + 1);
    fs.writeFileSync(path.join(dir, "aliases.json"), JSON.stringify({ KRT: "kartini", "Kota Garut": "garut", nope: "missing" }));
    const list = SSRV.listBranchSounds(dir);
    assert.deepStrictEqual(Object.keys(list).sort(), ["garut", "kartini", "krt", "subang-barat"]);
    assert.ok(/^\/api\/loader-scan\/sounds\/Kartini\.mp3\?v=\d+$/.test(list.kartini), list.kartini);
    assert.strictEqual(list.krt, list.kartini, "alias → same file");
    assert.ok(list["subang-barat"].includes("Subang%20Barat.wav"));
    // Browser and server agree on the key of a cabang name.
    for (const n of ["Kartini", "Kab. Garut", "Subang Barat", " KOTA  Garut "]) assert.strictEqual(SND.branchKey(n), SSRV.branchKey(n), n);
    assert.deepStrictEqual(SSRV.soundFile(dir, "Kartini.mp3"), { abs: path.join(dir, "Kartini.mp3"), mime: "audio/mpeg" });
    for (const bad of ["notes.txt", "../package.json", "..\\package.json", "huge.mp3", "aliases.json", ""]) assert.strictEqual(SSRV.soundFile(dir, bad), null, bad);
    assert.deepStrictEqual(SSRV.listBranchSounds(path.join(dir, "nope")), {}, "missing folder = no recordings");
  } finally {
    fs.rmSync ? fs.rmSync(dir, { recursive: true, force: true }) : fs.rmdirSync(dir, { recursive: true });
  }
});
test("routes: GET /sounds + /sounds/:file under the scan_resi.view mount; folder from SCAN_SOUNDS_DIR", () => {
  const route = fs.readFileSync(path.join(ROOT, "server/routes/loaderScan.js"), "utf8");
  assert.ok(route.includes('router.get("/sounds", ') && route.includes('router.get("/sounds/:file", '));
  assert.ok(route.includes("scanSounds.soundFile(config.scanSounds.dir, req.params.file)"), "only listed files are served");
  const cfg = fs.readFileSync(path.join(ROOT, "server/config.js"), "utf8");
  assert.ok(cfg.includes("env.SCAN_SOUNDS_DIR") && cfg.includes('path.join(__dirname, "..", "sounds", "cabang")'));
  assert.ok(fs.existsSync(path.join(ROOT, "sounds/cabang/README.md")), "folder + how-to");
  const pkg = require("../package.json");
  assert.strictEqual(pkg.scripts["sounds:check"], "node server/scripts/scan-sounds-check.js");
  const chk = fs.readFileSync(path.join(ROOT, "server/scripts/scan-sounds-check.js"), "utf8");
  assert.ok(chk.includes("scanFolder(dir)") && chk.includes("files.get(branchKey(c.name))"), "same matching as the page");
  // sounds:generate — natural Indonesian neural voice (Ardi), one <branchKey>.mp3 per cabang.
  assert.strictEqual(pkg.scripts["sounds:generate"], "node server/scripts/scan-sounds-generate.js");
  const gen = fs.readFileSync(path.join(ROOT, "server/scripts/scan-sounds-generate.js"), "utf8");
  assert.ok(gen.includes("tts.pruneGenerated(dir, await tts.usedKeys())") && gen.includes("tts.synthesize(c.name, { dir, force, tts: settings })"));
  assert.ok(cfg.includes('voice: env.SCAN_TTS_VOICE || "id-ID-ArdiNeural"') && cfg.includes("auto: bool(env.SCAN_TTS_AUTO, true)"), "Ardi by default, auto on");
  const ttsSrc = fs.readFileSync(path.join(ROOT, "server/loader/scanSoundsTts.js"), "utf8");
  assert.ok(ttsSrc.includes("const file = `${key}.mp3`") && ttsSrc.includes("if (have && !force) return { status: \"kept\""), "file the page looks for; existing recording kept");
  // Master Data: new / renamed / deleted cabang → voice hooks.
  const mdSrc = fs.readFileSync(path.join(ROOT, "server/masterData/service.js"), "utf8");
  assert.ok(mdSrc.includes('if (e.table === "master_wilayah_kota") scanSoundsTts.onCabangSaved(row.kota);'));
  assert.ok(mdSrc.includes('if (e.table === "master_wilayah_kota" && row.kota !== current.kota) scanSoundsTts.onCabangSaved(row.kota, current.kota);'));
  assert.ok(mdSrc.includes('if (e.table === "master_wilayah_kota") scanSoundsTts.onCabangRemoved();'));
  const { speechText } = require("../server/loader/scanSoundsTts");
  assert.strictEqual(speechText("Kartini"), "Kartini.");
  assert.strictEqual(speechText("Kota  Garut"), "Garut.");
  assert.strictEqual(speechText("Subang Barat"), "Subang Barat.");
  assert.strictEqual(speechText(""), "");
});
testAsync("voice files: a person's recording is never pruned; machine-made of an unused name is; existing file kept", async () => {
  const os = require("os");
  const T = require("../server/loader/scanSoundsTts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scan-sounds-prune-"));
  try {
    for (const f of ["kartini.mp3", "subang-barat.mp3", "orang.mp3"]) fs.writeFileSync(path.join(dir, f), "x");
    fs.writeFileSync(path.join(dir, T.MANIFEST), JSON.stringify({ "kartini.mp3": {}, "subang-barat.mp3": {}, "gone.mp3": {} }));
    const removed = T.pruneGenerated(dir, new Set(["kartini", "cipeundeuy"]));
    assert.deepStrictEqual(removed.sort(), ["gone.mp3", "subang-barat.mp3"]);
    assert.deepStrictEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".mp3")).sort(), ["kartini.mp3", "orang.mp3"], "person's recording stays");
    assert.deepStrictEqual(Object.keys(T.readManifest(dir)), ["kartini.mp3"]);
    const tts = { python: "zz-no-such-python", voice: "v", rate: "0%", auto: true };
    assert.deepStrictEqual(await T.synthesize("Kab. Kartini", { dir, tts }), { status: "kept", key: "kartini", file: "kartini.mp3" });
    assert.strictEqual((await T.synthesize("   ", { dir, tts })).status, "skipped");
    const failed = await T.synthesize("Cipeundeuy", { dir, tts, tries: 1 });
    assert.strictEqual(failed.status, "failed");
    assert.ok(!fs.existsSync(path.join(dir, "cipeundeuy.mp3")) && !fs.existsSync(path.join(dir, "cipeundeuy.mp3.part")), "nothing half-written");
    assert.strictEqual(await T.available(tts), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test("scan page: rejects bad resi in the browser with tet-tot (never sent), says the cabang on every success, mute button", () => {
  assert.ok(/sound\.setBranchSounds\(branchSounds\.value\)/.test(fs.readFileSync(path.join(ROOT, "src/views/LoaderScanView.vue"), "utf8")), "server list handed to the player");
  const view = fs.readFileSync(path.join(ROOT, "src/views/LoaderScanView.vue"), "utf8");
  const enq = view.slice(view.indexOf("function enqueue("), view.indexOf("function update("));
  assert.ok(enq.includes("resiProblem(resi)") && enq.includes("if (rejected) sound.failure()") && /else queue\.push/.test(enq), "invalid → failure, only valid queued");
  assert.ok(/playResult\(r\.results\.some\(\(res\) => res\.status === 'invalid'\), chunk\[chunk\.length - 1\]\.cabang\)/.test(view), "server answer → one sound");
  assert.ok(view.includes("playResult(true, '')"), "send error → tet-tot");
  assert.ok(view.includes('data-testid="scan-sound-toggle"') && view.includes('inputmode="numeric"'));
  // Example buttons: hear both sounds without scanning.
  assert.ok(/function previewFailure\(\): void \{\s*sound\.unlock\(\)\s*sound\.failure\(\)/.test(view), "example tet-tot");
  assert.ok(/function previewSuccess\(\): void \{\s*sound\.unlock\(\)\s*void sound\.success\(cabangName\.value\)/.test(view), "example cabang voice");
  assert.ok(view.includes('data-testid="scan-sound-try-fail" @click="previewFailure"') && view.includes('data-testid="scan-sound-try-ok" @click="previewSuccess"'));
});
test("i18n: 12-digit messages + sound toggle in both languages", () => {
  const { setLocale, t } = bundle("src/i18n/index.ts");
  setLocale("id");
  assert.strictEqual(t("loaderScan.fbLength", { length: "5" }), "Resi harus tepat 12 digit (terbaca 5 digit) — ditolak, tidak disimpan.");
  assert.ok(t("loaderScan.fbNotNumber").includes("angka saja") && t("loaderScan.soundOff") === "Suara mati");
  setLocale("en");
  assert.ok(t("loaderScan.fbInvalid").includes("exactly 12 digits") && t("loaderScan.soundOn") === "Sound on");
  setLocale("id");
  assert.strictEqual(t("loaderScan.soundRecording", { cabang: "Kartini" }), 'Scan sukses memutar rekaman suara "Kartini".');
  assert.ok(t("loaderScan.soundVoice", { cabang: "Kalijati" }).includes('"Kalijati" — nama cabang diucapkan'));
  setLocale("en");
});

(async () => {
  for (const [name, fn] of asyncTests) {
    try {
      await fn();
      passed++;
      console.log(`  ok  ${name}`);
    } catch (err) {
      failed++;
      console.log(`  FAIL ${name}\n       ${String(err.message).split("\n").join("\n       ")}`);
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
