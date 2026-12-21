"use strict";

/**
 * Live test: Scan Resi 3PL in the permission system, end to end through a
 * RUNNING server (real login, real session, real Access Management API):
 *
 *   EMAIL_TRANSPORT=mock PORT=3011 node server/index.js
 *   BASE_URL=http://localhost:3011 node tests/live-scan-permissions.test.js
 *
 * Needs migrations 027 + 028 and the seed super admin (admin123). Creates a
 * temporary role + user and a temporary Master Data wilayah ("ZZ Perm …") so
 * no real scan day is touched; all of it is removed at the end (audit rows
 * stay). Node 14 compatible.
 */

const http = require("http");
const assert = require("assert");
const { config } = require("../server/config");
const { query, pool } = require("../server/db");

const BASE = new URL(process.env.BASE_URL || `http://localhost:${config.port}`);
const COOKIE = config.session.cookieName;
const SUFFIX = Date.now().toString(36);
const KEYS = ["scan_resi.view", "scan_resi.scan", "scan_resi.export", "scan_resi.delete", "scan_resi.delete_unprocessed", "scan_resi.history", "scan_resi.history_delete_all"];

function request(method, p, { cookie, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: BASE.hostname, port: BASE.port, path: p, method,
        headers: {
          ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
          ...(cookie ? { Cookie: `${COOKIE}=${cookie}` } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          let json = null;
          try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch (_) { /* binary */ }
          const sc = (res.headers["set-cookie"] || [])[0] || "";
          const m = new RegExp(`${COOKIE}=([^;]*)`).exec(sc);
          resolve({ status: res.statusCode, json, cookie: m ? decodeURIComponent(m[1]) : null });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const login = async (u) => (await request("POST", "/api/auth/login", { body: { username: u, password: "admin123" } })).cookie;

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
  console.log(`Scan Resi 3PL permissions (live) against ${BASE.origin}\n`);
  const S = await login("superadmin");
  assert.ok(S, "superadmin login failed");

  const key = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const wName = `ZZ Perm ${SUFFIX}`;
  const wId = (await query("INSERT INTO master_wilayah (name, name_key) VALUES (?, ?)", [wName, key(wName)])).insertId;
  const kId = (await query("INSERT INTO master_wilayah_kota (wilayah_id, kota, kota_key) VALUES (?, 'ZZ Perm Cabang', 'zzpermcabang')", [wId])).insertId;
  const ctx = { wilayahId: wId, kotaId: kId };
  const roleName = `e2e_scanperm_${SUFFIX}`;
  const roleId = (await query("INSERT INTO roles (name, description, is_active) VALUES (?, 'e2e', 1)", [roleName])).insertId;
  const [{ password_hash }] = await query("SELECT password_hash FROM users WHERE username = 'superadmin'");
  const userName = `e2e_scanperm_${SUFFIX}`;
  const userId = (await query(
    "INSERT INTO users (username, email, full_name, password_hash, is_active, status) VALUES (?, ?, 'E2E Scan Perm', ?, 1, 'active')",
    [userName, `${userName}@test.local`, password_hash]
  )).insertId;
  await query("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userId, roleId]);
  const U = await login(userName);

  const grant = (perms) => request("PUT", `/api/access-management/roles/${roleId}/permissions`, { cookie: S, body: { permissions: perms } });
  const mePerms = async () => ((await request("GET", "/api/auth/me", { cookie: U })).json.user.permissions || []).filter((k) => k.startsWith("scan_resi."));
  let batchId = null;
  const probe = async () => {
    const out = {};
    out.options = (await request("GET", "/api/loader-scan/options", { cookie: U })).status;
    out.history = (await request("GET", "/api/loader-scan/history", { cookie: U })).status;
    const sc = await request("POST", "/api/loader-scan/scan", { cookie: U, body: { ...ctx, resi: [`99${String(Date.now()).slice(-10)}`] } });
    out.scan = sc.status;
    if (sc.json && sc.json.batch) batchId = sc.json.batch.id;
    if (batchId) {
      out.items = (await request("GET", `/api/loader-scan/batches/${batchId}/items`, { cookie: U })).status;
      out.export = (await request("GET", `/api/loader-scan/batches/${batchId}/export`, { cookie: U })).status;
      out.delete = (await request("POST", `/api/loader-scan/batches/${batchId}/delete-processed`, { cookie: U, body: {} })).status;
    }
    return out;
  };

  try {
    await test("Access Management lists module 'Scan Resi 3PL' with view / scan / export / delete / delete_unprocessed / history / history_delete_all (like every module)", async () => {
      const r = await request("GET", `/api/access-management/roles/${roleId}/permissions`, { cookie: S });
      assert.strictEqual(r.status, 200);
      const mine = r.json.registry.filter((p) => p.module === "scan_resi");
      assert.deepStrictEqual(mine.map((p) => p.key), KEYS);
      assert.ok(mine.every((p) => p.module_label === "Scan Resi 3PL"));
      assert.ok(!r.json.registry.some((p) => /^loader\.scan/.test(p.key)), "no old loader.scan_* keys");
      assert.deepStrictEqual(r.json.permissions, [], "new role starts with nothing");
    });

    await test("super_admin: every scan_resi key by default (no grant rows), scan works", async () => {
      const me = (await request("GET", "/api/auth/me", { cookie: S })).json.user.permissions;
      assert.ok(KEYS.every((k) => me.includes(k)), JSON.stringify(me));
      assert.strictEqual((await request("GET", "/api/loader-scan/options", { cookie: S })).status, 200);
      const r = await request("POST", "/api/loader-scan/scan", { cookie: S, body: { ...ctx, resi: ["990000000001"] } });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      batchId = r.json.batch.id;
    });

    await test("role without Scan permissions: blocked everywhere (403), nothing in /me", async () => {
      assert.deepStrictEqual(await mePerms(), []);
      assert.deepStrictEqual(await probe(), { options: 403, history: 403, scan: 403, items: 403, export: 403, delete: 403 });
    });

    await test("grant scan_resi.view only → page + recap, but scan / export / delete stay 403; change audited", async () => {
      assert.strictEqual((await grant(["scan_resi.view"])).status, 200);
      assert.deepStrictEqual(await mePerms(), ["scan_resi.view"]);
      assert.deepStrictEqual(await probe(), { options: 200, history: 403, scan: 403, items: 200, export: 403, delete: 403 });
      const [a] = await query("SELECT metadata FROM storage_audit_logs WHERE action = 'role.permissions.update' AND entity_id = ? ORDER BY id DESC LIMIT 1", [roleId]);
      const m = typeof a.metadata === "string" ? JSON.parse(a.metadata) : a.metadata;
      const d = m.details || m;
      assert.deepStrictEqual(d.granted, ["scan_resi.view"], JSON.stringify(m));
    });

    await test("+ scan_resi.scan → scanning allowed; export / delete still 403", async () => {
      assert.strictEqual((await grant(["scan_resi.view", "scan_resi.scan"])).status, 200);
      assert.deepStrictEqual(await probe(), { options: 200, history: 403, scan: 200, items: 200, export: 403, delete: 403 });
    });

    await test("+ scan_resi.history → history of past dates allowed (scan / export unchanged)", async () => {
      assert.strictEqual((await grant(["scan_resi.view", "scan_resi.history"])).status, 200);
      const p = await probe();
      assert.deepStrictEqual([p.options, p.history, p.scan, p.export], [200, 200, 403, 403]);
      const yesterday = new Date(Date.now() + 7 * 3600 * 1000 - 86400000).toISOString().slice(0, 10);
      const r = await request("GET", `/api/loader-scan/history?dateFrom=${yesterday}&dateTo=${yesterday}`, { cookie: U });
      assert.deepStrictEqual([r.status, typeof r.json.summary.total], [200, "number"]);
      assert.strictEqual((await request("GET", `/api/loader-scan/history/export?dateFrom=${yesterday}`, { cookie: U })).status, 403, "export key needed");
      // A search that matches nothing: safe on a shared database even if it were allowed.
      const none = { dateFrom: yesterday, dateTo: yesterday, q: "999999999999" };
      assert.strictEqual((await request("POST", "/api/loader-scan/history/delete", { cookie: U, body: none })).status, 403, "Hapus semua needs its own key");
    });

    await test("+ scan_resi.history_delete_all → 'Hapus semua' allowed (no per-kind delete key needed); without history still 403", async () => {
      const yesterday = new Date(Date.now() + 7 * 3600 * 1000 - 86400000).toISOString().slice(0, 10);
      const none = { dateFrom: yesterday, dateTo: yesterday, q: "999999999999" };
      assert.strictEqual((await grant(["scan_resi.view", "scan_resi.history_delete_all"])).status, 200);
      assert.strictEqual((await request("POST", "/api/loader-scan/history/delete", { cookie: U, body: none })).status, 403, "history key needed too");
      assert.strictEqual((await grant(["scan_resi.view", "scan_resi.history", "scan_resi.history_delete_all"])).status, 200);
      const r = await request("POST", "/api/loader-scan/history/delete", { cookie: U, body: none });
      assert.deepStrictEqual([r.status, r.json.deleted], [200, 0], JSON.stringify(r.json));
      const p = await probe();
      assert.deepStrictEqual([p.delete, p.export], [403, 403], "the per-batch delete / export keys are separate");
    });

    await test("every scan key → export + delete + history allowed", async () => {
      assert.strictEqual((await grant(KEYS)).status, 200);
      assert.deepStrictEqual((await mePerms()).sort(), [...KEYS].sort());
      assert.deepStrictEqual(await probe(), { options: 200, history: 200, scan: 200, items: 200, export: 200, delete: 200 });
    });

    await test("scan_resi.scan without view → still blocked (the page itself needs view)", async () => {
      assert.strictEqual((await grant(["scan_resi.scan"])).status, 200);
      const p = await probe();
      assert.deepStrictEqual([p.options, p.scan], [403, 403]);
    });

    await test("revoke everything → blocked again on the next request (same session)", async () => {
      assert.strictEqual((await grant([])).status, 200);
      assert.deepStrictEqual(await probe(), { options: 403, history: 403, scan: 403, items: 403, export: 403, delete: 403 });
    });

    await test("only super_admin manages permissions: the test user gets 403 on Access Management", async () => {
      assert.strictEqual((await request("PUT", `/api/access-management/roles/${roleId}/permissions`, { cookie: U, body: { permissions: KEYS } })).status, 403);
      assert.strictEqual((await request("GET", "/api/access-management/roles", { cookie: U })).status, 403);
    });
  } finally {
    await query("DELETE FROM loader_scan_batches WHERE wilayah_id = ?", [wId]).catch(() => {});
    await query("DELETE FROM users WHERE id = ?", [userId]).catch(() => {});
    await query("DELETE FROM roles WHERE id = ?", [roleId]).catch(() => {});
    await query("DELETE FROM master_wilayah_kota WHERE wilayah_id = ?", [wId]).catch(() => {});
    await query("DELETE FROM master_wilayah WHERE id = ?", [wId]).catch(() => {});
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  await pool.end();
  process.exit(failed ? 1 : 0);
}

main().catch(async (err) => {
  console.error(err);
  if (pool) await pool.end().catch(() => {});
  process.exit(1);
});
