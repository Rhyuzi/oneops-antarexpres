"use strict";

/**
 * Integration test — Asset Management + lease reminders (migration 018),
 * local DB, in-process routers (same mounts / permission gates as server/index.js).
 *   - module permissions: view vs manage (403), CRUD Mobil / Gudang, Sewa / Milik, validation
 *   - filters (type, ownership, due status) + search (vendor / No Pol)
 *   - recipients like permissions: custom (role / user), global default, super_admin refused
 *   - H-10 … H-7 window, slots 10:00 / 12:00 / 15:00 WIB + login trigger,
 *     idempotency (re-run + concurrent runs = no duplicates)
 *   - only recipients see a reminder (re-checked live), close (×) hides it for
 *     that user only and never changes the asset; the next slot shows it again
 *   - audit rows for asset changes and default recipients
 * Test data is suffixed and removed at the end (the default recipient list is restored).
 *
 *   node tests/live-assets.test.js
 */

const http = require("http");
const assert = require("assert");
const express = require("express");
const { query, pool } = require("../server/db");
const { requirePermission } = require("../server/modulePermissions");
const { PERMISSION_KEYS } = require("../server/permissionRegistry");
const lr = require("../server/assets/leaseReminder");
const svc = require("../server/assets/service");

const SUFFIX = `T${Date.now().toString(36)}`;
const TODAY = lr.wibNow().date;
const at = (hhmm) => Date.parse(`${TODAY}T${hhmm}:00+07:00`);
const day = (n) => lr.addDays(TODAY, n);

let currentUser = null;
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  req.user = currentUser;
  next();
});
app.use("/api/assets", requirePermission("asset_management.view"), require("../server/routes/assets"));
app.use("/api/lease-reminders", require("../server/routes/leaseReminders"));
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
const as = (user) => { currentUser = user; };

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok    ${name}`); }
  catch (err) { failed++; console.log(`  FAIL  ${name}\n        ${err.message}`); }
}
const lastAudit = async (action, entityId) => {
  const rows = await query(
    `SELECT * FROM storage_audit_logs WHERE action = ? ${entityId ? "AND entity_id = ?" : ""} ORDER BY id DESC LIMIT 1`,
    entityId ? [action, entityId] : [action]
  );
  if (!rows[0]) return null;
  const m = typeof rows[0].metadata === "string" ? JSON.parse(rows[0].metadata) : rows[0].metadata;
  return { ...m, user_id: rows[0].user_id };
};
/** userIds that have a reminder row for (asset, slot). */
const recipientsOf = async (assetId, slot) =>
  (await query("SELECT user_id FROM asset_lease_reminders WHERE asset_id = ? AND slot = ? ORDER BY user_id", [assetId, slot])).map((r) => Number(r.user_id));

async function main() {
  const users = await query("SELECT id, username FROM users WHERE username IN ('superadmin','management','finance','hr','operational')");
  const uid = Object.fromEntries(users.map((u) => [u.username, Number(u.id)]));
  for (const u of ["superadmin", "management", "finance", "hr", "operational"]) assert.ok(uid[u], `seed user ${u} missing`);
  const superIds = (await query("SELECT DISTINCT ur.user_id FROM user_roles ur JOIN roles r ON r.id = ur.role_id JOIN users u ON u.id = ur.user_id WHERE r.name = 'super_admin' AND u.is_active = 1 AND (u.status IS NULL OR u.status = 'active')")).map((r) => Number(r.user_id));

  const SA = { id: uid.superadmin, username: "superadmin", roles: ["super_admin"], permissions: new Set(PERMISSION_KEYS) };
  const MANAGER = { id: uid.management, username: "management", roles: ["management"], permissions: new Set(["asset_management.view", "asset_management.manage"]) };
  const FIN = { id: uid.finance, username: "finance", roles: ["finance"], permissions: new Set(["asset_management.view"]) };
  const HR = { id: uid.hr, username: "hr", roles: ["hr"], permissions: new Set([]) };
  const OPS = { id: uid.operational, username: "operational", roles: ["operational"], permissions: new Set([]) };

  const originalDefault = await svc.getDefaultRecipients();
  const server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  lr.resetMemo();
  const ids = {};

  const mobil = (name, extra = {}) => ({ vendor_name: `${name} ${SUFFIX}`, asset_type: "mobil", plate_no: "b 9001 tst", location: "Jakarta Timur", ownership: "sewa", start_date: day(-300), end_date: day(8), recipient_mode: "default", ...extra });
  const gudang = (name, extra = {}) => ({ vendor_name: `${name} ${SUFFIX}`, asset_type: "gudang", plate_no: "IGNORED", location: "Bekasi", ownership: "sewa", start_date: day(-300), end_date: day(10), recipient_mode: "default", ...extra });

  try {
    console.log("Permissions + CRUD");
    await test("module gates: no view → 403; view only → list ok, create 403", async () => {
      as(HR);
      assert.strictEqual((await request("GET", "/api/assets")).status, 403);
      as(FIN);
      assert.strictEqual((await request("GET", `/api/assets?search=${SUFFIX}`)).status, 200);
      const meta = await request("GET", "/api/assets/meta");
      assert.strictEqual(meta.json.canManage, false);
      assert.deepStrictEqual(meta.json.options, { roles: [], users: [] }, "picker options only for managers");
      assert.strictEqual((await request("POST", "/api/assets", mobil("Denied"))).status, 403);
    });

    await test("create Mobil (Sewa, custom role recipients) and Gudang (Milik, default)", async () => {
      as(MANAGER);
      const meta = await request("GET", "/api/assets/meta");
      assert.strictEqual(meta.json.canManage, true);
      assert.ok(!meta.json.options.roles.some((r) => r.name === "super_admin"), "super_admin not offered");
      assert.ok(!meta.json.options.users.some((u) => (u.roles || []).includes("super_admin")), "super admins not offered");
      const car = await request("POST", "/api/assets", mobil("PT Maju", { recipient_mode: "custom", recipients: { roles: ["finance"], users: [] } }));
      assert.strictEqual(car.status, 201, JSON.stringify(car.json));
      assert.strictEqual(car.json.asset.plate_no, "B 9001 TST");
      assert.strictEqual(car.json.asset.label, `PT Maju ${SUFFIX} - Mobil`);
      assert.strictEqual(car.json.asset.due_status, "reminder");
      assert.strictEqual(car.json.asset.days_left, 8);
      assert.deepStrictEqual(car.json.asset.recipients.roles.map((r) => r.name), ["finance"]);
      ids.car = car.json.asset.id;
      const wh = await request("POST", "/api/assets", gudang("CV Prima", { ownership: "milik", start_date: "", end_date: "" }));
      assert.strictEqual(wh.status, 201, JSON.stringify(wh.json));
      assert.strictEqual(wh.json.asset.plate_no, null, "Gudang has no No Pol");
      assert.strictEqual(wh.json.asset.due_status, "owned");
      ids.owned = wh.json.asset.id;
      const audit = await lastAudit("asset.created", ids.car);
      assert.strictEqual(audit.module, "asset_management");
      assert.strictEqual(audit.after.recipients.roles[0], "finance");
      assert.ok(audit.description.includes(`PT Maju ${SUFFIX} - Mobil`));
    });

    await test("validation: Mobil without No Pol, Sewa without dates, super_admin recipient, empty custom list", async () => {
      as(MANAGER);
      const r1 = await request("POST", "/api/assets", mobil("Bad", { plate_no: "" }));
      assert.deepStrictEqual([r1.status, r1.json.code], [400, "PLATE_INVALID"]);
      const r2 = await request("POST", "/api/assets", gudang("Bad", { end_date: "" }));
      assert.deepStrictEqual([r2.status, r2.json.code], [400, "DATES_REQUIRED"]);
      const r3 = await request("POST", "/api/assets", mobil("Bad", { recipient_mode: "custom", recipients: { roles: ["super_admin"] } }));
      assert.deepStrictEqual([r3.status, r3.json.code], [400, "SUPER_ADMIN_IMPLICIT"]);
      const r4 = await request("POST", "/api/assets", mobil("Bad", { recipient_mode: "custom", recipients: { roles: [], users: [] } }));
      assert.deepStrictEqual([r4.status, r4.json.code], [400, "RECIPIENTS_REQUIRED"]);
      assert.strictEqual(Number((await query("SELECT COUNT(*) AS n FROM assets WHERE vendor_name = ?", [`Bad ${SUFFIX}`]))[0].n), 0);
    });

    await test("default recipients: manager only (403 otherwise), audited", async () => {
      as(FIN);
      assert.strictEqual((await request("PUT", "/api/assets/recipients/default", { roles: [], users: [HR.id] })).status, 403);
      as(MANAGER);
      const r = await request("PUT", "/api/assets/recipients/default", { roles: [], users: [HR.id] });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.deepStrictEqual(r.json.recipients.users.map((u) => u.username), ["hr"]);
      const audit = await lastAudit("asset.default_recipients_updated");
      assert.deepStrictEqual(audit.after, { roles: [], users: ["hr"] });
      assert.strictEqual(audit.user_id, MANAGER.id);
    });

    // Window fixtures: H-10 (default → hr), H-7 (custom user operational), H-11 / H-6 / Milik (never).
    as(MANAGER);
    ids.h10 = (await request("POST", "/api/assets", gudang("Gudang H10"))).json.asset.id;
    ids.h7 = (await request("POST", "/api/assets", mobil("Mobil H7", { plate_no: "B 7 SVN", end_date: day(7), recipient_mode: "custom", recipients: { roles: [], users: [OPS.id] } }))).json.asset.id;
    ids.h11 = (await request("POST", "/api/assets", mobil("Mobil H11", { end_date: day(11) }))).json.asset.id;
    ids.h6 = (await request("POST", "/api/assets", mobil("Mobil H6", { end_date: day(6) }))).json.asset.id;
    ids.milikSoon = (await request("POST", "/api/assets", mobil("Mobil Milik", { ownership: "milik", end_date: day(8) }))).json.asset.id;
    assert.ok(Object.values(ids).every(Boolean), `fixtures: ${JSON.stringify(ids)}`);

    await test("filters + search: type, ownership, due status (with counts), No Pol without spaces", async () => {
      as(FIN);
      const all = await request("GET", `/api/assets?search=${SUFFIX}`);
      assert.strictEqual(all.json.total, 7);
      assert.deepStrictEqual(
        { all: all.json.counts.all, reminder: all.json.counts.reminder, critical: all.json.counts.critical, active: all.json.counts.active },
        { all: 7, reminder: 3, critical: 1, active: 1 }
      );
      const g = await request("GET", `/api/assets?search=${SUFFIX}&type=gudang`);
      assert.deepStrictEqual(g.json.rows.map((r) => r.asset_type), ["gudang", "gudang"]);
      const milik = await request("GET", `/api/assets?search=${SUFFIX}&ownership=milik`);
      assert.strictEqual(milik.json.total, 2);
      const rem = await request("GET", `/api/assets?search=${SUFFIX}&due=reminder`);
      assert.deepStrictEqual(rem.json.rows.map((r) => r.days_left).sort(), [10, 7, 8].sort());
      const crit = await request("GET", `/api/assets?search=${SUFFIX}&due=critical`);
      assert.deepStrictEqual(crit.json.rows.map((r) => r.id), [ids.h6]);
      const plate = await request("GET", "/api/assets?search=B7SVN");
      assert.deepStrictEqual(plate.json.rows.map((r) => r.id), [ids.h7], "No Pol search ignores spaces");
      assert.strictEqual((await request("GET", "/api/assets?due=soon")).status, 400);
    });

    console.log("Reminders: window, slots, idempotency");
    await test("10:00 WIB slot: only Sewa H-10…H-7, to the asset's recipients + Super Admins", async () => {
      await lr.generate({ slot: "10:00", now: at("10:00") });
      const sup = (list) => [...new Set([...list, ...superIds])].sort((a, b) => a - b);
      assert.deepStrictEqual(await recipientsOf(ids.car, "10:00"), sup([FIN.id]), "H-8 custom role finance");
      assert.deepStrictEqual(await recipientsOf(ids.h10, "10:00"), sup([HR.id]), "H-10 default list (hr)");
      assert.deepStrictEqual(await recipientsOf(ids.h7, "10:00"), sup([OPS.id]), "H-7 custom user operational");
      for (const k of ["h11", "h6", "milikSoon", "owned"]) assert.deepStrictEqual(await recipientsOf(ids[k], "10:00"), [], k);
      const [row] = await query("SELECT reminder_day, reminder_date, DATE_FORMAT(due_date, '%Y-%m-%d') AS due FROM asset_lease_reminders WHERE asset_id = ? AND user_id = ? AND slot = '10:00'", [ids.car, FIN.id]);
      assert.deepStrictEqual([Number(row.reminder_day), row.due], [8, day(8)]);
    });

    await test("idempotent: re-running a slot and 3 concurrent workers never duplicate", async () => {
      const before = Number((await query("SELECT COUNT(*) AS n FROM asset_lease_reminders WHERE asset_id IN (?)", [[ids.car, ids.h10, ids.h7]]))[0].n);
      const again = await lr.generate({ slot: "10:00", now: at("10:20") });
      assert.strictEqual(again.created, 0, "same slot again creates nothing");
      await Promise.all([1, 2, 3].map(() => lr.generate({ slot: "12:00", now: at("12:00") })));
      const dup = await query(
        `SELECT asset_id, user_id, slot, COUNT(*) AS n FROM asset_lease_reminders WHERE asset_id IN (?) GROUP BY asset_id, user_id, slot HAVING n > 1`,
        [[ids.car, ids.h10, ids.h7]]
      );
      assert.deepStrictEqual(dup, []);
      const after = Number((await query("SELECT COUNT(*) AS n FROM asset_lease_reminders WHERE asset_id IN (?)", [[ids.car, ids.h10, ids.h7]]))[0].n);
      assert.strictEqual(after, before * 2, "exactly one 12:00 row per 10:00 row");
    });

    await test("login trigger: one 'login' reminder for that user only (twice = once)", async () => {
      assert.ok((await lr.onLogin(FIN.id, at("12:30"))) >= 1);
      assert.strictEqual(await lr.onLogin(FIN.id, at("12:40")), 0);
      assert.deepStrictEqual(await recipientsOf(ids.car, "login"), [FIN.id]);
      assert.deepStrictEqual(await recipientsOf(ids.h10, "login"), [], "hr has not signed in");
    });

    await test("listActive: one item per asset (latest slot), only for recipients", async () => {
      const fin = await lr.listActive(FIN.id, at("12:45"));
      assert.deepStrictEqual(fin.map((r) => r.asset_id), [ids.car]);
      assert.strictEqual(fin[0].slot, "login", "latest row of the asset");
      assert.deepStrictEqual([fin[0].days_left, fin[0].source, fin[0].unread, fin[0].plate_no], [8, "system", true, "B 9001 TST"]);
      assert.deepStrictEqual((await lr.listActive(HR.id, at("12:45"))).map((r) => r.asset_id), [ids.h10]);
      assert.deepStrictEqual((await lr.listActive(OPS.id, at("12:45"))).map((r) => r.asset_id), [ids.h7]);
      assert.deepStrictEqual(await lr.listActive(MANAGER.id, at("12:45")), [], "manager is not a recipient");
      const sa = await lr.listActive(SA.id, at("12:45"));
      assert.deepStrictEqual(sa.map((r) => r.asset_id).sort(), [ids.car, ids.h10, ids.h7].sort(), "Super Admin sees every reminder");
      assert.deepStrictEqual(sa.map((r) => r.days_left), [7, 8, 10], "closest due first");
    });

    await test("close (×): hidden for that user only, asset unchanged; next slot shows it again", async () => {
      const [assetBefore] = await query("SELECT * FROM assets WHERE id = ?", [ids.car]);
      const fin = await lr.listActive(FIN.id, at("13:00"));
      as(FIN);
      const r = await request("POST", `/api/lease-reminders/${fin[0].id}/dismiss`);
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.ok(r.json.closed >= 3, "login + 10:00 + 12:00 closed together");
      assert.deepStrictEqual(await lr.listActive(FIN.id, at("13:05")), []);
      assert.strictEqual((await lr.listActive(SA.id, at("13:05"))).length, 3, "other recipients still see it");
      const [assetAfter] = await query("SELECT * FROM assets WHERE id = ?", [ids.car]);
      assert.deepStrictEqual(assetAfter, assetBefore, "asset master data untouched");
      const again = await request("POST", `/api/lease-reminders/${fin[0].id}/dismiss`);
      assert.deepStrictEqual([again.status, again.json.closed], [200, 0], "closing twice is harmless");
      as(HR);
      assert.strictEqual((await request("POST", `/api/lease-reminders/${fin[0].id}/dismiss`)).status, 404, "someone else's reminder");
      // 15:00 WIB: a new reminder appears for finance.
      await lr.generate({ slot: "15:00", now: at("15:00") });
      const later = await lr.listActive(FIN.id, at("15:05"));
      assert.deepStrictEqual([later.length, later[0] && later[0].slot, later[0] && later[0].unread], [1, "15:00", true]);
    });

    await test("HTTP list + mark read; recipient change applies immediately", async () => {
      as(FIN);
      const list = await request("GET", "/api/lease-reminders");
      assert.strictEqual(list.status, 200);
      const mine = list.json.reminders.filter((r) => r.asset_id === ids.car);
      assert.strictEqual(mine.length, 1);
      assert.strictEqual((await request("POST", "/api/lease-reminders/read", { ids: [mine[0].id] })).status, 200);
      const after = (await request("GET", "/api/lease-reminders")).json.reminders.find((r) => r.asset_id === ids.car);
      assert.strictEqual(after.unread, false);
      // Move the car to hr only → finance no longer sees it.
      as(MANAGER);
      const upd = await request("PUT", `/api/assets/${ids.car}`, mobil("PT Maju", { recipient_mode: "custom", recipients: { roles: ["hr"], users: [] } }));
      assert.strictEqual(upd.status, 200, JSON.stringify(upd.json));
      as(FIN);
      assert.ok(!(await request("GET", "/api/lease-reminders")).json.reminders.some((r) => r.asset_id === ids.car));
      const audit = await lastAudit("asset.updated", ids.car);
      assert.ok(audit.details.fields.includes("recipients"), JSON.stringify(audit.details));
      assert.deepStrictEqual(audit.before.recipients.roles, ["finance"]);
      assert.deepStrictEqual(audit.after.recipients.roles, ["hr"]);
    });

    await test("moving the end date out of the window drops the reminder; delete cascades + audit", async () => {
      as(MANAGER);
      await request("PUT", `/api/assets/${ids.h7}`, mobil("Mobil H7", { plate_no: "B 7 SVN", end_date: day(30), recipient_mode: "custom", recipients: { roles: [], users: [OPS.id] } }));
      assert.deepStrictEqual(await lr.listActive(OPS.id, at("15:10")), []);
      const del = await request("DELETE", `/api/assets/${ids.h10}`);
      assert.strictEqual(del.status, 200);
      assert.strictEqual(Number((await query("SELECT COUNT(*) AS n FROM asset_lease_reminders WHERE asset_id = ?", [ids.h10]))[0].n), 0);
      const audit = await lastAudit("asset.deleted", ids.h10);
      assert.ok(audit.description.includes(`Gudang H10 ${SUFFIX} - Gudang`));
      as(FIN);
      assert.strictEqual((await request("DELETE", `/api/assets/${ids.h7}`)).status, 403);
    });
  } finally {
    await query("DELETE FROM assets WHERE vendor_name LIKE ?", [`%${SUFFIX}%`]);
    await svc.setDefaultRecipients({ roles: originalDefault.roles.map((r) => r.name), users: originalDefault.users.map((u) => u.id) });
    await new Promise((r) => server.close(r));
    lr.stopScheduler();
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
