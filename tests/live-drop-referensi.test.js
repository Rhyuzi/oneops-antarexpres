"use strict";

/**
 * Integration test (local DB, in-process router, R2 replaced by a fake):
 *  - reference number mode: off / on / not allowed, stored file names, audit
 *  - only a Super Admin changes the setting
 *  - file and folder rename rules (extension kept, unsafe names, clashes)
 * The setting is put back to what it was. Needs migrations 024 and 025.
 *
 *   node tests/live-drop-referensi.test.js
 */

const http = require("http");
const assert = require("assert");
const express = require("express");
const r2 = require("../server/r2");
const { query, pool } = require("../server/db");
const { invalidateRolesCache } = require("../server/permissions");
const { loadUserPermissions } = require("../server/modulePermissions");
const dropReferensi = require("../server/dropReferensi");

r2.presignUpload = async (key) => `https://fake.example/${key}`;
r2.objectExists = async () => ({ exists: true, info: { contentLength: 5 } });
const storageRouter = require("../server/routes/storage");
const SUFFIX = Date.now().toString(36);

let currentUser = null;
const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.user = currentUser; next(); });
app.use("/api/storage", storageRouter);
let base;
function request(method, path, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(`${base}/api/storage${path}`, { method, headers: payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {} }, (res) => {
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
let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok    ${name}`); }
  catch (err) { failed++; console.log(`  FAIL  ${name}\n        ${err.message}`); }
}
const lastAudit = async (action, entityId = null) => {
  const [row] = await query("SELECT * FROM storage_audit_logs WHERE action = ? AND entity_id <=> ? ORDER BY id DESC LIMIT 1", [action, entityId]);
  if (!row) return null;
  const m = typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata;
  return { user: Number(row.user_id), details: m && m.v === 2 ? m.details : m };
};
const url = (folderId, fileName, noReferensi) => request("POST", "/files/upload-url", { folderId, fileName, fileSize: 5, mimeType: "text/plain", noReferensi });
async function upload(folderId, fileName, noReferensi) {
  const u = await url(folderId, fileName, noReferensi);
  assert.strictEqual(u.status, 200, JSON.stringify(u.json));
  const c = await request("POST", "/files/complete-upload", { uploadToken: u.json.uploadToken, source: "drop" });
  assert.strictEqual(c.status, 201, JSON.stringify(c.json));
  return c.json.file;
}

async function main() {
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  console.log("Reference number mode & rename (in-process, local DB)\n");

  const [admin] = await query("SELECT id, username FROM users WHERE username = 'superadmin'");
  const superUser = { id: admin.id, username: admin.username, roles: ["super_admin"], permissions: new Set() };
  const wasEnabled = await dropReferensi.isEnabled();
  const roleName = `e2e_referensi_${SUFFIX}`;
  const roleId = Number((await query("INSERT INTO roles (name, description, is_active) VALUES (?, 'e2e', 1)", [roleName])).insertId);
  invalidateRolesCache();
  const mkFolder = async (name, parent) => Number((await query("INSERT INTO storage_folders (parent_id, name, created_by, updated_by) VALUES (?, ?, ?, ?)", [parent, name, admin.id, admin.id])).insertId);
  const root = await mkFolder(`e2e-referensi-${SUFFIX}`, null);
  const sub = await mkFolder("Sub", root);
  await query("INSERT INTO storage_folder_permissions (folder_id, role_id, can_view, can_upload, can_rename) VALUES (?, ?, 1, 1, 1)", [root, roleId]);
  const member = { id: admin.id, username: "e2e", roles: [roleName], permissions: new Set(["data_warrior.view"]) };

  try {
    currentUser = superUser;
    await request("PUT", "/settings", { dropReferensiEnabled: false });

    await test("mode off: not active for anyone; a normal upload keeps its name, a reference number → 403", async () => {
      assert.deepStrictEqual((({ enabled, active }) => ({ enabled, active }))((await request("GET", "/settings")).json.dropReferensi), { enabled: false, active: false });
      const f = await upload(root, "biasa.txt");
      assert.strictEqual(f.file_name, "biasa.txt");
      const r = await url(root, "a.txt", "REF1");
      assert.deepStrictEqual([r.status, r.json.code], [403, "DROP_REFERENSI_INACTIVE"]);
    });
    await test("only a Super Admin changes the setting (even a role with the permission gets 403)", async () => {
      currentUser = { ...member, permissions: new Set(["data_warrior.view", dropReferensi.PERMISSION, "data_warrior.manage_permissions"]) };
      assert.strictEqual((await request("PUT", "/settings", { dropReferensiEnabled: true })).status, 403);
      assert.strictEqual(await dropReferensi.isEnabled(), false);
      currentUser = superUser;
      assert.strictEqual((await request("PUT", "/settings", { dropReferensiEnabled: "yes" })).status, 400);
      const on = await request("PUT", "/settings", { dropReferensiEnabled: true });
      assert.deepStrictEqual([on.status, on.json.dropReferensi.enabled, on.json.dropReferensi.active], [200, true, true]);
      const a = await lastAudit("storage.settings_update");
      assert.deepStrictEqual([a.user, a.details.drop_referensi_enabled], [admin.id, true]);
    });
    await test("mode on: <no_referensi>_<file name>_REVISI.<ext>, extension intact, in the right folder, original name kept, audited", async () => {
      const f = await upload(sub, "dokumen final.txt", "  REF12345 ");
      assert.deepStrictEqual([f.file_name, f.original_name, f.file_extension, f.folder_id], ["REF12345_dokumen final_REVISI.txt", "dokumen final.txt", "txt", sub]);
      const a = await lastAudit("file.upload", f.id);
      assert.deepStrictEqual([a.details.no_referensi, a.details.original_name], ["REF12345", "dokumen final.txt"]);
      const twin = await upload(sub, "dokumen final.txt", "REF12345");
      assert.strictEqual(twin.file_name, "REF12345_dokumen final_(1)_REVISI.txt");
      const again = await upload(root, "ktp_REVISI.txt", "REF/2026/01");
      assert.strictEqual(again.file_name, "REF_2026_01_ktp_REVISI.txt");
      assert.strictEqual((await lastAudit("file.upload", again.id)).details.no_referensi, "REF/2026/01", "the audit keeps it as typed");
      const long = await upload(sub, `${"x".repeat(200)}.txt`, "REF12345");
      assert.ok(long.file_name.startsWith("REF12345_xx") && long.file_name.endsWith("x_REVISI.txt") && long.file_name.length === 120, long.file_name);
    });
    await test("bad reference numbers → 400; uploads without one (Upload button) stay normal", async () => {
      for (const sn of ["", "  ", "---", "///", "x".repeat(61)]) assert.strictEqual((await url(root, "a.txt", sn)).status, 400, JSON.stringify(sn));
      assert.strictEqual((await upload(root, "tombol.txt")).file_name, "tombol.txt");
    });
    await test("mode on, role without the permission: not active, a reference number → 403, normal upload works", async () => {
      currentUser = member;
      const s = (await request("GET", "/settings")).json.dropReferensi;
      assert.deepStrictEqual(s, { enabled: true, allowed: false, active: false });
      assert.strictEqual((await url(root, "m.txt", "REF1")).status, 403);
      assert.strictEqual((await upload(root, "m.txt")).file_name, "m.txt");
    });
    await test("permission granted to the role in the database → active; listed for the Super Admin", async () => {
      await query("INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE permission_key = ?", [roleId, dropReferensi.PERMISSION]);
      // loadUserPermissions joins user_roles: give the role to a user for this check.
      await query("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [admin.id, roleId]);
      currentUser = { ...member, permissions: await loadUserPermissions([roleName]) };
      assert.strictEqual((await request("GET", "/settings")).json.dropReferensi.active, true);
      assert.strictEqual((await upload(root, "izin.txt", "REF9")).file_name, "REF9_izin_REVISI.txt");
      currentUser = superUser;
      assert.ok((await request("GET", "/settings")).json.dropReferensi.roles.some((r) => r.name === roleName));
    });

    await test("file rename: missing extension kept, clash 409, other checks 400", async () => {
      const f = await upload(root, "lama.txt");
      const put = (name) => request("PUT", `/files/${f.id}`, { name });
      assert.strictEqual((await put("baru")).json.file.file_name, "baru.txt");
      assert.strictEqual((await put("baru v1.2")).json.file.file_name, "baru v1.2.txt");
      assert.strictEqual((await put("TOMBOL")).status, 409);
      assert.strictEqual((await put("   ")).status, 400);
      assert.strictEqual((await put("x.exe")).status, 400);
    });
    await test("folder rename: path characters and dots → 400, clash → 409, normal → 200", async () => {
      await mkFolder("Lain", root);
      const put = (name) => request("PUT", `/folders/${sub}`, { name });
      for (const bad of ["a/b", "a\\b", "a:b", "..", " "]) assert.strictEqual((await put(bad)).status, 400, bad);
      assert.strictEqual((await put("LAIN")).status, 409);
      assert.strictEqual((await put("Sub baru")).json.folder.name, "Sub baru");
    });
  } finally {
    if (await dropReferensi.isEnabled() !== wasEnabled) await dropReferensi.setEnabled(wasEnabled, superUser);
    const ids = (await query("SELECT id FROM storage_folders WHERE id = ? OR parent_id = ?", [root, root])).map((r) => r.id);
    const files = (await query("SELECT id FROM storage_files WHERE folder_id IN (?)", [ids])).map((r) => r.id);
    if (files.length) {
      await query("DELETE FROM storage_file_versions WHERE file_id IN (?)", [files]);
      await query("DELETE FROM storage_files WHERE id IN (?)", [files]);
    }
    await query("DELETE FROM storage_folder_permissions WHERE role_id = ?", [roleId]);
    await query("DELETE FROM storage_folders WHERE parent_id = ?", [root]);
    await query("DELETE FROM storage_folders WHERE id = ?", [root]);
    await query("DELETE FROM user_roles WHERE role_id = ?", [roleId]);
    await query("DELETE FROM role_permissions WHERE role_id = ?", [roleId]);
    await query("DELETE FROM roles WHERE id = ?", [roleId]);
    server.close();
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
