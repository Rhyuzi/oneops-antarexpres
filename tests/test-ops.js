"use strict";

/**
 * Unit tests — Ops SLA Check (server/ops/rules.js, lpbFile.js, src/lib/opsSound.ts). No DB.
 *   SLA = reference date - Tgl. Over SLA (External), date orders, empty dates;
 *   must deliver (0, 1, 2), can be pending (-3, -2, -1), outside the range;
 *   Garut vs Tasikmalaya mismatch; resi input; LPB reader; which sound plays.
 *   With the LPB export in tmp/ (skipped otherwise): the computed SLA equals
 *   the exported number for every open parcel.
 *
 *   node tests/test-ops.js
 */

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const XLSX = require("xlsx");
const R = require("../server/ops/rules");
const { readLpbFile, parseCsv } = require("../server/ops/lpbFile");

let passed = 0;
let failed = 0;
let skipped = 0;
function test(name, fn) {
  try {
    if (fn() === "skip") { skipped++; console.log(`  skip  ${name} (sample not in tmp/)`); return; }
    passed++;
    console.log(`  ok    ${name}`);
  } catch (err) { failed++; console.log(`  FAIL  ${name}\n        ${err.message}`); }
}

const WILAYAH = [{ id: 1, name: "Subang", dest_code: "SBG" }, { id: 2, name: "Tasikmalaya", dest_code: "TSI" }, { id: 4, name: "Garut", dest_code: "GRT" }];
const HUBS = [
  { id: 10, hub: "Garut Tarogong LM", hub_type: "LAST MILE", dest_code: "GRT" },
  { id: 11, hub: "Garut Cikelet LM", hub_type: "LAST MILE", dest_code: "GRT" },
  { id: 12, hub: "Garut Sortation", hub_type: "SORTATION", dest_code: "GRT" },
];
const refs = { wilayah: WILAYAH, hubs: HUBS };
const garut = { wilayah: WILAYAH[2], hub: null };
const TODAY = "2026-12-08";
const row = (over = {}) => ({ perwakilan: "GRT", tujuan_kota: "Kab. Garut", gerai_terakhir: "Garut Sortation", final_status: null, due_date: TODAY, over_sla: 0, snapshot_date: TODAY, ...over });
const check = (over, place = garut, referenceDate = TODAY) => R.checkResi(row(over), { place, referenceDate, refs });

function loadSound() {
  const out = require("esbuild").buildSync({ entryPoints: [path.join(__dirname, "..", "src", "lib", "opsSound.ts")], bundle: true, platform: "node", format: "cjs", write: false, target: "node14", logLevel: "silent" });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return { R: mod.exports };
}

console.log("SLA");
test("reference date - Tgl. Over SLA (External), in days (month and year changes included)", () => {
  const sla = (dueDate, ref = TODAY) => R.computeSla({ dueDate }, ref);
  assert.deepStrictEqual(["2026-12-11", "2026-12-10", "2026-12-09", "2026-12-08", "2026-12-07", "2026-12-06"].map((d) => sla(d)), [-3, -2, -1, 0, 1, 2]);
  assert.strictEqual(sla("2026-12-31", "2027-01-02"), 2);
  assert.strictEqual(sla("2028-02-28", "2028-03-01"), 2, "leap year");
});
test("today is the WIB day: 17:30 UTC is already tomorrow in Jakarta", () => {
  assert.strictEqual(R.todayWib(Date.parse("2026-12-07T17:30:00Z")), "2026-12-08");
  assert.strictEqual(R.todayWib(Date.parse("2026-12-07T16:59:00Z")), "2026-12-07");
});
test("no date: exported number moved from the export date, open parcels only; otherwise null, never 0", () => {
  assert.strictEqual(R.computeSla({ overSla: -2, snapshotDate: "2026-12-08" }, "2026-12-10"), 0);
  assert.strictEqual(R.computeSla({ overSla: -2, snapshotDate: "2026-12-08", finalStatus: "DLV" }, "2026-12-10"), null);
  assert.strictEqual(R.computeSla({ overSla: -2 }, TODAY), null, "export date unknown");
  assert.strictEqual(R.computeSla({}, TODAY), null);
});
test("dates: M/D/Y (LPB), D/M/Y, ISO, Excel serial; impossible or empty ones are null", () => {
  assert.strictEqual(R.parseDate("12/8/2026"), "2026-12-08");
  assert.strictEqual(R.parseDate("12/8/2026 14:05", "DMY"), "2026-08-12");
  assert.strictEqual(R.parseDate("2026-12-08 00:00:00"), "2026-12-08");
  assert.strictEqual(R.parseDate(46364), "2026-12-08");
  for (const bad of ["", "NULL", null, undefined, "2/30/2026", "13/13/2026", "besok", 5]) assert.strictEqual(R.parseDate(bad), null, String(bad));
  assert.strictEqual(R.detectDateOrder(["12/8/2026", "12/13/2026"]), "MDY");
  assert.strictEqual(R.detectDateOrder(["8/12/2026", "13/12/2026"]), "DMY");
  assert.strictEqual(R.detectDateOrder(["12/8/2026", ""]), "MDY", "undecided: the export's own order");
  assert.strictEqual(R.detectDateOrder(["12/13/2026", "13/12/2026"]), null, "mixed");
});

console.log("Status");
test("SLA 0, 1, 2 → must deliver; -3, -2, -1 → can be pending", () => {
  for (const s of [0, 1, 2]) assert.strictEqual(R.slaAction(s).status, "must_deliver", String(s));
  for (const s of [-3, -2, -1]) assert.strictEqual(R.slaAction(s).status, "can_pending", String(s));
});
test("outside the range is flagged: > 2 late, < -3 early; no SLA = incomplete", () => {
  assert.deepStrictEqual(R.slaAction(3), { status: "out_of_range", reason: "late" });
  assert.deepStrictEqual(R.slaAction(-4), { status: "out_of_range", reason: "early" });
  assert.deepStrictEqual(R.slaAction(null), { status: "incomplete", reason: "no_sla" });
});
test("full check in Garut: the date decides; finished, unknown and incomplete parcels have their own status", () => {
  assert.deepStrictEqual(check({ due_date: "2026-12-07" }), { status: "must_deliver", reason: null, sla: 1, place: "Garut" });
  assert.deepStrictEqual(check({ due_date: "2026-12-10" }), { status: "can_pending", reason: null, sla: -2, place: "Garut" });
  assert.strictEqual(check({ due_date: "2026-12-10" }, garut, "2026-12-10").status, "must_deliver", "other cutoff date");
  assert.strictEqual(check({ final_status: "DLV" }).status, "done");
  assert.deepStrictEqual(check({ due_date: null, over_sla: null }), { status: "incomplete", reason: "no_sla", sla: null, place: "Garut" });
  assert.strictEqual(R.checkResi(null, { place: garut, referenceDate: TODAY, refs }).status, "not_found");
});

console.log("Place");
test("working in Garut, resi for Tasikmalaya → mismatch, even when the SLA says must deliver", () => {
  assert.deepStrictEqual(check({ perwakilan: "TSI", tujuan_kota: "Kota Tasikmalaya" }), { status: "mismatch", reason: "wilayah", sla: 0, place: "Tasikmalaya" });
  assert.strictEqual(check({}, { wilayah: WILAYAH[1], hub: null }).status, "mismatch", "Garut resi in Tasikmalaya");
  assert.strictEqual(check({ perwakilan: "TSI", final_status: "DLV" }).status, "mismatch");
});
test("without Perwakilan the destination city decides; unknown code = mismatch; nothing = incomplete", () => {
  assert.strictEqual(check({ perwakilan: null, tujuan_kota: "KAB. GARUT" }).status, "must_deliver");
  assert.deepStrictEqual([check({ perwakilan: null, tujuan_kota: "Kab. Tasikmalaya" }).status, check({ perwakilan: null, tujuan_kota: "Kab. Tasikmalaya" }).place], ["mismatch", "Tasikmalaya"]);
  assert.strictEqual(check({ perwakilan: "BDO" }).place, "BDO");
  assert.deepStrictEqual([check({ perwakilan: null, tujuan_kota: null }).status, check({ perwakilan: null, tujuan_kota: null }).reason], ["incomplete", "no_place"]);
});
test("gerai chosen: another LAST MILE gerai = mismatch; sortation / transit is on the way", () => {
  const at = { wilayah: WILAYAH[2], hub: HUBS[0] };
  assert.strictEqual(check({ gerai_terakhir: "Garut Tarogong LM" }, at).status, "must_deliver");
  assert.strictEqual(check({ gerai_terakhir: "Garut Sortation" }, at).status, "must_deliver");
  assert.strictEqual(check({ gerai_terakhir: "Jakarta Sortation" }, at).status, "must_deliver");
  const other = check({ gerai_terakhir: "Garut Cikelet LM" }, at);
  assert.deepStrictEqual([other.status, other.reason, other.place], ["mismatch", "hub", "Garut Cikelet LM"]);
});

console.log("Resi input & LPB file");
test("typed / pasted resi: any separator, leading zeros ignored when comparing, duplicates and damaged numbers reported", () => {
  const p = R.parseResiText("004689202216\n4689202216, 6912345678;4.68936E+11\tabc");
  assert.deepStrictEqual(p.items, [{ key: "4689202216", resi: "004689202216" }, { key: "6912345678", resi: "6912345678" }]);
  assert.deepStrictEqual([p.duplicates, p.invalid], [1, ["4.68936E+11", "abc"]]);
});
test("CSV: quoted commas, escaped quotes and line breaks inside quotes", () => {
  const rows = [];
  parseCsv('a,"b, ""x""\nc",d\r\n1,,3', ",", (r) => { rows.push(r); });
  assert.deepStrictEqual(rows, [["a", 'b, "x"\nc', "d"], ["1", "", "3"]]);
});
const HEAD = ["No Resi", "Nama Penerima Barang", "Perwakilan", "Tujuan Kota", "Last Status", "Final Status Public", "Over SLA (External)", "Tgl. Over SLA (External)", "Gerai Terakhir"];
const DATA = [
  ["4689000001", "Budi, S", "GRT", "Kab. Garut", "DO_MM", "", "-2", "12/10/2026", "Garut Tarogong LM"],
  ["4689000002", "Ani", "TSI", "Kota Tasikmalaya", "ANT", "", "1", "12/7/2026", "Tasikmalaya Sortation"],
  ["4689000003", "Ina", "GRT", "Kab. Garut", "DLV", "DLV", "-1", "12/13/2026", "Garut Tarogong LM"],
  ["4.68936E+11", "Edi", "GRT", "Kab. Garut", "ANT", "", "0", "12/8/2026", "Garut Sortation"],
  ["4689000004", "Eka", "GRT", "Kab. Garut", "ANT", "", "NULL", "", "NULL"],
];
test("LPB .csv and .xlsx: needed columns only, export date from the open parcels, damaged resi counted", () => {
  const csv = Buffer.from([HEAD, ...DATA].map((r) => r.map((v) => (v.includes(",") ? `"${v}"` : v)).join(",")).join("\r\n"));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["Laporan LPB"], HEAD, ...DATA]), "LPB");
  for (const [buf, name] of [[csv, "lpb.csv"], [XLSX.write(wb, { type: "buffer", bookType: "xlsx" }), "lpb.xlsx"]]) {
    const f = readLpbFile(buf, name);
    assert.deepStrictEqual([f.hasData, f.snapshotDate, f.total, f.invalid, f.rows.length], [true, "2026-12-08", 5, 1, 4], name);
    assert.deepStrictEqual([f.rows[0].due_date, f.rows[0].over_sla, f.rows[2].final_status, f.rows[3].due_date, f.rows[3].gerai_terakhir], ["2026-12-10", -2, "DLV", null, null]);
    assert.ok(!JSON.stringify(f.rows).includes("Budi"), "no recipient names kept");
  }
});
test("a plain resi list has no SLA data; no resi column and mixed date orders are refused", () => {
  const list = readLpbFile(Buffer.from("Resi\n4689000001\n4689000002"), "a.csv");
  assert.deepStrictEqual([list.hasData, list.rows.length], [false, 2]);
  assert.throws(() => readLpbFile(Buffer.from("A,B\n1,2"), "a.csv"), (e) => e.code === "HEADER_NOT_FOUND");
  assert.throws(() => readLpbFile(Buffer.from("No Resi,Tgl. Over SLA (External)\n4689000001,12/13/2026\n4689000002,13/12/2026"), "a.csv"), (e) => e.code === "DATE_ORDER_MIXED");
});

console.log("Sound");
test("spoken phrases are Indonesian for every result; a bulk check says each result once, wrong place first", () => {
  const { R: say } = loadSound();
  assert.deepStrictEqual(say.alertsFor({ can_pending: 900, must_deliver: 40, mismatch: 1, not_found: 3, done: 5 }), ["mismatch", "must_deliver", "can_pending", "not_found"]);
  assert.deepStrictEqual([say.alertsFor({ done: 3, mismatch: 0 }), say.alertsFor({})], [["done"], []]);
  assert.deepStrictEqual(["must_deliver", "can_pending", "mismatch"].map(say.phraseOf), ["Wajib delivered", "Bisa dipending", "SLA tidak cocok dengan tempat"]);
  for (const s of R.STATUSES) assert.ok(say.phraseOf(s) && say.ALERT_ORDER.includes(s), s);
});
test("voice choice: Indonesian only (id-ID, id_ID), natural before online before local; none = null", () => {
  const { R: say } = loadSound();
  const v = (name, lang) => ({ name, lang });
  const en = v("Microsoft Zira", "en-US");
  assert.strictEqual(say.pickIndonesian([en, v("Microsoft Andika", "id-ID"), v("Google Bahasa Indonesia", "id-ID")]).name, "Google Bahasa Indonesia");
  assert.strictEqual(say.pickIndonesian([v("Google Bahasa Indonesia", "id-ID"), v("Microsoft Gadis Online (Natural)", "id-ID")]).name, "Microsoft Gadis Online (Natural)");
  assert.strictEqual(say.pickIndonesian([en, v("Android", "id_ID")]).name, "Android");
  assert.strictEqual(say.pickIndonesian([en]), null);
});

console.log("Sample in tmp/");
test("LPB export of 8 Dec 2026: computed SLA = exported number for every open parcel; Garut fits, Tasikmalaya does not", () => {
  const dir = path.join(__dirname, "..", "tmp");
  const name = fs.existsSync(dir) && fs.readdirSync(dir).find((f) => /^LPB-01-Dec-08-Dec.*\.csv$/i.test(f));
  if (!name) return "skip";
  const f = readLpbFile(fs.readFileSync(path.join(dir, name)), name);
  assert.strictEqual(f.snapshotDate, "2026-12-08");
  const at = (w) => (r) => R.checkResi({ ...r, snapshot_date: f.snapshotDate }, { place: { wilayah: w, hub: null }, referenceDate: f.snapshotDate, refs });
  const open = f.rows.filter((r) => !r.final_status && r.over_sla !== null);
  assert.ok(open.length > 10000);
  assert.strictEqual(open.filter((r) => at(WILAYAH[2])(r).sla !== r.over_sla).length, 0);
  assert.strictEqual(f.rows.filter((r) => at(WILAYAH[2])(r).status === "mismatch").length, 0);
  assert.ok(f.rows.every((r) => at(WILAYAH[1])(r).status === "mismatch"));
  return undefined;
});

console.log(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ""}`);
process.exit(failed ? 1 : 0);
