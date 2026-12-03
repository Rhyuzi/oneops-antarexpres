"use strict";

/**
 * Integration test — Hold Pembayaran (migration 022), local DB, in-process
 * router with the same permission gates as server/index.js.
 *   - place / release need employee.payment_hold (403); validation; one active
 *     hold per employee (409); release needs a note; history kept; audit
 *   - master list: hold fields per row, ?hold filter, held count in the summary
 *   - assertPayable(): THE payment guard refuses held employees (423 PAYMENT_HOLD)
 *   - payment recap (employee.payment_recap): held employees never on "Siap Dibayar",
 *     workbook sheets Siap Dibayar / HOLD (Tertahan) / Belum Lengkap; audit
 *   - a held employee cannot be deleted until the hold is released
 * ZZT employees only; removed at the end.
 *
 *   node tests/live-employee-payment-hold.test.js
 */

const http = require("http");
const assert = require("assert");
const express = require("express");
const ExcelJS = require("exceljs");
const { query, pool } = require("../server/db");
const { requirePermission } = require("../server/modulePermissions");
const { PERMISSION_KEYS } = require("../server/permissionRegistry");
const hold = require("../server/employees/paymentHold");

let currentUser = null;
const app = express();
app.use("/api/employees", (req, _res, next) => { req.user = currentUser; next(); }, requirePermission("employee.view"), express.json({ limit: "1mb" }), require("../server/routes/employees"));
let base;
function request(method, url, body, { raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(`${base}${url}`, { method, headers: payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {} }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        if (!raw || !String(res.headers["content-type"] || "").includes("spreadsheet")) { try { json = JSON.parse(buf.toString("utf8")); } catch (_) {} }
        resolve({ status: res.statusCode, json, buf, headers: res.headers });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const SA = { id: 1, username: "superadmin", roles: ["super_admin"], permissions: new Set(PERMISSION_KEYS) };
const VIEWER = { id: 3, username: "finance", roles: ["finance"], permissions: new Set(["employee.view"]) };
const HOLDER = { id: 3, username: "finance", roles: ["finance"], permissions: new Set(["employee.view", "employee.payment_hold"]) };

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok    ${name}`); } catch (err) { failed++; console.log(`  FAIL  ${name}\n        ${err.message}`); }
}
const lastAudit = async (action) => {
  const [row] = await query("SELECT * FROM storage_audit_logs WHERE action = ? ORDER BY id DESC LIMIT 1", [action]);
  if (!row) return null;
  const m = typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata;
  return { ...m, id: Number(row.id), user_id: row.user_id, entity_id: row.entity_id };
};

async function cleanup() {
  await query("DELETE FROM employees WHERE nik LIKE 'ZZT8%'");
  await query("DELETE d FROM employee_departments d JOIN employee_branches b ON b.id = d.branch_id WHERE b.name_key = 'zztestholdcabang'");
  await query("DELETE FROM employee_branches WHERE name_key = 'zztestholdcabang'");
}

(async () => {
  const server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  await cleanup();
  const [hub] = await query("SELECT id FROM loader_hub_kota WHERE hub_key = 'garuttarogonglm'");
  const [wil] = await query("SELECT id FROM master_wilayah WHERE dest_code = 'GRT'");
  const b = await query("INSERT INTO employee_branches (name, name_key, hub_id, wilayah_id) VALUES ('ZZTEST HOLD CABANG', 'zztestholdcabang', ?, ?)", [hub.id, wil.id]);
  const d = await query("INSERT INTO employee_departments (branch_id, name, name_key) VALUES (?, 'SC - SECURITY', 'sc - security')", [b.insertId]);
  const ins = async (nik, name) => Number((await query("INSERT INTO employees (nik, name, branch_id, department_id, hub_id, wilayah_id) VALUES (?, ?, ?, ?, ?, ?)", [nik, name, b.insertId, d.insertId, hub.id, wil.id])).insertId);
  const detail = (id, bank, rek) => query(
    "INSERT INTO employee_details (employee_id, alamat, kecamatan, kabupaten, email, nomor_wa, status_perkawinan, jumlah_tanggungan, bank, no_rekening, submitted_at) VALUES (?, 'Jl. Uji Hold No. 1', 'Tarogong', 'Garut', 'zzt@example.com', '6281234567890', 'kawin', 1, ?, ?, NOW())",
    [id, bank, rek]
  );
  const fraud = await ins("ZZT80001", "Zzt Fraud");
  const ok = await ins("ZZT80002", "Zzt Aman");
  const none = await ins("ZZT80003", "Zzt Belum Isi");
  await detail(fraud, "BCA", "1111111111");
  await detail(ok, "BRI", "022201012345501");

  console.log("Place / release");
  await test("permissions: view-only sees the hold info but cannot place / release (403); meta flags", async () => {
    currentUser = VIEWER;
    const meta = (await request("GET", "/api/employees/meta")).json;
    assert.deepStrictEqual([meta.canHold, meta.canPaymentRecap], [false, false]);
    assert.strictEqual((await request("GET", `/api/employees/${fraud}/payment-hold`)).status, 200);
    assert.strictEqual((await request("POST", `/api/employees/${fraud}/payment-hold`, { category: "fraud", reason: "Indikasi fraud COD" })).status, 403);
    assert.strictEqual((await request("POST", `/api/employees/${fraud}/payment-hold/release`, { note: "Sudah diverifikasi" })).status, 403);
    assert.strictEqual((await request("GET", "/api/employees/payment-recap")).status, 403);
  });
  await test("place: validation, then HOLD with category + reason + who/when; second hold 409; audit", async () => {
    currentUser = HOLDER;
    let r = await request("POST", `/api/employees/${fraud}/payment-hold`, { category: "gaji", reason: "x" });
    assert.deepStrictEqual([r.status, r.json.code, r.json.fields], [400, "HOLD_INVALID", { category: "INVALID", reason: "TOO_SHORT" }]);
    r = await request("POST", `/api/employees/${fraud}/payment-hold`, { category: "fraud", reason: "Indikasi fraud COD Oktober 2026" });
    assert.strictEqual(r.status, 201, JSON.stringify(r.json));
    r = await request("POST", `/api/employees/${fraud}/payment-hold`, { category: "other", reason: "Hold kedua tidak boleh" });
    assert.deepStrictEqual([r.status, r.json.code], [409, "ALREADY_HELD"]);
    const info = (await request("GET", `/api/employees/${fraud}/payment-hold`)).json;
    assert.deepStrictEqual([info.active.category, info.active.reason, info.active.held_by, info.history.length, info.canHold], ["fraud", "Indikasi fraud COD Oktober 2026", "finance", 1, true]);
    const a = await lastAudit("employee.payment_hold_placed");
    assert.deepStrictEqual([a.module, a.details.nik, a.details.category, a.after.reason, Number(a.entity_id)], ["employee", "ZZT80001", "fraud", "Indikasi fraud COD Oktober 2026", fraud]);
  });
  await test("master list: HOLD fields per row, ?hold=held filter, held count in the summary", async () => {
    currentUser = VIEWER;
    let r = await request("GET", "/api/employees?search=ZZT800&pageSize=50");
    const byNik = Object.fromEntries(r.json.rows.map((x) => [x.nik, x]));
    assert.deepStrictEqual([byNik.ZZT80001.hold_category, byNik.ZZT80001.hold_reason, byNik.ZZT80001.hold_by], ["fraud", "Indikasi fraud COD Oktober 2026", "finance"]);
    assert.strictEqual(byNik.ZZT80002.hold_id, null);
    assert.strictEqual(r.json.detailSummary.held, 1);
    r = await request("GET", "/api/employees?search=ZZT800&hold=held");
    assert.deepStrictEqual(r.json.rows.map((x) => x.nik), ["ZZT80001"]);
    r = await request("GET", "/api/employees?search=ZZT800&hold=not_held");
    assert.strictEqual(r.json.total, 2);
  });

  console.log("Payments blocked");
  await test("assertPayable(): THE payment guard refuses held employees (423 PAYMENT_HOLD with the list)", async () => {
    await hold.assertPayable([ok, none]);
    await assert.rejects(hold.assertPayable([ok, fraud]), (e) => e.status === 423 && e.code === "PAYMENT_HOLD" && e.held.length === 1 && e.held[0].nik === "ZZT80001" && e.held[0].category === "fraud");
  });
  await test("payment recap: held employee never on 'Siap Dibayar'; xlsx sheets Siap Dibayar / HOLD / Belum Lengkap; audit", async () => {
    currentUser = SA;
    const r = await request("GET", `/api/employees/payment-recap?branchId=${b.insertId}`);
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.deepStrictEqual(r.json.summary, { total: 3, payable: 1, held: 1, incomplete: 1 });
    assert.deepStrictEqual(r.json.payable.map((x) => [x.nik, x.bank, x.no_rekening]), [["ZZT80002", "BRI", "022201012345501"]]);
    assert.deepStrictEqual(r.json.held.map((x) => [x.nik, x.category]), [["ZZT80001", "fraud"]]);
    assert.ok(!("no_rekening" in r.json.held[0]), "no bank account next to a held employee");
    assert.deepStrictEqual(r.json.incomplete.map((x) => [x.nik, x.reason]), [["ZZT80003", "no_detail"]]);
    const x = await request("GET", `/api/employees/payment-recap?branchId=${b.insertId}&format=xlsx`, null, { raw: true });
    assert.strictEqual(x.status, 200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(x.buf);
    assert.deepStrictEqual(wb.worksheets.map((w) => w.name), ["Siap Dibayar", "HOLD (Tertahan)", "Belum Lengkap"]);
    const values = (ws) => { const out = []; ws.eachRow((row, n) => { if (n > 2) out.push(row.values.slice(1)); }); return out; };
    const payable = values(wb.getWorksheet("Siap Dibayar"));
    assert.deepStrictEqual(payable, [[1, "ZZT80002", "Zzt Aman", "ZZTEST HOLD CABANG", "SC - SECURITY", "Garut", "BRI", "022201012345501"]]);
    assert.ok(!JSON.stringify(payable).includes("ZZT80001"), "held employee not payable");
    const heldRows = values(wb.getWorksheet("HOLD (Tertahan)"));
    assert.deepStrictEqual(heldRows.map((v) => [v[1], v[5], v[6]]), [["ZZT80001", "Fraud", "Indikasi fraud COD Oktober 2026"]]);
    assert.ok(String(wb.getWorksheet("HOLD (Tertahan)").getCell("A1").value).includes("JANGAN DICAIRKAN"));
    const a = await lastAudit("employee.payment_recap_exported");
    assert.deepStrictEqual([a.details.payable, a.details.held, a.details.incomplete], [1, 1, 1]);
  });
  await test("a held employee cannot be deleted (409 EMPLOYEE_HELD)", async () => {
    currentUser = SA;
    const r = await request("DELETE", `/api/employees/${fraud}`);
    assert.deepStrictEqual([r.status, r.json.code], [409, "EMPLOYEE_HELD"]);
  });

  console.log("Release");
  await test("release needs a note; then payable again; history keeps both; audit; second release 409", async () => {
    currentUser = HOLDER;
    let r = await request("POST", `/api/employees/${fraud}/payment-hold/release`, {});
    assert.deepStrictEqual([r.status, r.json.fields], [400, { note: "REQUIRED" }]);
    r = await request("POST", `/api/employees/${fraud}/payment-hold/release`, { note: "Sudah diverifikasi Finance, aman dibayar" });
    assert.strictEqual(r.status, 200);
    await hold.assertPayable([fraud]);
    const recap = await hold.paymentRecap({ branchId: b.insertId });
    assert.deepStrictEqual(recap.payable.map((x) => x.nik).sort(), ["ZZT80001", "ZZT80002"]);
    const a = await lastAudit("employee.payment_hold_released");
    assert.deepStrictEqual([a.before.category, a.after.release_note, a.details.nik], ["fraud", "Sudah diverifikasi Finance, aman dibayar", "ZZT80001"]);
    r = await request("POST", `/api/employees/${fraud}/payment-hold/release`, { note: "Lepas lagi tidak bisa" });
    assert.deepStrictEqual([r.status, r.json.code], [409, "NOT_HELD"]);
    r = await request("POST", `/api/employees/${fraud}/payment-hold`, { category: "operational", reason: "Hold lagi setelah dilepas" });
    assert.strictEqual(r.status, 201, "can be held again after a release");
    const info = (await request("GET", `/api/employees/${fraud}/payment-hold`)).json;
    assert.deepStrictEqual([info.history.length, info.active.category, info.history[1].release_note], [2, "operational", "Sudah diverifikasi Finance, aman dibayar"]);
  });

  await query("DELETE FROM employee_payment_holds WHERE employee_id IN (?, ?, ?)", [fraud, ok, none]);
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
