"use strict";

/**
 * Integration test — Data Warrior delete approval (migration 017), local DB,
 * in-process storage router, recording fake R2 client, mock email.
 *   - rule setting (Super Admin only) + inheritance to sub-folders / files
 *   - non-Super Admin delete of a protected item → pending request + notification, nothing deleted, no R2 call
 *   - bulk delete with mixed items
 *   - ACC (Super Admin) deletes rows + R2 → approved; Reject keeps everything → rejected
 *   - non-Super Admin cannot ACC / Reject (403)
 *
 *   node tests/live-delete-approval.test.js
 */

process.env.EMAIL_TRANSPORT = "mock";

const http = require("http");
const assert = require("assert");
const express = require("express");
const r2 = require("../server/r2");
const { query, pool } = require("../server/db");
const { invalidateRolesCache } = require("../server/permissions");

const bucket = { calls: [] };
r2.setClientForTests({
  async send(cmd) {
    const keys = cmd.input.Delete.Objects.map((o) => o.Key);
    bucket.calls.push(keys);
    return { Errors: [] };
  },
});
const storageRouter = require("../server/routes/storage");
const { mockOutbox } = require("../server/emailService")._internal;
const SUFFIX = Date.now().toString(36);

let currentUser = null;
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  req.user = currentUser;
  next();
});
app.use("/api/storage", storageRouter);
let base;
function request(method, path, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(`${base}${path}`, { method, headers: payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {} }, (res) => {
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
const lastAudit = async (action, entityId) => {
  const [row] = await query(`SELECT * FROM storage_audit_logs WHERE action = ? AND entity_id = ? ORDER BY id DESC LIMIT 1`, [action, entityId]);
  if (!row) return null;
  const m = typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata;
  return m.v === 2 ? m.details : m;
};
const liveFolder = async (id) => Number((await query("SELECT COUNT(*) AS n FROM storage_folders WHERE id = ? AND deleted_at IS NULL", [id]))[0].n) === 1;
const liveFile = async (id) => Number((await query("SELECT COUNT(*) AS n FROM storage_files WHERE id = ? AND deleted_at IS NULL", [id]))[0].n) === 1;
const notes = async (userId, requestId) => query("SELECT type, payload FROM storage_notifications WHERE user_id = ? AND request_id = ?", [userId, requestId]);

let passed = 0;
let failed = 0;
async function test(name, fn) {
  bucket.calls = [];
  try { await fn(); passed++; console.log(`  ok    ${name}`); }
  catch (err) { failed++; console.log(`  FAIL  ${name}\n        ${err.message}`); }
}

async function main() {
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  console.log("Data Warrior delete approval (in-process, local DB, fake R2, mock email)\n");

  const [admin] = await query("SELECT id, username, full_name FROM users WHERE username = 'superadmin'");
  const superUser = { id: admin.id, username: admin.username, full_name: admin.full_name, roles: ["super_admin"], permissions: new Set() };
  const made = { folders: [], files: [], role: null, user: null, requests: new Set() };
  const roleName = `e2e_dapp_${SUFFIX}`;
  made.role = Number((await query("INSERT INTO roles (name, description, is_active) VALUES (?, 'e2e', 1)", [roleName])).insertId);
  invalidateRolesCache();
  made.user = Number((await query(
    "INSERT INTO users (username, email, full_name, password_hash, is_active, status) VALUES (?, ?, ?, '', 1, 'active')",
    [`e2e_dapp_${SUFFIX}`, `e2e.dapp.${SUFFIX}@example.test`, "E2E Requester"]
  )).insertId);
  const staff = { id: made.user, username: `e2e_dapp_${SUFFIX}`, full_name: "E2E Requester", roles: [roleName], permissions: new Set() };

  const folder = async (name, parentId = null, rule = null) => {
    const r = await query("INSERT INTO storage_folders (parent_id, name, created_by, updated_by, delete_approval) VALUES (?, ?, ?, ?, ?)", [parentId, name, admin.id, admin.id, rule]);
    made.folders.push(Number(r.insertId));
    return Number(r.insertId);
  };
  const file = async (folderId, name, rule = null) => {
    const key = `documents/${folderId}/${SUFFIX}-${name}`;
    const r = await query(
      `INSERT INTO storage_files (folder_id, file_name, original_name, mime_type, file_extension, file_size, bucket_name, object_key, uploaded_by, delete_approval)
       VALUES (?, ?, ?, 'text/plain', 'txt', 10, 'test-bucket', ?, ?, ?)`,
      [folderId, name, name, key, admin.id, rule]
    );
    const id = Number(r.insertId);
    await query("INSERT INTO storage_file_versions (file_id, version_number, object_key, file_size, mime_type, uploaded_by) VALUES (?, 1, ?, 10, 'text/plain', ?)", [id, key, admin.id]);
    made.files.push(id);
    return { id, key };
  };

  // Tree:  ROOT ─ Protected (rule set by Super Admin below) ─ Sub ─ s.txt
  //                                                  └ Open (explicit "not required") ─ o.txt
  //        └ Plain ─ p.txt, guarded.txt (own rule: required)
  const root = await folder(`e2e-dapp-${SUFFIX}`);
  const prot = await folder("Protected", root);
  const sub = await folder("Sub", prot);
  const open = await folder("Open", prot, 0);
  const plain = await folder("Plain", root);
  const s = await file(sub, "s.txt");
  const o = await file(open, "o.txt");
  const p = await file(plain, "p.txt");
  const guarded = await file(plain, "guarded.txt", 1);
  await query("INSERT INTO storage_folder_permissions (folder_id, role_id, can_view, can_delete) VALUES (?, ?, 1, 1)", [root, made.role]);

  try {
    await test("rule setting is Super Admin only (403 for others); value validated", async () => {
      currentUser = staff;
      assert.strictEqual((await request("PUT", `/api/storage/folders/${prot}/delete-approval`, { value: true })).status, 403);
      assert.strictEqual((await request("PUT", `/api/storage/files/${p.id}/delete-approval`, { value: true })).status, 403);
      currentUser = superUser;
      assert.strictEqual((await request("PUT", `/api/storage/folders/${prot}/delete-approval`, { value: "yes" })).status, 400);
      const r = await request("PUT", `/api/storage/folders/${prot}/delete-approval`, { value: true });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.deepStrictEqual([r.json.delete_approval, r.json.delete_approval_effective], [1, true]);
      const a = await lastAudit("folder.delete_approval", prot);
      assert.deepStrictEqual([a.from, a.to], ["inherit", "required"]);
    });

    await test("inheritance: sub-folders and files inherit the rule; an explicit 'not required' overrides it", async () => {
      currentUser = staff;
      const folders = (await request("GET", "/api/storage/folders")).json.folders;
      const eff = (id) => folders.find((f) => f.id === id).delete_approval_effective;
      assert.deepStrictEqual([eff(root), eff(prot), eff(sub), eff(open), eff(plain)], [false, true, true, false, false]);
      const subFiles = (await request("GET", `/api/storage/files?folderId=${sub}`)).json.files;
      assert.strictEqual(subFiles[0].delete_approval_effective, true, "file inherits from Sub ← Protected");
      const plainFiles = (await request("GET", `/api/storage/files?folderId=${plain}`)).json.files;
      const byName = Object.fromEntries(plainFiles.map((f) => [f.file_name, f.delete_approval_effective]));
      assert.deepStrictEqual(byName, { "p.txt": false, "guarded.txt": true }, "own file rule");
    });

    let folderReq;
    await test("non-Super Admin deletes a protected folder → 202 pending, nothing deleted, no R2 call, Super Admins notified", async () => {
      currentUser = staff;
      const outboxBefore = mockOutbox.length;
      const r = await request("DELETE", `/api/storage/folders/${sub}`);
      assert.strictEqual(r.status, 202, JSON.stringify(r.json));
      assert.strictEqual(r.json.pending, true);
      folderReq = r.json.request;
      made.requests.add(folderReq.id);
      assert.deepStrictEqual(
        [folderReq.status, folderReq.target_type, folderReq.target_id, folderReq.folder_count, folderReq.file_count, folderReq.requested_by],
        ["pending", "folder", sub, 1, 1, staff.id]
      );
      assert.ok(folderReq.target_path.endsWith(`e2e-dapp-${SUFFIX} / Protected / Sub`), folderReq.target_path);
      assert.ok(folderReq.snapshot && folderReq.snapshot.files_sample.includes("s.txt"), "snapshot");
      assert.ok((await liveFolder(sub)) && (await liveFile(s.id)), "still there");
      assert.strictEqual(bucket.calls.length, 0, "R2 untouched");
      const n = await notes(admin.id, folderReq.id);
      assert.strictEqual(n.length, 1);
      assert.strictEqual(n[0].type, "delete_requested");
      assert.ok(mockOutbox.length > outboxBefore, "email to the Super Admins (mock)");
      assert.strictEqual((await lastAudit("delete_request.created", sub)).request_id, folderReq.id);
      // Same delete again → the existing pending request, no duplicate.
      const again = await request("DELETE", `/api/storage/folders/${sub}`);
      assert.deepStrictEqual([again.status, again.json.created, again.json.request.id], [202, false, folderReq.id]);
    });

    await test("a folder that is not protected but CONTAINS a protected item also needs approval; 'not required' child deletes directly", async () => {
      currentUser = staff;
      const r = await request("DELETE", `/api/storage/folders/${plain}`);
      assert.strictEqual(r.status, 202, "Plain contains guarded.txt");
      made.requests.add(r.json.request.id);
      const direct = await request("DELETE", `/api/storage/folders/${open}`);
      assert.strictEqual(direct.status, 200, JSON.stringify(direct.json));
      assert.ok(!(await liveFolder(open)) && !(await liveFile(o.id)), "deleted directly");
      assert.deepStrictEqual(bucket.calls.flat(), [o.key], "R2 key purged");
    });

    let fileReq;
    await test("protected file (own rule) → pending; unprotected file in the same folder deletes directly", async () => {
      currentUser = staff;
      const r = await request("DELETE", `/api/storage/files/${guarded.id}`);
      assert.strictEqual(r.status, 202);
      fileReq = r.json.request;
      made.requests.add(fileReq.id);
      assert.ok(await liveFile(guarded.id));
      const d = await request("DELETE", `/api/storage/files/${p.id}`);
      assert.strictEqual(d.status, 200);
      assert.ok(!(await liveFile(p.id)));
    });

    await test("bulk delete with mixed items: plain ones deleted, protected ones queued (summary per item)", async () => {
      currentUser = staff;
      const loose = await folder("Loose", root);
      const lf = await file(loose, "l.txt");
      const r = await request("POST", "/api/storage/bulk-delete", { folderIds: [loose, sub], fileIds: [guarded.id] });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.deepStrictEqual(r.json.deleted, { items: 1, folders: 1, files: 1 });
      assert.deepStrictEqual(r.json.pending.map((x) => [x.kind, x.id]).sort(), [["file", guarded.id], ["folder", sub]].sort());
      assert.ok(r.json.pending.every((x) => made.requests.has(x.requestId)), "reuses the existing pending requests");
      assert.ok(!(await liveFolder(loose)) && !(await liveFile(lf.id)));
      assert.ok((await liveFolder(sub)) && (await liveFile(guarded.id)));
      assert.deepStrictEqual(bucket.calls.flat(), [lf.key]);
    });

    await test("non-Super Admin: cannot ACC or Reject (403); sees only own requests in the list", async () => {
      currentUser = staff;
      assert.strictEqual((await request("POST", `/api/storage/delete-requests/${folderReq.id}/approve`)).status, 403);
      assert.strictEqual((await request("POST", `/api/storage/delete-requests/${folderReq.id}/reject`, { note: "x" })).status, 403);
      const list = await request("GET", "/api/storage/delete-requests?status=pending");
      assert.strictEqual(list.json.canDecide, false);
      assert.ok(list.json.requests.length >= 3 && list.json.requests.every((x) => x.requested_by === staff.id));
      assert.ok(await liveFolder(sub), "still pending, nothing deleted");
    });

    await test("ACC by Super Admin: folder + files deleted incl. R2 → approved, requester notified, audited; second ACC → 409", async () => {
      currentUser = superUser;
      const list = await request("GET", "/api/storage/delete-requests?status=pending");
      assert.strictEqual(list.json.canDecide, true);
      assert.ok(list.json.requests.some((x) => x.id === folderReq.id) && list.json.counts.pending >= 3);
      const r = await request("POST", `/api/storage/delete-requests/${folderReq.id}/approve`);
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.strictEqual(r.json.request.status, "approved");
      assert.strictEqual(r.json.request.decided_by, admin.id);
      assert.deepStrictEqual([r.json.result.folders, r.json.result.files, r.json.result.r2.deleted], [1, 1, 1]);
      assert.deepStrictEqual(bucket.calls.flat(), [s.key], "R2 object of s.txt deleted");
      assert.ok(!(await liveFolder(sub)) && !(await liveFile(s.id)));
      assert.ok(await liveFolder(prot), "parent kept");
      const n = await notes(staff.id, folderReq.id);
      assert.deepStrictEqual(n.map((x) => x.type), ["delete_approved"]);
      const a = await lastAudit("delete_request.approved", sub);
      assert.deepStrictEqual([a.request_id, a.files_deleted, a.r2_deleted], [folderReq.id, 1, 1]);
      const twice = await request("POST", `/api/storage/delete-requests/${folderReq.id}/approve`);
      assert.deepStrictEqual([twice.status, twice.json.code], [409, "ALREADY_DECIDED"]);
    });

    await test("Reject by Super Admin: file and R2 object kept → rejected with note, requester notified, audited", async () => {
      currentUser = superUser;
      const r = await request("POST", `/api/storage/delete-requests/${fileReq.id}/reject`, { note: "Masih dipakai audit" });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.deepStrictEqual([r.json.request.status, r.json.request.decision_note], ["rejected", "Masih dipakai audit"]);
      assert.ok(await liveFile(guarded.id), "file kept");
      assert.strictEqual(bucket.calls.length, 0, "no R2 call");
      const n = await notes(staff.id, fileReq.id);
      assert.strictEqual(n[0].type, "delete_rejected");
      assert.strictEqual(JSON.parse(n[0].payload).note, "Masih dipakai audit");
      assert.strictEqual((await lastAudit("delete_request.rejected", guarded.id)).note, "Masih dipakai audit");
    });

    await test("ACC is idempotent when the target was already deleted; Super Admin deletes protected items directly", async () => {
      currentUser = staff;
      const z = await file(prot, "z.txt");
      const q = await request("DELETE", `/api/storage/files/${z.id}`);
      assert.strictEqual(q.status, 202);
      made.requests.add(q.json.request.id);
      currentUser = superUser;
      const direct = await request("DELETE", `/api/storage/files/${z.id}`);
      assert.strictEqual(direct.status, 200, "Super Admin: never queued");
      bucket.calls = [];
      const acc = await request("POST", `/api/storage/delete-requests/${q.json.request.id}/approve`);
      assert.strictEqual(acc.status, 200);
      assert.strictEqual(acc.json.result.already_deleted, true);
      assert.strictEqual(bucket.calls.length, 0);
    });

    await test("notifications: own list with unread count, mark read", async () => {
      currentUser = staff;
      const before = await request("GET", "/api/storage/notifications");
      assert.ok(before.json.unread >= 2, `unread ${before.json.unread}`);
      assert.ok(before.json.notifications.some((x) => x.type === "delete_approved" && x.payload.name === "Sub"));
      await request("POST", "/api/storage/notifications/read", {});
      assert.strictEqual((await request("GET", "/api/storage/notifications")).json.unread, 0);
      const status = await request("GET", "/api/storage/delete-requests?status=all");
      assert.ok(status.json.counts.approved >= 2 && status.json.counts.rejected >= 1);
    });
  } finally {
    currentUser = null;
    const reqIds = [...made.requests];
    // Also requests created implicitly (bulk) for our targets.
    const extra = await query(
      `SELECT id FROM storage_delete_requests WHERE (target_type = 'folder' AND target_id IN (${made.folders.map(() => "?").join(",")})) OR (target_type = 'file' AND target_id IN (${made.files.map(() => "?").join(",")}))`,
      [...made.folders, ...made.files]
    ).catch(() => []);
    for (const r of extra) reqIds.push(Number(r.id));
    if (reqIds.length) {
      const ph = reqIds.map(() => "?").join(",");
      await query(`DELETE FROM storage_notifications WHERE request_id IN (${ph})`, reqIds).catch(() => {});
      await query(`DELETE FROM storage_delete_requests WHERE id IN (${ph})`, reqIds).catch(() => {});
    }
    if (made.files.length) {
      const ph = made.files.map(() => "?").join(",");
      await query(`DELETE FROM storage_file_versions WHERE file_id IN (${ph})`, made.files).catch(() => {});
      await query(`DELETE FROM storage_files WHERE id IN (${ph})`, made.files).catch(() => {});
    }
    await query("DELETE FROM storage_folder_permissions WHERE role_id = ?", [made.role]).catch(() => {});
    await query("DELETE FROM roles WHERE id = ?", [made.role]).catch(() => {});
    if (made.user) {
      await query("DELETE FROM storage_notifications WHERE user_id = ?", [made.user]).catch(() => {});
      await query("DELETE FROM users WHERE id = ?", [made.user]).catch(() => {});
    }
    for (const id of made.folders.slice().sort((a, b) => b - a)) await query("DELETE FROM storage_folders WHERE id = ?", [id]).catch(() => {});
    invalidateRolesCache();
    server.close();
    r2.setClientForTests(null);
    await pool.end().catch(() => {});
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
