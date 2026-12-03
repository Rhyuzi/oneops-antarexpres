"use strict";

/**
 * Insentif — unit tests (no DB):
 *   - KPI matrix tiers (SLA / COD / FD / BACKLOG) incl. boundaries, SLA gate 95%
 *   - INSENTIF COORD (KPI scheme vs SLA tiers), ASSCORD, INSENTIF COD, DISTRIC COORD
 *   - KPI file reading (both shapes), raw values kept, multi-row aggregation
 *   - gerai → wilayah mapping (analytic code / name, LAST MILE only, skipped reasons)
 *   - workbook structure: Query result unchanged, INSENTIF formulas, BREAKDOWN, MATRICS
 *   - with the samples in tmp/ (skipped when absent): BREAKDOWN INSENTIF TSI and
 *     INSENTIF reproduced from the October workbook; settings import
 *
 *   node tests/test-incentive.js
 */

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const XLSX = require("xlsx");
const ExcelJS = require("exceljs");
const R = require("../server/incentive/rules");
const K = require("../server/incentive/kpiFile");
const { calculate } = require("../server/incentive/calculate");
const { buildWorkbook, fileName } = require("../server/incentive/workbook");
const { PERMISSION_KEYS } = require("../server/permissionRegistry");
const { describe, moduleOf } = require("../server/audit");

const TOTAL = 17;
let passed = 0;
let failed = 0;
let skipped = 0;
process.on("exit", (code) => {
  if (code === 0 && passed + failed + skipped < TOTAL) {
    console.log(`  FAIL stopped after ${passed + failed + skipped}/${TOTAL} tests (pending promise)`);
    process.exitCode = 1;
  }
});
async function test(name, fn) {
  try {
    const r = await fn();
    if (r === "skip") { skipped++; console.log(`  skip ${name} (sample not in tmp/)`); return; }
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL ${name}\n       ${String(err.message).split("\n").join("\n       ")}`);
  }
}
const throwsCode = (fn, code) => assert.throws(fn, (e) => e.code === code, `expected ${code}`);

/** Builds a KPI workbook (SheetJS) → Buffer. rows: arrays matching headers. */
function kpiBook(headers, rows, sheet = "Query result") {
  const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);
  // Percent format on the rate columns, like the SiCepat export.
  const range = XLSX.utils.decode_range(ws["!ref"]);
  headers.forEach((h, c) => {
    for (let r = 1; r <= range.e.r; r++) {
      const cell = ws[XLSX.utils.encode_cell({ r, c })];
      if (cell && typeof cell.v === "number") cell.z = /RATE|PERFORMANCE/.test(h) ? "#,##0.00%" : "#,##0";
    }
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, sheet);
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}
const RAW_HEADERS = ["PERIODE", "VENDOR", "GRANULAR_AREA", "VOLUME_SLA_MEET", "VOLUME_SLA_ALL", "SLA_PERFORMANCE", "VOLUME_COD_TF", "VOLUME_COD_ALL", "COD_TRANSFERRED_RATE", "VOLUME_FD", "VOLUME_FD_ALL", "FAILED_DELIVERY_RATE", "VOLUME_BACKLOG", "VOLUME_BACKLOG_ALL", "BACKLOG_RATE", "FILTER_NATIONAL"];
const V = "1001770 - CV ANTAR JAMA ADIPURA";
const row = (granular, sla, cod, fd, backlog, periode = "2026-12-01") => [periode, V, granular, 900, 1000, sla, 10, 10, cod, 1, 100, fd, 1, 100, backlog, "NATIONAL"];

const HUBS = [
  { id: 1, hub: "Ciamis Banjar LM", analytic_code: "A1219003", hub_type: "LAST MILE", dest_code: "TSI" },
  { id: 2, hub: "Tasikmalaya Mangkubumi LM", analytic_code: "A1204005", hub_type: "LAST MILE", dest_code: "TSI" },
  { id: 3, hub: "Garut Tarogong LM", analytic_code: "A1202003", hub_type: "LAST MILE", dest_code: "GRT" },
  { id: 4, hub: "Garut Sortation", analytic_code: "A1202025", hub_type: "SORTATION", dest_code: "GRT" },
  { id: 5, hub: "Cianjur Pusat LM", analytic_code: "A1205022", hub_type: "LAST MILE", dest_code: "CJR" },
  { id: 6, hub: "Garut Cikelet LM", analytic_code: "A1202005", hub_type: "LAST MILE", dest_code: "GRT" },
];
const WILAYAH = [
  { id: 2, name: "Tasikmalaya", dest_code: "TSI", scheme: "kpi" },
  { id: 4, name: "Garut", dest_code: "GRT", scheme: "sla" },
];

const SAMPLE_INSENTIF = path.join(__dirname, "..", "tmp", "INSENTIF OKTOBER 2026.xlsx");
const SAMPLE_KPI = path.join(__dirname, "..", "tmp", "kpi subcon detal.xlsx");
// SheetJS reports the samples' zip headers ("Bad uncompressed size") on stderr; the data is fine.
const consoleError = console.error;
console.error = (...args) => { if (!/Bad uncompressed size/.test(String(args[0]))) consoleError(...args); };
const quietRead = (file) => fs.readFileSync(file);

(async () => {
  console.log("KPI matrix");
  await test("tiers at the boundaries (≥ for higher-is-better, ≤ for lower-is-better)", () => {
    const c = R.DEFAULT_MATRIX.components;
    const tiers = (k, values) => values.map((v) => R.tierOf(c[k], v).tier);
    assert.deepStrictEqual(tiers("sla", [0.9865, 0.96, 0.9599, 0.95, 0.9499, null]), [1, 1, 2, 2, 3, 3]);
    assert.deepStrictEqual(tiers("cod", [1, 0.9999, 0]), [1, 2, 2]);
    assert.deepStrictEqual(tiers("fd", [0, 0.01, 0.0101, 0.015, 0.0166]), [1, 1, 2, 2, 3]);
    assert.deepStrictEqual(tiers("backlog", [0.0014, 0.015, 0.0151, 0.0225, 0.0226]), [1, 1, 2, 2, 3]);
    assert.deepStrictEqual(R.tierOf(c.sla, 0.9586, "sla"), { tier: 2, fee: 300000, weight: 0.175 });
    assert.deepStrictEqual(R.tierOf(c.fd, 0.0115, "fd"), { tier: 2, fee: 100000, weight: 0.125 });
    assert.deepStrictEqual(R.tierOf(c.fd, 0.0166, "fd"), { tier: 3, fee: 0, weight: 0 }, "tier 3 = last tier, fee 0");
    assert.deepStrictEqual(R.tierOf(c.cod, 0.9999, "cod"), { tier: 2, fee: 0, weight: 0 });
    assert.deepStrictEqual(R.tierOf(c.backlog, 0.02, "backlog"), { tier: 2, fee: 100000, weight: 0.1 });
  });
  await test("breakdown = sample rows (Banjar 1.500.000, Kawali 1.350.000, Mangkubumi 1.300.000, Karangnunggal 1.250.000, Pangandaran 850.000)", () => {
    const b = (sla, cod, fd, backlog) => R.kpiBreakdown({ sla, cod, fd, backlog });
    assert.deepStrictEqual([b(0.9843, 1, 0.0075, 0.0014).totalFee, b(0.9843, 1, 0.0075, 0.0014).totalWeight], [1500000, 1]);
    assert.deepStrictEqual([b(0.9695, 1, 0.0126, 0.0041).totalFee, b(0.9695, 1, 0.0126, 0.0041).totalWeight], [1350000, 0.875]);
    assert.deepStrictEqual([b(0.9813, 0.9999, 0.007, 0.0058).totalFee, b(0.9813, 0.9999, 0.007, 0.0058).totalWeight], [1300000, 0.8]);
    assert.deepStrictEqual([b(0.9614, 1, 0.0166, 0.003).totalFee, b(0.9614, 1, 0.0166, 0.003).totalWeight], [1250000, 0.75]);
    assert.deepStrictEqual([b(0.9586, 1, 0.0115, 0.0105).totalFee, b(0.9586, 1, 0.0115, 0.0105).totalWeight], [850000, 0.7]);
  });
  await test("SLA gate 95%: below it only the SLA component pays (tiers still reported)", () => {
    const b = R.kpiBreakdown({ sla: 0.9313, cod: 1, fd: 0.005, backlog: 0.001 });
    assert.strictEqual(b.gated, true);
    assert.deepStrictEqual([b.sla.fee, b.cod.fee, b.fd.fee, b.backlog.fee, b.totalFee], [0, 0, 0, 0, 0]);
    assert.deepStrictEqual([b.cod.tier, b.fd.tier], [1, 1], "tier shown, fee withheld");
    const ok = R.kpiBreakdown({ sla: 0.95, cod: 1, fd: 0.005, backlog: 0.001 });
    assert.deepStrictEqual([ok.gated, ok.totalFee], [false, 300000 + 200000 + 250000 + 250000], "exactly 95% passes the gate");
  });
  await test("INSENTIF COORD (SLA tiers / KPI), ASSCORD = SLA fee, INSENTIF COD 150.000 (gate), DISTRIC COORD", () => {
    const g = (m, o) => R.geraiIncentive(m, o);
    const m = (sla, cod = 1) => ({ sla, cod, fd: 0.005, backlog: 0.001 });
    assert.deepStrictEqual([0.9865, 0.96, 0.9509, 0.95, 0.9313].map((s) => g(m(s), { scheme: "sla" }).coord), [1500000, 1500000, 700000, 700000, 0]);
    assert.strictEqual(g(m(0.9813, 0.9999), { scheme: "kpi" }).coord, 1300000);
    assert.strictEqual(g(m(0.9813), { scheme: "kpi", hasAsscord: true }).asscord, 800000);
    assert.strictEqual(g(m(0.9586), { scheme: "kpi", hasAsscord: true }).asscord, 300000);
    assert.strictEqual(g(m(0.9813), { scheme: "kpi", hasAsscord: false }).asscord, 0);
    assert.deepStrictEqual([g(m(0.97, 1), {}).cod, g(m(0.97, 0.9999), {}).cod, g(m(0.9313, 1), {}).cod], [150000, 0, 0]);
    const andre = { tier1_min: 0.96, tier1_amount: 150000, tier2_min: 0.95, tier2_amount: 100000 };
    const elih = { tier1_min: 0.96, tier1_amount: 100000, tier2_min: 0.95, tier2_amount: 100000 };
    assert.deepStrictEqual([0.9865, 0.9586, 0.9313].map((s) => R.districtAmount(s, andre)), [150000, 100000, 0]);
    assert.deepStrictEqual([0.9892, 0.9507, 0.9213].map((s) => R.districtAmount(s, elih)), [100000, 100000, 0]);
    assert.strictEqual(R.districtAmount(0.97, null), 150000, "matrix default");
  });
  await test("matrix validation (percent range, amounts, order) and defaults for missing parts", () => {
    const m = R.normalizeMatrix({ gateMinSla: 0.9, cod: { minRate: 1, amount: 100000 } });
    assert.deepStrictEqual([m.gateMinSla, m.cod.amount, m.components.sla.tiers[0].fee], [0.9, 100000, 800000]);
    throwsCode(() => R.normalizeMatrix({ gateMinSla: 1.5 }), "MATRIX_INVALID");
    throwsCode(() => R.normalizeMatrix({ components: { sla: { tiers: [{ limit: 0.95, fee: 1 }, { limit: 0.96, fee: 1 }, { limit: null, fee: 0 }] } } }), "MATRIX_ORDER");
    throwsCode(() => R.normalizeMatrix({ components: { fd: { tiers: [{ limit: 0.02, fee: 1 }, { limit: 0.01, fee: 1 }, { limit: null, fee: 0 }] } } }), "MATRIX_ORDER");
    throwsCode(() => R.normalizeMatrix({ components: { sla: { tiers: [{ limit: 0.96, fee: 1 }, { limit: null, fee: 0 }] } } }), "MATRIX_INVALID");
    // Tier 3 (last tier) fee is part of the matrix like in MATRICS.
    assert.strictEqual(R.normalizeMatrix({ components: { sla: { tiers: [{ limit: 0.96, fee: 800000 }, { limit: 0.95, fee: 300000 }, { limit: null, fee: 50000 }] } } }).components.sla.tiers[2].fee, 50000);
    // Matrices saved before (paid tiers with a weight each): upgraded, weights dropped.
    const old = R.normalizeMatrix({ components: { sla: { direction: "higher", tiers: [{ limit: 0.96, fee: 800000, weight: 0.35 }, { limit: 0.95, fee: 300000, weight: 0.175 }] }, cod: { tiers: [{ limit: 1, fee: 200000, weight: 0.2 }] } } });
    assert.deepStrictEqual(old.components.sla.tiers, R.DEFAULT_MATRIX.components.sla.tiers);
    assert.deepStrictEqual(old.components.cod.tiers, R.DEFAULT_MATRIX.components.cod.tiers);
    throwsCode(() => R.normalizeMatrix({ slaScheme: [{ min: 0.96, amount: -1 }] }), "MATRIX_INVALID");
    // Written exactly like the MATRICS template.
    assert.deepStrictEqual(R.conditionTexts(R.DEFAULT_MATRIX.components.sla), ["≥ 96.00%", "> 95.00%  -  ≤95.99%", "< 95.99%"]);
    assert.deepStrictEqual(R.conditionTexts(R.DEFAULT_MATRIX.components.cod), ["100.00%", "≤ 99.99%"]);
    assert.deepStrictEqual(R.conditionTexts(R.DEFAULT_MATRIX.components.fd), ["≤ 1.00%", "> 1.00%  -  ≤1.50%", "< 1.50%"]);
    assert.deepStrictEqual(R.conditionTexts(R.DEFAULT_MATRIX.components.backlog), ["≤ 1.50%", "> 1.50%  -  ≤2.25%", "< 2.25%"]);
  });
  await test("period label from PERIODE (date / month name / Excel serial)", () => {
    assert.strictEqual(R.periodLabel(["2026-12-01"]), "DESEMBER 2026");
    assert.strictEqual(R.periodLabel(["OKTOBER"], 2026), "OKTOBER 2026");
    assert.strictEqual(R.periodLabel(["Oktober 2025"]), "OKTOBER 2025");
    assert.strictEqual(R.periodLabel([46296]), "OKTOBER 2026");
    assert.strictEqual(R.periodLabel([null, ""]), "");
    assert.strictEqual(fileName("OKTOBER 2026"), "INSENTIF OKTOBER 2026.xlsx");
    assert.strictEqual(fileName(""), "INSENTIF.xlsx");
  });

  console.log("KPI file");
  await test("reads the SiCepat shape: code + name split, raw values kept, every row in 'Query result'", () => {
    const buf = kpiBook(RAW_HEADERS, [row("A1219003 - Ciamis Banjar LM", 0.9843, 1, 0.0075, 0.0014), row("A1202025 - Garut Sortation", null, 1, 0, null), [null]]);
    const k = K.readKpiWorkbook(buf);
    assert.strictEqual(k.sheetName, "Query result");
    assert.deepStrictEqual(k.headers, RAW_HEADERS);
    assert.strictEqual(k.cells.length, 2, "empty rows dropped, others kept");
    assert.deepStrictEqual([k.records[0].code, k.records[0].name, k.records[0].granular], ["A1219003", "Ciamis Banjar LM", "A1219003 - Ciamis Banjar LM"]);
    assert.deepStrictEqual(k.records[0].metrics, { sla: 0.9843, cod: 1, fd: 0.0075, backlog: 0.0014 });
    assert.strictEqual(k.records[1].metrics.sla, null);
    assert.strictEqual(k.cells[0][5].z, "#,##0.00%", "number format kept");
    assert.strictEqual(k.cells[0][15].v, "NATIONAL");
    throwsCode(() => K.readKpiWorkbook(kpiBook(["A", "B"], [[1, 2]])), "KPI_COLUMNS_MISSING");
    throwsCode(() => K.readKpiWorkbook(Buffer.from("not excel at all")), "KPI_COLUMNS_MISSING");
  });
  await test("prepared shape (PERIODE OKTOBER | AREA | GRANULAR AREA name) and multi-row aggregation", () => {
    const H = ["PERIODE", "AREA", "GRANULAR AREA", "VOLUME_SLA_MEET", "VOLUME_SLA_ALL", "SLA_PERFORMANCE", "VOLUME_COD_TF", "VOLUME_COD_ALL", "COD_TRANSFERRED_RATE", "VOLUME_FD", "VOLUME_FD_ALL", "FAILED_DELIVERY_RATE", "VOLUME_BACKLOG", "VOLUME_BACKLOG_ALL", "BACKLOG_RATE"];
    const k = K.readKpiWorkbook(kpiBook(H, [["OKTOBER", "GARUT", "Garut Singajaya LM", 6270, 6509, 0.9633, 3100, 3100, 1, 67, 6955, 0.0096, 164, 7066, 0.0232]]));
    assert.deepStrictEqual([k.records[0].code, k.records[0].name, k.records[0].area, k.records[0].periode], [null, "Garut Singajaya LM", "GARUT", "OKTOBER"]);
    // Two daily rows of one gerai → volumes summed, rates recomputed (4 decimals).
    const two = K.readKpiWorkbook(kpiBook(RAW_HEADERS, [
      ["2026-12-01", V, "A1219003 - Ciamis Banjar LM", 901, 909, 0.9912, 273, 274, 0.9964, 8, 1311, 0.0061, 0, 1559, 0, "NATIONAL"],
      ["2026-12-02", V, "A1219003 - Ciamis Banjar LM", 99, 100, 0.99, 27, 26, 1.0385, 2, 189, 0.0106, 3, 441, 0.0068, "NATIONAL"],
    ]));
    const [g] = K.aggregateByGerai(two.records);
    assert.deepStrictEqual(g.rows, [2, 3]);
    assert.deepStrictEqual(g.metrics, { sla: Math.round((1000 / 1009) * 1e4) / 1e4, cod: 1, fd: Math.round((10 / 1500) * 1e4) / 1e4, backlog: Math.round((3 / 2000) * 1e4) / 1e4 });
  });

  console.log("Calculation with the database references");
  await test("gerai → wilayah via analytic code / name → dest code; LAST MILE only; skipped reasons; order", () => {
    const k = K.readKpiWorkbook(kpiBook(RAW_HEADERS, [
      row("A1202003 - Garut Tarogong LM", 0.9641, 1, 0.0074, 0.0376),
      row("A1219003 - Ciamis Banjar LM", 0.9843, 1, 0.0075, 0.0014),
      row("Tasikmalaya Mangkubumi LM", 0.9813, 0.9999, 0.007, 0.0058),
      row("A1202005 - Garut Cikelet LM", 0.9798, 1, 0.0118, 0.0028),
      row("A1202025 - Garut Sortation", null, 1, 0, null),
      row("A1205022 - Cianjur Pusat LM", 0.97, 0.2196, 0.0151, 0),
      row("A9999999 - Unknown LM", 0.99, 1, 0, 0),
    ]));
    const r = calculate({ kpi: k, hubs: HUBS, wilayah: WILAYAH, asscordHubIds: [2], coordinators: [{ id: 9, name: "AJA1 - Koordinator", sort_order: 0, tier1_min: 0.96, tier1_amount: 150000, tier2_min: 0.95, tier2_amount: 100000, hub_ids: [3, 6, 4] }] });
    assert.strictEqual(r.period, "DESEMBER 2026");
    assert.deepStrictEqual(r.areas.map((a) => a.area), ["GARUT", "TASIKMALAYA"], "areas from master_wilayah, alphabetical");
    assert.deepStrictEqual(r.areas[0].gerai.map((g) => g.name), ["Garut Cikelet LM", "Garut Tarogong LM"], "gerai by SLA desc");
    assert.deepStrictEqual(r.areas[1].gerai.map((g) => [g.name, g.coord, g.asscord, g.cod]), [
      ["Ciamis Banjar LM", 1500000, 0, 150000],
      ["Tasikmalaya Mangkubumi LM", 1300000, 800000, 0],
    ]);
    assert.deepStrictEqual(r.areas[0].gerai.map((g) => g.coord), [1500000, 1500000], "GARUT on SLA tiers");
    assert.deepStrictEqual(r.skipped.map((s) => s.reason).sort(), ["no_wilayah", "not_last_mile", "unknown_gerai"]);
    assert.strictEqual(r.breakdowns.length, 1);
    assert.strictEqual(r.breakdowns[0].sheetName, "BREAKDOWN INSENTIF TSI");
    assert.deepStrictEqual(r.district[0].gerai.map((g) => [g.name, g.amount]), [["Garut Cikelet LM", 150000], ["Garut Tarogong LM", 150000]]);
    assert.ok(r.warnings.some((w) => w.type === "coordinator_gerai_missing"), "Sortation gerai of the coordinator is not paid");
    assert.deepStrictEqual([r.totals.coord, r.totals.asscord, r.totals.cod, r.totals.district], [5800000, 800000, 450000, 300000]);
    assert.strictEqual(r.rawRows, 7, "every row stays in Query result");
  });
  await test("AREA in the file is not trusted over Master Data (warning)", () => {
    const H = ["PERIODE", "AREA", "GRANULAR AREA", "SLA_PERFORMANCE", "COD_TRANSFERRED_RATE", "FAILED_DELIVERY_RATE", "BACKLOG_RATE"];
    const k = K.readKpiWorkbook(kpiBook(H, [["OKTOBER", "SUKABUMI", "Garut Tarogong LM", 0.9641, 1, 0.0074, 0.0376]]));
    const r = calculate({ kpi: k, hubs: HUBS, wilayah: WILAYAH });
    assert.strictEqual(r.areas[0].area, "GARUT");
    assert.deepStrictEqual(r.warnings[0], { type: "area_mismatch", granular: "Garut Tarogong LM", fileArea: "SUKABUMI", dbArea: "GARUT" });
  });

  console.log("Workbook");
  await test("sheets, Query result unchanged, INSENTIF formulas + Grand Total, BREAKDOWN formulas, MATRICS", async () => {
    const rows = [row("A1202003 - Garut Tarogong LM", 0.9641, 1, 0.0074, 0.0376), row("A1219003 - Ciamis Banjar LM", 0.9843, 1, 0.0075, 0.0014), row("A1202025 - Garut Sortation", null, 1, 0, null)];
    const kpi = K.readKpiWorkbook(kpiBook(RAW_HEADERS, rows));
    const result = calculate({ kpi, hubs: HUBS, wilayah: WILAYAH, period: "OKTOBER 2026", coordinators: [{ id: 1, name: "AJA1 - Koordinator", sort_order: 0, tier1_min: 0.96, tier1_amount: 150000, tier2_min: 0.95, tier2_amount: 100000, hub_ids: [3] }] });
    const buf = await buildWorkbook({ kpi, result, matrix: R.DEFAULT_MATRIX });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    assert.deepStrictEqual(wb.worksheets.map((w) => w.name), ["Query result", "INSENTIF", "BREAKDOWN INSENTIF TSI", "MATRICS"]);

    const q = wb.getWorksheet("Query result");
    assert.deepStrictEqual(q.getRow(1).values.slice(1), RAW_HEADERS);
    assert.strictEqual(q.rowCount, 4, "all 3 data rows, Sortation included");
    assert.strictEqual(q.getCell("C4").value, "A1202025 - Garut Sortation", "granular text unchanged");
    assert.strictEqual(q.getCell("F2").value, 0.9641);
    assert.strictEqual(q.getCell("F2").numFmt, "#,##0.00%");
    assert.strictEqual(q.getCell("F4").value, null, "empty stays empty");

    const s = wb.getWorksheet("INSENTIF");
    assert.strictEqual(s.getCell("B3").value, "INSENTIF OKTOBER 2026");
    assert.deepStrictEqual(["C3", "D3", "E3", "F3", "G3", "J3", "K3", "L3"].map((a) => s.getCell(a).value), ["SLA_PERFORMANCE", "COD_TRANSFERRED", "INSENTIF COORD", "INSENTIF ASSCORD", "INSENTIF COD", "DISTRIC COORD", "SLA_PERFORMANCE", "INSENTIF"]);
    assert.strictEqual(s.getCell("B4").value, "GARUT");
    assert.deepStrictEqual(s.getCell("E4").value, { formula: "SUM(E5:E5)", result: 1500000 });
    assert.strictEqual(s.getCell("B6").value, "TASIKMALAYA");
    assert.strictEqual(s.getCell("B8").value, "Grand Total");
    assert.deepStrictEqual(s.getCell("E8").value, { formula: "E6+E4", result: 3000000 });
    assert.deepStrictEqual(s.getCell("C8").value.formula, "AVERAGE(C6,C4)");
    assert.ok(/Rp-421/.test(s.getCell("E5").numFmt), "Rupiah accounting format");
    assert.strictEqual(s.getCell("B4").font.name, "Titillium Web");
    assert.strictEqual(s.getCell("B4").fill.fgColor.argb, "FFFFFF00", "area rows yellow");
    assert.strictEqual(s.getCell("J4").value, "AJA1 - Koordinator");
    assert.deepStrictEqual(s.getCell("L4").value, { formula: "SUM(L5:L5)", result: 150000 });
    assert.strictEqual(s.getCell("J6").value, "Grand Total");

    const b = wb.getWorksheet("BREAKDOWN INSENTIF TSI");
    assert.strictEqual(b.getCell("B3").value, " OKTOBER 2026");
    assert.deepStrictEqual(["C3", "D3", "E3", "F3", "S3", "T3"].map((a) => b.getCell(a).value), ["SLA_PERFORMANCE", "TIER", "BOBOT NILAI", "FEE", "TOTAL BOBOT NILAI ", "TOTAL INSENTIF"]);
    assert.deepStrictEqual([b.getCell("B4").value, b.getCell("D4").value, b.getCell("E4").value, b.getCell("F4").value], ["Ciamis Banjar LM", 1, 0.35, 800000]);
    assert.deepStrictEqual(b.getCell("S4").value, { formula: "Q4+M4+I4+E4", result: 1 });
    assert.deepStrictEqual(b.getCell("T4").value, { formula: "R4+N4+J4+F4", result: 1500000 });

    const m = wb.getWorksheet("MATRICS");
    assert.strictEqual(m.getCell("C3").value, "SLA_PERFORMANCE");
    assert.ok(m.getCell("C3").isMerged && m.getCell("E3").isMerged, "C3:E3 merged");
    assert.deepStrictEqual([m.getCell("C5").value, m.getCell("C6").value, m.getCell("D6").value, m.getCell("E6").value], ["≥ 96.00%", 800000, 300000, 0]);
    assert.deepStrictEqual([m.getCell("F5").value, m.getCell("F5").numFmt, m.getCell("G5").value, m.getCell("M4").value, m.getCell("M5").value], [1, "#,##0.00%", "≤ 99.99%", "TIER 3", "< 2.25%"]);
    assert.deepStrictEqual([m.getCell("C12").value, m.getCell("E12").value, m.getCell("G12").value, m.getCell("H12").value], [1, "≤ 99.99%", "-", 0]);
    assert.deepStrictEqual([m.getCell("B11").value, m.getCell("B14").value], ["SLA_PERFORMANCE", "BACKLOG_RATE"]);
    assert.strictEqual(m.getCell("B21").value, "MATRIKS KPI TASIKMALAYA");
    assert.ok(/MINIMUM 95%/.test(m.getCell("B22").value));
  });

  await test("settings condition texts (frontend) = MATRICS texts (server)", async () => {
    const esbuild = require("esbuild");
    const out = await esbuild.build({ entryPoints: [path.join(__dirname, "..", "src", "lib", "incentiveMatrix.ts")], bundle: true, platform: "node", format: "cjs", write: false, logLevel: "silent" });
    const mod = { exports: {} };
    new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
    const variants = [R.DEFAULT_MATRIX, R.normalizeMatrix({ components: { sla: { tiers: [{ limit: 0.97, fee: 1 }, { limit: 0.955, fee: 1 }, { limit: null, fee: 0 }] }, fd: { tiers: [{ limit: 0.008, fee: 1 }, { limit: 0.02, fee: 1 }, { limit: null, fee: 0 }] } } })];
    for (const m of variants) for (const k of R.COMPONENTS) assert.deepStrictEqual(mod.exports.conditionTexts(m.components[k]), R.conditionTexts(m.components[k]), k);
  });

  console.log("Samples in tmp/");
  await test("October sample: MATRICS rows 3–6 (components, TIER 1–3, conditions, FEE) identical to the template", async () => {
    if (!fs.existsSync(SAMPLE_INSENTIF)) return "skip";
    const kpi = K.readKpiWorkbook(kpiBook(RAW_HEADERS, [row("A1219003 - Ciamis Banjar LM", 0.9843, 1, 0.0075, 0.0014)]));
    const result = calculate({ kpi, hubs: HUBS, wilayah: WILAYAH });
    const ours = XLSX.read(await buildWorkbook({ kpi, result, matrix: R.DEFAULT_MATRIX }), { type: "buffer" }).Sheets.MATRICS;
    const theirs = XLSX.read(quietRead(SAMPLE_INSENTIF), { type: "buffer" }).Sheets.MATRICS;
    for (const r of [3, 4, 5, 6]) for (const c of "CDEFGHIJKLM") {
      const a = ours[c + r];
      const b = theirs[c + r];
      assert.deepStrictEqual(a ? a.v : undefined, b ? b.v : undefined, `MATRICS ${c}${r}`);
    }
    for (const m of ["C3:E3", "F3:G3", "H3:J3", "K3:M3"]) assert.ok((ours["!merges"] || []).some((x) => XLSX.utils.encode_range(x) === m), `merge ${m}`);
  });
  await test("October sample: BREAKDOWN INSENTIF TSI reproduced exactly; INSENTIF except the manual cells", () => {
    if (!fs.existsSync(SAMPLE_INSENTIF)) return "skip";
    const buf = quietRead(SAMPLE_INSENTIF);
    const kpi = K.readKpiWorkbook(buf);
    // References as in the database: one LAST MILE hub per gerai, dest code by AREA.
    const DEST = { GARUT: "GRT", SUBANG: "SBG", SUKABUMI: "SMI", TASIKMALAYA: "TSI" };
    const hubs = kpi.records.map((r, i) => ({ id: i + 1, hub: r.name, analytic_code: null, hub_type: "LAST MILE", dest_code: DEST[r.area] }));
    const wilayah = Object.entries(DEST).map(([name, dc], i) => ({ id: i + 1, name: name[0] + name.slice(1).toLowerCase(), dest_code: dc, scheme: dc === "TSI" ? "kpi" : "sla" }));
    const proposal = K.parseInsentifWorkbook(buf);
    const idOf = (n) => hubs.find((h) => h.hub === n).id;
    const result = calculate({ kpi, hubs, wilayah, asscordHubIds: proposal.asscordHubs.map(idOf) });
    assert.strictEqual(result.period, `OKTOBER ${new Date().getFullYear()}`);
    assert.deepStrictEqual(result.areas.map((a) => [a.area, a.gerai.length]), [["GARUT", 8], ["SUBANG", 4], ["SUKABUMI", 10], ["TASIKMALAYA", 9]]);

    const wb = XLSX.read(buf, { type: "buffer" });
    const bd = XLSX.utils.sheet_to_json(wb.Sheets["BREAKDOWN INSENTIF TSI"], { header: 1, defval: null });
    const expected = bd.filter((r) => r[0] && typeof r[18] === "number").map((r) => [r[0], r[2], r[3], r[4], r[6], r[7], r[8], r[10], r[11], r[12], r[14], r[15], r[16], r[17], r[18]]);
    const ours = result.breakdowns[0].gerai.map((g) => [g.name, g.kpi.sla.tier, g.kpi.sla.weight, g.kpi.sla.fee, g.kpi.cod.tier, g.kpi.cod.weight, g.kpi.cod.fee, g.kpi.fd.tier, g.kpi.fd.weight, g.kpi.fd.fee, g.kpi.backlog.tier, g.kpi.backlog.weight, g.kpi.backlog.fee, g.kpi.totalWeight, g.kpi.totalFee]);
    assert.deepStrictEqual(ours, expected, "same gerai, order, tiers, bobot, fees, totals");

    const ins = XLSX.utils.sheet_to_json(wb.Sheets.INSENTIF, { header: 1, defval: null });
    const sample = new Map(ins.filter((r) => r[0] && typeof r[3] === "number").map((r) => [r[0], [r[1], r[3], r[4], r[5]]]));
    // Cells the team set by hand in the sample (not derivable from any rule).
    const MANUAL = new Set(["Subang Jalan Cagak LM:cod", "Sukabumi Sagaranten LM:coord", "Ciamis Kawali LM:coord", "Ciamis Kawali LM:cod"]);
    const diffs = [];
    for (const a of result.areas) {
      assert.strictEqual(Math.round(a.avgSla * 1e6), Math.round(sample.get(a.area)[0] * 1e6), `${a.area} average SLA`);
      for (const g of a.gerai) {
        const s = sample.get(g.name);
        [["coord", 1], ["asscord", 2], ["cod", 3]].forEach(([k, i]) => { if (g[k] !== s[i] && !MANUAL.has(`${g.name}:${k}`)) diffs.push(`${g.name} ${k}: ${g[k]} ≠ ${s[i]}`); });
      }
    }
    assert.deepStrictEqual(diffs, []);
    assert.deepStrictEqual(result.areas.map((a) => a.gerai.map((g) => g.name)), result.areas.map((a) => a.gerai.map((g) => g.name)).map((list) => list.filter((n) => sample.has(n))), "every gerai exists in the sample");
  });
  await test("October sample: settings import (6 coordinators, ASSCORD gerai, TSI gerai on the KPI scheme)", () => {
    if (!fs.existsSync(SAMPLE_INSENTIF)) return "skip";
    const p = K.parseInsentifWorkbook(quietRead(SAMPLE_INSENTIF));
    assert.strictEqual(p.coordinators.length, 6);
    assert.deepStrictEqual(p.coordinators.map((c) => c.hubs.length), [5, 3, 4, 10, 4, 5]);
    assert.ok(p.coordinators.every((c) => / - /.test(c.name)), "names kept as written");
    assert.deepStrictEqual(p.asscordHubs.sort(), ["Tasikmalaya Mangkubumi LM", "Tasikmalaya Singaparna LM"]);
    assert.strictEqual(p.kpiHubs.length, 9);
  });
  await test("KPI detail sample: every row kept, codes split, FM / Sortation rows without SLA", async () => {
    if (!fs.existsSync(SAMPLE_KPI)) return "skip";
    const kpi = K.readKpiWorkbook(quietRead(SAMPLE_KPI));
    assert.strictEqual(kpi.headers[2], "GRANULAR_AREA");
    assert.strictEqual(kpi.cells.length, kpi.records.length);
    assert.ok(kpi.records.every((r) => /^A\d+$/.test(r.code)), "every GRANULAR_AREA has an analytic code");
    const sort = kpi.records.find((r) => /Sortation/.test(r.name));
    assert.strictEqual(sort.metrics.sla, null);
    assert.strictEqual(R.periodLabel(kpi.records.map((r) => r.periode)), "DESEMBER 2026");
    // Query result round trip: same values for every cell.
    const result = calculate({ kpi, hubs: [], wilayah: [] });
    assert.strictEqual(result.skipped.length, kpi.records.length, "no DB references → nothing paid, everything listed");
    const out = new ExcelJS.Workbook();
    await out.xlsx.load(await buildWorkbook({ kpi, result, matrix: R.DEFAULT_MATRIX }));
    const q = out.getWorksheet("Query result");
    kpi.cells.forEach((r, i) => r.forEach((c, j) => assert.deepStrictEqual(q.getRow(i + 2).getCell(j + 1).value, c ? c.v : null, `cell ${i + 2}:${j + 1}`)));
  });

  console.log("Registry, migration, audit");
  await test("permissions, migration 019 (dest_code link, KPI scheme seed), audit module + descriptions", () => {
    for (const k of ["incentive.view", "incentive.export", "incentive.manage_settings"]) assert.ok(PERMISSION_KEYS.includes(k), k);
    const sql = fs.readFileSync(path.join(__dirname, "..", "database", "migrations", "019_incentive.sql"), "utf8");
    assert.ok(/ADD COLUMN IF NOT EXISTS `dest_code`/.test(sql));
    assert.ok(/SET `dest_code` = 'TSI' WHERE `name_key` = 'tasikmalaya'/.test(sql));
    assert.ok(/REFERENCES `loader_hub_kota` \(`id`\)/.test(sql), "gerai settings point at the existing hub table");
    assert.ok(/'incentive\.manage_settings'/.test(sql));
    for (const a of ["incentive.calculated", "incentive.exported", "incentive.settings_updated"]) assert.strictEqual(moduleOf(a), "incentive", a);
    assert.strictEqual(describe("incentive.exported", { output: "INSENTIF OKTOBER 2026.xlsx", file: "kpi.xlsx", gerai: 31 }), 'Exported "INSENTIF OKTOBER 2026.xlsx" from "kpi.xlsx" (31 gerai)');
    assert.strictEqual(describe("incentive.calculated", { period: "OKTOBER 2026", file: "kpi.xlsx", gerai: 2, areas: ["GARUT"] }), 'Calculated incentive OKTOBER 2026 from "kpi.xlsx" (2 gerai: GARUT)');
  });

  console.log(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ""}`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
