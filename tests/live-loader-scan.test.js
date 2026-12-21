"use strict";

/**
 * Integration test (local DB, no server): 3PL Loader → Scan resi through the
 * real routers (server/routes/loaderScan.js + server/routes/loader.js) with
 * the permission middleware and the audit trail.
 *
 *   node tests/live-loader-scan.test.js        (needs migrations 010–014, 027, 028)
 *
 * Flow under test: scan → "not processed"; the Loader Kodepos processes a
 * template with that resi (POST /api/loader/process, the real route) →
 * "processed". That step uses ./tmp/TEMPLATE 3PL*.xlsx and is skipped when
 * the sample is not there; the rest uses generated resi.
 *
 * Scans always land on today (the server sets the date), so the test works
 * in two temporary Master Data wilayah ("ZZ Uji Scan …") that no real batch
 * uses. They, their batches, the temporary leader hub accounts and the
 * processed-resi rows this test creates are removed; audit rows stay.
 */

const fs = require("fs");
const path = require("path");
const http = require("http");
const assert = require("assert");
const express = require("express");
const XLSX = require("xlsx");
const { query, pool } = require("../server/db");
const { requirePermission } = require("../server/modulePermissions");
const scan = require("../server/loader/scan");
const { wilayahIds } = require("./wilayah-ids");

const DATE = scan.jakartaDate();
const TMP = path.join(__dirname, "..", "tmp");
const SAMPLE = fs.existsSync(TMP) && fs.readdirSync(TMP).find((f) => /^TEMPLATE 3PL.*\.xlsx$/i.test(f));

let currentUser = null;
const app = express();
app.use((req, _res, next) => {
  req.user = currentUser;
  next();
});
app.use("/api/loader-scan", requirePermission("scan_resi.view"), express.json({ limit: "15mb" }), require("../server/routes/loaderScan"));
app.use("/api/loader", requirePermission("loader.view"), express.json({ limit: "30mb" }), require("../server/routes/loader"));
app.use("/api/accounts", express.json(), require("../server/routes/accounts"));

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
  console.log("3PL Loader scan resi (in-process, local DB)\n");

  const [admin] = await query("SELECT id, username, full_name FROM users WHERE username = 'superadmin'");
  const superUser = { id: admin.id, username: admin.username, full_name: admin.full_name, roles: ["super_admin"], permissions: new Set() };
  const viewer = { id: admin.id, username: "viewer", full_name: "Viewer", roles: ["staff"], permissions: new Set(["scan_resi.view"]) };
  const realTasik = await wilayahIds(query, "tasikmalaya", "ciamis");
  const realSubang = await wilayahIds(query, "subang", "kalijati");

  // Temporary wilayah: W (cabang A, B) and W2 (cabang C).
  const stamp = Date.now().toString(36);
  const W_NAME = `ZZ Uji Scan ${stamp}`;
  const mkWilayah = async (name) => (await query("INSERT INTO master_wilayah (name, name_key) VALUES (?, ?)", [name, name.toLowerCase().replace(/[^a-z0-9]/g, "")])).insertId;
  const mkKota = async (wilayahId, kota) => (await query("INSERT INTO master_wilayah_kota (wilayah_id, kota, kota_key) VALUES (?, ?, ?)", [wilayahId, kota, kota.toLowerCase().replace(/[^a-z0-9]/g, "")])).insertId;
  const wId = await mkWilayah(W_NAME);
  const w2Id = await mkWilayah(`ZZ Uji Scan Dua ${stamp}`);
  const kotaA = await mkKota(wId, "ZZ Cabang A");
  const kotaB = await mkKota(wId, "ZZ Cabang B");
  const kotaC = await mkKota(w2Id, "ZZ Cabang C");
  const tasik = { wilayahId: wId, kotaId: kotaA }; // the main context of this test
  const subang = { wilayahId: w2Id, kotaId: kotaC }; // "another wilayah"
  const ctx = { ...tasik, date: DATE };
  const mkUser = async (u) => (await query(
    "INSERT INTO users (username, email, full_name, password_hash, is_active, status) VALUES (?, ?, ?, 'x', 1, 'active')",
    [u, `${u}@example.invalid`, `Leader Hub ${u}`]
  )).insertId;
  const leaderId = await mkUser(`zzkor1${stamp}`);
  const leader2Id = await mkUser(`zzkor2${stamp}`);
  const SCAN_PERMS = ["scan_resi.view", "scan_resi.scan", "scan_resi.export", "scan_resi.delete"];
  const leaderHub = { id: leaderId, username: `zzkor1${stamp}`, full_name: "Leader Hub 1", roles: ["leader_hub"], permissions: new Set(SCAN_PERMS) };
  const leaderHub2 = { id: leader2Id, username: `zzkor2${stamp}`, full_name: "Leader Hub 2", roles: ["leader_hub"], permissions: new Set(SCAN_PERMS) };

  // Resi this test marks as processed: only rows that did not exist before are removed at the end.
  const R1 = "992000000001";
  const R2 = "992000000002";
  const R3 = "992000000003";
  const sample = SAMPLE ? scan.templateRowsFromBuffer(fs.readFileSync(path.join(TMP, SAMPLE))) : [];
  const touched = [R1, R2, R3, ...sample.map((r) => r.resi)];
  const preexisting = new Set((await query(`SELECT resi FROM loader_processed_resi WHERE resi IN (${touched.map(() => "?").join(",")})`, touched)).map((r) => r.resi));
  const cleanup = async () => {
    await query("DELETE FROM loader_scan_batches WHERE wilayah_id IN (?, ?)", [wId, w2Id]);
    await query("DELETE FROM users WHERE id IN (?, ?)", [leaderId, leader2Id]); // scope rows cascade
    await query("DELETE FROM master_wilayah_kota WHERE wilayah_id IN (?, ?)", [wId, w2Id]);
    await query("DELETE FROM master_wilayah WHERE id IN (?, ?)", [wId, w2Id]);
    const mine = touched.filter((r) => !preexisting.has(r));
    for (let i = 0; i < mine.length; i += 500) {
      const chunk = mine.slice(i, i + 500);
      await query(`DELETE FROM loader_processed_resi WHERE resi IN (${chunk.map(() => "?").join(",")})`, chunk);
    }
  };

  try {
    currentUser = superUser;

    await test("options: wilayah → cabang from Master Data (Tasikmalaya has Ciamis, not Kalijati); today + free scope", async () => {
      const r = await request("GET", "/api/loader-scan/options");
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      const t = r.json.wilayah.find((w) => w.id === realTasik.wilayahId);
      assert.ok(t.cabang.some((c) => c.id === realTasik.kotaId && c.name === "Ciamis"));
      assert.ok(!t.cabang.some((c) => c.id === realSubang.kotaId), "Kalijati belongs to Subang");
      assert.deepStrictEqual([r.json.today, r.json.scope], [DATE, { mode: "all" }]);
    });

    await test("scan refused without wilayah, without cabang, or with a cabang of another wilayah — nothing stored", async () => {
      const cases = [
        [{ date: DATE, resi: [R1] }, "WILAYAH_REQUIRED", "Choose a wilayah first."],
        [{ wilayahId: tasik.wilayahId, date: DATE, resi: [R1] }, "CABANG_REQUIRED", "Choose a cabang first."],
        [{ wilayahId: tasik.wilayahId, kotaId: subang.kotaId, date: DATE, resi: [R1] }, "CABANG_MISMATCH", "The selected cabang does not belong to the selected wilayah."],
        [{ wilayahId: 999999, kotaId: tasik.kotaId, date: DATE, resi: [R1] }, "WILAYAH_UNKNOWN", "The selected wilayah does not exist in Master Data."],
      ];
      for (const [body, code, message] of cases) {
        const r = await request("POST", "/api/loader-scan/scan", body);
        assert.deepStrictEqual([r.status, r.json.code, r.json.message], [400, code, message]);
      }
      const s = await request("GET", `/api/loader-scan/batch?wilayahId=${tasik.wilayahId}&date=${DATE}`);
      assert.deepStrictEqual([s.status, s.json.code], [400, "CABANG_REQUIRED"]);
      const d = await request("GET", `/api/loader-scan/batch?wilayahId=${tasik.wilayahId}&kotaId=${tasik.kotaId}&date=2000-02-30`);
      assert.deepStrictEqual([d.status, d.json.code], [400, "DATE_INVALID"]);
      assert.strictEqual((await query("SELECT COUNT(*) AS n FROM loader_scan_batches WHERE wilayah_id IN (?, ?)", [wId, w2Id]))[0].n, 0);
      const none = await request("GET", `/api/loader-scan/batch?wilayahId=${tasik.wilayahId}&kotaId=${tasik.kotaId}&date=${DATE}`);
      assert.deepStrictEqual([none.status, none.json.batch], [200, null]);
    });

    let batchId;
    await test("scan → saved as NOT processed (with wilayah/cabang, time, user) on TODAY even when the client sends another date", async () => {
      const r = await request("POST", "/api/loader-scan/scan", { ...ctx, date: "2000-01-03", resi: [R1, ` ${R2.toLowerCase()} `, R1, "??"] });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      batchId = r.json.batch.id;
      assert.deepStrictEqual(r.json.results.map((x) => [x.resi, x.status, x.processed]), [[R1, "ok", false], [R2, "ok", false], [R1, "duplicate", false], ["??", "invalid", undefined]]);
      assert.strictEqual(r.json.results[2].firstScannedBy, admin.full_name);
      assert.deepStrictEqual(r.json.batch.counts, { total: 2, processed: 0, unprocessed: 2, rescanned: 1 });
      assert.deepStrictEqual([r.json.batch.wilayah, r.json.batch.cabang, r.json.batch.date], [W_NAME, "ZZ Cabang A", DATE]);
      assert.strictEqual((await query("SELECT COUNT(*) AS n FROM loader_scan_batches WHERE op_date = '2000-01-03' AND wilayah_id = ?", [wId]))[0].n, 0, "client date ignored");
      const [row] = await query(
        `SELECT i.scanned_at, i.scanned_by, i.scan_count, b.wilayah_id, b.kota_id FROM loader_scan_items i JOIN loader_scan_batches b ON b.id = i.batch_id
          WHERE i.batch_id = ? AND i.resi = ?`,
        [batchId, R1]
      );
      assert.ok(row.scanned_at, "scan time stored");
      const shownAt = Date.parse(r.json.results[2].firstScannedAt);
      assert.ok(Math.abs(shownAt - Date.now()) < 120000, `scan time is now, not shifted by the time zone: ${r.json.results[2].firstScannedAt}`);
      assert.deepStrictEqual([row.scanned_by, row.scan_count, row.wilayah_id, row.kota_id], [admin.id, 2, tasik.wilayahId, tasik.kotaId]);
      const a = await lastAudit("loader.scan_recorded");
      assert.deepStrictEqual([a.details.ok, a.details.duplicate, a.details.invalid, a.details.cabang], [2, 1, 1, "ZZ Cabang A"]);
      assert.strictEqual(Number(a.row.entity_id), batchId);
    });

    await test("API: a resi must be exactly 12 digits — shorter, longer, letters, symbols are 'invalid' and never stored", async () => {
      const bad = ["99200000000", "9920000000099", "99200000000A", "9920-0000009", "JP9920000000"];
      const r = await request("POST", "/api/loader-scan/scan", { ...ctx, resi: [...bad, " 992000000005 "] });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.deepStrictEqual(r.json.results.map((x) => x.status), [...bad.map(() => "invalid"), "ok"]);
      assert.strictEqual(r.json.results[5].resi, "992000000005", "trimmed");
      const stored = await query(`SELECT resi FROM loader_scan_items WHERE batch_id = ? AND resi IN (${bad.map(() => "?").join(",")})`, [batchId, ...bad]);
      assert.deepStrictEqual(stored, []);
      assert.strictEqual((await lastAudit("loader.scan_recorded")).details.invalid, 5);
      await query("DELETE FROM loader_scan_items WHERE batch_id = ? AND resi = '992000000005'", [batchId]);
    });

    await test("10 scans of one resi at the same moment: exactly one saved, 9 duplicates, nothing lost", async () => {
      const all = await Promise.all(Array.from({ length: 10 }, () => request("POST", "/api/loader-scan/scan", { ...ctx, resi: [R3] })));
      const statuses = all.map((r) => r.json.results[0].status);
      assert.deepStrictEqual([statuses.filter((s) => s === "ok").length, statuses.filter((s) => s === "duplicate").length], [1, 9]);
      const [row] = await query("SELECT COUNT(*) AS n, MAX(scan_count) AS c FROM loader_scan_items WHERE batch_id = ? AND resi = ?", [batchId, R3]);
      assert.deepStrictEqual([Number(row.n), Number(row.c)], [1, 10]);
    });

    await test("Loader Kodepos processes a template with R1 → R1 processed (time, user, template); R2, R3 still not", async () => {
      const out = await scan.markProcessed(
        [{ resi: R1, data: { Partner: "SICEPAT", Berat: 2, Kota_Tujuan: "Kab. Ciamis", "Max X Days (EDD)": 3 } }],
        { userId: admin.id, mode: "file", job: "testjob", templateName: "TEMPLATE 3PL test.xlsx", wilayah: "Tasikmalaya", kota: "Ciamis" }
      );
      assert.deepStrictEqual(out, { marked: 1, scanned: 1 });
      const get = (status) => request("GET", `/api/loader-scan/batches/${batchId}/items?status=${status}`);
      const [all, done, open] = await Promise.all([get("all"), get("processed"), get("unprocessed")]);
      assert.deepStrictEqual([all.json.total, done.json.total, open.json.total], [3, 1, 2]);
      assert.deepStrictEqual(done.json.items.map((i) => [i.resi, i.state, i.processedBy, i.processedTemplate]), [[R1, "processed", admin.full_name, "TEMPLATE 3PL test.xlsx"]]);
      assert.ok(done.json.items[0].processedAt);
      assert.deepStrictEqual(open.json.items.map((i) => [i.resi, i.state]), [[R2, "unprocessed"], [R3, "unprocessed"]]);
      assert.ok(!("data" in all.json.items[0]), "template columns only in the export");
      assert.deepStrictEqual(all.json.batch.counts, { total: 3, processed: 1, unprocessed: 2, rescanned: 2 });
      // A resi processed BEFORE it is scanned is processed right away.
      const again = await request("POST", "/api/loader-scan/scan", { ...ctx, resi: [R1] });
      assert.deepStrictEqual([again.json.results[0].status, again.json.results[0].processed], ["duplicate", true]);
    });

    await test("the real Loader Kodepos route (POST /api/loader/process) marks the scanned template resi processed", async () => {
      if (!SAMPLE) return console.log("        (no ./tmp/TEMPLATE 3PL*.xlsx here — skipped)");
      const tplBuf = fs.readFileSync(path.join(TMP, SAMPLE));
      const [a, b] = sample;
      await request("POST", "/api/loader-scan/scan", { ...ctx, resi: [a.resi, b.resi] });
      let s = await request("GET", `/api/loader-scan/batches/${batchId}/items?status=unprocessed`);
      assert.ok([a.resi, b.resi].every((r) => s.json.items.some((i) => i.resi === r)), "scanned → not processed");
      const recWb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(recWb, XLSX.utils.aoa_to_sheet([["Resi", "No HP Penerima"], ...sample.map((r, i) => [r.resi, `0812${String(3000000 + i)}`])]), "Sheet1");
      const ids = await wilayahIds(query); // Subang / Kalijati has cust IDs
      const r = await request("POST", "/api/loader/process", {
        ...ids,
        template: { name: SAMPLE, data: tplBuf.toString("base64") },
        rechecked: { name: "rechecked.xlsx", data: XLSX.write(recWb, { type: "buffer", bookType: "xlsx" }).toString("base64") },
        acknowledgeWarnings: true,
      });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json && (r.json.message || r.json.code)));
      s = await request("GET", `/api/loader-scan/batches/${batchId}/items?status=processed`);
      for (const x of [a, b]) {
        const it = s.json.items.find((i) => i.resi === x.resi);
        assert.ok(it && it.processedTemplate === SAMPLE, `${x.resi} processed from ${SAMPLE}`);
      }
      const [p] = await query("SELECT mode, row_data FROM loader_processed_resi WHERE resi = ?", [a.resi]);
      assert.strictEqual(p.mode, "file");
      assert.ok(!/No HP/.test(p.row_data) && Object.keys(JSON.parse(p.row_data)).length > 5, "template data kept, phones dropped");
      const audit = await lastAudit("loader.processed");
      assert.strictEqual(audit.details.scan_resi_processed, 2);
      // Back to the generated set for the next tests.
      await query("DELETE FROM loader_scan_items WHERE batch_id = ? AND resi IN (?, ?)", [batchId, a.resi, b.resi]);
    });

    await test("export: Sheet1, the 41 TEMPLATE 3PL columns; processed rows with the template data, phones empty; per filter; audited", async () => {
      const r = await request("GET", `/api/loader-scan/batches/${batchId}/export?status=all`);
      assert.strictEqual(r.status, 200);
      assert.ok(/spreadsheetml/.test(r.headers["content-type"]));
      assert.ok(r.headers["content-disposition"].includes(encodeURIComponent(`3PL ${W_NAME} ZZ Cabang A ${DATE}.xlsx`)));
      const wb = XLSX.read(r.buf, { type: "buffer" });
      assert.deepStrictEqual(wb.SheetNames, ["Sheet1"]);
      const aoa = XLSX.utils.sheet_to_json(wb.Sheets.Sheet1, { header: 1, defval: "" });
      assert.deepStrictEqual(aoa[0], scan.TEMPLATE_HEADERS);
      assert.strictEqual(aoa[0].length, 41);
      const col = (n) => aoa[0].indexOf(n);
      assert.deepStrictEqual(aoa.slice(1).map((x) => x[0]), [R1, R2, R3]);
      assert.deepStrictEqual([aoa[1][col("Berat")], aoa[1][col("Kota_Tujuan")], aoa[1][col("Partner")], aoa[1][col("No HP Penerima")], aoa[1][col("Max X Days (EDD)")]], [2, "Kab. Ciamis", "SICEPAT", "", 3]);
      assert.deepStrictEqual(aoa[2].slice(1), new Array(40).fill(""), "not processed: only Resi");
      const open = XLSX.read((await request("GET", `/api/loader-scan/batches/${batchId}/export?status=unprocessed`)).buf, { type: "buffer" });
      assert.deepStrictEqual(XLSX.utils.sheet_to_json(open.Sheets.Sheet1, { header: 1 }).slice(1).map((x) => x[0]), [R2, R3]);
      const a = await lastAudit("loader.scan_exported");
      assert.deepStrictEqual([a.details.status, a.details.rows], ["unprocessed", 2]);
    });

    await test("finish: scans locked (409) until reopened; both audited with the counts", async () => {
      let r = await request("POST", `/api/loader-scan/batches/${batchId}/close`);
      assert.deepStrictEqual([r.status, r.json.batch.status, r.json.batch.closedBy], [200, "closed", admin.full_name]);
      let a = await lastAudit("loader.scan_closed");
      assert.deepStrictEqual([a.details.scanned, a.details.processed, a.details.unprocessed], [3, 1, 2]);
      r = await request("POST", "/api/loader-scan/scan", { ...ctx, resi: ["992000000004"] });
      assert.deepStrictEqual([r.status, r.json.code], [409, "BATCH_CLOSED"]);
      r = await request("POST", `/api/loader-scan/batches/${batchId}/reopen`);
      assert.deepStrictEqual([r.status, r.json.batch.status], [200, "open"]);
      a = await lastAudit("loader.scan_reopened");
      assert.strictEqual(Number(a.row.entity_id), batchId);
    });

    await test("recorded cabang voices: GET /sounds lists kartini.mp3, the file is served as audio; '../' and unknown → 404; no permission → 403", async () => {
      const { config } = require("../server/config");
      const os = require("os");
      const keep = config.scanSounds.dir;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scan-sounds-live-"));
      const bytes = Buffer.from("ID3-fake-recording-of-kartini");
      fs.writeFileSync(path.join(dir, "kartini.mp3"), bytes);
      config.scanSounds.dir = dir;
      try {
        currentUser = viewer;
        const list = await request("GET", "/api/loader-scan/sounds");
        assert.strictEqual(list.status, 200);
        assert.deepStrictEqual(Object.keys(list.json.sounds), ["kartini"]);
        const file = await request("GET", list.json.sounds.kartini);
        assert.strictEqual(file.status, 200);
        assert.ok(String(file.headers["content-type"]).startsWith("audio/mpeg"), file.headers["content-type"]);
        assert.ok(file.buf.equals(bytes));
        // A new recording shows up without a restart.
        fs.writeFileSync(path.join(dir, "Subang Barat.wav"), bytes);
        assert.deepStrictEqual(Object.keys((await request("GET", "/api/loader-scan/sounds")).json.sounds).sort(), ["kartini", "subang-barat"]);
        for (const bad of ["/api/loader-scan/sounds/..%2F..%2Fpackage.json", "/api/loader-scan/sounds/kalijati.mp3"]) {
          assert.strictEqual((await request("GET", bad)).status, 404, bad);
        }
        currentUser = { ...viewer, permissions: new Set() };
        assert.strictEqual((await request("GET", "/api/loader-scan/sounds")).status, 403);
        assert.strictEqual((await request("GET", list.json.sounds.kartini)).status, 403);
      } finally {
        config.scanSounds.dir = keep;
        currentUser = superUser;
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    await test("Master Data rename of a cabang → the machine-made voice of the old name goes, a person's recording stays", async () => {
      const { config } = require("../server/config");
      const md = require("../server/masterData/service");
      const tts = require("../server/loader/scanSoundsTts");
      const os = require("os");
      const keep = { dir: config.scanSounds.dir, tts: { ...config.scanSounds.tts } };
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scan-sounds-rename-"));
      config.scanSounds.dir = dir;
      // No network in tests: a python that does not exist → making a new voice is skipped quietly.
      Object.assign(config.scanSounds.tts, { auto: true, python: "zz-no-such-python" });
      let kotaId = null;
      try {
        kotaId = (await md.create("wilayah-kota", { wilayah_id: String(wId), kota: "ZZ Suara Lama", aliases: "" }, superUser.id)).id;
        await tts.idle();
        assert.deepStrictEqual(fs.readdirSync(dir), [], "no edge-tts → nothing made, no error");
        fs.writeFileSync(path.join(dir, "zz-suara-lama.mp3"), "old machine voice");
        fs.writeFileSync(path.join(dir, "zz-cabang-a.mp3"), "voice of a cabang still in use");
        fs.writeFileSync(path.join(dir, "zz-rekaman-orang.mp3"), "a person's recording");
        fs.writeFileSync(path.join(dir, tts.MANIFEST), JSON.stringify({ "zz-suara-lama.mp3": {}, "zz-cabang-a.mp3": {} }));
        await md.update("wilayah-kota", kotaId, { wilayah_id: String(wId), kota: "ZZ Suara Baru", aliases: "" }, superUser.id);
        await tts.idle();
        assert.deepStrictEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".mp3")).sort(), ["zz-cabang-a.mp3", "zz-rekaman-orang.mp3"]);
        assert.deepStrictEqual(Object.keys(tts.readManifest(dir)), ["zz-cabang-a.mp3"]);
        // Deleted cabang: its machine-made voice goes too.
        fs.writeFileSync(path.join(dir, "zz-suara-baru.mp3"), "new machine voice");
        fs.writeFileSync(path.join(dir, tts.MANIFEST), JSON.stringify({ "zz-suara-baru.mp3": {}, "zz-cabang-a.mp3": {} }));
        await md.remove("wilayah-kota", kotaId);
        kotaId = null;
        await tts.idle();
        assert.ok(!fs.existsSync(path.join(dir, "zz-suara-baru.mp3")) && fs.existsSync(path.join(dir, "zz-cabang-a.mp3")));
        // SCAN_TTS_AUTO=0 → hooks do nothing.
        config.scanSounds.tts.auto = false;
        fs.writeFileSync(path.join(dir, tts.MANIFEST), JSON.stringify({ "zz-rekaman-orang.mp3": {} }));
        await tts.onCabangRemoved();
        assert.ok(fs.existsSync(path.join(dir, "zz-rekaman-orang.mp3")), "auto off → untouched");
      } finally {
        if (kotaId) await query("DELETE FROM master_wilayah_kota WHERE id = ?", [kotaId]);
        config.scanSounds.dir = keep.dir;
        Object.assign(config.scanSounds.tts, keep.tts);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    await test("delete processed: a not-processed resi is never removed; one processed row; then all processed; counts + audit", async () => {
      const items = (await request("GET", `/api/loader-scan/batches/${batchId}/items?status=all`)).json.items;
      const id = (resi) => items.find((i) => i.resi === resi).id;
      for (const bad of [{ itemIds: [] }, { itemIds: "1,2" }, { itemIds: ["x", 0] }]) {
        const r = await request("POST", `/api/loader-scan/batches/${batchId}/delete-processed`, bad);
        assert.deepStrictEqual([r.status, r.json.code], [400, "ITEMS_REQUIRED"]);
      }
      let r = await request("POST", `/api/loader-scan/batches/${batchId}/delete-processed`, { itemIds: [id(R2), id(R3)] });
      assert.deepStrictEqual([r.status, r.json.deleted, r.json.skipped, r.json.batch.counts.total], [200, 0, 2, 3], "unprocessed kept");
      // R3 gets processed too, then only R1 is deleted (one row)
      await scan.markProcessed([{ resi: R3, data: { Partner: "SICEPAT" } }], { userId: admin.id, mode: "file", job: "testjob2", templateName: "T2.xlsx" });
      r = await request("POST", `/api/loader-scan/batches/${batchId}/delete-processed`, { itemIds: [id(R1)] });
      assert.deepStrictEqual([r.json.deleted, r.json.skipped, r.json.batch.counts], [1, 0, { total: 2, processed: 1, unprocessed: 1, rescanned: 1 }]);
      let a = await lastAudit("loader.scan_items_deleted");
      assert.deepStrictEqual([a.details.deleted, a.details.all, a.details.resi, a.details.remaining], [1, false, [R1], 2]);
      // all processed (R3) — R2 (not processed) stays
      r = await request("POST", `/api/loader-scan/batches/${batchId}/delete-processed`, {});
      assert.deepStrictEqual([r.json.deleted, r.json.batch.counts.total, r.json.batch.counts.processed], [1, 1, 0]);
      a = await lastAudit("loader.scan_items_deleted");
      assert.deepStrictEqual([a.details.all, a.details.resi], [true, [R3]]);
      const left = await query("SELECT resi FROM loader_scan_items WHERE batch_id = ?", [batchId]);
      assert.deepStrictEqual(left.map((x) => x.resi), [R2]);
      const marks = await query("SELECT resi FROM loader_processed_resi WHERE resi IN (?, ?)", [R1, R3]);
      assert.strictEqual(marks.length, 2, "processed marks stay (Loader history)");
      // nothing processed left → nothing deleted, no audit row
      r = await request("POST", `/api/loader-scan/batches/${batchId}/delete-processed`, {});
      assert.deepStrictEqual([r.status, r.json.deleted], [200, 0]);
      // a deleted resi can be scanned again (new row)
      const again = await request("POST", "/api/loader-scan/scan", { ...ctx, resi: [R1] });
      assert.deepStrictEqual([again.json.results[0].status, again.json.results[0].processed], ["ok", true]);
    });

    await test("delete not processed: a processed resi is never removed; one row; then all not processed; counts + audit", async () => {
      // now: R2 (not processed) + R1 (processed, scanned again)
      const R4 = "992000000004";
      await request("POST", "/api/loader-scan/scan", { ...ctx, resi: [R4] });
      const items = (await request("GET", `/api/loader-scan/batches/${batchId}/items?status=all`)).json.items;
      const id = (resi) => items.find((i) => i.resi === resi).id;
      for (const bad of [{ itemIds: [] }, { itemIds: "1,2" }]) {
        const r = await request("POST", `/api/loader-scan/batches/${batchId}/delete-unprocessed`, bad);
        assert.deepStrictEqual([r.status, r.json.code], [400, "ITEMS_REQUIRED"]);
      }
      let r = await request("POST", `/api/loader-scan/batches/${batchId}/delete-unprocessed`, { itemIds: [id(R1)] });
      assert.deepStrictEqual([r.status, r.json.deleted, r.json.skipped, r.json.batch.counts.total], [200, 0, 1, 3], "processed kept");
      r = await request("POST", `/api/loader-scan/batches/${batchId}/delete-unprocessed`, { itemIds: [id(R4)] });
      assert.deepStrictEqual([r.json.deleted, r.json.skipped, r.json.batch.counts.total, r.json.batch.counts.unprocessed], [1, 0, 2, 1]);
      let a = await lastAudit("loader.scan_unprocessed_deleted");
      assert.deepStrictEqual([a.details.deleted, a.details.all, a.details.resi, a.details.remaining], [1, false, [R4], 2]);
      r = await request("POST", `/api/loader-scan/batches/${batchId}/delete-unprocessed`, {});
      assert.deepStrictEqual([r.json.deleted, r.json.batch.counts], [1, { total: 1, processed: 1, unprocessed: 0, rescanned: 0 }]);
      a = await lastAudit("loader.scan_unprocessed_deleted");
      assert.deepStrictEqual([a.details.all, a.details.resi], [true, [R2]]);
      const left = await query("SELECT resi FROM loader_scan_items WHERE batch_id = ?", [batchId]);
      assert.deepStrictEqual(left.map((x) => x.resi), [R1]);
      r = await request("POST", `/api/loader-scan/batches/${batchId}/delete-unprocessed`, {});
      assert.deepStrictEqual([r.status, r.json.deleted], [200, 0]);
    });

    await test("markProcessed never breaks the loader: bad input → 0, no throw", async () => {
      assert.deepStrictEqual(await scan.markProcessed(null), { marked: 0, scanned: 0 });
      assert.deepStrictEqual(await scan.markProcessed([{ resi: "??" }]), { marked: 0, scanned: 0 });
    });

    // --- leader hub: wilayah fixed per account (migration 028) -------------------------
    const leaderScan = (c, resi) => request("POST", "/api/loader-scan/scan", { ...c, resi: [resi] });
    const setScope = (userId, body) => {
      currentUser = superUser;
      return request("PUT", `/api/accounts/${userId}/scan-scope`, body);
    };

    await test("leader hub without wilayah: no options, scan refused (403 SCOPE_MISSING), refusal audited", async () => {
      currentUser = leaderHub;
      const o = await request("GET", "/api/loader-scan/options");
      assert.deepStrictEqual([o.status, o.json.scope, o.json.wilayah], [200, { mode: "missing" }, []]);
      const r = await leaderScan(ctx, "992000000010");
      assert.deepStrictEqual([r.status, r.json.code], [403, "SCOPE_MISSING"]);
      const a = await lastAudit("loader.scan_denied");
      assert.deepStrictEqual([a.details.reason, a.details.wilayah, Number(a.row.user_id || leaderId)], ["SCOPE_MISSING", W_NAME, leaderId]);
    });

    await test("admin sets wilayah W (all cabang) on the account → shown in Account Management, audited", async () => {
      const r = await setScope(leaderId, { wilayahId: wId, kotaIds: [] });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.deepStrictEqual([r.json.scan_scope.wilayahName, r.json.scan_scope.kotaIds], [W_NAME, null]);
      const acc = await request("GET", `/api/accounts/${leaderId}`);
      assert.strictEqual(acc.json.account.scan_scope.wilayahId, wId);
      const a = await lastAudit("account.scan_scope_updated");
      assert.deepStrictEqual([Number(a.row.entity_id), a.details.scope_to], [leaderId, W_NAME]);
    });

    await test("leader hub of W: options = W only (wilayah fixed), may scan any cabang of W, never W2 (403)", async () => {
      currentUser = leaderHub;
      const o = await request("GET", "/api/loader-scan/options");
      assert.deepStrictEqual(o.json.scope, { mode: "scoped", wilayahId: wId, wilayahName: W_NAME, kotaIds: null });
      assert.deepStrictEqual(o.json.wilayah.map((w) => [w.id, w.cabang.map((c) => c.name)]), [[wId, ["ZZ Cabang A", "ZZ Cabang B"]]]);
      assert.strictEqual((await leaderScan({ wilayahId: wId, kotaId: kotaB }, "992000000011")).status, 200);
      const other = await leaderScan(subang, "992000000012");
      assert.deepStrictEqual([other.status, other.json.code, other.json.message], [403, "SCOPE_WILAYAH", "Your account can only scan in its own wilayah."]);
      assert.strictEqual((await request("GET", `/api/loader-scan/batch?wilayahId=${w2Id}&kotaId=${kotaC}`)).status, 403);
      // a batch of W2 (made by an admin) is closed to the leader hub: items, export, finish
      currentUser = superUser;
      const w2 = await leaderScan(subang, "992000000013");
      currentUser = leaderHub;
      for (const [m, u] of [["GET", "items?status=all"], ["GET", "export"], ["POST", "close"], ["POST", "delete-processed"]]) {
        assert.strictEqual((await request(m, `/api/loader-scan/batches/${w2.json.batch.id}/${u}`)).status, 403, u);
      }
    });

    await test("scope narrowed to cabang A: options only A, cabang B → 403 SCOPE_CABANG", async () => {
      assert.strictEqual((await setScope(leaderId, { wilayahId: wId, kotaIds: [kotaA] })).status, 200);
      currentUser = leaderHub;
      const o = await request("GET", "/api/loader-scan/options");
      assert.deepStrictEqual(o.json.wilayah[0].cabang.map((c) => c.id), [kotaA]);
      assert.strictEqual((await leaderScan({ wilayahId: wId, kotaId: kotaA }, "992000000014")).status, 200);
      const r = await leaderScan({ wilayahId: wId, kotaId: kotaB }, "992000000015");
      assert.deepStrictEqual([r.status, r.json.code], [403, "SCOPE_CABANG"]);
    });

    await test("flexible per account: a second leader hub set to W2 scans W2, not W; same role, different wilayah", async () => {
      assert.strictEqual((await setScope(leader2Id, { wilayahId: w2Id })).status, 200);
      currentUser = leaderHub2;
      assert.strictEqual((await leaderScan(subang, "992000000016")).status, 200);
      assert.strictEqual((await leaderScan(ctx, "992000000017")).status, 403);
      currentUser = leaderHub;
      assert.strictEqual((await leaderScan(ctx, "992000000018")).status, 200);
    });

    await test("scope validation: cabang of another wilayah / unknown wilayah → 400; own account → 403; remove → blocked again", async () => {
      let r = await setScope(leaderId, { wilayahId: wId, kotaIds: [kotaC] });
      assert.deepStrictEqual([r.status, r.json.message], [400, "The selected cabang does not belong to the selected wilayah."]);
      r = await setScope(leaderId, { wilayahId: 999999 });
      assert.strictEqual(r.status, 400);
      currentUser = { ...leaderHub, permissions: new Set([...SCAN_PERMS, "account_management.edit"]) };
      r = await request("PUT", `/api/accounts/${leaderId}/scan-scope`, { wilayahId: w2Id });
      assert.deepStrictEqual([r.status, r.json.message], [403, "You cannot change the scan wilayah of your own account."]);
      r = await setScope(leaderId, { wilayahId: null });
      assert.deepStrictEqual([r.status, r.json.scan_scope], [200, null]);
      assert.strictEqual((await lastAudit("account.scan_scope_updated")).details.scope_to, null);
      currentUser = leaderHub;
      assert.strictEqual((await leaderScan(ctx, "992000000019")).json.code, "SCOPE_MISSING");
      // the same account acting without the leader hub role is not limited
      currentUser = { ...leaderHub, roles: ["operational"] };
      assert.strictEqual((await leaderScan(subang, "992000000020")).status, 200);
    });

    await test("permissions: view only → status yes, scan / finish / export 403; no view → 403", async () => {
      currentUser = viewer;
      assert.strictEqual((await request("GET", `/api/loader-scan/batch?wilayahId=${tasik.wilayahId}&kotaId=${tasik.kotaId}&date=${DATE}`)).status, 200);
      assert.strictEqual((await request("GET", `/api/loader-scan/batches/${batchId}/items?status=all`)).status, 200);
      assert.strictEqual((await request("POST", "/api/loader-scan/scan", { ...ctx, resi: ["992000000099"] })).status, 403);
      assert.strictEqual((await request("POST", `/api/loader-scan/batches/${batchId}/close`)).status, 403);
      assert.strictEqual((await request("GET", `/api/loader-scan/batches/${batchId}/export`)).status, 403);
      currentUser = { ...viewer, permissions: new Set(["scan_resi.view", "scan_resi.export"]) };
      assert.strictEqual((await request("GET", `/api/loader-scan/batches/${batchId}/export`)).status, 200);
      assert.strictEqual((await request("POST", `/api/loader-scan/batches/${batchId}/delete-processed`, {})).status, 403);
      currentUser = { ...viewer, permissions: new Set(["scan_resi.view", "scan_resi.delete"]) };
      assert.strictEqual((await request("POST", `/api/loader-scan/batches/${batchId}/delete-processed`, {})).status, 200);
      assert.strictEqual((await request("POST", `/api/loader-scan/batches/${batchId}/delete-unprocessed`, {})).status, 403, "delete ≠ delete_unprocessed");
      currentUser = { ...viewer, permissions: new Set(["scan_resi.view", "scan_resi.delete_unprocessed"]) };
      assert.strictEqual((await request("POST", `/api/loader-scan/batches/${batchId}/delete-unprocessed`, {})).status, 200);
      assert.strictEqual((await request("POST", `/api/loader-scan/batches/${batchId}/delete-processed`, {})).status, 403);
      currentUser = { ...viewer, permissions: new Set(["loader.view"]) };
      assert.strictEqual((await request("GET", "/api/loader-scan/options")).status, 403);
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

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
