"use strict";

/**
 * Integration test — Data Karyawan (migration 020), local DB, in-process router
 * with the same permission gates as server/index.js.
 *   - module permissions: view / create / manage_master (403), createMissing gate
 *   - cabang → existing hub + wilayah (DEST CODE), mismatch / missing wilayah, duplicates
 *   - departments per cabang (same name in two cabang, duplicate in one)
 *   - create employee: FK hub/wilayah copied from the cabang, department of another
 *     cabang refused, duplicate NIK, audit
 *   - bulk upload: preview saves nothing; commit inserts only valid rows and the
 *     cabang/departments they need, invalid rows come back with reasons; audit
 *   - FK behaviour: re-pointing a cabang moves its employees (cascade); cabang /
 *     department / hub in use cannot be deleted (also from Master Data)
 *   - tmp/data karyawan.xlsx (if present): preview only (never saved)
 * Everything created here uses the ZZT / ZZTEST prefix and is removed at the end.
 *
 *   node tests/live-employees.test.js
 */

const fs = require("fs");
const path = require("path");
const http = require("http");
const assert = require("assert");
const express = require("express");
const XLSX = require("xlsx");
const { query, pool } = require("../server/db");
const { requirePermission } = require("../server/modulePermissions");
const { PERMISSION_KEYS } = require("../server/permissionRegistry");
const md = require("../server/masterData/service");

const consoleError = console.error;
console.error = (...args) => { if (!/Bad uncompressed size/.test(String(args[0]))) consoleError(...args); };

let currentUser = null;
const app = express();
app.use((req, _res, next) => { req.user = currentUser; next(); });
app.use("/api/employees", requirePermission("employee.view"), express.json({ limit: "30mb" }), require("../server/routes/employees"));
let base;
function request(method, url, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(`${base}${url}`, { method, headers: payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {} }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch (_) {}
        resolve({ status: res.statusCode, json });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const as = (u) => { currentUser = u; };
const filePayload = (name, buffer) => ({ name, data: buffer.toString("base64") });

const SA = { id: 1, username: "superadmin", roles: ["super_admin"], permissions: new Set(PERMISSION_KEYS) };
const CREATOR = { id: 4, username: "hr", roles: ["hr"], permissions: new Set(["employee.view", "employee.create"]) };
const VIEWER = { id: 3, username: "finance", roles: ["finance"], permissions: new Set(["employee.view"]) };
const NONE = { id: 5, username: "operational", roles: ["operational"], permissions: new Set([]) };

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    const r = await fn();
    if (r === "skip") { console.log(`  skip  ${name} (sample not in tmp/)`); return; }
    passed++;
    console.log(`  ok    ${name}`);
  } catch (err) { failed++; console.log(`  FAIL  ${name}\n        ${err.message}`); }
}
const lastAudit = async (action) => {
  const [row] = await query("SELECT * FROM storage_audit_logs WHERE action = ? ORDER BY id DESC LIMIT 1", [action]);
  if (!row) return null;
  const m = typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata;
  return { ...m, id: Number(row.id), user_id: row.user_id, entity_id: row.entity_id };
};

function financeFile(rows, { csv = false } = {}) {
  const aoa = [["Catatan : tanda * wajib diisi"], ["NO", "NO INDUK KARYAWAN", "NAMA KARYAWAN", "NAMA CABANG", "NAMA DEPARTEMEN"], [], ...rows.map((r, i) => [String(i + 1), ...r])];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  if (csv) return Buffer.from(XLSX.utils.sheet_to_csv(ws), "utf8");
  ws["!merges"] = [0, 1, 2, 3, 4].map((c) => ({ s: { r: 1, c }, e: { r: 2, c } }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

async function cleanup() {
  await query("DELETE FROM employees WHERE nik LIKE 'ZZT%'");
  await query("DELETE d FROM employee_departments d JOIN employee_branches b ON b.id = d.branch_id WHERE b.name_key LIKE 'zztest%'");
  await query("DELETE FROM employee_branches WHERE name_key LIKE 'zztest%'");
}

(async () => {
  const server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  const hubs = await query("SELECT id, hub_key, hub, dest_code FROM loader_hub_kota");
  const hub = (key) => hubs.find((h) => h.hub_key === key);
  const wilayah = await query("SELECT id, name, dest_code FROM master_wilayah");
  const w = (dest) => wilayah.find((x) => x.dest_code === dest);
  const MANGKUBUMI = hub("tasikmalayamangkubumilm");
  const TAROGONG = hub("garuttarogonglm");
  const CIANJUR = hub("cianjurpusatlm");
  assert.ok(MANGKUBUMI && TAROGONG && CIANJUR && w("TSI") && w("GRT"), "hubs of migration 012 and dest codes of migration 019 are required");
  await cleanup();
  const ids = {};

  console.log("Permissions");
  await test("no employee.view → 403; view-only cannot create / upload / manage cabang", async () => {
    as(NONE);
    assert.strictEqual((await request("GET", "/api/employees/meta")).status, 403);
    as(VIEWER);
    const meta = await request("GET", "/api/employees/meta");
    assert.strictEqual(meta.status, 200);
    assert.deepStrictEqual([meta.json.canCreate, meta.json.canManageMaster], [false, false]);
    assert.strictEqual((await request("POST", "/api/employees", { nik: "ZZT001" })).status, 403);
    assert.strictEqual((await request("POST", "/api/employees/bulk/preview", {})).status, 403);
    assert.strictEqual((await request("POST", "/api/employees/branches", {})).status, 403);
    as(CREATOR);
    assert.strictEqual((await request("POST", "/api/employees/branches", {})).status, 403);
    const r = await request("POST", "/api/employees/bulk/preview", { file: filePayload("k.xlsx", financeFile([])), createMissing: true });
    assert.strictEqual(r.status, 403, "createMissing needs employee.manage_master");
    assert.strictEqual(r.json.code, "FORBIDDEN_CREATE_MISSING");
  });

  console.log("Cabang & departments");
  await test("cabang → existing hub; wilayah follows the hub DEST CODE; mismatch / missing wilayah / duplicate refused", async () => {
    as(SA);
    let r = await request("POST", "/api/employees/branches", { name: "ZZTEST  - MANGKUBUMI", hub_id: MANGKUBUMI.id });
    assert.strictEqual(r.status, 201, JSON.stringify(r.json));
    ids.branchA = r.json.id;
    const [b] = await query("SELECT name, hub_id, wilayah_id FROM employee_branches WHERE id = ?", [ids.branchA]);
    assert.deepStrictEqual([b.name, Number(b.hub_id), Number(b.wilayah_id)], ["ZZTEST - MANGKUBUMI", MANGKUBUMI.id, Number(w("TSI").id)]);
    const a = await lastAudit("employee.branch_created");
    assert.deepStrictEqual([a.module, a.details.branch, a.details.wilayah], ["employee", "ZZTEST - MANGKUBUMI", "Tasikmalaya"]);
    r = await request("POST", "/api/employees/branches", { name: "ZZTEST - TAROGONG", hub_id: TAROGONG.id, wilayah_id: w("TSI").id });
    assert.deepStrictEqual([r.status, r.json.code], [400, "WILAYAH_MISMATCH"]);
    assert.strictEqual(r.json.message, "This hub belongs to wilayah Garut (DEST CODE GRT).");
    r = await request("POST", "/api/employees/branches", { name: "ZZTEST - TAROGONG", hub_id: TAROGONG.id });
    ids.branchB = r.json.id;
    r = await request("POST", "/api/employees/branches", { name: "ZZTEST - CIANJUR", hub_id: CIANJUR.id });
    assert.deepStrictEqual([r.status, r.json.code], [400, "WILAYAH_REQUIRED"], "CJR has no master_wilayah");
    r = await request("POST", "/api/employees/branches", { name: "ZZTEST - CIANJUR", hub_id: CIANJUR.id, wilayah_id: w("TSI").id });
    assert.strictEqual(r.status, 201);
    ids.branchC = r.json.id;
    r = await request("POST", "/api/employees/branches", { name: "zztest-mangkubumi", hub_id: MANGKUBUMI.id });
    assert.deepStrictEqual([r.status, r.json.code], [409, "BRANCH_EXISTS"]);
  });
  await test("departments belong to one cabang: same name in two cabang ok, twice in one cabang refused", async () => {
    as(SA);
    let r = await request("POST", `/api/employees/branches/${ids.branchA}/departments`, { name: "A1 - LAST MILE KOORDINATOR " });
    assert.strictEqual(r.status, 201);
    ids.deptA = r.json.id;
    r = await request("POST", `/api/employees/branches/${ids.branchB}/departments`, { name: "A1 - LAST MILE KOORDINATOR" });
    assert.strictEqual(r.status, 201);
    ids.deptB = r.json.id;
    r = await request("POST", `/api/employees/branches/${ids.branchA}/departments`, { name: "a1  - last mile koordinator" });
    assert.deepStrictEqual([r.status, r.json.code], [409, "DEPARTMENT_EXISTS"]);
    const meta = (await request("GET", "/api/employees/meta")).json;
    const a = meta.branches.find((b) => b.id === ids.branchA);
    assert.deepStrictEqual([a.hub, a.wilayah, a.departments.map((d) => d.name)], [MANGKUBUMI.hub, "Tasikmalaya", ["A1 - LAST MILE KOORDINATOR"]]);
    assert.strictEqual((await lastAudit("employee.department_created")).details.branch, "ZZTEST - TAROGONG");
  });

  console.log("Create employee");
  await test("create: hub/wilayah FK copied from the cabang, audit; department of another cabang / duplicate NIK refused", async () => {
    as(CREATOR);
    let r = await request("POST", "/api/employees", { nik: " zzt001 ", name: "  Uji  Satu ", branch_id: ids.branchA, department_id: ids.deptA });
    assert.strictEqual(r.status, 201, JSON.stringify(r.json));
    const [e] = await query("SELECT nik, name, hub_id, wilayah_id, source, created_by FROM employees WHERE nik = 'ZZT001'");
    assert.deepStrictEqual([e.nik, e.name, Number(e.hub_id), Number(e.wilayah_id), e.source, Number(e.created_by)], ["ZZT001", "Uji Satu", MANGKUBUMI.id, Number(w("TSI").id), "manual", CREATOR.id]);
    const a = await lastAudit("employee.created");
    assert.deepStrictEqual([a.details.nik, a.details.branch, a.after.hub], ["ZZT001", "ZZTEST - MANGKUBUMI", MANGKUBUMI.hub]);
    r = await request("POST", "/api/employees", { nik: "ZZT002", name: "Dua", branch_id: ids.branchA, department_id: ids.deptB });
    assert.deepStrictEqual([r.status, r.json.code], [400, "DEPARTMENT_NOT_IN_BRANCH"]);
    r = await request("POST", "/api/employees", { nik: "zzt001", name: "Lagi", branch_id: ids.branchA, department_id: ids.deptA });
    assert.deepStrictEqual([r.status, r.json.code], [409, "NIK_EXISTS"]);
    r = await request("POST", "/api/employees", { nik: "ZZ T", name: "x", branch_id: ids.branchA, department_id: ids.deptA });
    assert.deepStrictEqual([r.status, r.json.code], [400, "NIK_INVALID"]);
  });
  await test("the DB itself refuses a department of another cabang and a hub/wilayah different from the cabang (composite FKs)", async () => {
    await assert.rejects(query("INSERT INTO employees (nik, name, branch_id, department_id, hub_id, wilayah_id) VALUES ('ZZT900', 'x', ?, ?, ?, ?)", [ids.branchA, ids.deptB, MANGKUBUMI.id, w("TSI").id]), (e) => e.errno === 1452);
    await assert.rejects(query("INSERT INTO employees (nik, name, branch_id, department_id, hub_id, wilayah_id) VALUES ('ZZT901', 'x', ?, ?, ?, ?)", [ids.branchA, ids.deptA, TAROGONG.id, w("GRT").id]), (e) => e.errno === 1452);
  });

  console.log("Bulk upload");
  const rows = [
    ["ZZT101", "Valid Satu", "ZZTEST - MANGKUBUMI", "A1 - LAST MILE KOORDINATOR"], // registered cabang + department
    ["ZZT102", "Dept Baru", "ZZTEST  -  MANGKUBUMI", "SC - SECURITY"], // department not in this cabang
    ["ZZT103", "Cabang Baru", "ZZTEST - SINGAPARNA", "1 - LAST MILE SIGESIT CPP"], // cabang matched to a hub, not registered
    ["ZZT001", "Sudah Ada", "ZZTEST - MANGKUBUMI", "A1 - LAST MILE KOORDINATOR"], // NIK registered
    ["ZZT101", "Dobel", "ZZTEST - MANGKUBUMI", "A1 - LAST MILE KOORDINATOR"], // NIK twice in the file
    ["ZZT104", "Tanpa Hub", "ZZTEST - ANTAH BERANTAH", "X"], // no hub
    ["", "Tanpa NIK", "ZZTEST - MANGKUBUMI", "A1 - LAST MILE KOORDINATOR"],
  ];
  await test("preview (no createMissing): per-row status + reasons, nothing saved", async () => {
    as(CREATOR);
    const r = await request("POST", "/api/employees/bulk/preview", { file: filePayload("karyawan.xlsx", financeFile(rows)) });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    const p = r.json.preview;
    assert.deepStrictEqual([p.headerRow, p.summary.total, p.summary.valid, p.summary.invalid], [2, 7, 1, 6]);
    const codes = Object.fromEntries(p.rows.map((x) => [x.row, x.errors.map((e) => e.code).join(",")]));
    assert.deepStrictEqual(codes, { 4: "", 5: "DEPARTMENT_UNKNOWN", 6: "BRANCH_NOT_REGISTERED", 7: "NIK_EXISTS", 8: "NIK_DUPLICATE_FILE", 9: "BRANCH_UNMATCHED", 10: "NIK_REQUIRED" });
    assert.deepStrictEqual([p.rows[2].hub, p.rows[2].wilayah], ["Tasikmalaya Singaparna LM", "Tasikmalaya"]);
    const [{ n }] = await query("SELECT COUNT(*) AS n FROM employees WHERE nik LIKE 'ZZT1%'");
    assert.strictEqual(Number(n), 0);
  });
  await test("commit with createMissing (.csv): valid rows + new cabang/departments saved, invalid rows returned, audit", async () => {
    as(SA);
    const r = await request("POST", "/api/employees/bulk/commit", { file: filePayload("karyawan.csv", financeFile(rows, { csv: true })), createMissing: true });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    const out = r.json.result;
    assert.strictEqual(out.inserted, 3);
    assert.deepStrictEqual(out.rows.map((x) => x.row).sort((a, b) => a - b), [7, 8, 9, 10]);
    assert.deepStrictEqual(out.createdBranches, [{ name: "ZZTEST - SINGAPARNA", hub: "Tasikmalaya Singaparna LM", wilayah: "Tasikmalaya" }]);
    assert.deepStrictEqual(out.createdDepartments.map((d) => `${d.branch}|${d.name}`).sort(), ["ZZTEST - MANGKUBUMI|SC - SECURITY", "ZZTEST - SINGAPARNA|1 - LAST MILE SIGESIT CPP"]);
    const saved = await query(
      `SELECT e.nik, e.source, b.name AS branch, d.name AS department, e.hub_id = b.hub_id AND e.wilayah_id = b.wilayah_id AS consistent, d.branch_id = b.id AS dept_ok
         FROM employees e JOIN employee_branches b ON b.id = e.branch_id JOIN employee_departments d ON d.id = e.department_id
        WHERE e.nik LIKE 'ZZT1%' ORDER BY e.nik`
    );
    assert.deepStrictEqual(saved.map((s) => [s.nik, s.source, s.branch, s.department, Number(s.consistent), Number(s.dept_ok)]), [
      ["ZZT101", "bulk", "ZZTEST - MANGKUBUMI", "A1 - LAST MILE KOORDINATOR", 1, 1],
      ["ZZT102", "bulk", "ZZTEST - MANGKUBUMI", "SC - SECURITY", 1, 1],
      ["ZZT103", "bulk", "ZZTEST - SINGAPARNA", "1 - LAST MILE SIGESIT CPP", 1, 1],
    ]);
    const a = await lastAudit("employee.bulk_uploaded");
    assert.deepStrictEqual([a.module, a.details.file, a.details.inserted, a.details.invalid, a.details.created_branches], ["employee", "karyawan.csv", 3, 4, ["ZZTEST - SINGAPARNA"]]);
    assert.ok(!JSON.stringify(a).includes("Valid Satu"), "no employee names in the bulk audit row");
    // uploading the same file again: everything already there → nothing inserted, no audit row
    const again = await request("POST", "/api/employees/bulk/commit", { file: filePayload("karyawan.xlsx", financeFile(rows)), createMissing: true });
    assert.strictEqual(again.json.result.inserted, 0);
    assert.strictEqual((await lastAudit("employee.bulk_uploaded")).id, a.id);
  });
  await test("list: search + wilayah / cabang filters", async () => {
    as(VIEWER);
    let r = await request("GET", `/api/employees?search=ZZT10&branchId=${ids.branchA}`);
    assert.deepStrictEqual(r.json.rows.map((x) => x.nik).sort(), ["ZZT101", "ZZT102"]);
    assert.strictEqual(r.json.rows[0].hub, MANGKUBUMI.hub);
    r = await request("GET", `/api/employees?search=ZZT&wilayahId=${w("GRT").id}`);
    assert.strictEqual(r.json.total, 0);
  });

  console.log("Edit & delete");
  await test("edit / delete need employee.edit / employee.delete (403); meta reports the rights", async () => {
    const [e] = await query("SELECT id FROM employees WHERE nik = 'ZZT102'");
    ids.emp102 = Number(e.id);
    as(CREATOR);
    const meta = (await request("GET", "/api/employees/meta")).json;
    assert.deepStrictEqual([meta.canCreate, meta.canEdit, meta.canDelete], [true, false, false]);
    assert.strictEqual((await request("PUT", `/api/employees/${ids.emp102}`, { nik: "ZZT102", name: "x", branch_id: ids.branchA, department_id: ids.deptA })).status, 403);
    assert.strictEqual((await request("DELETE", `/api/employees/${ids.emp102}`)).status, 403);
    as({ ...CREATOR, permissions: new Set(["employee.view", "employee.edit", "employee.delete"]) });
    const m2 = (await request("GET", "/api/employees/meta")).json;
    assert.deepStrictEqual([m2.canCreate, m2.canEdit, m2.canDelete], [false, true, true]);
  });
  await test("edit: NIK / name / cabang / department; hub + wilayah follow the new cabang; audit before → after", async () => {
    as({ ...CREATOR, permissions: new Set(["employee.view", "employee.edit"]) });
    const [deptSing] = await query("SELECT d.id, d.branch_id FROM employee_departments d JOIN employee_branches b ON b.id = d.branch_id WHERE b.name_key = 'zztestsingaparna'");
    let r = await request("PUT", `/api/employees/${ids.emp102}`, { nik: "zzt102b", name: " Dua  Diubah ", branch_id: deptSing.branch_id, department_id: deptSing.id });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.deepStrictEqual([r.json.employee.nik, r.json.employee.name, r.json.employee.branch, r.json.employee.hub, r.json.employee.wilayah], ["ZZT102B", "Dua Diubah", "ZZTEST - SINGAPARNA", "Tasikmalaya Singaparna LM", "Tasikmalaya"]);
    const [row] = await query("SELECT e.hub_id = b.hub_id AND e.wilayah_id = b.wilayah_id AS ok, e.updated_by FROM employees e JOIN employee_branches b ON b.id = e.branch_id WHERE e.id = ?", [ids.emp102]);
    assert.deepStrictEqual([Number(row.ok), Number(row.updated_by)], [1, CREATOR.id]);
    const a = await lastAudit("employee.updated");
    assert.deepStrictEqual([a.before.nik, a.before.branch, a.after.nik, a.after.branch, a.details.nik], ["ZZT102", "ZZTEST - MANGKUBUMI", "ZZT102B", "ZZTEST - SINGAPARNA", "ZZT102B"]);
    r = await request("PUT", `/api/employees/${ids.emp102}`, { nik: "ZZT102B", name: "x", branch_id: ids.branchA, department_id: deptSing.id });
    assert.deepStrictEqual([r.status, r.json.code], [400, "DEPARTMENT_NOT_IN_BRANCH"], "department of another cabang");
    r = await request("PUT", `/api/employees/${ids.emp102}`, { nik: "ZZT101", name: "x", branch_id: deptSing.branch_id, department_id: deptSing.id });
    assert.deepStrictEqual([r.status, r.json.code], [409, "NIK_EXISTS"], "NIK of another employee");
    r = await request("PUT", "/api/employees/999999999", { nik: "ZZT555", name: "x", branch_id: deptSing.branch_id, department_id: deptSing.id });
    assert.deepStrictEqual([r.status, r.json.code], [404, "NOT_FOUND"]);
    // keep the employee where the FK tests below expect it
    await request("PUT", `/api/employees/${ids.emp102}`, { nik: "ZZT102", name: "Dept Baru", branch_id: ids.branchA, department_id: ids.deptA });
  });
  await test("delete: row removed, audit keeps the before snapshot; unknown id → 404", async () => {
    as({ ...CREATOR, permissions: new Set(["employee.view", "employee.delete"]) });
    const [e] = await query("SELECT id FROM employees WHERE nik = 'ZZT001'");
    let r = await request("DELETE", `/api/employees/${e.id}`);
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await query("SELECT COUNT(*) AS n FROM employees WHERE nik = 'ZZT001'"))[0].n, 0);
    const a = await lastAudit("employee.deleted");
    assert.deepStrictEqual([a.before.nik, a.before.name, a.details.branch, Number(a.entity_id)], ["ZZT001", "Uji Satu", "ZZTEST - MANGKUBUMI", Number(e.id)]);
    r = await request("DELETE", `/api/employees/${e.id}`);
    assert.deepStrictEqual([r.status, r.json.code], [404, "NOT_FOUND"]);
  });

  console.log("FK behaviour");
  await test("re-pointing a cabang to another hub moves its employees (ON UPDATE CASCADE) and is audited", async () => {
    as(SA);
    const r = await request("PUT", `/api/employees/branches/${ids.branchA}`, { name: "ZZTEST - MANGKUBUMI", hub_id: hub("tasikmalayamangkubumifm").id });
    assert.deepStrictEqual([r.status, r.json.employees], [200, 2]);
    const moved = await query("SELECT DISTINCT hub_id FROM employees WHERE branch_id = ?", [ids.branchA]);
    assert.deepStrictEqual(moved.map((m) => Number(m.hub_id)), [hub("tasikmalayamangkubumifm").id]);
    const a = await lastAudit("employee.branch_updated");
    assert.deepStrictEqual([a.before.hub, a.after.hub, a.details.employees], [MANGKUBUMI.hub, "Tasikmalaya Mangkubumi FM", 2]);
    await request("PUT", `/api/employees/branches/${ids.branchA}`, { name: "ZZTEST - MANGKUBUMI", hub_id: MANGKUBUMI.id });
  });
  await test("cabang / department / hub still in use cannot be deleted (incl. from Master Data)", async () => {
    as(SA);
    let r = await request("DELETE", `/api/employees/branches/${ids.branchA}`);
    assert.deepStrictEqual([r.status, r.json.code], [409, "BRANCH_IN_USE"]);
    r = await request("DELETE", `/api/employees/departments/${ids.deptA}`);
    assert.deepStrictEqual([r.status, r.json.code], [409, "DEPARTMENT_IN_USE"]);
    await assert.rejects(md.remove("hubs", MANGKUBUMI.id), (e) => e.status === 409 && e.code === "RECORD_IN_USE");
    r = await request("DELETE", `/api/employees/departments/${ids.deptB}`);
    assert.strictEqual(r.status, 200, "unused department");
    r = await request("DELETE", `/api/employees/branches/${ids.branchB}`);
    assert.strictEqual(r.status, 200, "cabang without departments/employees");
    assert.strictEqual((await lastAudit("employee.branch_deleted")).details.branch, "ZZTEST - TAROGONG");
  });

  console.log("Sample in tmp/");
  await test("data karyawan.xlsx: preview with createMissing → every row valid, 33 cabang matched (never saved)", async () => {
    const sample = path.join(__dirname, "..", "tmp", "data karyawan.xlsx");
    if (!fs.existsSync(sample)) return "skip";
    as(SA);
    const r = await request("POST", "/api/employees/bulk/preview", { file: filePayload("data karyawan.xlsx", fs.readFileSync(sample)), createMissing: true });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    const p = r.json.preview;
    const registered = await query("SELECT name_key FROM employee_branches WHERE name_key NOT LIKE 'zztest%'");
    assert.strictEqual(p.summary.invalid, p.rows.filter((x) => x.errors.some((e) => e.code === "NIK_EXISTS")).length, JSON.stringify(p.rows.find((x) => x.status === "invalid" && !x.errors.some((e) => e.code === "NIK_EXISTS"))));
    const sampleKeys = new Set(p.rows.map((x) => x.branch.toLowerCase().replace(/[^a-z0-9]/g, "")));
    assert.strictEqual(sampleKeys.size, 33, "33 cabang in the sample");
    const alreadyRegistered = registered.filter((b) => sampleKeys.has(b.name_key)).length;
    assert.strictEqual(p.summary.newBranches.length, 33 - alreadyRegistered, "every unregistered cabang is matched to a hub");
    assert.ok(p.rows.every((x) => x.hub && x.wilayah), "every row has a hub and wilayah");
    const [{ n }] = await query("SELECT COUNT(*) AS n FROM employees WHERE nik NOT LIKE 'ZZT%' AND source = 'bulk' AND created_at > NOW() - INTERVAL 1 MINUTE");
    assert.strictEqual(Number(n), 0, "preview saved nothing");
  });

  await cleanup();
  server.close();
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async (err) => {
  console.error(err);
  try { await cleanup(); } catch (_) {}
  process.exit(1);
});
