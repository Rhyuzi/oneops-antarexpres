"use strict";

/**
 * Data Warrior serial number mode — unit tests (no DB, no browser):
 *   cleaning / checks, "<serial> - <file name>", which folders need a serial,
 *   and that the browser copy (src/lib/dropSerial.ts) agrees with the server.
 *
 *   node tests/test-drop-serial.js
 */

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const esbuild = require("esbuild");
const server = require("../server/dropSerial");
const registry = require("../server/permissionRegistry");
const { moduleOf, ACTIONS } = require("../server/audit");

const out = esbuild.buildSync({
  entryPoints: [path.join(__dirname, "..", "src/lib/dropSerial.ts")],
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
const serverCode = (raw) => { try { server.normalizeSerial(raw); return null; } catch (e) { return e.code; } };

console.log("serial number");
test("spaces, line breaks, invisible characters and leading dots are cleaned", () => {
  assert.strictEqual(server.normalizeSerial("  SN \t 12\n345 "), "SN 12 345");
  assert.strictEqual(server.normalizeSerial("﻿SN​1"), "SN1");
  assert.strictEqual(server.normalizeSerial("..SN1"), "SN1");
});
test("empty, too long, unsafe characters, no letter or digit → refused", () => {
  assert.strictEqual(serverCode("  "), "SERIAL_REQUIRED");
  assert.strictEqual(serverCode("x".repeat(61)), "SERIAL_TOO_LONG");
  for (const c of '\\/:*?"<>|') assert.strictEqual(serverCode(`SN${c}1`), "SERIAL_INVALID", c);
  assert.strictEqual(serverCode("---"), "SERIAL_INVALID");
});
test("browser and server agree on every case", () => {
  for (const raw of ["SN1", " SN  1 ", "", "..", "..A", "A/B", "---", "x".repeat(60), "x".repeat(61), "é1", "​", "SN\n1", "(01) 23"]) {
    const ok = serverCode(raw) === null;
    assert.strictEqual(C.serialError(raw) === null, ok, JSON.stringify(raw));
    if (ok) assert.strictEqual(C.cleanSerial(raw), server.normalizeSerial(raw), JSON.stringify(raw));
  }
  assert.strictEqual(C.MAX_SERIAL, server.MAX_SERIAL);
});

console.log("file name");
test("<serial number> - <file name>, extension intact, never doubled", () => {
  for (const fn of [server.withSerial, C.withSerial]) {
    assert.strictEqual(fn("SN12345", "dokumen.pdf"), "SN12345 - dokumen.pdf");
    assert.strictEqual(fn("SN12345", "foto.final.JPG"), "SN12345 - foto.final.JPG");
    assert.strictEqual(fn("SN12345", "sn12345 - foto.jpg"), "sn12345 - foto.jpg");
    assert.strictEqual(fn("SN1", "SN12 - foto.jpg"), "SN1 - SN12 - foto.jpg", "another serial is not mistaken for this one");
  }
});

console.log("which folders");
const file = (name) => ({ name });
test("one serial per top folder (sub-folders included); empty folders and loose files need none", () => {
  const r = C.foldersNeedingSerial([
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
test("allowed: super_admin or a role with data_warrior.drop_serial", () => {
  assert.strictEqual(server.isAllowed({ roles: ["super_admin"], permissions: new Set() }), true);
  assert.strictEqual(server.isAllowed({ roles: ["finance"], permissions: new Set([server.PERMISSION]) }), true);
  assert.strictEqual(server.isAllowed({ roles: ["finance"], permissions: new Set(["data_warrior.upload"]) }), false);
  assert.strictEqual(server.isAllowed(null), false);
});
test("migration 024: off by default, permission in sync with the registry, granted to no role", () => {
  const sql = fs.readFileSync(path.join(__dirname, "..", "database/migrations/024_drop_serial.sql"), "utf8");
  const p = registry.PERMISSIONS.find((x) => x.key === server.PERMISSION);
  assert.ok(sql.includes(`('${p.key}', '${p.module}', '${p.feature}', '${p.action}', '${p.description}')`));
  assert.ok(sql.includes("('drop_serial_enabled', '0')"));
  assert.ok(!/INSERT[^;]*role_permissions/.test(sql));
});
test("the setting change is audited under Data Warrior", () => assert.strictEqual(moduleOf(ACTIONS.STORAGE_SETTINGS_UPDATE), "data_warrior"));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
