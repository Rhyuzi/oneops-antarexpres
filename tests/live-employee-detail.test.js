"use strict";

/**
 * Integration test — self-service detail karyawan (migration 021), local DB,
 * fake R2 client (no real uploads). The public router is mounted exactly like
 * server/index.js: NO authentication at all.
 *   - public: search by name / NIK (masked NIK, no details leaked), verify with
 *     the full NIK (wrong NIK 403, rate limit 429), submit without / with a bad
 *     token (401), field errors (bank + account number, tanggungan, photos)
 *   - submit: KTP + KK stored in Data Warrior under <documentFolderPath>/<Nama Karyawan>
 *     ("data karyawan/<Nama Karyawan>"); records saved under the old "KTP/<Nama>"
 *     root stay readable, a re-submit moves to "data karyawan/<Nama>"
 *     (storage_folders / storage_files / storage_file_versions + R2 PutObject),
 *     linked to employee_details; audit employee.detail_submitted + file.upload
 *   - lock: second submit 409; admin reopen (employee.edit) → resubmit allowed
 *   - two employees with the same name get separate folders
 *   - master list: detail_status badge data, ?detailStatus filter, summary
 *   - admin detail / documents need employee.view_detail
 * Uses its own Data Warrior root ("ZZTEST Archive/data karyawan") and ZZT employees;
 * everything is removed at the end.
 *
 *   node tests/live-employee-detail.test.js
 */

const http = require("http");
const assert = require("assert");
const express = require("express");
const { query, pool } = require("../server/db");
const { config } = require("../server/config");
const r2 = require("../server/r2");
const { requirePermission } = require("../server/modulePermissions");
const { PERMISSION_KEYS } = require("../server/permissionRegistry");

const TEST_ROOT = "ZZTEST Archive";
config.employees.documentFolderPath = `${TEST_ROOT}/data karyawan`;
if (!config.session.secret) config.session.secret = "test-secret-for-employee-form-0123456789";

const puts = [];
const deletes = []; // keys removed from R2 (DeleteObjects)
const fakeClient = {
  send: async (cmd) => {
    const name = cmd.constructor.name;
    if (name === "PutObjectCommand") puts.push({ key: cmd.input.Key, type: cmd.input.ContentType, size: cmd.input.Body.length });
    if (name === "DeleteObjectsCommand") deletes.push(...cmd.input.Delete.Objects.map((o) => o.Key));
    return {};
  },
};
r2.setClientForTests(fakeClient);
if (!config.r2.bucketName) config.r2.bucketName = "test-bucket";

const publicRouter = require("../server/routes/employeeDetailPublic");
let currentUser = null;
const app = express();
app.use("/api/public/employee-detail", publicRouter); // no auth, no user
app.use("/api/employees", (req, _res, next) => { req.user = currentUser; next(); }, requirePermission("employee.view"), express.json({ limit: "30mb" }), require("../server/routes/employees"));
let base;
function request(method, url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(`${base}${url}`, { method, headers: { ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}), ...headers } }, (res) => {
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
const SA = { id: 1, username: "superadmin", roles: ["super_admin"], permissions: new Set(PERMISSION_KEYS) };
const VIEWER = { id: 3, username: "finance", roles: ["finance"], permissions: new Set(["employee.view"]) };
const DETAIL = { id: 4, username: "hr", roles: ["hr"], permissions: new Set(["employee.view", "employee.view_detail"]) };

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

// 1×1 PNG and a minimal JPEG header (type detection reads magic bytes only).
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);
const file = (name, buf) => ({ name, data: buf.toString("base64") });
const FORM = {
  alamat: "Jl. Mangkubumi No. 12 RT 01/02",
  kecamatan: "Mangkubumi",
  kabupaten: "Kota Tasikmalaya",
  email: "zzt.satu@example.com",
  nomor_wa: "081234567890",
  status_perkawinan: "kawin",
  jumlah_tanggungan: 2,
  bank: "BCA",
  no_rekening: "1234567890",
  foto_ktp: file("IMG_0001.png", PNG),
  foto_kk: file("kk scan.jpg", JPG),
};

async function cleanup() {
  const folders = await query(
    `SELECT f.id FROM storage_folders f WHERE f.name = ? AND f.parent_id IS NULL
      UNION SELECT c.id FROM storage_folders c JOIN storage_folders p ON p.id = c.parent_id WHERE p.name = ? AND p.parent_id IS NULL
      UNION SELECT g.id FROM storage_folders g JOIN storage_folders c ON c.id = g.parent_id JOIN storage_folders p ON p.id = c.parent_id WHERE p.name = ? AND p.parent_id IS NULL`,
    [TEST_ROOT, TEST_ROOT, TEST_ROOT]
  );
  const ids = folders.map((f) => Number(f.id));
  await query("DELETE FROM employees WHERE nik LIKE 'ZZT%'"); // cascades employee_details
  if (ids.length) {
    await query(`DELETE v FROM storage_file_versions v JOIN storage_files f ON f.id = v.file_id WHERE f.folder_id IN (${ids.join(",")})`);
    await query(`DELETE FROM storage_files WHERE folder_id IN (${ids.join(",")})`);
    // children first
    for (let round = 0; round < 3; round++) await query(`DELETE FROM storage_folders WHERE id IN (${ids.join(",")}) AND id NOT IN (SELECT parent_id FROM (SELECT parent_id FROM storage_folders WHERE parent_id IS NOT NULL) x)`);
  }
  await query("DELETE d FROM employee_departments d JOIN employee_branches b ON b.id = d.branch_id WHERE b.name_key LIKE 'zztest%'");
  await query("DELETE FROM employee_branches WHERE name_key LIKE 'zztest%'");
}

(async () => {
  const server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  await cleanup();
  const [hub] = await query("SELECT id FROM loader_hub_kota WHERE hub_key = 'tasikmalayamangkubumilm'");
  const [wil] = await query("SELECT id FROM master_wilayah WHERE dest_code = 'TSI'");
  const b = await query("INSERT INTO employee_branches (name, name_key, hub_id, wilayah_id) VALUES ('ZZTEST - MANGKUBUMI', 'zztestmangkubumi', ?, ?)", [hub.id, wil.id]);
  const d = await query("INSERT INTO employee_departments (branch_id, name, name_key) VALUES (?, 'A1 - LAST MILE KOORDINATOR', 'a1 - last mile koordinator')", [b.insertId]);
  const ins = (nik, name) => query("INSERT INTO employees (nik, name, branch_id, department_id, hub_id, wilayah_id, source) VALUES (?, ?, ?, ?, ?, ?, 'manual')", [nik, name, b.insertId, d.insertId, hub.id, wil.id]);
  const e1 = Number((await ins("ZZT90001", "Zzt Detail Satu")).insertId);
  const e2 = Number((await ins("ZZT90002", "Zzt Kembar")).insertId);
  const e3 = Number((await ins("ZZT90003", "Zzt Kembar")).insertId);
  let token = null;

  console.log("Public access (no login)");
  await test("search by name (≥ 3 chars) and by exact NIK: masked NIK, cabang, status — no details", async () => {
    let r = await request("POST", "/api/public/employee-detail/search", { q: "zzt detail" });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.deepStrictEqual(r.json.results, [{ id: e1, name: "Zzt Detail Satu", branch: "ZZTEST - MANGKUBUMI", nikMasked: "ZZT•••001", status: "empty" }]);
    r = await request("POST", "/api/public/employee-detail/search", { q: " zzt90002 " });
    assert.deepStrictEqual(r.json.results.map((x) => x.id), [e2]);
    assert.ok(!JSON.stringify(r.json).includes("ZZT90002"), "full NIK never returned");
    r = await request("POST", "/api/public/employee-detail/search", { q: "zz" });
    assert.deepStrictEqual([r.status, r.json.code], [400, "QUERY_TOO_SHORT"]);
  });
  await test("verify: wrong NIK 403 (same answer for an unknown id); right NIK → token + profile", async () => {
    let r = await request("POST", "/api/public/employee-detail/verify", { id: e1, nik: "ZZT90002" });
    assert.deepStrictEqual([r.status, r.json.code], [403, "NIK_MISMATCH"]);
    r = await request("POST", "/api/public/employee-detail/verify", { id: 999999999, nik: "ZZT90001" });
    assert.deepStrictEqual([r.status, r.json.code], [403, "NIK_MISMATCH"]);
    r = await request("POST", "/api/public/employee-detail/verify", { id: e1, nik: " zzt90001 " });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual([r.json.employee.name, r.json.employee.branch, r.json.employee.nikMasked, r.json.status], ["Zzt Detail Satu", "ZZTEST - MANGKUBUMI", "ZZT•••001", "empty"]);
    token = r.json.token;
  });
  await test("verify is rate limited per employee (8 tries / 15 min) → 429", async () => {
    publicRouter.resetRateLimits();
    let last;
    for (let i = 0; i < 9; i++) last = await request("POST", "/api/public/employee-detail/verify", { id: e3, nik: `ZZT0000${i}` });
    assert.deepStrictEqual([last.status, last.json.code], [429, "RATE_LIMITED"]);
    publicRouter.resetRateLimits();
  });
  await test("submit without / with a forged token → 401 (body not even parsed)", async () => {
    let r = await request("POST", "/api/public/employee-detail/submit", FORM);
    assert.deepStrictEqual([r.status, r.json.code], [401, "TOKEN_INVALID"]);
    r = await request("POST", "/api/public/employee-detail/submit", FORM, { "X-Employee-Form-Token": `${token.split(".")[0]}.AAAA` });
    assert.deepStrictEqual([r.status, r.json.code], [401, "TOKEN_INVALID"]);
  });
  await test("field errors: bank account length, tanggungan not a number, photo missing / not an image", async () => {
    const r = await request("POST", "/api/public/employee-detail/submit", { ...FORM, bank: "BRI", no_rekening: "1234567890", jumlah_tanggungan: "dua", foto_kk: null, foto_ktp: file("x.exe", Buffer.from("MZ\x90\x00")) }, { "X-Employee-Form-Token": token });
    assert.deepStrictEqual([r.status, r.json.code], [400, "DETAIL_INVALID"]);
    assert.deepStrictEqual(r.json.fields, { no_rekening: "LENGTH_BRI", jumlah_tanggungan: "NOT_INTEGER", foto_ktp: "FILE_TYPE", foto_kk: "REQUIRED" });
    assert.strictEqual(puts.length, 0, "nothing uploaded");
    assert.strictEqual((await query("SELECT COUNT(*) AS n FROM employee_details WHERE employee_id = ?", [e1]))[0].n, 0);
  });

  await test("photo > 2 MB refused (FILE_TOO_LARGE) and nothing stored; body over 6 MB refused before parsing (413)", async () => {
    const big = Buffer.concat([JPG.slice(0, 4), Buffer.alloc(2 * 1024 * 1024 + 1 - 4, 1)]); // 2 MB + 1 byte
    let r = await request("POST", "/api/public/employee-detail/submit", { ...FORM, foto_ktp: file("besar.jpg", big) }, { "X-Employee-Form-Token": token });
    assert.deepStrictEqual([r.status, r.json.code, r.json.fields], [400, "DETAIL_INVALID", { foto_ktp: "FILE_TOO_LARGE" }]);
    const huge = Buffer.concat([JPG.slice(0, 4), Buffer.alloc(2.5 * 1024 * 1024, 1)]);
    r = await request("POST", "/api/public/employee-detail/submit", { ...FORM, foto_ktp: file("a.jpg", huge), foto_kk: file("b.jpg", huge) }, { "X-Employee-Form-Token": token });
    assert.deepStrictEqual([r.status, r.json.code], [413, "TOO_LARGE"]);
    assert.strictEqual(puts.length, 0, "nothing uploaded to R2");
    assert.strictEqual((await query("SELECT COUNT(*) AS n FROM employee_details WHERE employee_id = ?", [e1]))[0].n, 0);
    assert.strictEqual((await query("SELECT COUNT(*) AS n FROM storage_folders WHERE name = ?", [TEST_ROOT]))[0].n, 0, "no Data Warrior folder created");
  });

  console.log("Data Warrior archive");
  await test("submit: KTP + KK in <Archive>/KTP/<Nama Karyawan> (folders, files, versions, R2), linked to the detail; audit", async () => {
    const r = await request("POST", "/api/public/employee-detail/submit", FORM, { "X-Employee-Form-Token": token });
    assert.strictEqual(r.status, 201, JSON.stringify(r.json));
    assert.strictEqual(r.json.folder, `${TEST_ROOT}/data karyawan/Zzt Detail Satu`);
    const [det] = await query(
      `SELECT d.*, f.name AS folder, p.name AS parent, g.name AS root, kf.file_name AS ktp, kf.object_key AS ktp_key, kf.mime_type AS ktp_mime, kf.uploaded_by,
              cf.file_name AS kk, cf.object_key AS kk_key, (SELECT COUNT(*) FROM storage_file_versions v WHERE v.file_id IN (d.ktp_file_id, d.kk_file_id)) AS versions
         FROM employee_details d JOIN storage_folders f ON f.id = d.folder_id JOIN storage_folders p ON p.id = f.parent_id JOIN storage_folders g ON g.id = p.parent_id
         JOIN storage_files kf ON kf.id = d.ktp_file_id JOIN storage_files cf ON cf.id = d.kk_file_id WHERE d.employee_id = ?`,
      [e1]
    );
    assert.deepStrictEqual([det.root, det.parent, det.folder], [TEST_ROOT, "data karyawan", "Zzt Detail Satu"]);
    assert.deepStrictEqual([det.ktp, det.kk, det.ktp_mime, det.uploaded_by], ["KTP - Zzt Detail Satu.png", "KK - Zzt Detail Satu.jpg", "image/png", null]);
    assert.ok(det.ktp_key.startsWith(`documents/${det.folder_id}/`) && det.kk_key.startsWith(`documents/${det.folder_id}/`), "R2 key convention");
    assert.strictEqual(Number(det.versions), 2);
    assert.deepStrictEqual(puts.map((p) => [p.key, p.type]), [[det.ktp_key, "image/png"], [det.kk_key, "image/jpeg"]]);
    assert.deepStrictEqual([det.nomor_wa, det.bank, det.no_rekening, Number(det.jumlah_tanggungan), det.status_perkawinan, det.reopened_at], ["6281234567890", "BCA", "1234567890", 2, "kawin", null]);
    const a = await lastAudit("employee.detail_submitted");
    assert.deepStrictEqual([a.module, a.details.nik, a.details.folder, a.details.resubmitted, Number(a.entity_id), a.user_id], ["employee", "ZZT90001", `${TEST_ROOT}/data karyawan/Zzt Detail Satu`, false, e1, null]);
    assert.ok(!JSON.stringify(a).includes("1234567890"), "no account number in the audit row");
    const up = await lastAudit("file.upload");
    assert.deepStrictEqual([up.details.source, up.details.document, up.details.file_name], ["employee_form", "kk", "KK - Zzt Detail Satu.jpg"]);
  });
  await test("locked after submit: search + verify report 'filled' with NO token; an earlier token gets 409 on a re-submit", async () => {
    const s = await request("POST", "/api/public/employee-detail/search", { q: "ZZT90001" });
    assert.strictEqual(s.json.results[0].status, "filled");
    const v = await request("POST", "/api/public/employee-detail/verify", { id: e1, nik: "ZZT90001" });
    assert.deepStrictEqual([v.json.status, v.json.token], ["filled", null], "no token once submitted");
    // the token issued before the submit is still valid for 30 minutes → the server refuses the re-submit itself
    const r = await request("POST", "/api/public/employee-detail/submit", { ...FORM, alamat: "Jl. Penimpa Data No. 99" }, { "X-Employee-Form-Token": token });
    assert.deepStrictEqual([r.status, r.json.code], [409, "ALREADY_SUBMITTED"]);
    assert.strictEqual(r.json.message, "Your details were already submitted. Contact the admin to change them.");
    assert.strictEqual((await query("SELECT alamat FROM employee_details WHERE employee_id = ?", [e1]))[0].alamat, FORM.alamat);
  });
  await test("two employees with the same name → separate folders ('<Nama> (<NIK>)'); a photo of exactly 2 MB is accepted", async () => {
    const exact = Buffer.concat([JPG.slice(0, 4), Buffer.alloc(2 * 1024 * 1024 - 4, 1)]); // exactly 2 MB
    for (const [id, nik] of [[e2, "ZZT90002"], [e3, "ZZT90003"]]) {
      const v = await request("POST", "/api/public/employee-detail/verify", { id, nik });
      const r = await request("POST", "/api/public/employee-detail/submit", { ...FORM, email: `${nik.toLowerCase()}@example.com`, foto_ktp: file("pas2mb.jpg", exact) }, { "X-Employee-Form-Token": v.json.token });
      assert.strictEqual(r.status, 201, JSON.stringify(r.json));
    }
    const rows = await query("SELECT d.employee_id, f.name FROM employee_details d JOIN storage_folders f ON f.id = d.folder_id WHERE d.employee_id IN (?, ?) ORDER BY d.employee_id", [e2, e3]);
    assert.deepStrictEqual(rows.map((x) => x.name), ["Zzt Kembar", "Zzt Kembar (ZZT90003)"]);
  });

  console.log("Master list & admin");
  await test("list: detail_status per row, ?detailStatus filter, summary", async () => {
    currentUser = VIEWER;
    const extra = Number((await ins("ZZT90004", "Zzt Belum Isi")).insertId);
    let r = await request("GET", "/api/employees?search=ZZT9000&pageSize=50");
    const status = Object.fromEntries(r.json.rows.map((x) => [x.nik, x.detail_status]));
    assert.deepStrictEqual(status, { ZZT90001: "filled", ZZT90002: "filled", ZZT90003: "filled", ZZT90004: "empty" });
    assert.deepStrictEqual(r.json.detailSummary, { total: 4, filled: 3, reopened: 0, empty: 1, held: 0 });
    r = await request("GET", "/api/employees?search=ZZT9000&detailStatus=empty");
    assert.deepStrictEqual(r.json.rows.map((x) => x.id), [extra]);
    r = await request("GET", "/api/employees?search=ZZT9000&detailStatus=filled");
    assert.strictEqual(r.json.total, 3);
    assert.deepStrictEqual(r.json.detailSummary, { total: 4, filled: 3, reopened: 0, empty: 1, held: 0 }, "summary ignores the status filter");
  });
  await test("admin detail + documents need employee.view_detail; reopen needs employee.edit", async () => {
    currentUser = VIEWER;
    assert.strictEqual((await request("GET", `/api/employees/${e1}/detail`)).status, 403);
    assert.strictEqual((await request("GET", `/api/employees/${e1}/documents/ktp`)).status, 403);
    assert.strictEqual((await request("GET", "/api/employees/meta")).json.canViewDetail, false);
    currentUser = DETAIL;
    const r = await request("GET", `/api/employees/${e1}/detail`);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual([r.json.status, r.json.detail.bank, r.json.detail.no_rekening, r.json.folder.path, r.json.documents.ktp.fileName, r.json.documents.kk.fileName, r.json.canReopen], ["filled", "BCA", "1234567890", `${TEST_ROOT}/data karyawan/Zzt Detail Satu`, "KTP - Zzt Detail Satu.png", "KK - Zzt Detail Satu.jpg", false]);
    assert.strictEqual((await request("POST", `/api/employees/${e1}/detail/reopen`)).status, 403);
    // preview URL: presigned with the real client config (no network); 503 when R2 is not configured here
    r2.setClientForTests(null);
    const doc = await request("GET", `/api/employees/${e1}/documents/ktp`);
    r2.setClientForTests(fakeClient);
    assert.ok(doc.status === 200 || (doc.status === 503 && doc.json.code === "STORAGE_UNAVAILABLE"), `documents ${doc.status}`);
    if (doc.status === 200) assert.ok(doc.json.url.includes("documents/") && doc.json.file.fileName === "KTP - Zzt Detail Satu.png");
  });
  await test("reopen → re-submit REPLACES the photos: old KTP / KK deleted from R2 (file + versions) and soft-deleted, new files keep the plain names; audit", async () => {
    currentUser = SA;
    const [before] = await query("SELECT d.ktp_file_id, d.kk_file_id, k.object_key AS ktp_key, c.object_key AS kk_key FROM employee_details d JOIN storage_files k ON k.id = d.ktp_file_id JOIN storage_files c ON c.id = d.kk_file_id WHERE d.employee_id = ?", [e1]);
    deletes.length = 0;
    let r = await request("POST", `/api/employees/${e1}/detail/reopen`);
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await lastAudit("employee.detail_reopened")).details.nik, "ZZT90001");
    r = await request("GET", "/api/employees?search=ZZT90001");
    assert.strictEqual(r.json.rows[0].detail_status, "reopened");
    const v = await request("POST", "/api/public/employee-detail/verify", { id: e1, nik: "ZZT90001" });
    assert.strictEqual(v.json.status, "reopened");
    const s = await request("POST", "/api/public/employee-detail/submit", { ...FORM, bank: "BRI", no_rekening: "012301012345501", alamat: "Jl. Baru No. 1 Tasikmalaya" }, { "X-Employee-Form-Token": v.json.token });
    assert.deepStrictEqual([s.status, s.json.resubmitted, s.json.folder], [201, true, `${TEST_ROOT}/data karyawan/Zzt Detail Satu`]);
    const [det] = await query("SELECT d.bank, d.submit_count, d.reopened_at, d.folder_id, d.ktp_file_id, k.file_name AS ktp, c.file_name AS kk FROM employee_details d JOIN storage_files k ON k.id = d.ktp_file_id JOIN storage_files c ON c.id = d.kk_file_id WHERE d.employee_id = ?", [e1]);
    assert.deepStrictEqual([det.bank, Number(det.submit_count), det.reopened_at, det.ktp, det.kk], ["BRI", 2, null, "KTP - Zzt Detail Satu.png", "KK - Zzt Detail Satu.jpg"], "replaced, same names");
    assert.notStrictEqual(Number(det.ktp_file_id), Number(before.ktp_file_id));
    assert.deepStrictEqual(deletes.sort(), [before.ktp_key, before.kk_key].sort(), "old objects deleted from R2");
    const old = await query("SELECT id, deleted_at FROM storage_files WHERE id IN (?, ?)", [before.ktp_file_id, before.kk_file_id]);
    assert.ok(old.length === 2 && old.every((x) => x.deleted_at), "old rows soft-deleted");
    const live = await query("SELECT file_name FROM storage_files WHERE folder_id = ? AND deleted_at IS NULL ORDER BY file_name", [det.folder_id]);
    assert.deepStrictEqual(live.map((x) => x.file_name), ["KK - Zzt Detail Satu.jpg", "KTP - Zzt Detail Satu.png"], "only the new photos remain in the folder");
    const del = await lastAudit("file.delete");
    assert.deepStrictEqual([del.details.source, del.details.employee_nik], ["employee_form_replace", "ZZT90001"]);
    const sub = await lastAudit("employee.detail_submitted");
    assert.deepStrictEqual(sub.details.replaced_files.sort(), ["KK - Zzt Detail Satu.jpg", "KTP - Zzt Detail Satu.png"]);
  });
  await test("backward compatible: a record saved under the old 'KTP/<Nama>' root keeps its real path + documents; a re-submit goes to 'data karyawan/<Nama>' and replaces (deletes) the old photo", async () => {
    currentUser = SA;
    // simulate an upload from before the rename: <root>/KTP/<Nama> with its own KTP file
    const [[root]] = [await query("SELECT id FROM storage_folders WHERE name = ? AND parent_id IS NULL AND deleted_at IS NULL", [TEST_ROOT])];
    const ktpRoot = await query("INSERT INTO storage_folders (parent_id, name) VALUES (?, 'KTP')", [root.id]);
    const legacy = await query("INSERT INTO storage_folders (parent_id, name) VALUES (?, 'Zzt Kembar Lama')", [ktpRoot.insertId]);
    const legacyKey = `documents/${legacy.insertId}/legacy-KTP - Zzt Kembar.jpg`;
    const f = await query(
      "INSERT INTO storage_files (folder_id, file_name, original_name, mime_type, file_extension, file_size, storage_provider, bucket_name, object_key, uploaded_by) VALUES (?, 'KTP - Zzt Kembar.jpg', 'ktp.jpg', 'image/jpeg', 'jpg', 10, 'r2', ?, ?, NULL)",
      [legacy.insertId, config.r2.bucketName, legacyKey]
    );
    await query("UPDATE employee_details SET folder_id = ?, ktp_file_id = ? WHERE employee_id = ?", [legacy.insertId, f.insertId, e3]);
    let r = await request("GET", `/api/employees/${e3}/detail`);
    assert.deepStrictEqual([r.status, r.json.folder.path, r.json.documents.ktp.fileName], [200, `${TEST_ROOT}/KTP/Zzt Kembar Lama`, "KTP - Zzt Kembar.jpg"], "old record shows its real location");
    r2.setClientForTests(null);
    const doc = await request("GET", `/api/employees/${e3}/documents/ktp`);
    r2.setClientForTests(fakeClient);
    assert.ok(doc.status === 200 || (doc.status === 503 && doc.json.code === "STORAGE_UNAVAILABLE"), `old document readable (${doc.status})`);
    if (doc.status === 200) assert.ok(doc.json.url.includes("legacy-KTP"), "presigned for the stored object key");
    // reopen + re-submit → new structure, old files untouched
    await request("POST", `/api/employees/${e3}/detail/reopen`);
    const v = await request("POST", "/api/public/employee-detail/verify", { id: e3, nik: "ZZT90003" });
    const s = await request("POST", "/api/public/employee-detail/submit", { ...FORM, email: "zzt90003b@example.com" }, { "X-Employee-Form-Token": v.json.token });
    assert.deepStrictEqual([s.status, s.json.folder], [201, `${TEST_ROOT}/data karyawan/Zzt Kembar (ZZT90003)`]);
    const [row] = await query("SELECT f.parent_id, p.name AS parent FROM employee_details d JOIN storage_folders f ON f.id = d.folder_id JOIN storage_folders p ON p.id = f.parent_id WHERE d.employee_id = ?", [e3]);
    assert.strictEqual(row.parent, "data karyawan");
    assert.strictEqual((await query("SELECT COUNT(*) AS n FROM storage_files WHERE id = ? AND deleted_at IS NULL", [f.insertId]))[0].n, 0, "the old KTP (even from the old KTP/<Nama> root) is replaced = deleted");
    assert.ok(deletes.includes(legacyKey), "old object deleted from R2");
  });
  await test("NIK changed by an admin → old token refused (401)", async () => {
    currentUser = SA;
    const v = await request("POST", "/api/public/employee-detail/verify", { id: e2, nik: "ZZT90002" });
    await query("UPDATE employees SET nik = 'ZZT90009' WHERE id = ?", [e2]);
    await query("UPDATE employee_details SET reopened_at = NOW() WHERE employee_id = ?", [e2]);
    const r = await request("POST", "/api/public/employee-detail/submit", FORM, { "X-Employee-Form-Token": v.json.token });
    assert.deepStrictEqual([r.status, r.json.code], [401, "TOKEN_INVALID"]);
  });

  await cleanup();
  r2.setClientForTests(null);
  server.close();
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async (err) => {
  console.error(err);
  try { await cleanup(); } catch (_) {}
  process.exit(1);
});
