"use strict";

/**
 * Integration test (local DB, no server): Volume, Tier & Custom Data Analyzer
 * through the real router (/api/volume), the permission middleware, the
 * leader hub scope, the upload queue with the REAL forked worker, dynamic
 * tiers (change → every month recalculated, no reprocessing), chart data,
 * exports with chart images (.xlsx / .pdf) and the audit trail.
 *
 *   node tests/live-volume.test.js        (needs migrations 014, 028, 032)
 *
 * Creates two temporary wilayah ("ZZ Volume …") with their own dest codes and
 * removes everything at the end (snapshots, jobs, presets, users); the tier
 * setting is reset to the default for the run and restored afterwards; audit rows stay.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const zlib = require("zlib");
const assert = require("assert");
const express = require("express");
const ExcelJS = require("exceljs");
const { query, pool } = require("../server/db");
const { config } = require("../server/config");
const { requirePermission } = require("../server/modulePermissions");

// Temp uploads of this run in their own folder (checked for leftovers).
config.volume.tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "axcore-volume-live-"));
config.volume.maxUploadMb = 1; // small limit to test the refusal
config.volume.exportMaxRows = 50;
const queue = require("../server/volume/queue");

let currentUser = null;
const app = express();
app.use((req, _res, next) => {
  req.user = currentUser;
  next();
});
app.use("/api/volume", requirePermission("volume.view"), require("../server/routes/volume"));

let base;
function request(method, p, { json, raw, type } = {}) {
  return new Promise((resolve, reject) => {
    const payload = json !== undefined ? Buffer.from(JSON.stringify(json)) : raw || null;
    const headers = payload ? { "Content-Type": json !== undefined ? "application/json" : type || "application/octet-stream", "Content-Length": payload.length } : {};
    const req = http.request(`${base}${p}`, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        let body = null;
        try {
          body = JSON.parse(buf.toString("utf8"));
        } catch (_) {
          /* binary */
        }
        resolve({ status: res.statusCode, headers: res.headers, json: body, buf });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const qs = (o) => Object.entries(o).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${k}=${encodeURIComponent(typeof v === "object" ? JSON.stringify(v) : v)}`).join("&");
const lastAudit = async (action) => {
  const [r] = await query("SELECT * FROM storage_audit_logs WHERE action = ? ORDER BY id DESC LIMIT 1", [action]);
  if (!r) return null;
  const m = typeof r.metadata === "string" ? JSON.parse(r.metadata) : r.metadata;
  return { row: r, env: m, details: m.details || m };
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

// The LPB export has a "Berat Asli" column: it is in the fixture and must be ignored.
const HEAD = ["No Resi", "Tgl. Transaksi", "Tgl. Manifest", "Pengirim", "Nama Penerima Barang", "Perwakilan", "Asal Kota", "Tujuan Kota", "Zona Tujuan", "Layanan", "Berat", "Berat Asli", "Berat Volume", "Ket. Volume", "Total Biaya", "Gerai Manifest", "Status SLA", "Cod"];
function lpbCsv(rows) {
  const lines = [HEAD.join(",")];
  for (const r of rows) {
    lines.push([r.resi, r.date, r.date, "Pengirim Rahasia", "Penerima Rahasia", r.pw, "Kab. Bogor", r.tujuan || "Kota Tasikmalaya", r.zona || "C", "REGULER", r.berat, 999, r.vol || 0, r.ket || "0x0x0", 10000, r.gerai || "GERAI A", "ONTIME", "N"].join(","));
  }
  return Buffer.from(`${lines.join("\r\n")}\r\n`);
}
async function waitJob(id) {
  for (let i = 0; i < 300; i++) {
    const r = await request("GET", `/api/volume/jobs/${id}`);
    if (r.json && r.json.job && (r.json.job.status === "done" || r.json.job.status === "failed")) return r.json.job;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error("job did not finish");
}
const tmpLeft = () => fs.readdirSync(config.volume.tmpDir).filter((f) => f.startsWith(queue.TEMP_PREFIX));

// Chart images as the browser sends them (base64 PNG for .xlsx, JPEG for .pdf).
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function pngOf(width, height) {
  const chunk = (t, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(t, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height, 0xff);
  for (let y = 0; y < height; y++) raw[y * (width * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const jpegOf = (w, h) => Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 0xff, w >> 8, w & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]), Buffer.from([0xff, 0xd9])]);

async function main() {
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  console.log("Volume, Tier & Custom Data Analyzer (in-process, local DB, real worker)\n");

  const [admin] = await query("SELECT id, username, full_name FROM users WHERE username = 'superadmin'");
  const superUser = { id: admin.id, username: admin.username, full_name: admin.full_name, roles: ["super_admin"], permissions: new Set() };
  const ALL = ["volume.view", "volume.upload", "volume.export", "volume.manage_tiers"];

  const stamp = Date.now().toString(36).slice(-6).toUpperCase();
  const CODE = `Z${stamp}`;
  const CODE2 = `Y${stamp}`;
  const W = `ZZ Volume ${stamp}`;
  const W2 = `ZZ Volume Dua ${stamp}`;
  const mkWilayah = async (name, code) => (await query("INSERT INTO master_wilayah (name, name_key, dest_code) VALUES (?, ?, ?)", [name, name.toLowerCase().replace(/[^a-z0-9]/g, ""), code])).insertId;
  const wId = await mkWilayah(W, CODE);
  const w2Id = await mkWilayah(W2, CODE2);
  const mkUser = async (u) => (await query("INSERT INTO users (username, email, full_name, password_hash, is_active, status) VALUES (?, ?, ?, 'x', 1, 'active')", [u, `${u}@example.invalid`, `Leader ${u}`])).insertId;
  const leaderId = await mkUser(`zzvol${stamp.toLowerCase()}`);
  const leaderNoScopeId = await mkUser(`zzvol0${stamp.toLowerCase()}`);
  await query("INSERT INTO user_scan_scope (user_id, wilayah_id, kota_ids) VALUES (?, ?, NULL)", [leaderId, wId]);
  const leader = { id: leaderId, username: `zzvol${stamp.toLowerCase()}`, full_name: "Leader", roles: ["leader_hub"], permissions: new Set(ALL) };
  const leaderNoScope = { ...leader, id: leaderNoScopeId };
  const viewer = { id: leaderId, username: "viewer", full_name: "Viewer", roles: ["operational"], permissions: new Set(["volume.view"]) };

  // The tier list is one setting for the whole workspace: start from the default, restore at the end.
  const [savedTiers] = await query("SELECT value, updated_by FROM volume_settings WHERE setting_key = 'tiers'");
  await query("DELETE FROM volume_settings WHERE setting_key = 'tiers'");

  const cleanup = async () => {
    await query("DELETE FROM volume_snapshots WHERE wilayah_id IN (?, ?)", [wId, w2Id]);
    await query("DELETE FROM volume_jobs WHERE wilayah_id IN (?, ?) OR user_id IN (?, ?)", [wId, w2Id, leaderId, leaderNoScopeId]);
    await query("DELETE FROM volume_presets WHERE name LIKE ?", [`ZZ ${stamp}%`]);
    await query("DELETE FROM user_scan_scope WHERE user_id IN (?, ?)", [leaderId, leaderNoScopeId]);
    await query("DELETE FROM users WHERE id IN (?, ?)", [leaderId, leaderNoScopeId]);
    await query("DELETE FROM master_wilayah WHERE id IN (?, ?)", [wId, w2Id]);
    await query("DELETE FROM volume_settings WHERE setting_key = 'tiers'");
    if (savedTiers) await query("INSERT INTO volume_settings (setting_key, value, updated_by) VALUES ('tiers', ?, ?)", [savedTiers.value, savedTiers.updated_by]);
  };

  const upload = (buf, o) => request("POST", `/api/volume/uploads?${qs(o)}`, { raw: buf });
  const summary = (o) => request("GET", `/api/volume/summary?${qs(o)}`);
  const snapshotsOf = async () => (await request("GET", `/api/volume/snapshots?wilayahId=${wId}`)).json.snapshots;

  try {
    currentUser = superUser;

    // November: 4 rows (2 kg, 7 kg with volume weight 9, 30 kg, invalid 0) + December 1 row (5 kg).
    const nov1 = lpbCsv([
      { resi: "V1", date: "11/3/2026 08:00", pw: CODE, berat: 2 },
      { resi: "V2", date: "11/4/2026 08:00", pw: CODE, berat: 7, vol: 9, ket: "30x20x15", tujuan: "Kab. Ciamis" },
      { resi: "V3", date: "11/5/2026 08:00", pw: CODE, berat: 30, zona: "D" },
      { resi: "V4", date: "11/6/2026 08:00", pw: CODE, berat: 0 },
      { resi: "V5", date: "12/1/2026 08:00", pw: CODE, berat: 5 },
    ]);
    let firstJob;
    await test("upload (raw body) → 202 queued → the real worker processes it → done; temp file deleted", async () => {
      const r = await upload(nov1, { wilayahId: wId, dateBasis: "transaksi", fileName: "LPB TSI NOV.csv" });
      assert.strictEqual(r.status, 202, JSON.stringify(r.json));
      assert.ok(["queued", "processing"].includes(r.json.job.status));
      firstJob = await waitJob(r.json.job.id);
      assert.strictEqual(firstJob.status, "done", JSON.stringify(firstJob.error));
      assert.strictEqual(firstJob.progress, 100);
      assert.deepStrictEqual(firstJob.summary.periods.map((p) => [p.period, p.rows, p.invalid]), [["2026-11", 4, 1], ["2026-12", 1, 0]]);
      assert.strictEqual(firstJob.summary.counts.invalid, 1);
      await queue._idle();
      assert.deepStrictEqual(tmpLeft(), [], "no temp upload left");
      const [j] = await query("SELECT status, progress_pct, summary FROM volume_jobs WHERE public_id = ?", [firstJob.id]);
      assert.strictEqual(j.status, "done");
      assert.ok(!/Rahasia|V1/.test(j.summary || ""), "job summary holds no row data");
    });

    await test("snapshots (default tiers): tiers + invalid + outside = Grand Total per month; no raw rows / Berat Asli stored", async () => {
      const nov = (await snapshotsOf()).find((s) => s.period === "2026-11");
      assert.deepStrictEqual(nov.tiers, { "tier:1-4": 1, "tier:5": 0, "tier:6-10": 1, "tier:11-20": 0, "tier:21+": 1, t_invalid: 1, t_unmatched: 0 });
      assert.strictEqual(nov.total, 4);
      assert.deepStrictEqual([nov.dateMin, nov.dateMax, nov.fileName], ["2026-11-03", "2026-11-06", "LPB TSI NOV.csv"]);
      const cols = (await query("SHOW COLUMNS FROM volume_aggregates")).map((c) => c.Field);
      assert.ok(!cols.some((c) => /resi|pengirim|penerima|telp|alamat|asli|tier_/i.test(c)), cols.join(","));
      assert.ok(cols.includes("berat"));
      const [{ n }] = await query("SELECT COUNT(*) AS n FROM volume_aggregates a JOIN volume_snapshots s ON s.id = a.snapshot_id WHERE s.wilayah_id = ? AND s.period = '2026-11'", [wId]);
      assert.strictEqual(Number(n), 4, "one aggregate per field combination + Berat");
    });

    await test("pivot: group by tujuan_kota with the measures (resi, Berat, Berat Volume, Total Biaya); totals", async () => {
      const r = await summary({ periodFrom: "2026-11", periodTo: "2026-11", wilayahId: wId, groupBy: "tujuan_kota", metrics: "grand_total,tier:6-10,sum_berat,sum_berat_volume,sum_total_biaya" });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.deepStrictEqual(r.json.rows, [
        { tujuan_kota: "Kota Tasikmalaya", grand_total: 3, "tier:6-10": 0, sum_berat: 32, sum_berat_volume: 0, sum_total_biaya: 30000 },
        { tujuan_kota: "Kab. Ciamis", grand_total: 1, "tier:6-10": 1, sum_berat: 7, sum_berat_volume: 9, sum_total_biaya: 10000 },
      ]);
      assert.deepStrictEqual(r.json.totals, { grand_total: 4, "tier:6-10": 1, sum_berat: 39, sum_berat_volume: 9, sum_total_biaya: 40000 });
      assert.strictEqual(r.json.total, 2);
      assert.ok(!JSON.stringify(r.json).includes("Rahasia"));
    });

    await test("chart data: tier buckets per month, per first field (top + other) and in total — aggregates only", async () => {
      const r = await request("GET", `/api/volume/chart?${qs({ periodFrom: "2026-11", periodTo: "2026-12", wilayahId: wId, groupBy: "period,tujuan_kota" })}`);
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.deepStrictEqual(r.json.tiers.map((t) => t.id), ["1-4", "5", "6-10", "11-20", "21+"]);
      assert.deepStrictEqual(r.json.byPeriod.map((p) => [p.period, p["tier:1-4"], p["tier:5"], p["tier:6-10"], p["tier:21+"], p.t_invalid, p.grand_total]), [["2026-11", 1, 0, 1, 1, 1, 4], ["2026-12", 0, 1, 0, 0, 0, 1]]);
      assert.strictEqual(r.json.byCategory.dim, "tujuan_kota");
      assert.deepStrictEqual(r.json.byCategory.rows.map((x) => [x.tujuan_kota, x.grand_total]), [["Kota Tasikmalaya", 4], ["Kab. Ciamis", 1]]);
      assert.strictEqual(r.json.byCategory.other, null);
      assert.strictEqual(r.json.totals.grand_total, 5);
      const only = await request("GET", `/api/volume/chart?${qs({ periodFrom: "2026-11", wilayahId: wId, groupBy: "period" })}`);
      assert.strictEqual(only.json.byCategory, null, "no bar data without a field other than period");
      assert.strictEqual(only.json.byWilayah, null, "one wilayah: no per-wilayah data");
      assert.ok(!JSON.stringify(r.json).includes("Rahasia"));
    });

    await test("chart data, every wilayah + Periode: per wilayah × month (one scan) + the collective months; chosen measures included", async () => {
      // December only exists in this test's upload, so "every wilayah" stays small.
      const r = await request("GET", `/api/volume/chart?${qs({ periodFrom: "2026-12", periodTo: "2026-12", groupBy: "wilayah,period", metrics: "tiers,grand_total,avg_berat,sum_total_biaya" })}`);
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.deepStrictEqual(r.json.metrics.slice(-3), ["grand_total", "avg_berat", "sum_total_biaya"], "the chosen measures, no Berat Asli");
      const mine = r.json.byWilayah.filter((x) => x.wilayah === W);
      assert.deepStrictEqual(mine.map((x) => [x.period, x["tier:5"], x.grand_total, x.avg_berat]), [["2026-12", 1, 1, 5]]);
      const dec = r.json.byPeriod.find((x) => x.period === "2026-12");
      assert.strictEqual(dec.grand_total, r.json.byWilayah.reduce((a, x) => a + x.grand_total, 0), "collective = sum of the wilayah");
      assert.strictEqual(r.json.totals.grand_total, dec.grand_total);
      assert.strictEqual(r.json.byCategory.dim, "wilayah", "bars: one per wilayah");
    });

    await test("chart data: field 1 × field 2 (Zona × Status SLA) and the Berat histogram (1 kg buckets + invalid)", async () => {
      let r = await request("GET", `/api/volume/chart?${qs({ periodFrom: "2026-11", wilayahId: wId, groupBy: "zona,status_sla", metrics: "grand_total" })}`);
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.deepStrictEqual(r.json.byCross.dims, ["zona", "status_sla"]);
      assert.strictEqual(r.json.byCross.rows.reduce((a, x) => a + x.grand_total, 0), 4, "every November resi in the cross table");
      assert.strictEqual(r.json.byCategory.dim, "zona");
      assert.strictEqual(r.json.byBerat, null);
      r = await request("GET", `/api/volume/chart?${qs({ periodFrom: "2026-11", wilayahId: wId, groupBy: "berat", metrics: "grand_total" })}`);
      // November: 2 kg, 7 kg, 30 kg and one invalid (0) weight.
      assert.deepStrictEqual([r.json.byBerat.invalid, r.json.byBerat.bins.filter((b) => b.grand_total).map((b) => [b.key, b.grand_total])], [1, [["2", 1], ["7", 1], ["30", 1]]]);
      assert.strictEqual(r.json.byBerat.bins.length, 29, "every 1 kg bucket from 1–2 to 29–30 (no gaps)");
      assert.strictEqual(r.json.byCategory, null, "Berat: the histogram, no category bars");
      assert.strictEqual(r.json.byCross, null);
    });

    await test("pivot group tree (≥ 2 fields, WITH ROLLUP): group rows once with subtotals (average exact), rows below; a page starting mid-block repeats its parent", async () => {
      const q = { periodFrom: "2026-11", periodTo: "2026-12", wilayahId: wId, groupBy: "period,tujuan_kota", metrics: "grand_total,avg_berat" };
      let r = await summary(q);
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      const view = (e) => (e.type === "group" ? ["group", e.level, e.value, e.values && e.values.grand_total, e.values && e.values.avg_berat, e.continued] : ["row", e.level, e.row.tujuan_kota, e.row.grand_total, e.row.avg_berat]);
      assert.deepStrictEqual(r.json.entries.map(view), [
        ["group", 0, "2026-11", 4, 13, false],
        ["row", 1, "Kab. Ciamis", 1, 7],
        ["row", 1, "Kota Tasikmalaya", 3, 16],
        ["group", 0, "2026-12", 1, 5, false],
        ["row", 1, "Kota Tasikmalaya", 1, 5],
      ]);
      assert.deepStrictEqual([r.json.total, r.json.rows.length], [5, 3], "group rows take a line of the page; rows = the normal rows");
      r = await summary({ ...q, page: 2, pageSize: 2 });
      assert.deepStrictEqual(r.json.entries.map(view), [["group", 0, "2026-11", null, null, true], ["row", 1, "Kota Tasikmalaya", 3, 16], ["group", 0, "2026-12", 1, 5, false]]);
      r = await summary({ ...q, sort: "grand_total", dir: "desc" });
      assert.deepStrictEqual(r.json.entries.filter((e) => e.type === "row").map((e) => e.row.tujuan_kota), ["Kota Tasikmalaya", "Kab. Ciamis", "Kota Tasikmalaya"], "sorted inside each month");
    });

    await test("tier change (volume.manage_tiers): 1-2, 3, 4, 8+ → every month, the pivot and the charts recalculated at once; audited", async () => {
      let r = await request("PUT", "/api/volume/tiers", { json: { tiers: ["8+", "1-2", "3", "4"] } });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.deepStrictEqual(r.json.tiers.map((t) => t.label), ["1-2 KG", "3 KG", "4 KG", "8+ KG"]);
      const nov = (await snapshotsOf()).find((s) => s.period === "2026-11");
      assert.deepStrictEqual(nov.tiers, { "tier:1-2": 1, "tier:3": 0, "tier:4": 0, "tier:8+": 1, t_invalid: 1, t_unmatched: 1 }, "7 kg is outside the tiers now");
      r = await summary({ periodFrom: "2026-11", periodTo: "2026-12", wilayahId: wId, groupBy: "period", metrics: "tiers,grand_total" });
      assert.deepStrictEqual(r.json.rows.map((x) => [x.period, x["tier:1-2"], x["tier:8+"], x.t_invalid, x.t_unmatched, x.grand_total]), [["2026-11", 1, 1, 1, 1, 4], ["2026-12", 0, 0, 0, 1, 1]]);
      r = await summary({ periodFrom: "2026-11", wilayahId: wId, groupBy: "berat", metrics: "grand_total" });
      assert.deepStrictEqual(r.json.rows.map((x) => [x.berat, x.grand_total]), [["", 1], ["2", 1], ["7", 1], ["30", 1]], "grouped by Berat; invalid = empty");
      r = await request("GET", `/api/volume/chart?${qs({ periodFrom: "2026-11", wilayahId: wId, groupBy: "period" })}`);
      assert.deepStrictEqual(r.json.metrics, ["tier:1-2", "tier:3", "tier:4", "tier:8+", "t_invalid", "t_unmatched", "grand_total"]);
      const opts = (await request("GET", "/api/volume/options")).json;
      assert.deepStrictEqual([opts.tiersDefault, opts.tiers.map((t) => t.id)], [false, ["1-2", "3", "4", "8+"]]);
      assert.deepStrictEqual(opts.metrics.find((m) => m.key === "tier:8+").tier, { id: "8+", label: "8+ KG", min: 8, max: null });
      const a = await lastAudit("volume.tiers_updated");
      assert.deepStrictEqual([a.env.module, a.details.tiers, a.env.before.tiers, a.env.after.tiers], ["volume", "1-2, 3, 4, 8+", "1-4, 5, 6-10, 11-20, 21+", "1-2, 3, 4, 8+"]);
      // An old tier key (a preset saved before the change) is dropped, not an error.
      r = await summary({ periodFrom: "2026-11", wilayahId: wId, groupBy: "period", metrics: "tier:1-4,grand_total" });
      assert.deepStrictEqual([r.status, Object.keys(r.json.rows[0]).sort()], [200, ["grand_total", "period"]]);
    });

    await test("invalid tier lists are refused (overlap, empty, 0, > 100) and change nothing", async () => {
      let r = await request("PUT", "/api/volume/tiers", { json: { tiers: ["1-5", "4-8"] } });
      assert.deepStrictEqual([r.status, r.json.code, r.json.message], [400, "VOLUME_TIERS_INVALID", "Tiers 1-5 and 4-8 overlap."]);
      assert.strictEqual(r.json.details.errors[0].code, "overlap");
      r = await request("PUT", "/api/volume/tiers", { json: { tiers: [] } });
      assert.deepStrictEqual([r.status, r.json.message], [400, "Add at least one tier."]);
      r = await request("PUT", "/api/volume/tiers", { json: { tiers: ["0-3"] } });
      assert.strictEqual(r.json.message, "Tier 0-3: the weight must be more than 0.");
      r = await request("PUT", "/api/volume/tiers", { json: { tiers: Array.from({ length: 101 }, (_, i) => String(i + 1)) } });
      assert.strictEqual(r.json.message, "At most 100 tiers.");
      r = await request("GET", "/api/volume/tiers");
      assert.deepStrictEqual([r.json.tiers.map((t) => t.id), r.json.canManage], [["1-2", "3", "4", "8+"], true]);
    });

    await test("idempotent: the same month uploaded again REPLACES it (no double counting); replaced month audited", async () => {
      const nov2 = lpbCsv([
        { resi: "V1", date: "11/3/2026 08:00", pw: CODE, berat: 2 },
        { resi: "V6", date: "11/9/2026 08:00", pw: CODE, berat: 12 },
      ]);
      for (let round = 0; round < 2; round++) {
        const r = await upload(nov2, { wilayahId: wId, fileName: "LPB TSI NOV v2.csv" });
        const job = await waitJob(r.json.job.id);
        assert.strictEqual(job.status, "done");
        assert.deepStrictEqual(job.summary.replaced.map((x) => [x.period, x.rows]), [["2026-11", round === 0 ? 4 : 2]]);
      }
      const snaps = await snapshotsOf();
      assert.deepStrictEqual(snaps.map((s) => [s.period, s.total]), [["2026-12", 1], ["2026-11", 2]], "December untouched, November = the last file only");
      assert.deepStrictEqual(snaps[1].tiers, { "tier:1-2": 1, "tier:3": 0, "tier:4": 0, "tier:8+": 1, t_invalid: 0, t_unmatched: 0 });
      // Breakdown pagination: page size 1 → 2 pages, newest first; the month range narrows it.
      const p1 = (await request("GET", `/api/volume/snapshots?wilayahId=${wId}&page=1&pageSize=1`)).json;
      const p2 = (await request("GET", `/api/volume/snapshots?wilayahId=${wId}&page=2&pageSize=1`)).json;
      assert.deepStrictEqual([p1.total, p1.pageSize, p1.snapshots.map((x) => x.period), p2.page, p2.snapshots.map((x) => x.period)], [2, 1, ["2026-12"], 2, ["2026-11"]]);
      const far = (await request("GET", `/api/volume/snapshots?wilayahId=${wId}&page=9&pageSize=1`)).json;
      assert.deepStrictEqual([far.page, far.snapshots.map((x) => x.period)], [2, ["2026-11"]], "a page past the end → the last page");
      const asc = (await request("GET", `/api/volume/snapshots?wilayahId=${wId}&sort=period&dir=asc&page=1&pageSize=1`)).json;
      const byTotal = (await request("GET", `/api/volume/snapshots?wilayahId=${wId}&sort=total&dir=desc&page=2&pageSize=1`)).json;
      assert.deepStrictEqual([asc.snapshots.map((x) => x.period), byTotal.snapshots.map((x) => x.period)], [["2026-11"], ["2026-12"]], "sort kept across pages");
      const nov = (await request("GET", `/api/volume/snapshots?wilayahId=${wId}&periodFrom=2026-11&periodTo=2026-11`)).json;
      assert.deepStrictEqual([nov.total, nov.snapshots.map((x) => x.period)], [1, ["2026-11"]], "month range");
      const [{ n }] = await query("SELECT COUNT(*) AS n FROM volume_snapshots WHERE wilayah_id = ? AND period = '2026-11'", [wId]);
      assert.strictEqual(Number(n), 1);
      const r = await summary({ periodFrom: "2026-11", wilayahId: wId, groupBy: "" });
      assert.strictEqual(r.json.totals.grand_total, 2);
      const a = await lastAudit("volume.period_replaced");
      assert.deepStrictEqual([a.details.period, a.env.before.rows, a.env.after.rows, a.env.module], ["2026-11", 2, 2, "volume"]);
      assert.ok(await lastAudit("volume.upload_processed"));
      await queue._idle();
      assert.deepStrictEqual(tmpLeft(), []);
    });

    await test("wrong wilayah (Perwakilan of another wilayah) → job failed, nothing stored, temp file deleted", async () => {
      const other = lpbCsv([{ resi: "W1", date: "10/3/2026 08:00", pw: CODE2, berat: 1 }]);
      const r = await upload(other, { wilayahId: wId, fileName: "LPB other.csv" });
      const job = await waitJob(r.json.job.id);
      assert.deepStrictEqual([job.status, job.error.code], ["failed", "VOLUME_WILAYAH_MISMATCH"]);
      assert.ok(/perwakilan/.test(job.error.message));
      const [{ n }] = await query("SELECT COUNT(*) AS n FROM volume_snapshots WHERE wilayah_id = ? AND period = '2026-10'", [wId]);
      assert.strictEqual(Number(n), 0);
      assert.strictEqual((await lastAudit("volume.upload_failed")).row.action, "volume.upload_failed");
      await queue._idle();
      assert.deepStrictEqual(tmpLeft(), []);
    });

    await test("refused uploads leave no temp file: too large (413), old .xls, empty, missing columns", async () => {
      let r = await upload(Buffer.alloc(1024 * 1024 + 10, 65), { wilayahId: wId, fileName: "big.csv" });
      assert.deepStrictEqual([r.status, r.json.code], [413, "VOLUME_FILE_TOO_LARGE"]);
      r = await upload(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3, 4]), { wilayahId: wId, fileName: "LPB.xls" });
      assert.deepStrictEqual([r.status, r.json.code], [400, "VOLUME_FORMAT"]);
      r = await upload(Buffer.alloc(0), { wilayahId: wId, fileName: "LPB.csv" });
      assert.strictEqual(r.status, 400);
      r = await upload(Buffer.from("No Resi,Berat\r\n1,2\r\n"), { wilayahId: wId, fileName: "LPB.csv" });
      const job = await waitJob(r.json.job.id);
      assert.deepStrictEqual([job.status, job.error.code], ["failed", "COLUMNS_MISSING"]);
      await queue._idle();
      assert.deepStrictEqual(tmpLeft(), []);
    });

    await test("baseline import is gone (404)", async () => {
      const r = await request("POST", `/api/volume/baseline?wilayahId=${wId}&year=2026`, { raw: Buffer.from("x") });
      assert.strictEqual(r.status, 404);
    });

    await test("presets: every tier chosen → saved as \"tiers\" (follows later tier changes); unknown fields refused; delete; audited", async () => {
      let r = await request("POST", "/api/volume/presets", { json: { name: `ZZ ${stamp} gerai`, groupBy: ["gerai_manifest"], metrics: ["sum_berat", "grand_total"], filters: { zona: ["C"] }, charts: ["combo", "topn", "nope"], shared: true } });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.deepStrictEqual([r.json.preset.groupBy, r.json.preset.metrics, r.json.preset.filters, r.json.preset.shared], [["gerai_manifest"], ["grand_total", "sum_berat"], { zona: ["C"] }, true]);
      assert.deepStrictEqual(r.json.preset.charts, ["combo", "topn"], "the shown charts travel with the preset (unknown types dropped)");
      assert.deepStrictEqual((await lastAudit("volume.preset_saved")).details.charts, ["combo", "topn"]);
      const id = r.json.preset.id;
      r = await request("POST", "/api/volume/presets", { json: { name: `ZZ ${stamp} tiers`, groupBy: ["period"], metrics: ["tier:1-2", "tier:3", "tier:4", "tier:8+", "t_invalid", "t_unmatched", "grand_total"] } });
      assert.deepStrictEqual(r.json.preset.metrics, ["tiers", "grand_total"]);
      r = await request("POST", "/api/volume/presets", { json: { name: `ZZ ${stamp} one`, groupBy: ["period"], metrics: ["tier:8+"] } });
      assert.deepStrictEqual(r.json.preset.metrics, ["tier:8+"]);
      r = await request("POST", "/api/volume/presets", { json: { name: `ZZ ${stamp} bad`, groupBy: ["no_resi"] } });
      assert.deepStrictEqual([r.status, r.json.code], [400, "VOLUME_FIELD_UNKNOWN"]);
      currentUser = viewer; // shared presets are visible, but not deletable by others
      r = await request("GET", "/api/volume/presets");
      assert.ok(r.json.presets.some((p) => p.id === id && !p.mine));
      r = await request("DELETE", `/api/volume/presets/${id}`);
      assert.strictEqual(r.status, 403);
      currentUser = superUser;
      r = await request("DELETE", `/api/volume/presets/${id}`);
      assert.strictEqual(r.status, 200);
      assert.strictEqual((await lastAudit("volume.preset_deleted")).details.name, `ZZ ${stamp} gerai`);
    });

    await test("export .csv: only the chosen fields / metrics / months, tier titles; audited with the tier list", async () => {
      const r = await request("POST", "/api/volume/export", { json: { periodFrom: "2026-11", periodTo: "2026-12", wilayahId: wId, groupBy: ["period"], metrics: ["tier:1-2", "grand_total"], format: "csv", lang: "id" } });
      assert.strictEqual(r.status, 200, r.buf.toString());
      assert.ok(/attachment; filename="AXCore-Volume-ZZVolume.*-2026-11_2026-12\.csv"/.test(r.headers["content-disposition"]), r.headers["content-disposition"]);
      assert.deepStrictEqual(r.buf.toString("utf8").replace(/^\ufeff/, "").trim().split("\r\n"), ["Periode,Nama Bulan,1-2 KG,Jumlah Resi", "2026-11,November,1,2", "2026-12,Desember,0,1"]);
      const a = await lastAudit("volume.exported");
      assert.deepStrictEqual([a.details.format, a.details.rows, a.details.charts, a.details.group_by, a.details.metrics, a.details.tiers], ["csv", 2, 0, ["period"], ["tier:1-2", "grand_total"], "1-2, 3, 4, 8+"]);
    });

    await test("export .xlsx with charts: Pivot + Charts (the PNG images) + Info; audited with the chart titles", async () => {
      const charts = [
        { title: "Resi per tier per month", png: pngOf(1920, 800).toString("base64") },
        { title: "Tier share", png: pngOf(1920, 600).toString("base64") },
      ];
      const r = await request("POST", "/api/volume/export", { json: { periodFrom: "2026-11", periodTo: "2026-12", wilayahId: wId, groupBy: ["period", "tujuan_kota"], metrics: ["tiers", "grand_total"], format: "xlsx", lang: "en", charts } });
      assert.strictEqual(r.status, 200, r.buf.toString().slice(0, 300));
      assert.ok(/\.xlsx"$/.test(r.headers["content-disposition"]));
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(r.buf);
      assert.deepStrictEqual(wb.worksheets.map((w) => w.name), ["Pivot", "Tier breakdown", "Charts", "Info"]);
      const ws = wb.getWorksheet("Pivot");
      // Group tree: Periode = group row (month name next to it, subtotals), Tujuan Kota below it.
      assert.deepStrictEqual(ws.getRow(1).values.slice(1), ["Period / Destination city", "1-2 KG", "3 KG", "4 KG", "8+ KG", "Invalid weight (<=0 / empty)", "Outside the tiers", "Resi count"]);
      assert.deepStrictEqual(ws.getRow(2).values.slice(1), ["2026-11 (November)", 1, 0, 0, 1, 0, 0, 2]);
      assert.deepStrictEqual([ws.getRow(2).font.bold, ws.getRow(3).outlineLevel, ws.getRow(3).getCell(1).alignment.indent], [true, 1, 1]);
      assert.deepStrictEqual(ws.getRow(3).values.slice(1), ["Kota Tasikmalaya", 1, 0, 0, 1, 0, 0, 2]);
      assert.deepStrictEqual(ws.getRow(4).values.slice(1), ["2026-12 (December)", 0, 0, 0, 0, 0, 1, 1]);
      assert.deepStrictEqual(ws.getRow(6).values.slice(1), ["Grand Total", 1, 0, 0, 1, 0, 1, 3]);
      // The monthly breakdown of the same wilayah + months, newest first, with the month names.
      const bt = wb.getWorksheet("Tier breakdown");
      assert.deepStrictEqual([bt.getRow(2).getCell(1).value, bt.getRow(2).getCell(2).value, bt.getRow(3).getCell(1).value, bt.getRow(3).getCell(2).value], ["2026-12", "December", "2026-11", "November"]);
      assert.strictEqual(wb.getWorksheet("Charts").getImages().length, 2);
      const a = await lastAudit("volume.exported");
      assert.deepStrictEqual([a.details.format, a.details.charts, a.details.chart_titles], ["xlsx", 2, ["Resi per tier per month", "Tier share"]]);
      assert.ok(/with 2 chart/.test(a.env.description), a.env.description);
    });

    await test("export .pdf report with charts: summary, chart images (JPEG), table", async () => {
      const charts = [{ title: "Resi per tier per month", jpeg: jpegOf(1920, 800).toString("base64") }];
      const r = await request("POST", "/api/volume/export", { json: { periodFrom: "2026-11", periodTo: "2026-12", wilayahId: wId, groupBy: ["period"], metrics: ["tiers", "grand_total"], format: "pdf", lang: "id", charts } });
      assert.strictEqual(r.status, 200, r.buf.toString().slice(0, 300));
      assert.strictEqual(r.headers["content-type"], "application/pdf");
      const s = r.buf.toString("latin1");
      assert.ok(s.startsWith("%PDF-1.4") && s.trimEnd().endsWith("%%EOF"));
      assert.strictEqual((s.match(/\/Subtype \/Image/g) || []).length, 1);
      assert.ok(/\/Width 1920 \/Height 800/.test(s));
      assert.strictEqual((await lastAudit("volume.exported")).details.format, "pdf");
    });

    await test("chart images are checked: not an image, too many, too big → 400; too many rows refused", async () => {
      const q = { periodFrom: "2026-11", wilayahId: wId, groupBy: ["period"], format: "xlsx" };
      let r = await request("POST", "/api/volume/export", { json: { ...q, charts: [{ title: "x", png: Buffer.from("<svg onload=alert(1)>").toString("base64") }] } });
      assert.deepStrictEqual([r.status, r.json.code], [400, "VOLUME_CHART_INVALID"]);
      r = await request("POST", "/api/volume/export", { json: { ...q, charts: Array.from({ length: 41 }, () => ({ title: "x", png: pngOf(10, 10).toString("base64") })) } });
      assert.deepStrictEqual([r.status, r.json.code], [400, "VOLUME_CHART_INVALID"], "> 40 collective charts");
      r = await request("POST", "/api/volume/export", { json: { ...q, charts: Array.from({ length: 201 }, () => ({ title: "x", section: "wilayah", png: pngOf(10, 10).toString("base64") })) } });
      assert.deepStrictEqual([r.status, r.json.code], [400, "VOLUME_CHART_INVALID"], "> 200 per-wilayah charts");
      r = await request("POST", "/api/volume/export", { json: { ...q, charts: [{ title: "Total", png: pngOf(20, 10).toString("base64") }, ...[1, 2, 3].map((i) => ({ title: `W${i}`, section: "wilayah", png: pngOf(20, 10).toString("base64") }))] } });
      assert.strictEqual(r.status, 200);
      const wbc = new ExcelJS.Workbook();
      await wbc.xlsx.load(r.buf);
      assert.deepStrictEqual([wbc.getWorksheet("Diagram").getImages().length, wbc.getWorksheet("Diagram per Wilayah").getImages().length], [1, 3]);
      r = await request("POST", "/api/volume/export", { json: { ...q, charts: [{ title: "x", png: pngOf(4001, 10).toString("base64") }] } });
      assert.deepStrictEqual([r.status, r.json.code], [400, "VOLUME_CHART_INVALID"]);
      r = await request("POST", "/api/volume/export", { json: { ...q, charts: [{ title: "x", png: "not base64 !!" }] } });
      assert.deepStrictEqual([r.status, r.json.code], [400, "VOLUME_CHART_INVALID"]);
      config.volume.exportMaxRows = 1;
      r = await request("POST", "/api/volume/export", { json: { periodFrom: "2026-11", periodTo: "2026-12", wilayahId: wId, groupBy: ["period"], format: "csv" } });
      config.volume.exportMaxRows = 50;
      assert.deepStrictEqual([r.status, r.json.code], [400, "VOLUME_EXPORT_TOO_MANY"]);
    });

    await test("permissions: view only → upload / export / tier change 403 (canManage false); no volume.view → 403", async () => {
      currentUser = viewer;
      assert.strictEqual((await upload(nov1, { wilayahId: wId })).status, 403);
      assert.strictEqual((await request("POST", "/api/volume/export", { json: { periodFrom: "2026-11" } })).status, 403);
      assert.strictEqual((await request("PUT", "/api/volume/tiers", { json: { tiers: ["1+"] } })).status, 403);
      assert.strictEqual((await request("GET", "/api/volume/tiers")).json.canManage, false);
      assert.strictEqual((await summary({ periodFrom: "2026-11", wilayahId: wId })).status, 200);
      assert.strictEqual((await request("GET", `/api/volume/chart?periodFrom=2026-11&wilayahId=${wId}`)).status, 200);
      currentUser = { ...viewer, permissions: new Set() };
      assert.strictEqual((await summary({ periodFrom: "2026-11" })).status, 403);
      assert.strictEqual((await request("GET", "/api/volume/tiers")).status, 403);
    });

    await test("leader hub: own wilayah only (options, snapshots, pivot + chart forced, upload elsewhere 403); no scope → 403", async () => {
      currentUser = leader;
      let r = await request("GET", "/api/volume/options");
      assert.deepStrictEqual(r.json.wilayah.map((w) => w.id), [wId]);
      assert.strictEqual(r.json.scope.mode, "scoped");
      assert.deepStrictEqual(r.json.limits, { maxUploadMb: 1, exportMaxRows: 50, pdfMaxRows: config.volume.pdfMaxRows, maxTiers: 100, concurrency: config.volume.concurrency });
      assert.strictEqual((await request("GET", "/api/volume/tiers")).json.canManage, true, "leader hub with volume.manage_tiers");
      r = await summary({ periodFrom: "2026-10", periodTo: "2026-12", groupBy: "wilayah" });
      assert.deepStrictEqual(r.json.rows.map((x) => x.wilayah), [W], "forced to the own wilayah");
      r = await summary({ periodFrom: "2026-11", wilayahId: w2Id });
      assert.deepStrictEqual([r.status, r.json.code], [403, "SCOPE_WILAYAH"]);
      r = await request("GET", `/api/volume/chart?periodFrom=2026-11&wilayahId=${w2Id}`);
      assert.deepStrictEqual([r.status, r.json.code], [403, "SCOPE_WILAYAH"]);
      r = await upload(lpbCsv([{ resi: "L1", date: "9/1/2026", pw: CODE2, berat: 1 }]), { wilayahId: w2Id });
      assert.deepStrictEqual([r.status, r.json.code], [403, "SCOPE_WILAYAH"]);
      r = await request("GET", `/api/volume/snapshots?wilayahId=${w2Id}`);
      assert.ok(r.json.snapshots.every((s) => s.wilayahId === wId));
      currentUser = leaderNoScope;
      r = await summary({ periodFrom: "2026-11" });
      assert.deepStrictEqual([r.status, r.json.code], [403, "SCOPE_MISSING"]);
      r = await request("GET", "/api/volume/options");
      assert.deepStrictEqual([r.json.scope.mode, r.json.wilayah], ["missing", []]);
    });

    await test("jobs list: own jobs for a user, every job for a super admin; no other user's job by id", async () => {
      currentUser = superUser;
      const all = (await request("GET", "/api/volume/jobs")).json.jobs;
      assert.ok(all.some((j) => j.id === firstJob.id));
      currentUser = viewer;
      const mine = (await request("GET", "/api/volume/jobs")).json.jobs;
      assert.ok(!mine.some((j) => j.id === firstJob.id));
      assert.strictEqual((await request("GET", `/api/volume/jobs/${firstJob.id}`)).status, 404);
    });
  } finally {
    currentUser = null;
    await queue._idle().catch(() => {});
    await cleanup().catch((e) => console.error("cleanup:", e.message));
    try {
      fs.rmdirSync(config.volume.tmpDir, { recursive: true });
    } catch (_) {
      /* ignore */
    }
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
