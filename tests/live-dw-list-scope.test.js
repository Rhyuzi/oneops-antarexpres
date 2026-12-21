"use strict";

/**
 * Integration test (local DB, in-process storage router): what GET
 * /api/storage/files lists (server/storageListScope.js).
 *
 *   All folders, no search → no files (scope none), never the files of the folders
 *   a folder               → only its own files (not its sub-folders'); empty folder → []
 *   search on All folders  → matching files of every folder the role may view, with folder_path
 *   search in a folder     → that folder + its sub-folders only
 *   per-file capabilities  → each file's own folder rights (not the first file's)
 *   role rules             → folders without can_view never leak; a folder the role
 *                            may not view → 403, also with a search
 *
 *   node tests/live-dw-list-scope.test.js
 */

const http = require("http");
const assert = require("assert");
const express = require("express");
const { query, pool } = require("../server/db");
const { invalidateRolesCache } = require("../server/permissions");
const storageRouter = require("../server/routes/storage");

const SUFFIX = Date.now().toString(36);
const KEY = `zzdwscope${SUFFIX}`; // in every test file name: a search for it finds only this test's files

let currentUser = null;
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  req.user = currentUser;
  next();
});
app.use("/api/storage", storageRouter);

let base;
function request(p) {
  return new Promise((resolve, reject) => {
    http
      .get(`${base}${p}`, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch (_) {
            /* not json */
          }
          resolve({ status: res.statusCode, json });
        });
      })
      .on("error", reject);
  });
}
const list = (params) => request(`/api/storage/files?${new URLSearchParams(params).toString()}`);
const names = (r) => r.json.files.map((f) => f.file_name).sort();

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok    ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL  ${name}\n        ${err.message}`);
  }
}

async function main() {
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  console.log("Data Warrior file list scope (in-process, local DB)\n");

  const [admin] = await query("SELECT id, username, full_name FROM users WHERE username = 'superadmin'");
  const superUser = { id: admin.id, username: admin.username, full_name: admin.full_name, roles: ["super_admin"], permissions: new Set(["data_warrior.view"]) };
  const folderIds = [];
  const roleIds = [];
  const mkFolder = async (parentId, name) => {
    const id = Number((await query("INSERT INTO storage_folders (parent_id, name, created_by, updated_by) VALUES (?, ?, ?, ?)", [parentId, name, admin.id, admin.id])).insertId);
    folderIds.push(id);
    return id;
  };
  const mkFile = (folderId, name) =>
    query(
      "INSERT INTO storage_files (folder_id, file_name, original_name, mime_type, file_extension, file_size, bucket_name, object_key, uploaded_by) VALUES (?, ?, ?, 'text/plain', 'txt', 10, 'zz-test', ?, ?)",
      [folderId, name, name, `zz/${SUFFIX}/${folderId}/${name}`, admin.id]
    );
  const grant = (folderId, roleId, caps) =>
    query(
      `INSERT INTO storage_folder_permissions (folder_id, role_id, can_view, can_download, can_preview, can_rename, can_move, can_delete, can_upload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [folderId, roleId, caps.view ? 1 : 0, caps.download ? 1 : 0, caps.preview ? 1 : 0, caps.rename ? 1 : 0, caps.move ? 1 : 0, caps.delete ? 1 : 0, caps.upload ? 1 : 0]
    );

  const cleanup = async () => {
    if (folderIds.length) {
      const list = folderIds.map(() => "?").join(",");
      await query(`DELETE FROM storage_files WHERE folder_id IN (${list})`, folderIds);
      await query(`DELETE FROM storage_folder_permissions WHERE folder_id IN (${list})`, folderIds);
      for (const id of [...folderIds].reverse()) await query("DELETE FROM storage_folders WHERE id = ?", [id]);
    }
    if (roleIds.length) await query(`DELETE FROM roles WHERE id IN (${roleIds.map(() => "?").join(",")})`, roleIds);
    invalidateRolesCache();
  };

  try {
    // ZZ A (1 file) › ZZ A1 (1 file) ; ZZ B (1 file) ; ZZ Empty (no file)
    const A = await mkFolder(null, `ZZ A ${SUFFIX}`);
    const A1 = await mkFolder(A, "ZZ A1");
    const B = await mkFolder(null, `ZZ B ${SUFFIX}`);
    const E = await mkFolder(null, `ZZ Empty ${SUFFIX}`);
    await mkFile(A, `${KEY}-a.txt`);
    await mkFile(A1, `${KEY}-a1.txt`);
    await mkFile(B, `${KEY}-b.txt`);
    const roleName = `zz_dw_scope_${SUFFIX}`;
    const roleId = Number((await query("INSERT INTO roles (name, description, is_active) VALUES (?, 'e2e', 1)", [roleName])).insertId);
    roleIds.push(roleId);
    // The role sees A (download, no delete) and A1 (its own row: delete allowed) — not B.
    await grant(A, roleId, { view: true, download: true, preview: true });
    await grant(A1, roleId, { view: true, download: true, preview: true, delete: true });
    const nobodyId = Number((await query("INSERT INTO roles (name, description, is_active) VALUES (?, 'e2e', 1)", [`zz_dw_none_${SUFFIX}`])).insertId);
    roleIds.push(nobodyId);
    invalidateRolesCache();
    const limited = { ...superUser, roles: [roleName], permissions: new Set(["data_warrior.view"]) };
    const nobody = { ...superUser, roles: [`zz_dw_none_${SUFFIX}`], permissions: new Set(["data_warrior.view"]) };

    currentUser = superUser;

    await test("All folders without search: no files at all (scope none) — the folders' files are not pulled up", async () => {
      for (const params of [{ folderId: "root" }, {}, { folderId: "root", search: "   " }]) {
        const r = await list(params);
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual([r.json.files, r.json.total, r.json.scope, r.json.capabilities], [[], 0, "none", null], JSON.stringify(params));
      }
    });

    await test("a folder lists only its own files — not its sub-folder's; an empty folder → [] (scope folder)", async () => {
      let r = await list({ folderId: A });
      assert.deepStrictEqual([names(r), r.json.scope], [[`${KEY}-a.txt`], "folder"]);
      assert.ok(!("folder_path" in r.json.files[0]), "no folder path outside search");
      r = await list({ folderId: A1 });
      assert.deepStrictEqual(names(r), [`${KEY}-a1.txt`]);
      r = await list({ folderId: E });
      assert.deepStrictEqual([r.json.files, r.json.total], [[], 0]);
    });

    await test("search on All folders: matching files of every folder, each with its folder path (scope all)", async () => {
      const r = await list({ folderId: "root", search: KEY });
      assert.deepStrictEqual([names(r), r.json.total, r.json.scope], [[`${KEY}-a.txt`, `${KEY}-a1.txt`, `${KEY}-b.txt`], 3, "all"]);
      const byName = Object.fromEntries(r.json.files.map((f) => [f.file_name, f.folder_path]));
      assert.deepStrictEqual(byName, { [`${KEY}-a.txt`]: `ZZ A ${SUFFIX}`, [`${KEY}-a1.txt`]: `ZZ A ${SUFFIX} / ZZ A1`, [`${KEY}-b.txt`]: `ZZ B ${SUFFIX}` });
      const one = await list({ folderId: "root", search: `${KEY}-b` });
      assert.deepStrictEqual(names(one), [`${KEY}-b.txt`]);
    });

    await test("search inside a folder: that folder + its sub-folders, never a sibling (scope folder_tree)", async () => {
      let r = await list({ folderId: A, search: KEY });
      assert.deepStrictEqual([names(r), r.json.scope], [[`${KEY}-a.txt`, `${KEY}-a1.txt`], "folder_tree"]);
      r = await list({ folderId: A1, search: KEY });
      assert.deepStrictEqual(names(r), [`${KEY}-a1.txt`]);
      r = await list({ folderId: E, search: KEY });
      assert.deepStrictEqual([r.json.files, r.json.total], [[], 0], "empty folder: nothing found");
    });

    await test("role with A (+A1): search on All folders finds only A / A1 files — B never leaks", async () => {
      currentUser = limited;
      const r = await list({ folderId: "root", search: KEY });
      assert.deepStrictEqual(names(r), [`${KEY}-a.txt`, `${KEY}-a1.txt`]);
      assert.deepStrictEqual((await list({ folderId: "root" })).json.files, [], "All folders still lists no files");
    });

    await test("per-file capabilities from each file's own folder (A: no delete, A1: delete) — not the first file's", async () => {
      currentUser = limited;
      const r = await list({ folderId: "root", search: KEY });
      const caps = Object.fromEntries(r.json.files.map((f) => [f.file_name, [f.capabilities.can_download, f.capabilities.can_delete]]));
      assert.deepStrictEqual(caps, { [`${KEY}-a.txt`]: [true, false], [`${KEY}-a1.txt`]: [true, true] });
    });

    await test("a folder the role may not view → 403, listing and search alike", async () => {
      currentUser = limited;
      assert.strictEqual((await list({ folderId: B })).status, 403);
      assert.strictEqual((await list({ folderId: B, search: KEY })).status, 403);
    });

    await test("role without any folder right: search finds nothing (200, empty)", async () => {
      currentUser = nobody;
      const r = await list({ folderId: "root", search: KEY });
      assert.deepStrictEqual([r.status, r.json.files, r.json.total], [200, [], 0]);
    });
  } finally {
    currentUser = null;
    await cleanup().catch((e) => console.error("cleanup:", e.message));
    server.close();
    await pool.end().catch(() => {});
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch(async (err) => {
  console.error(err);
  await pool.end().catch(() => {});
  process.exit(1);
});
