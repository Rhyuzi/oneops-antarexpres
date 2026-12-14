"use strict";

/**
 * Data Warrior reference number mode — unit tests (no DB, no browser):
 *   cleaning / checks, "<no_referensi>_<file name>_REVISI.<ext>", which folders need a referensi,
 *   and that the browser copy (src/lib/dropReferensi.ts) agrees with the server.
 *
 *   node tests/test-drop-referensi.js
 */

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const esbuild = require("esbuild");
const server = require("../server/dropReferensi");
const { sanitizeFilename } = require("../server/r2");
const registry = require("../server/permissionRegistry");
const { moduleOf, ACTIONS } = require("../server/audit");

const out = esbuild.buildSync({
  entryPoints: [path.join(__dirname, "..", "src/lib/dropReferensi.ts")],
  bundle: true, platform: "node", format: "cjs", write: false, target: "node14", logLevel: "silent",
});
const mod = { exports: {} };
new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
const C = mod.exports;

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (err) { failed++; console.log(`  FAIL ${name}\n       ${String(err.message).split("\n").join("\n       ")}`); }
}
const serverCode = (raw) => { try { server.normalizeReferensi(raw); return null; } catch (e) { return e.code; } };

console.log("reference number");
test("spaces, line breaks, invisible characters and leading dots are cleaned", () => {
  assert.strictEqual(server.normalizeReferensi("  REF \t 12\n345 "), "REF 12 345");
  assert.strictEqual(server.normalizeReferensi("﻿REF​1"), "REF1");
  assert.strictEqual(server.normalizeReferensi("..REF1"), "REF1");
});
test("empty, too long, no letter or digit → refused", () => {
  assert.strictEqual(serverCode("  "), "REFERENSI_REQUIRED");
  assert.strictEqual(serverCode("x".repeat(61)), "REFERENSI_TOO_LONG");
  assert.strictEqual(serverCode("---"), "REFERENSI_INVALID");
});
test("browser and server agree on every case", () => {
  for (const raw of ["REF1", " REF  1 ", "", "..", "..A", "A/B", "REF/2026/01", "---", "x".repeat(60), "x".repeat(61), "é1", "​", "REF\n1", "(01) 23"]) {
    const ok = serverCode(raw) === null;
    assert.strictEqual(C.referensiError(raw) === null, ok, JSON.stringify(raw));
    if (ok) assert.strictEqual(C.cleanReferensi(raw), server.normalizeReferensi(raw), JSON.stringify(raw));
  }
  assert.strictEqual(C.MAX_REFERENSI, server.MAX_REFERENSI);
});

console.log("file name");
const both = (ref, name, expected, copy) => {
  for (const fn of [server.withReferensi, C.withReferensi]) assert.strictEqual(fn(ref, name, copy), expected);
};
test("<no_referensi>_<nama_file>_REVISI.<ekstensi>, extension intact", () => {
  both("REF12345", "lampiran.pdf", "REF12345_lampiran_REVISI.pdf");
  both("REF12345", "ktp.jpg", "REF12345_ktp_REVISI.jpg");
  both("REF12345", "foto.final.JPG", "REF12345_foto.final_REVISI.JPG");
});
test("_REVISI and the reference number are never doubled", () => {
  for (const n of ["ktp_REVISI.jpg", "ktp_revisi.jpg", "ktp REVISI.jpg", "ktp_REVISI_REVISI.jpg", "REF1_ktp_REVISI.jpg", "ref1_ktp.jpg"]) both("REF1", n, "REF1_ktp_REVISI.jpg");
  both("REF1", "REF1_REVISI.jpg", "REF1_REVISI.jpg");
  both("REF1", "REVISI.jpg", "REF1_REVISI.jpg");
  both("REF1", "REVISI_ktp.jpg", "REF1_REVISI_ktp_REVISI.jpg");
  both("REF1", "REF12_ktp.jpg", "REF1_REF12_ktp_REVISI.jpg");
});
test("the real file name is kept; spaces and unsafe characters of the reference become one underscore", () => {
  both("REF/2026 01", "Surat Jalan - a__b (2).pdf", "REF_2026_01_Surat Jalan - a__b (2)_REVISI.pdf");
  for (const c of '\\/:*?"<>|') both(`REF${c}1`, "a b.pdf", "REF_1_a b_REVISI.pdf");
});
test("long names are shortened, never _REVISI or the extension; a copy number goes before _REVISI", () => {
  for (const fn of [server.withReferensi, C.withReferensi]) {
    const long = fn("R".repeat(60), `${"x".repeat(200)}.jpeg`, 12);
    assert.strictEqual(long.length, 120);
    assert.ok(long.endsWith("x_(12)_REVISI.jpeg"), long);
    assert.strictEqual(sanitizeFilename(long), long, "stored unchanged");
  }
  both("REF1", "ktp.jpg", "REF1_ktp_(1)_REVISI.jpg", 1);
});

console.log("which folders");
const file = (name) => ({ name });
test("one referensi per top folder (sub-folders included); empty folders and loose files need none", () => {
  const r = C.foldersNeedingReferensi([
    { dir: "Box A", file: null }, { dir: "Box A", file: file("a.pdf") }, { dir: "Box A/2026/Nov", file: file("b.pdf") },
    { dir: "box a", file: file("c.pdf") }, { dir: "Empty", file: null }, { dir: "Box B\\x", file: file("d.jpg") }, { dir: "", file: file("loose.txt") },
  ]);
  assert.deepStrictEqual(r.folders, [
    { key: "box a", name: "Box A", fileCount: 3, sample: "a.pdf" },
    { key: "box b", name: "Box B", fileCount: 1, sample: "d.jpg" },
  ]);
  assert.strictEqual(r.looseFiles, 1);
  assert.strictEqual(C.topKey("BOX A/2026"), "box a");
});

console.log("permission and audit");
test("allowed: super_admin or a role with data_warrior.drop_referensi", () => {
  assert.strictEqual(server.isAllowed({ roles: ["super_admin"], permissions: new Set() }), true);
  assert.strictEqual(server.isAllowed({ roles: ["finance"], permissions: new Set([server.PERMISSION]) }), true);
  assert.strictEqual(server.isAllowed({ roles: ["finance"], permissions: new Set(["data_warrior.upload"]) }), false);
  assert.strictEqual(server.isAllowed(null), false);
});
test("migration 025: off by default, permission in sync with the registry, existing grants carried over", () => {
  const sql = fs.readFileSync(path.join(__dirname, "..", "database/migrations/025_drop_referensi.sql"), "utf8");
  const p = registry.PERMISSIONS.find((x) => x.key === server.PERMISSION);
  assert.ok(sql.includes(`('${p.key}', '${p.module}', '${p.feature}', '${p.action}', '${p.description}')`));
  assert.ok(sql.includes("('drop_referensi_enabled', '0')"));
  // The only grants are copies of the ones made for the old key.
  assert.strictEqual(sql.match(/INTO `role_permissions`/g).length, 1);
  assert.ok(sql.includes("o.`permission_key` = 'data_warrior.drop_serial'"));
});
test("the setting change is audited under Data Warrior", () => assert.strictEqual(moduleOf(ACTIONS.STORAGE_SETTINGS_UPDATE), "data_warrior"));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
