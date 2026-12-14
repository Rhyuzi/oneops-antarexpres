"use strict";

/**
 * Integration test — Ops SLA Check (migration 023), local DB, the real router
 * with the permission gate of server/index.js.
 *   permissions; import (raw body, damaged resi, older export never overwrites);
 *   list first (waiting) → check; statuses by date; Garut vs Tasikmalaya;
 *   gerai; import onto a list; audit; delete rights.
 * Test resi start with 99000; lists, imports and resi are removed at the end.
 *
 *   node tests/live-ops.test.js
 */

const http = require("http");
const assert = require("assert");
const express = require("express");
const { query, pool } = require("../server/db");
const { requirePermission } = require("../server/modulePermissions");
const { PERMISSION_KEYS } = require("../server/permissionRegistry");
const R = require("../server/ops/rules");

let user = null;
const app = express();
app.use("/api/ops", (req, _res, next) => { req.user = user; next(); }, requirePermission("ops.view"), require("../server/routes/ops"));
let port;
function request(method, url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const req = http.request({ port, method, path: `/api/ops${url}`, headers: { ...(payload ? { "Content-Type": Buffer.isBuffer(body) ? "application/octet-stream" : "application/json", "Content-Length": payload.length } : {}), ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const SA = { id: 1, username: "superadmin", roles: ["super_admin"], permissions: new Set(PERMISSION_KEYS) };
const OPS = { id: 5, username: "operational", roles: ["operational"], permissions: new Set(["ops.view", "ops.check"]) };
const VIEWER = { id: 3, username: "finance", roles: ["finance"], permissions: new Set(["ops.view"]) };
const NONE = { id: 4, username: "hr", roles: ["hr"], permissions: new Set() };

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { if ((await fn()) === "skip") { console.log(`  skip  ${name} (this database holds other ops data)`); return; } passed++; console.log(`  ok    ${name}`); } catch (err) { failed++; console.log(`  FAIL  ${name}\n        ${err.message}`); }
}
const lastAudit = async (action) => {
  const [row] = await query("SELECT metadata FROM storage_audit_logs WHERE action = ? ORDER BY id DESC LIMIT 1", [action]);
  return row ? (typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata) : null;
};
const lists = [];
async function cleanup() {
  if (lists.length) await query(`DELETE FROM ops_sessions WHERE id IN (${lists.join(",")})`);
  await query("DELETE FROM ops_resi WHERE resi_key LIKE '99000%'");
  await query("DELETE FROM ops_imports WHERE file_name LIKE 'zztest%'");
}

const TODAY = R.todayWib();
const us = (iso) => { const [y, m, d] = iso.split("-").map(Number); return `${m}/${d}/${y}`; };
const HEAD = "No Resi,Nama Penerima Barang,Perwakilan,Tujuan Kota,Tujuan Kecamatan,Last Status,Final Status Public,Over SLA (External),Tgl. Over SLA (External),Gerai Terakhir";
/** One LPB line of an export made on `day` whose SLA is `sla` on that day. */
const line = (resi, sla, { code = "GRT", kota = "Kab. Garut", gerai = "Garut Sortation", final = "", day = TODAY } = {}) =>
  [resi, "RAHASIA", code, kota, "Leles", final || "ANT", final, sla, us(R.addDays(day, -sla)), gerai].join(",");
const csv = (lines) => Buffer.from([HEAD, ...lines].join("\r\n"));
const importCsv = (lines, name = "zztest lpb.csv", q = "") => request("POST", `/import${q}`, csv(lines), { "X-File-Name": encodeURIComponent(name) });

(async () => {
  const server = app.listen(0);
  port = server.address().port;
  await cleanup();
  const wil = Object.fromEntries((await query("SELECT id, dest_code FROM master_wilayah")).map((w) => [w.dest_code, Number(w.id)]));
  const hub = Object.fromEntries((await query("SELECT id, hub FROM loader_hub_kota")).map((h) => [h.hub, Number(h.id)]));
  const newList = async (body) => { const r = await request("POST", "/sessions", body); if (r.status === 201) lists.push(Number(r.json.session.id)); return r; };
  let list;

  await test("permissions: no ops.view 403; view cannot create / add / check / import; ops.check cannot import", async () => {
    user = NONE;
    assert.strictEqual((await request("GET", "/meta")).status, 403);
    user = VIEWER;
    const m = (await request("GET", "/meta")).json;
    assert.deepStrictEqual([m.canCheck, m.canImport, m.today], [false, false, TODAY]);
    for (const [method, url] of [["POST", "/sessions"], ["POST", "/sessions/1/items"], ["POST", "/sessions/1/check"], ["DELETE", "/sessions/1"]]) assert.strictEqual((await request(method, url, {})).status, 403, url);
    user = OPS;
    assert.strictEqual((await importCsv([line("9900000001", 0)])).status, 403);
  });
  await test("import LPB: saved per resi with the export date, damaged resi skipped, no names stored, audit", async () => {
    user = SA;
    const r = await importCsv([
      line("9900000001", 0), line("9900000002", 1), line("9900000003", 2), line("9900000004", -1), line("9900000005", -2), line("9900000006", -3),
      line("9900000007", 3), line("9900000008", -4), line("9900000009", 0, { code: "TSI", kota: "Kota Tasikmalaya" }), line("9900000010", 1, { final: "DLV" }),
      line("9900000011", 0, { gerai: "Garut Cikelet LM" }), line("4.68936E+11", 0), "9900000012,RAHASIA,GRT,Kab. Garut,Leles,ANT,,NULL,,Garut Sortation",
    ]);
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.deepStrictEqual([r.json.result.total, r.json.result.saved, r.json.result.invalid, r.json.result.snapshotDate], [13, 12, 1, TODAY]);
    const [row] = await query("SELECT * FROM ops_resi WHERE resi_key = '9900000005'");
    assert.deepStrictEqual([row.perwakilan, row.due_date, row.over_sla, row.snapshot_date], ["GRT", R.addDays(TODAY, 2), -2, TODAY]);
    assert.ok(!JSON.stringify(row).includes("RAHASIA"));
    const a = await lastAudit("ops.imported");
    assert.deepStrictEqual([a.module, a.details.saved, a.details.file], ["ops", 12, "zztest lpb.csv"]);
  });
  await test("an older export never overwrites newer data; the same or a newer one does", async () => {
    const old = R.addDays(TODAY, -5);
    await importCsv([line("9900000002", 0, { day: old, gerai: "Jakarta Sortation" })], "zztest old.csv");
    let [row] = await query("SELECT gerai_terakhir, snapshot_date, due_date FROM ops_resi WHERE resi_key = '9900000002'");
    assert.deepStrictEqual([row.gerai_terakhir, row.snapshot_date, row.due_date], ["Garut Sortation", TODAY, R.addDays(TODAY, -1)]);
    await importCsv([line("9900000002", 1, { gerai: "Garut Tarogong LM" })], "zztest new.csv");
    [row] = await query("SELECT gerai_terakhir FROM ops_resi WHERE resi_key = '9900000002'");
    assert.strictEqual(row.gerai_terakhir, "Garut Tarogong LM");
  });
  await test("step 1: list for Garut; pasted resi wait on the list, nothing is checked yet", async () => {
    user = OPS;
    assert.strictEqual((await newList({})).json.code, "WILAYAH_REQUIRED");
    assert.strictEqual((await newList({ wilayah_id: wil.GRT, hub_id: hub["Tasikmalaya Mangkubumi LM"] })).json.code, "HUB_INVALID");
    assert.strictEqual((await newList({ wilayah_id: wil.GRT, reference_date: "2026-02-31" })).json.code, "DATE_INVALID");
    const s = await newList({ wilayah_id: wil.GRT });
    assert.strictEqual(s.status, 201, JSON.stringify(s.json));
    list = Number(s.json.session.id);
    assert.strictEqual((await request("POST", `/sessions/${list}/check`, {})).json.code, "LIST_EMPTY");
    const r = (await request("POST", `/sessions/${list}/items`, { resi: "9900000001 9900000002\n009900000003,9900000003;9900000004 9900000005 9900000006 9900000007 9900000008 9900000009 9900000010 9900000012 9900099999 salah" })).json;
    assert.deepStrictEqual([r.added, r.duplicates, r.invalid], [12, 1, ["salah"]]);
    const d = (await request("GET", `/sessions/${list}`)).json;
    assert.deepStrictEqual([d.summary.total, d.summary.waiting], [12, 12]);
  });
  await test("step 2: must deliver (0, 1, 2), can be pending (-1, -2, -3), outside range, Tasikmalaya = mismatch, finished, unknown; audit", async () => {
    const r = (await request("POST", `/sessions/${list}/check`, {})).json;
    assert.deepStrictEqual(r.counts, { must_deliver: 3, can_pending: 3, out_of_range: 2, mismatch: 1, done: 1, incomplete: 1, not_found: 1 });
    assert.deepStrictEqual([r.referenceDate, r.checked, r.item], [TODAY, 12, null]);
    const d = (await request("GET", `/sessions/${list}?pageSize=200`)).json;
    const by = Object.fromEntries(d.items.map((i) => [R.resiKey(i.resi).slice(-2), [i.status, i.sla, i.reason]]));
    assert.deepStrictEqual(by, {
      "01": ["must_deliver", 0, null], "02": ["must_deliver", 1, null], "03": ["must_deliver", 2, null],
      "04": ["can_pending", -1, null], "05": ["can_pending", -2, null], "06": ["can_pending", -3, null],
      "07": ["out_of_range", 3, "late"], "08": ["out_of_range", -4, "early"], "09": ["mismatch", 0, "wilayah"],
      10: ["done", 1, null], 12: ["incomplete", null, "no_sla"], 99: ["not_found", null, null],
    });
    assert.strictEqual(d.items.find((i) => i.status === "mismatch").resi_place, "Tasikmalaya");
    assert.strictEqual((await request("GET", `/sessions/${list}?status=mismatch`)).json.total, 1);
    const a = await lastAudit("ops.checked");
    assert.deepStrictEqual([a.module, a.details.place, a.details.checked, a.details.mismatch], ["ops", "Garut", 12, 1]);
  });
  await test("one resi: only that one is checked and its result comes back", async () => {
    await request("POST", `/sessions/${list}/items`, { resi: "9900000011" });
    const r = (await request("POST", `/sessions/${list}/check`, { keys: ["009900000011"] })).json;
    assert.deepStrictEqual([r.checked, r.counts, r.item.status, r.item.sla], [1, { must_deliver: 1 }, "must_deliver", 0]);
  });
  await test("gerai chosen: a resi held by another gerai is a mismatch; another reference date moves the SLA", async () => {
    const s = await newList({ wilayah_id: wil.GRT, hub_id: hub["Garut Tarogong LM"], reference_date: R.addDays(TODAY, 2) });
    const id = s.json.session.id;
    await request("POST", `/sessions/${id}/items`, { resi: "9900000011 9900000005 9900000001" });
    await request("POST", `/sessions/${id}/check`, {});
    const items = (await request("GET", `/sessions/${id}`)).json.items;
    const of = (x) => { const i = items.find((y) => y.resi.endsWith(x)); return [i.status, i.sla, i.reason]; };
    assert.deepStrictEqual([of("11"), of("05"), of("01")], [["mismatch", 2, "hub"], ["must_deliver", 0, null], ["must_deliver", 2, null]]);
  });
  await test("import onto a list: open resi only; a plain resi list adds all and needs a list", async () => {
    user = SA;
    const id = (await newList({ wilayah_id: wil.GRT })).json.session.id;
    let r = (await importCsv([line("9900000021", 0), line("9900000022", -1), line("9900000023", 0, { final: "DLV" })], "zztest list.csv", `?sessionId=${id}`)).json.result;
    assert.deepStrictEqual([r.saved, r.added, r.finished], [3, 2, 1]);
    const plain = Buffer.from("Resi\n9900000010\n9900000021");
    assert.strictEqual((await request("POST", "/import", plain, { "X-File-Name": "zztest.csv" })).json.code, "NO_SLA_DATA");
    r = (await request("POST", `/import?sessionId=${id}`, plain, { "X-File-Name": "zztest.csv" })).json.result;
    assert.deepStrictEqual([r.hasData, r.saved, r.added], [false, 0, 1]);
    assert.strictEqual((await request("POST", "/import", plain, { "X-File-Name": "zztest.pdf" })).json.code, "FILE_TYPE");
  });
  await test("delete a list: creator or Super Admin only", async () => {
    user = OPS;
    const notMine = lists[lists.length - 1];
    assert.deepStrictEqual([(await request("DELETE", `/sessions/${notMine}`)).status, (await request("DELETE", `/sessions/${list}`)).status], [403, 200]);
    assert.strictEqual((await query("SELECT COUNT(*) AS n FROM ops_session_items WHERE session_id = ?", [list]))[0].n, 0);
    assert.strictEqual((await request("GET", `/sessions/${list}`)).status, 404);
  });

  await test("delete all imported data: ops.import only; lists stay unless asked, then own (Super Admin: all); audit", async () => {
    // Deletes EVERYTHING: never on a database that holds somebody's imported data or lists.
    const [{ n }] = await query(`SELECT (SELECT COUNT(*) FROM ops_resi WHERE resi_key NOT LIKE '99000%') + (SELECT COUNT(*) FROM ops_sessions WHERE id NOT IN (${lists.join(",")})) AS n`);
    if (Number(n) > 0) return "skip";
    user = OPS;
    assert.strictEqual((await request("DELETE", "/data")).status, 403);
    const own = Number((await newList({ wilayah_id: wil.GRT })).json.session.id);
    await request("POST", `/sessions/${own}/items`, { resi: "9900000001" });
    await request("POST", `/sessions/${own}/check`, {});
    const importer = { ...OPS, permissions: new Set(["ops.view", "ops.import"]) };
    user = importer;
    assert.strictEqual((await request("DELETE", "/data?lists=1")).json.code, "FORBIDDEN");
    let r = (await request("DELETE", "/data")).json;
    assert.ok(r.resi > 0 && r.lists === 0, JSON.stringify(r));
    let m = (await request("GET", "/meta")).json;
    assert.deepStrictEqual([m.dataRows, m.lastImport], [0, null]);
    let d = (await request("GET", `/sessions/${own}`)).json;
    assert.deepStrictEqual([d.items[0].status, d.items[0].sla, d.items[0].due_date], ["must_deliver", 0, null], "result kept without the details");
    assert.strictEqual((await lastAudit("ops.data_deleted")).module, "ops");
    user = { ...OPS, permissions: new Set(["ops.view", "ops.check", "ops.import"]) };
    r = (await request("DELETE", "/data?lists=1")).json;
    assert.ok(r.lists >= 1, "own lists deleted");
    assert.ok((await query("SELECT COUNT(*) AS n FROM ops_sessions"))[0].n > 0, "lists of others stay");
    user = SA;
    await request("DELETE", "/data?lists=1");
    assert.strictEqual((await query("SELECT COUNT(*) AS n FROM ops_sessions"))[0].n, 0);
    return undefined;
  });

  await cleanup();
  server.close();
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async (err) => {
  console.error(err);
  try { await cleanup(); } catch (_) { /* reported above */ }
  process.exit(1);
});
