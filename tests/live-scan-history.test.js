"use strict";

/**
 * Integration test (local DB, no server): Scan Resi 3PL → History
 * (GET /api/loader-scan/history, /history/export) through the real router with
 * the permission middleware, the leader hub scope and the audit trail.
 *
 *   node tests/live-scan-history.test.js        (needs migrations 014, 027, 028)
 *
 * Scans always land on today, so the past days are written straight into
 * temporary batches of two temporary Master Data wilayah ("ZZ Riwayat …").
 * Everything this test creates is removed at the end; audit rows stay.
 */

const http = require("http");
const assert = require("assert");
const express = require("express");
const XLSX = require("xlsx");
const { query, pool } = require("../server/db");
const { requirePermission } = require("../server/modulePermissions");
const scan = require("../server/loader/scan");
const esbuild = require("esbuild");
const path = require("path");

// The browser's delete plan (src/lib/loaderScan.ts), run against the real endpoints.
const L = (() => {
  const out = esbuild.buildSync({ entryPoints: [path.join(__dirname, "../src/lib/loaderScan.ts")], bundle: true, platform: "node", format: "cjs", write: false, target: "node14", logLevel: "silent" });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
})();

const TODAY = scan.jakartaDate();
const day = (n) => {
  const d = new Date(`${TODAY}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

let currentUser = null;
const app = express();
app.use((req, _res, next) => {
  req.user = currentUser;
  next();
});
app.use("/api/loader-scan", requirePermission("scan_resi.view"), express.json(), require("../server/routes/loaderScan"));

let base;
function request(method, p, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(`${base}${p}`, { method, headers: payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {} }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try {
          json = JSON.parse(buf.toString("utf8"));
        } catch (_) {
          /* binary */
        }
        resolve({ status: res.statusCode, headers: res.headers, json, buf });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const qs = (o) => Object.entries(o).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
const history = (o) => request("GET", `/api/loader-scan/history?${qs(o)}`);
const lastAudit = async (action) => {
  const [r] = await query("SELECT * FROM storage_audit_logs WHERE action = ? ORDER BY id DESC LIMIT 1", [action]);
  const m = typeof r.metadata === "string" ? JSON.parse(r.metadata) : r.metadata;
  return { row: r, details: m.details || m };
};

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
  console.log("Scan Resi 3PL history (in-process, local DB)\n");

  const [admin] = await query("SELECT id, username, full_name FROM users WHERE username = 'superadmin'");
  const ALL_SCAN = ["scan_resi.view", "scan_resi.scan", "scan_resi.export", "scan_resi.history"];
  const superUser = { id: admin.id, username: admin.username, full_name: admin.full_name, roles: ["super_admin"], permissions: new Set() };
  const operational = { id: admin.id, username: "ops", full_name: "Ops", roles: ["operational"], permissions: new Set(ALL_SCAN) };

  const stamp = Date.now().toString(36);
  const mkWilayah = async (name) => (await query("INSERT INTO master_wilayah (name, name_key) VALUES (?, ?)", [name, name.toLowerCase().replace(/[^a-z0-9]/g, "")])).insertId;
  const mkKota = async (wilayahId, kota) => (await query("INSERT INTO master_wilayah_kota (wilayah_id, kota, kota_key) VALUES (?, ?, ?)", [wilayahId, kota, kota.toLowerCase().replace(/[^a-z0-9]/g, "")])).insertId;
  const W = `ZZ Riwayat ${stamp}`;
  const W2 = `ZZ Riwayat Dua ${stamp}`;
  const wId = await mkWilayah(W);
  const w2Id = await mkWilayah(W2);
  const kotaA = await mkKota(wId, "ZZ Riwayat A");
  const kotaB = await mkKota(wId, "ZZ Riwayat B");
  const kotaC = await mkKota(w2Id, "ZZ Riwayat C");
  const mkUser = async (u) => (await query(
    "INSERT INTO users (username, email, full_name, password_hash, is_active, status) VALUES (?, ?, ?, 'x', 1, 'active')",
    [u, `${u}@example.invalid`, `Leader Hub ${u}`]
  )).insertId;
  const leaderId = await mkUser(`zzhist${stamp}`);
  const leaderNoScopeId = await mkUser(`zzhist0${stamp}`);
  const leaderHub = { id: leaderId, username: `zzhist${stamp}`, full_name: "Leader Hub", roles: ["leader_hub"], permissions: new Set(ALL_SCAN) };
  const leaderNoScope = { ...leaderHub, id: leaderNoScopeId };

  // Resi of this test (12 digits, prefix 993 + a per-run block).
  const block = String(Date.now() % 100000).padStart(5, "0");
  const H = (n) => `993${block}${String(n).padStart(4, "0")}`;
  const mkBatch = async (wilayahId, kotaId, wilayahName, kotaName, opDate, status = "open") =>
    (await query(
      "INSERT INTO loader_scan_batches (wilayah_id, kota_id, wilayah_name, kota_name, op_date, status, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [wilayahId, kotaId, wilayahName, kotaName, opDate, status, admin.id]
    )).insertId;
  const mkItem = async (batchId, resi, at, count = 1) =>
    query("INSERT INTO loader_scan_items (batch_id, resi, scanned_at, last_scanned_at, scanned_by, scan_count) VALUES (?, ?, ?, ?, ?, ?)", [batchId, resi, at, at, admin.id, count]);

  const cleanup = async () => {
    await query("DELETE FROM loader_scan_batches WHERE wilayah_id IN (?, ?)", [wId, w2Id]);
    await query("DELETE FROM users WHERE id IN (?, ?)", [leaderId, leaderNoScopeId]);
    await query("DELETE FROM master_wilayah_kota WHERE wilayah_id IN (?, ?)", [wId, w2Id]);
    await query("DELETE FROM master_wilayah WHERE id IN (?, ?)", [wId, w2Id]);
    await query(`DELETE FROM loader_processed_resi WHERE resi LIKE ?`, [`993${block}%`]);
  };

  try {
    // D-1: W / A (finished) H1 processed, H2, H3 (scanned twice); W2 / C H5.
    // D-5: W / B H4.  D-40: W / A H6 (outside 30 days).
    const bA1 = await mkBatch(wId, kotaA, W, "ZZ Riwayat A", day(-1), "closed");
    await mkItem(bA1, H(1), `${day(-1)} 08:00:00`);
    await mkItem(bA1, H(2), `${day(-1)} 08:05:00`);
    await mkItem(bA1, H(3), `${day(-1)} 08:10:00`, 2);
    const bC1 = await mkBatch(w2Id, kotaC, W2, "ZZ Riwayat C", day(-1));
    await mkItem(bC1, H(5), `${day(-1)} 09:00:00`);
    const bB5 = await mkBatch(wId, kotaB, W, "ZZ Riwayat B", day(-5));
    await mkItem(bB5, H(4), `${day(-5)} 10:00:00`);
    const bA40 = await mkBatch(wId, kotaA, W, "ZZ Riwayat A", day(-40));
    await mkItem(bA40, H(6), `${day(-40)} 10:00:00`);
    await scan.markProcessed([{ resi: H(1), data: { Partner: "SICEPAT", Kota_Tujuan: "Kab. Ciamis", "No HP Penerima": "0812" } }], { userId: admin.id, mode: "file", job: "histjob", templateName: "TPL hist.xlsx" });
    await query("INSERT INTO user_scan_scope (user_id, wilayah_id, kota_ids) VALUES (?, ?, ?)", [leaderId, wId, String(kotaA)]);

    currentUser = superUser;

    await test("a past day (yesterday) for one wilayah: rows newest first with date, wilayah, cabang, operator, state; summary", async () => {
      const r = await history({ dateFrom: day(-1), dateTo: day(-1), wilayahId: wId });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.deepStrictEqual(r.json.items.map((i) => i.resi), [H(3), H(2), H(1)]);
      assert.deepStrictEqual(r.json.summary, { total: 3, processed: 1, unprocessed: 2, rescanned: 1, batches: 1 });
      const h1 = r.json.items.find((i) => i.resi === H(1));
      assert.deepStrictEqual(
        [h1.date, h1.wilayah, h1.cabang, h1.batchStatus, h1.state, h1.scannedBy, h1.processedTemplate],
        [day(-1), W, "ZZ Riwayat A", "closed", "processed", admin.full_name, "TPL hist.xlsx"]
      );
      assert.ok(!("data" in h1), "template columns only travel in the export");
      assert.strictEqual(r.json.today, TODAY);
    });

    await test("date range: last 7 days = both cabang of W; D-40 only when the range reaches it; one date = that day", async () => {
      let r = await history({ dateFrom: day(-6), dateTo: TODAY, wilayahId: wId });
      assert.deepStrictEqual(r.json.items.map((i) => i.resi), [H(3), H(2), H(1), H(4)], "date desc, then time desc");
      assert.strictEqual(r.json.summary.batches, 2);
      r = await history({ dateFrom: day(-45), dateTo: TODAY, wilayahId: wId });
      assert.ok(r.json.items.some((i) => i.resi === H(6)));
      r = await history({ dateFrom: day(-5), wilayahId: wId });
      assert.deepStrictEqual(r.json.items.map((i) => i.resi), [H(4)]);
      r = await history({ wilayahId: wId });
      assert.deepStrictEqual([r.json.total, r.json.items.length], [0, 0], "no date → today only");
    });

    await test("filters: cabang, status (processed / unprocessed / scanned again), resi search; summary ignores the status", async () => {
      const range = { dateFrom: day(-6), dateTo: TODAY, wilayahId: wId };
      let r = await history({ ...range, kotaId: kotaB });
      assert.deepStrictEqual(r.json.items.map((i) => i.resi), [H(4)]);
      r = await history({ ...range, status: "processed" });
      assert.deepStrictEqual([r.json.items.map((i) => i.resi), r.json.total, r.json.summary.total], [[H(1)], 1, 4]);
      r = await history({ ...range, status: "unprocessed" });
      assert.deepStrictEqual(r.json.items.map((i) => i.resi), [H(3), H(2), H(4)]);
      r = await history({ ...range, status: "rescanned" });
      assert.deepStrictEqual(r.json.items.map((i) => [i.resi, i.scanCount]), [[H(3), 2]]);
      r = await history({ dateFrom: day(-6), dateTo: TODAY, q: ` ${H(5).slice(-6)} ` });
      assert.deepStrictEqual(r.json.items.map((i) => [i.resi, i.wilayah]), [[H(5), W2]], "search across every wilayah");
    });

    await test("paging: pageSize 2 → page 2 holds the rest", async () => {
      const r = await history({ dateFrom: day(-6), dateTo: TODAY, wilayahId: wId, pageSize: 2, page: 2 });
      assert.deepStrictEqual([r.json.total, r.json.page, r.json.items.map((i) => i.resi)], [4, 2, [H(1), H(4)]]);
    });

    await test("bad ranges → 400: start after end, more than 92 days, invalid date", async () => {
      let r = await history({ dateFrom: day(-1), dateTo: day(-2) });
      assert.deepStrictEqual([r.status, r.json.code], [400, "DATE_RANGE"]);
      r = await history({ dateFrom: day(-92), dateTo: TODAY });
      assert.deepStrictEqual([r.status, r.json.code], [400, "DATE_RANGE_TOO_LONG"]);
      r = await history({ dateFrom: day(-91), dateTo: TODAY });
      assert.strictEqual(r.status, 200, "92 days is the limit");
      r = await history({ dateFrom: "2026-02-30" });
      assert.deepStrictEqual([r.status, r.json.code], [400, "DATE_INVALID"]);
    });

    await test("a scan of today shows in today's history right away (same data as the scan page)", async () => {
      const s = await request("POST", "/api/loader-scan/scan", { wilayahId: wId, kotaId: kotaA, resi: [H(7)] });
      assert.strictEqual(s.status, 200, JSON.stringify(s.json));
      const r = await history({ wilayahId: wId });
      assert.deepStrictEqual(r.json.items.map((i) => [i.resi, i.date, i.state]), [[H(7), TODAY, "unprocessed"]]);
    });

    await test("export: TEMPLATE 3PL Sheet1 of the filter (all pages), template data, phones empty; file name; audited", async () => {
      const r = await request("GET", `/api/loader-scan/history/export?${qs({ dateFrom: day(-6), dateTo: day(-1), wilayahId: wId, kotaId: kotaA })}`);
      assert.strictEqual(r.status, 200, r.buf.toString("utf8").slice(0, 200));
      const disp = decodeURIComponent(/filename\*=UTF-8''([^;]+)/.exec(r.headers["content-disposition"])[1]);
      assert.strictEqual(disp, `3PL Riwayat ${day(-6)} sd ${day(-1)} ${W} ZZ Riwayat A.xlsx`);
      const wb = XLSX.read(r.buf, { type: "buffer" });
      const aoa = XLSX.utils.sheet_to_json(wb.Sheets.Sheet1, { header: 1, defval: "" });
      assert.deepStrictEqual(aoa[0], scan.TEMPLATE_HEADERS.slice());
      const col = (h) => scan.TEMPLATE_HEADERS.indexOf(h);
      assert.deepStrictEqual(aoa.slice(1).map((x) => String(x[0])), [H(3), H(2), H(1)]);
      const h1 = aoa.find((x) => String(x[0]) === H(1));
      assert.deepStrictEqual([h1[col("Partner")], h1[col("Kota_Tujuan")], h1[col("No HP Penerima")]], ["SICEPAT", "Kab. Ciamis", ""]);
      const a = await lastAudit("loader.scan_history_exported");
      assert.deepStrictEqual(
        [a.details.date_from, a.details.date_to, a.details.wilayah, a.details.cabang, a.details.status, a.details.rows],
        [day(-6), day(-1), W, "ZZ Riwayat A", "all", 3]
      );
    });

    await test("operational role with history: every wilayah (no scope), past dates included", async () => {
      currentUser = operational;
      const r = await history({ dateFrom: day(-6), dateTo: day(-1), q: `993${block}` });
      assert.deepStrictEqual(r.json.items.map((i) => i.resi).sort(), [H(1), H(2), H(3), H(4), H(5)]);
    });

    await test("leader hub (scope W / cabang A) given history: only A — never B or W2, also when the filter asks for W2", async () => {
      currentUser = leaderHub;
      let r = await history({ dateFrom: day(-6), dateTo: day(-1) });
      assert.deepStrictEqual(r.json.items.map((i) => i.resi), [H(3), H(2), H(1)]);
      r = await history({ dateFrom: day(-6), dateTo: day(-1), wilayahId: w2Id });
      assert.deepStrictEqual([r.status, r.json.total], [200, 0], "filter outside the scope matches nothing");
      r = await history({ dateFrom: day(-6), dateTo: day(-1), wilayahId: wId, kotaId: kotaB });
      assert.strictEqual(r.json.total, 0);
      const x = await request("GET", `/api/loader-scan/history/export?${qs({ dateFrom: day(-6), dateTo: day(-1) })}`);
      const rows = XLSX.utils.sheet_to_json(XLSX.read(x.buf, { type: "buffer" }).Sheets.Sheet1, { header: 1 }).slice(1);
      assert.deepStrictEqual(rows.map((row) => String(row[0])).sort(), [H(1), H(2), H(3)], "export narrowed too");
      currentUser = leaderNoScope;
      r = await history({ dateFrom: day(-6), dateTo: day(-1) });
      assert.deepStrictEqual([r.status, r.json.total], [200, 0], "leader hub without wilayah sees nothing");
    });

    await test("permissions: history needs scan_resi.history (+ view); export needs history + export", async () => {
      const as = (perms) => (currentUser = { ...operational, permissions: new Set(perms) });
      const range = qs({ dateFrom: day(-1), dateTo: day(-1) });
      as(["scan_resi.view"]);
      assert.strictEqual((await request("GET", `/api/loader-scan/history?${range}`)).status, 403);
      as(["scan_resi.history"]);
      assert.strictEqual((await request("GET", `/api/loader-scan/history?${range}`)).status, 403, "view still needed");
      as(["scan_resi.view", "scan_resi.history"]);
      assert.strictEqual((await request("GET", `/api/loader-scan/history?${range}`)).status, 200);
      assert.strictEqual((await request("GET", `/api/loader-scan/history/export?${range}`)).status, 403, "export key needed");
      as(["scan_resi.view", "scan_resi.export"]);
      assert.strictEqual((await request("GET", `/api/loader-scan/history/export?${range}`)).status, 403, "history key needed");
      as(["scan_resi.view", "scan_resi.history", "scan_resi.export"]);
      assert.strictEqual((await request("GET", `/api/loader-scan/history/export?${range}`)).status, 200);
    });

    /** What the history page does: plan per batch + kind, then the per-batch delete endpoints. */
    const deleteFromHistory = async (rows, can) => {
      const plan = L.planHistoryDelete(rows, can);
      const out = { deleted: 0, skipped: plan.skipped, statuses: [] };
      for (const c of plan.calls) {
        const r = await request("POST", `/api/loader-scan/batches/${c.batchId}/delete-${c.kind}`, { itemIds: c.itemIds });
        out.statuses.push(r.status);
        if (r.status === 200) {
          out.deleted += r.json.deleted;
          out.skipped += r.json.skipped;
        }
      }
      return out;
    };
    const rowsOf = async (filter) => (await history({ dateFrom: day(-45), dateTo: TODAY, wilayahId: wId, ...filter })).json.items;

    await test("history delete: leader hub cannot delete in a cabang outside the scope (403); nothing removed", async () => {
      currentUser = superUser;
      const b = (await rowsOf({ kotaId: kotaB })).find((i) => i.resi === H(4));
      currentUser = { ...leaderHub, permissions: new Set([...ALL_SCAN, "scan_resi.delete", "scan_resi.delete_unprocessed"]) };
      const r = await deleteFromHistory([b], { processed: true, unprocessed: true });
      assert.deepStrictEqual([r.statuses, r.deleted], [[403], 0]);
      currentUser = superUser;
      assert.ok((await rowsOf({ kotaId: kotaB })).some((i) => i.resi === H(4)), "H4 still there");
    });

    await test("history delete: only delete_unprocessed → processed rows skipped; rows of two dates / cabang go in one action; audited", async () => {
      currentUser = superUser;
      const pick = (await rowsOf({})).filter((i) => [H(1), H(2), H(4)].includes(i.resi));
      assert.strictEqual(pick.length, 3);
      currentUser = { ...operational, permissions: new Set([...ALL_SCAN, "scan_resi.delete_unprocessed"]) };
      const r = await deleteFromHistory(pick, { processed: false, unprocessed: true });
      assert.deepStrictEqual([r.statuses, r.deleted, r.skipped], [[200, 200], 2, 1], "H2 (D-1, A) + H4 (D-5, B); H1 processed skipped");
      const a = await lastAudit("loader.scan_unprocessed_deleted");
      assert.strictEqual(a.details.all, false);
      currentUser = superUser;
      const left = (await rowsOf({})).map((i) => i.resi);
      assert.ok(!left.includes(H(2)) && !left.includes(H(4)) && left.includes(H(1)), left.join());
    });

    await test("history delete: processed row with scan_resi.delete; the processed mark stays; the list + summary follow", async () => {
      currentUser = superUser;
      const h1 = (await rowsOf({})).find((i) => i.resi === H(1));
      const r = await deleteFromHistory([h1], { processed: true, unprocessed: false });
      assert.deepStrictEqual([r.statuses, r.deleted], [[200], 1]);
      const after = await history({ dateFrom: day(-1), dateTo: day(-1), wilayahId: wId });
      assert.deepStrictEqual([after.json.items.map((i) => i.resi), after.json.summary.processed], [[H(3)], 0]);
      assert.strictEqual((await query("SELECT COUNT(*) AS n FROM loader_processed_resi WHERE resi = ?", [H(1)]))[0].n, 1, "Loader history kept");
    });

    // "Hapus semua": POST /history/delete with the filter (every page). Left now:
    // H3 (W/A D-1, unprocessed), H5 (W2/C D-1), H6 (W/A D-40), H7 (W/A today).
    const deleteAll = (filter) => request("POST", "/api/loader-scan/history/delete", filter);
    const left = async () => {
      currentUser = superUser;
      return (await history({ dateFrom: day(-45), dateTo: TODAY, q: `993${block}`, pageSize: 200 })).json.items.map((i) => i.resi).sort();
    };

    const DEL_ALL = [...ALL_SCAN, "scan_resi.history_delete_all"];

    await test("hapus semua: needs scan_resi.history AND scan_resi.history_delete_all (403 otherwise, also with both per-kind delete keys)", async () => {
      const range = { dateFrom: day(-45), dateTo: TODAY };
      currentUser = { ...operational, permissions: new Set([...ALL_SCAN, "scan_resi.delete", "scan_resi.delete_unprocessed"]) };
      assert.strictEqual((await deleteAll(range)).status, 403, "per-kind delete keys are not enough");
      currentUser = { ...operational, permissions: new Set(["scan_resi.view", "scan_resi.history_delete_all"]) };
      assert.strictEqual((await deleteAll(range)).status, 403, "no history key");
      assert.deepStrictEqual(await left(), [H(3), H(5), H(6), H(7)]);
    });

    await test("hapus semua: bad range → 400 (same checks as the list)", async () => {
      currentUser = superUser;
      const r = await deleteAll({ dateFrom: day(-1), dateTo: day(-2) });
      assert.deepStrictEqual([r.status, r.json.code], [400, "DATE_RANGE"]);
    });

    await test("hapus semua: leader hub (scope W / A) removes only its cabang — a W2 filter or no wilayah never reaches W2", async () => {
      currentUser = { ...leaderHub, permissions: new Set(DEL_ALL) };
      let r = await deleteAll({ dateFrom: day(-1), dateTo: day(-1), wilayahId: w2Id });
      assert.deepStrictEqual([r.status, r.json.deleted], [200, 0], "W2 is outside the scope");
      r = await deleteAll({ dateFrom: day(-1), dateTo: day(-1) });
      assert.deepStrictEqual([r.status, r.json.deleted, r.json.unprocessed, r.json.batches], [200, 1, 1, 1], JSON.stringify(r.json));
      assert.deepStrictEqual(await left(), [H(5), H(6), H(7)], "H3 gone, H5 (W2) stays");
    });

    await test("hapus semua: status tab 'Belum diproses' over every page + date → only those go; audited with the filter", async () => {
      await scan.markProcessed([{ resi: H(6), data: {} }], { userId: admin.id, mode: "file", job: "histjob", templateName: "TPL hist.xlsx" });
      currentUser = { ...operational, permissions: new Set(DEL_ALL) };
      const r = await deleteAll({ dateFrom: day(-45), dateTo: TODAY, status: "unprocessed", q: `993${block}`, pageSize: 1, page: 1 });
      assert.deepStrictEqual([r.status, r.json.deleted, r.json.skipped, r.json.batches], [200, 2, 0, 2], JSON.stringify(r.json));
      assert.deepStrictEqual(await left(), [H(6)], "H5 + H7 gone (two dates, two wilayah); H6 processed stays");
      const a = await lastAudit("loader.scan_history_deleted");
      assert.deepStrictEqual(
        [a.details.date_from, a.details.date_to, a.details.status, a.details.q, a.details.deleted, a.details.unprocessed, a.details.processed, a.details.resi.slice().sort()],
        [day(-45), TODAY, "unprocessed", `993${block}`, 2, 2, 0, [H(5), H(7)]]
      );
    });

    await test("hapus semua: processed rows too with only history + history_delete_all; the Loader mark stays; nothing left → 0, no audit", async () => {
      currentUser = { ...operational, permissions: new Set(DEL_ALL) };
      let r = await deleteAll({ dateFrom: day(-45), dateTo: TODAY, wilayahId: wId });
      assert.deepStrictEqual([r.status, r.json.deleted, r.json.processed], [200, 1, 1]);
      assert.deepStrictEqual(await left(), []);
      assert.strictEqual((await query("SELECT COUNT(*) AS n FROM loader_processed_resi WHERE resi = ?", [H(6)]))[0].n, 1, "Loader history kept");
      const before = (await lastAudit("loader.scan_history_deleted")).row.id;
      currentUser = { ...operational, permissions: new Set(DEL_ALL) };
      r = await deleteAll({ dateFrom: day(-45), dateTo: TODAY, wilayahId: wId });
      assert.deepStrictEqual([r.status, r.json.deleted], [200, 0]);
      assert.strictEqual((await lastAudit("loader.scan_history_deleted")).row.id, before, "no empty audit entry");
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
