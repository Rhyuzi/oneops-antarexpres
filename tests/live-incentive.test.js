"use strict";

/**
 * Integration test — Insentif (migration 019), local DB, in-process router with
 * the same permission gates as server/index.js.
 *   - module permissions: view / export / manage_settings (403)
 *   - settings: validation, save, audit, KPI scheme per wilayah
 *   - KPI file built from the hubs in the DB → calculate / export via HTTP:
 *     areas from master_wilayah (dest code), skipped rows, workbook sheets
 *   - wilayah lookup is live: changing master_wilayah.dest_code changes the result
 *   - with tmp/INSENTIF OKTOBER 2026.xlsx (if present): import its settings,
 *     export, BREAKDOWN INSENTIF TSI equals the sample
 * Original settings and dest codes are restored at the end.
 *
 *   node tests/live-incentive.test.js
 */

const fs = require("fs");
const path = require("path");
const http = require("http");
const assert = require("assert");
const express = require("express");
const XLSX = require("xlsx");
const ExcelJS = require("exceljs");
const { query, pool } = require("../server/db");
const { requirePermission } = require("../server/modulePermissions");
const { PERMISSION_KEYS } = require("../server/permissionRegistry");
const svc = require("../server/incentive/service");

const consoleError = console.error;
console.error = (...args) => { if (!/Bad uncompressed size/.test(String(args[0]))) consoleError(...args); };

let currentUser = null;
const app = express();
app.use((req, _res, next) => { req.user = currentUser; next(); });
app.use("/api/incentive", requirePermission("incentive.view"), express.json({ limit: "30mb" }), require("../server/routes/incentive"));
let base;
function request(method, url, body, { raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(`${base}${url}`, { method, headers: payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {} }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        if (!raw || !String(res.headers["content-type"] || "").includes("spreadsheet")) { try { json = JSON.parse(buf.toString("utf8")); } catch (_) {} }
        resolve({ status: res.statusCode, json, buf, headers: res.headers });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const as = (u) => { currentUser = u; };
const filePayload = (name, buffer) => ({ name, data: buffer.toString("base64") });

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    const r = await fn();
    if (r === "skip") { console.log(`  skip  ${name} (sample not in tmp/)`); return; }
    passed++;
    console.log(`  ok    ${name}`);
  } catch (err) { failed++; console.log(`  FAIL  ${name}\n        ${err.message}`); }
}
const lastAudit = async (action) => {
  const [row] = await query("SELECT * FROM storage_audit_logs WHERE action = ? ORDER BY id DESC LIMIT 1", [action]);
  if (!row) return null;
  const m = typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata;
  return { ...m, user_id: row.user_id };
};

const HEADERS = ["PERIODE", "VENDOR", "GRANULAR_AREA", "VOLUME_SLA_MEET", "VOLUME_SLA_ALL", "SLA_PERFORMANCE", "VOLUME_COD_TF", "VOLUME_COD_ALL", "COD_TRANSFERRED_RATE", "VOLUME_FD", "VOLUME_FD_ALL", "FAILED_DELIVERY_RATE", "VOLUME_BACKLOG", "VOLUME_BACKLOG_ALL", "BACKLOG_RATE", "FILTER_NATIONAL"];
function kpiFile(rows) {
  const ws = XLSX.utils.aoa_to_sheet([HEADERS, ...rows]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Query result");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

async function main() {
  const SA = { id: 1, username: "superadmin", roles: ["super_admin"], permissions: new Set(PERMISSION_KEYS) };
  const VIEWER = { id: 3, username: "finance", roles: ["finance"], permissions: new Set(["incentive.view"]) };
  const NONE = { id: 4, username: "hr", roles: ["hr"], permissions: new Set([]) };

  const original = await svc.settingsView();
  const originalDest = await query("SELECT id, dest_code FROM master_wilayah");
  const lm = (await query("SELECT id, hub, analytic_code, dest_code FROM loader_hub_kota WHERE hub_type = 'LAST MILE' AND dest_code IN ('TSI','GRT') ORDER BY hub")).slice(0, 6);
  const sortation = (await query("SELECT hub, analytic_code FROM loader_hub_kota WHERE hub_type = 'SORTATION' LIMIT 1"))[0];
  const cjr = (await query("SELECT hub, analytic_code FROM loader_hub_kota WHERE hub_type = 'LAST MILE' AND dest_code = 'CJR' LIMIT 1"))[0];
  assert.ok(lm.length >= 4 && sortation && cjr, "seed hubs (migration 012 + DATAHUB import) are needed");
  const tasik = (await query("SELECT id FROM master_wilayah WHERE dest_code = 'TSI'"))[0];
  const garut = (await query("SELECT id FROM master_wilayah WHERE dest_code = 'GRT'"))[0];

  // KPI rows for the DB hubs (code + name as SiCepat writes them) + 1 sortation, 1 Cianjur, 1 unknown.
  const slas = [0.9843, 0.9813, 0.9586, 0.9313, 0.9655, 0.9701];
  const rows = lm.map((h, i) => ["2026-10-01", "1001770 - CV ANTAR JAMA ADIPURA", `${h.analytic_code} - ${h.hub}`, 900, 1000, slas[i], 10, 10, i === 1 ? 0.9999 : 1, 1, 100, i === 2 ? 0.0115 : 0.007, 1, 100, 0.005, "NATIONAL"]);
  rows.push(["2026-10-01", "x", `${sortation.analytic_code} - ${sortation.hub}`, null, null, null, 0, 0, 1, 0, 0, 0, null, null, null, "NATIONAL"]);
  rows.push(["2026-10-01", "x", `${cjr.analytic_code} - ${cjr.hub}`, 970, 1000, 0.97, 1, 1, 1, 0, 10, 0, 0, 10, 0, "NATIONAL"]);
  rows.push(["2026-10-01", "x", "A0000001 - Gerai Tidak Ada LM", 990, 1000, 0.99, 1, 1, 1, 0, 10, 0, 0, 10, 0, "NATIONAL"]);
  const file = filePayload("kpi-test.xlsx", kpiFile(rows));

  const server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  try {
    console.log("Permissions");
    await test("no module → 403; view → settings + calculate, export / save 403", async () => {
      as(NONE);
      assert.strictEqual((await request("GET", "/api/incentive/settings")).status, 403);
      as(VIEWER);
      const s = await request("GET", "/api/incentive/settings");
      assert.strictEqual(s.status, 200);
      assert.deepStrictEqual([s.json.canManage, s.json.canExport], [false, false]);
      assert.ok(s.json.areas.some((a) => a.dest_code === "TSI"), "wilayah from master_wilayah with dest code");
      assert.ok(s.json.hubs.length > 10 && s.json.hubs.every((h) => h.id), "LAST MILE gerai from loader_hub_kota");
      assert.strictEqual((await request("POST", "/api/incentive/calculate", { file })).status, 200);
      assert.strictEqual((await request("POST", "/api/incentive/export", { file })).status, 403);
      assert.strictEqual((await request("PUT", "/api/incentive/settings", {})).status, 403);
      assert.strictEqual((await request("POST", "/api/incentive/settings/import", { file })).status, 403);
    });

    console.log("Settings");
    await test("validation: one coordinator per gerai, unknown gerai, matrix order", async () => {
      as(SA);
      const base0 = { matrix: original.matrix, areas: [], asscordHubIds: [] };
      const twice = await request("PUT", "/api/incentive/settings", { ...base0, coordinators: [{ name: "A - One", hub_ids: [lm[0].id] }, { name: "B - Two", hub_ids: [lm[0].id] }] });
      assert.deepStrictEqual([twice.status, twice.json.code], [400, "HUB_TWICE"]);
      const unknown = await request("PUT", "/api/incentive/settings", { ...base0, coordinators: [], asscordHubIds: [99999999] });
      assert.deepStrictEqual([unknown.status, unknown.json.code], [400, "HUB_UNKNOWN"]);
      const order = await request("PUT", "/api/incentive/settings", { ...base0, coordinators: [], matrix: { ...original.matrix, slaScheme: [{ min: 0.9, amount: 1 }, { min: 0.95, amount: 1 }] } });
      assert.deepStrictEqual([order.status, order.json.code], [400, "MATRIX_ORDER"]);
    });
    await test("save: Tasikmalaya on the KPI matrix, Garut on SLA tiers, 1 coordinator, ASSCORD — audited", async () => {
      as(SA);
      const r = await request("PUT", "/api/incentive/settings", {
        matrix: original.matrix,
        areas: [{ wilayah_id: tasik.id, scheme: "kpi" }, { wilayah_id: garut.id, scheme: "sla" }],
        coordinators: [{ name: "AJA00000001 - Koordinator Test", tier1_min: 0.96, tier1_amount: 150000, tier2_min: 0.95, tier2_amount: 100000, hub_ids: lm.map((h) => h.id) }],
        asscordHubIds: [lm[1].id],
      });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.strictEqual(r.json.coordinators.length, 1);
      assert.deepStrictEqual([r.json.canManage, r.json.canExport], [true, true], "permission flags kept after save");
      assert.deepStrictEqual(r.json.asscordHubIds, [lm[1].id]);
      const audit = await lastAudit("incentive.settings_updated");
      assert.strictEqual(audit.module, "incentive");
      assert.strictEqual(audit.after.coordinators[0].name, "AJA00000001 - Koordinator Test");
      assert.ok(audit.after.kpi_areas.includes("Tasikmalaya"));
    });

    console.log("Calculate + export");
    let calc;
    await test("calculate: areas from master_wilayah, KPI vs SLA scheme, skipped rows with reasons, audited", async () => {
      as(VIEWER);
      const r = await request("POST", "/api/incentive/calculate", { file, period: "OKTOBER 2026" });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      calc = r.json.result;
      assert.strictEqual(r.json.fileName, "INSENTIF OKTOBER 2026.xlsx");
      assert.strictEqual(calc.rawRows, rows.length, "every row read");
      const areas = calc.areas.map((a) => a.area);
      assert.ok(areas.every((a) => ["GARUT", "TASIKMALAYA"].includes(a)), areas.join());
      assert.strictEqual(calc.totals.gerai, lm.length);
      assert.deepStrictEqual(calc.skipped.map((s) => s.reason).sort(), ["no_wilayah", "not_last_mile", "unknown_gerai"]);
      for (const a of calc.areas) {
        assert.strictEqual(a.scheme, a.area === "TASIKMALAYA" ? "kpi" : "sla");
        for (const g of a.gerai) {
          if (a.scheme === "kpi") assert.strictEqual(g.coord, g.kpi.totalFee, g.name);
          else assert.strictEqual(g.coord, g.metrics.sla >= 0.96 ? 1500000 : g.metrics.sla >= 0.95 ? 700000 : 0, g.name);
          if (g.metrics.sla < 0.95) assert.deepStrictEqual([g.cod, g.kpi.gated], [0, true], `${g.name} gate`);
        }
      }
      const withAsscord = calc.areas.flatMap((a) => a.gerai).find((g) => g.hubId === lm[1].id);
      assert.strictEqual(withAsscord.asscord, withAsscord.kpi.sla.fee);
      assert.strictEqual(calc.district.length, 1);
      assert.strictEqual(calc.district[0].gerai.length, lm.length);
      const audit = await lastAudit("incentive.calculated");
      assert.deepStrictEqual([audit.details.file, audit.details.gerai, audit.user_id], ["kpi-test.xlsx", lm.length, VIEWER.id]);
    });
    await test("export (export permission): workbook with the 4 sheet types, same totals, audited", async () => {
      as(SA);
      const r = await request("POST", "/api/incentive/export", { file, period: "OKTOBER 2026" }, { raw: true });
      assert.strictEqual(r.status, 200, r.buf.toString("utf8").slice(0, 200));
      assert.ok(/INSENTIF%20OKTOBER%202026\.xlsx/.test(r.headers["content-disposition"]));
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(r.buf);
      const names = wb.worksheets.map((w) => w.name);
      assert.strictEqual(names[0], "Query result");
      assert.strictEqual(names[1], "INSENTIF");
      assert.strictEqual(names[names.length - 1], "MATRICS");
      assert.ok(names.includes("BREAKDOWN INSENTIF TSI"), names.join());
      const q = wb.getWorksheet("Query result");
      assert.strictEqual(q.rowCount, rows.length + 1, "all rows incl. sortation / Cianjur / unknown");
      const ins = wb.getWorksheet("INSENTIF");
      let total = null;
      ins.eachRow((row) => { if (row.getCell(2).value === "Grand Total") total = row.getCell(5).value; });
      assert.strictEqual(total.result, calc.totals.coord);
      const audit = await lastAudit("incentive.exported");
      assert.strictEqual(audit.details.output, "INSENTIF OKTOBER 2026.xlsx");
    });
    await test("wilayah lookup is live: removing Garut's dest code moves its gerai to 'not calculated'", async () => {
      as(SA);
      await query("UPDATE master_wilayah SET dest_code = NULL WHERE id = ?", [garut.id]);
      try {
        const r = await request("POST", "/api/incentive/calculate", { file });
        assert.ok(!r.json.result.areas.some((a) => a.area === "GARUT"));
        const garutGerai = lm.filter((h) => h.dest_code === "GRT").length;
        assert.strictEqual(r.json.result.skipped.filter((s) => s.reason === "no_wilayah").length, 1 + garutGerai);
      } finally {
        await query("UPDATE master_wilayah SET dest_code = 'GRT' WHERE id = ?", [garut.id]);
      }
    });
    await test("bad input: not Excel / no KPI header → 400 with a code", async () => {
      as(VIEWER);
      const a = await request("POST", "/api/incentive/calculate", { file: { name: "x.pdf", data: "AAAA" } });
      assert.deepStrictEqual([a.status, a.json.code], [400, "FILE_TYPE"]);
      const ws = XLSX.utils.aoa_to_sheet([["A", "B"], [1, 2]]);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "S");
      const b = await request("POST", "/api/incentive/calculate", { file: filePayload("x.xlsx", XLSX.write(wb, { type: "buffer", bookType: "xlsx" })) });
      assert.deepStrictEqual([b.status, b.json.code], [400, "KPI_COLUMNS_MISSING"]);
    });

    console.log("October sample");
    await test("import the sample's settings, export its Query result → BREAKDOWN INSENTIF TSI equals the sample", async () => {
      const sample = path.join(__dirname, "..", "tmp", "INSENTIF OKTOBER 2026.xlsx");
      if (!fs.existsSync(sample)) return "skip";
      const buf = fs.readFileSync(sample);
      as(SA);
      const imp = await request("POST", "/api/incentive/settings/import", { file: filePayload("INSENTIF OKTOBER 2026.xlsx", buf) });
      assert.strictEqual(imp.status, 200, JSON.stringify(imp.json));
      const p = imp.json.proposal;
      assert.strictEqual(p.coordinators.length, 6);
      assert.deepStrictEqual(p.unknownGerai, [], "every gerai of the sample exists in loader_hub_kota");
      assert.strictEqual(p.asscordHubIds.length, 2);
      const save = await request("PUT", "/api/incentive/settings", { matrix: original.matrix, ...p });
      assert.strictEqual(save.status, 200, JSON.stringify(save.json));
      const exp = await request("POST", "/api/incentive/export", { file: filePayload("INSENTIF OKTOBER 2026.xlsx", buf), period: "OKTOBER 2026" }, { raw: true });
      assert.strictEqual(exp.status, 200);
      const ours = XLSX.read(exp.buf, { type: "buffer" });
      const theirs = XLSX.read(buf, { type: "buffer" });
      const rowsOf = (wb, n) => XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, defval: null, range: 2 }).filter((r) => r.some((v) => v !== null));
      assert.deepStrictEqual(rowsOf(ours, "BREAKDOWN INSENTIF TSI"), rowsOf(theirs, "BREAKDOWN INSENTIF TSI"));
      // DISTRIC COORD: same coordinators and gerai, in the same order.
      const coordCol = (wb) => XLSX.utils.sheet_to_json(wb.Sheets.INSENTIF, { header: 1, defval: null }).map((r) => r[9]).filter(Boolean);
      assert.deepStrictEqual(coordCol(ours), coordCol(theirs));
    });
  } finally {
    // Restore the original settings and dest codes.
    await svc.saveSettings({ matrix: original.matrix, areas: original.areas.map((a) => ({ wilayah_id: a.wilayah_id, scheme: a.scheme })), coordinators: original.coordinators, asscordHubIds: original.asscordHubIds }, null);
    for (const w of originalDest) await query("UPDATE master_wilayah SET dest_code = ? WHERE id = ?", [w.dest_code, w.id]);
    await new Promise((r) => server.close(r));
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
