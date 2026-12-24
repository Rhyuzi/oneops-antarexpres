"use strict";

/**
 * Volume, Tier & Custom Data Analyzer — unit tests (no database).
 *
 *   node tests/test-volume.js
 *
 * Dynamic weight tiers (parse, overlap, gaps, buckets invalid / outside),
 * empty / 0 / non-numeric weights, dates, the streaming readers (generated
 * .xlsx / .csv fixtures), the aggregator (Berat kept as a key, no raw rows
 * out, measures = resi count, Berat Volume, Total Biaya), query / preset validation, the
 * SQL builder (tier conditions as numeric literals only), the exports (.csv,
 * .xlsx with chart images, .pdf report), temp-file cleanup, permissions +
 * migration in sync, and the frontend helpers (src/lib/volume.ts tier editor,
 * src/lib/volumeChart.ts SVG charts).
 * The database flow (idempotent overwrite per YYYY-MM, tier change → recompute,
 * chart data, exports with charts, scope) is covered by tests/live-volume.test.js.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const assert = require("assert");
const ExcelJS = require("exceljs");
const esbuild = require("esbuild");

const ROOT = path.join(__dirname, "..");
const R = require("../server/volume/rules");
const { createCsvParser, readRows, detectFormat } = require("../server/volume/reader");
const { run: runWorker } = require("../server/volume/worker");
const Q = require("../server/volume/query");
const X = require("../server/volume/export");
const P = require("../server/volume/pdf");
const { tierErrorMessage } = require("../server/volume/tiers");

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL ${name}\n       ${String(err.message).split("\n").join("\n       ")}`);
  }
}
const section = (s) => console.log(s);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "axcore-volume-test-"));
// The real LPB has a "Berat Asli" column: it is kept in the fixture to prove it is ignored.
const HEADERS = [
  "No Resi", "Tgl. Transaksi", "Tgl. Foto", "Tgl. Input", "Tgl. Manifest", "Pengirim", "Partner", "Reseller", "Telp. Reseller", "Asal Code",
  "Asal", "Asal Kota", "Asal Kecamatan", "Perwakilan", "Tujuan Code", "Tujuan", "Tujuan Kota", "Tujuan Kecamatan", "Zona Tujuan", "Layanan",
  "Kode Promo", "Koli", "Berat", "Berat Asli", "Berat Volume", "Ket. Volume", "Biaya COD", "Nilai COD", "Biaya", "Total Biaya",
  "No Konfirmasi", "Lead Time", "est Lead Time Partner", "SLA Maksimal", "Stage", "Status SLA", "Over SLA (Internal)", "Tgl. Over SLA (Internal)",
  "Over SLA (External)", "Tgl. Over SLA (External)", "Over SLA Partner", "est Tgl. Over SLA Partner", "Usia Paket", "Tgl. Terima Barang",
  "Nama Penerima Barang", "Remark Penerima Barang", "Last Status", "Tgl Last Status", "Last Status (2)", "Tgl Last Status (2)",
  "Final Status Public", "Tgl. Final Status Public", "Last Problem Status", "Tgl Last Problem Status", "Kode Gerai Terakhir", "Gerai Manifest",
  "Gerai Terakhir", "Kota Terakhir", "Catatan", "Cod", "Cut Off", "HS Code", "Return", "Bebas Ongkir", "Transaction Type", "claim Value", "Partner 3PL Name",
];
const col = (h) => HEADERS.indexOf(h);
/** One LPB row (67 columns) with personal data filled in, to prove it never leaves the aggregator. */
function lpbRow(o) {
  const r = new Array(HEADERS.length).fill("");
  const set = (h, v) => (r[col(h)] = v);
  set("No Resi", o.resi);
  set("Tgl. Transaksi", o.date);
  set("Tgl. Manifest", o.manifest || o.date);
  set("Pengirim", "Budi Pengirim Rahasia");
  set("Nama Penerima Barang", "Siti Penerima Rahasia");
  set("Telp. Reseller", "081234567890");
  set("Partner", o.partner || "Tiktok");
  set("Asal Kota", o.asal || "Kab. Bogor");
  set("Perwakilan", o.perwakilan || "TSI");
  set("Tujuan Kota", o.tujuan || "Kota Tasikmalaya");
  set("Tujuan Kecamatan", o.kec || "Cihideung");
  set("Zona Tujuan", o.zona || "C");
  set("Layanan", "REGULER");
  set("Berat", o.berat);
  set("Berat Asli", 999); // ignored
  set("Berat Volume", o.vol === undefined ? 0 : o.vol);
  set("Ket. Volume", o.ket === undefined ? "0x0x0" : o.ket);
  set("Total Biaya", o.biaya === undefined ? 10000 : o.biaya);
  set("Stage", "DELIVERED");
  set("Status SLA", o.sla || "ONTIME");
  set("Last Status", "DELIVERED");
  set("Final Status Public", "DELIVERED");
  set("Gerai Manifest", o.gerai || "TSI KOTA");
  set("Gerai Terakhir", "TSI KOTA");
  set("Cod", o.cod || "N");
  return r;
}
const csvOf = (rows) => rows.map((r) => r.map((v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : v)).join(",")).join("\r\n");

const loadTs = (file) => {
  const out = esbuild.buildSync({ entryPoints: [path.join(ROOT, file)], bundle: true, platform: "node", format: "cjs", write: false, target: "node14", logLevel: "silent" });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
};

// Aggregate groups: [ ...dims, berat, ...measures ].
const BERAT_AT = R.DIMENSION_KEYS.length;
const measuresOf = (g) => Object.fromEntries(R.MEASURES.map((k, i) => [k, g[BERAT_AT + 1 + i]]));
const sumMeasures = (groups) => {
  const out = Object.fromEntries(R.MEASURES.map((k) => [k, 0]));
  for (const g of groups) for (const [k, v] of Object.entries(measuresOf(g))) out[k] = Math.round((out[k] + v) * 100) / 100;
  return out;
};
/** Tier buckets of a period result for a tier list (what the SQL does at query time). */
function bucketsOf(period, tiers) {
  const out = Object.fromEntries(Q.tierBucketKeys(tiers).map((k) => [k, 0]));
  for (const g of period.groups) out[R.bucketOf(g[BERAT_AT], tiers)] += measuresOf(g).rows_total;
  return out;
}
const T = (list) => {
  const v = R.validateTiers(list);
  if (!v.ok) throw new Error(JSON.stringify(v.errors));
  return v.tiers;
};

// Tiny valid images for the export tests.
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
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc((width * 3 + 1) * height, 0xff);
  for (let y = 0; y < height; y++) raw[y * (width * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
/** SOI + SOF0 (w × h, 3 components) + EOI — enough for jpegInfo and the PDF image dictionary. */
function jpegOf(width, height) {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.from([0xff, 0xd9])]);
}
/** Inflated text of every Flate content stream of a PDF. */
function pdfText(buf) {
  const s = buf.toString("latin1");
  const out = [];
  const re = /\/Filter \/FlateDecode >>\nstream\n/g;
  let m;
  while ((m = re.exec(s))) {
    const start = m.index + m[0].length;
    const end = s.indexOf("\nendstream", start);
    out.push(zlib.inflateSync(buf.slice(start, end)).toString("latin1"));
  }
  return out;
}

async function main() {
  const DEF = R.DEFAULT_TIERS;

  section("dynamic weight tiers");
  await test("tier expressions: range, single value, and up (8+, >=8, ≥8), kg / spaces / dash / decimal comma", () => {
    assert.deepStrictEqual(R.parseTier("1-2"), { id: "1-2", label: "1-2 KG", min: 1, max: 2 });
    assert.deepStrictEqual(R.parseTier("3"), { id: "3", label: "3 KG", min: 3, max: 3 });
    assert.deepStrictEqual(R.parseTier("8+"), { id: "8+", label: "8+ KG", min: 8, max: null });
    assert.strictEqual(R.parseTier(">=8").id, "8+");
    assert.strictEqual(R.parseTier("≥ 8 kg").id, "8+");
    assert.strictEqual(R.parseTier(" 1 – 2 KG ").id, "1-2");
    assert.deepStrictEqual(R.parseTier("2,5-3.75"), { id: "2.5-3.75", label: "2.5-3.75 KG", min: 2.5, max: 3.75 });
    assert.strictEqual(R.parseTier("4-4").id, "4");
  });
  await test("bad tier expressions: empty, text, 0 / negative, reversed range, absurd numbers", () => {
    assert.strictEqual(R.parseTier("").error, "empty");
    assert.strictEqual(R.parseTier("abc").error, "format");
    assert.strictEqual(R.parseTier("1-2-3").error, "format");
    assert.strictEqual(R.parseTier("-1").error, "format");
    assert.strictEqual(R.parseTier("0").error, "min");
    assert.strictEqual(R.parseTier("0-3").error, "min");
    assert.strictEqual(R.parseTier("5-2").error, "order");
    assert.strictEqual(R.parseTier("999999999").error, "format");
  });
  await test("a list is sorted by weight; overlap, duplicate, none and > 100 tiers are refused", () => {
    assert.deepStrictEqual(T(["8+", "3", "1-2", "4"]).map((t) => t.id), ["1-2", "3", "4", "8+"]);
    const overlap = R.validateTiers(["1-5", "4-8"]);
    assert.ok(!overlap.ok && overlap.errors.some((e) => e.code === "overlap" && e.text === "1-5" && e.other === "4-8"));
    assert.ok(R.validateTiers(["1-4", "4"]).errors.some((e) => e.code === "overlap"), "shared boundary = overlap (both inclusive)");
    assert.ok(R.validateTiers(["8+", "20-30"]).errors.some((e) => e.code === "overlap"), "open tier covers everything above");
    assert.ok(R.validateTiers(["3", "3"]).errors.some((e) => e.code === "duplicate"));
    assert.deepStrictEqual(R.validateTiers([]).errors, [{ code: "none" }]);
    assert.strictEqual(R.validateTiers(Array.from({ length: 101 }, (_, i) => String(i + 1))).errors[0].code, "too_many");
    assert.ok(R.validateTiers(Array.from({ length: 100 }, (_, i) => String(i + 1))).ok, "100 tiers are fine — no fixed limit below MAX_TIERS");
  });
  await test("any number of tiers works: 1-2, 3, 4, 5, 6, 7, 8+", () => {
    const tiers = T(["1-2", "3", "4", "5", "6", "7", "8+"]);
    const cases = [[1, "tier:1-2"], [2, "tier:1-2"], [3, "tier:3"], [7, "tier:7"], [8, "tier:8+"], [250, "tier:8+"]];
    for (const [v, k] of cases) assert.strictEqual(R.bucketOf(v, tiers), k, `Berat ${v}`);
  });
  await test("buckets: empty / 0 / negative / non-numeric → invalid; a weight between tiers → outside the tiers", () => {
    for (const v of [null, undefined, "", " ", 0, "0", -1, "-3", "abc", "1 kg", "N/A", "-", NaN, Infinity]) assert.strictEqual(R.bucketOf(v, DEF), "t_invalid", `Berat ${JSON.stringify(v)}`);
    assert.strictEqual(R.bucketOf(4.5, DEF), "t_unmatched", "4.5 is neither 1-4 nor 5");
    assert.strictEqual(R.bucketOf(0.5, DEF), "t_unmatched", "below the first tier");
    assert.strictEqual(R.bucketOf(5, T(["1-2", "8+"])), "t_unmatched");
    assert.strictEqual(R.bucketOf("4,5", T(["4.5"])), "tier:4.5");
  });
  await test("default tiers = 1-4, 5, 6-10, 11-20, 21+; tiersText for audit", () => {
    assert.deepStrictEqual(DEF.map((t) => t.id), ["1-4", "5", "6-10", "11-20", "21+"]);
    assert.strictEqual(R.tiersText(DEF), "1-4, 5, 6-10, 11-20, 21+");
  });
  await test("server tier messages are the texts systemMessages.ts localizes", () => {
    const sys = fs.readFileSync(path.join(ROOT, "src", "i18n", "systemMessages.ts"), "utf8");
    const msgs = [
      tierErrorMessage({ code: "none" }), tierErrorMessage({ code: "too_many", max: 100 }), tierErrorMessage({ code: "overlap", text: "1-5", other: "4-8" }),
      tierErrorMessage({ code: "duplicate", text: "3" }), tierErrorMessage({ code: "min", text: "0" }), tierErrorMessage({ code: "order", text: "5-2" }),
      tierErrorMessage({ code: "empty" }), tierErrorMessage({ code: "format", text: "abc" }),
    ];
    assert.deepStrictEqual(msgs.slice(0, 3), ["Add at least one tier.", "At most 100 tiers.", "Tiers 1-5 and 4-8 overlap."]);
    assert.ok(sys.includes("'Add at least one tier'") && sys.includes("'A tier is empty'"));
    for (const re of [/At most \(\\d\+\) tiers/, /Tiers \(\.\+\) and \(\.\+\) overlap/, /is not a tier/]) assert.ok(re.test(sys), String(re));
  });

  section("numbers, dates and periods");
  await test("numbers as text: \"3\", \"2,5\" (decimal comma), \"1.234,5\", \"1,234.5\", formula results; Berat key = 2 decimals, > 0", () => {
    assert.strictEqual(R.parseNumber("3"), 3);
    assert.strictEqual(R.parseNumber(" 2,5 "), 2.5);
    assert.strictEqual(R.parseNumber("1.234,5"), 1234.5);
    assert.strictEqual(R.parseNumber("1,234.5"), 1234.5);
    assert.strictEqual(R.parseNumber({ formula: "A1*2", result: 6 }), 6);
    assert.strictEqual(R.parseNumber("12abc"), null);
    assert.strictEqual(R.beratOf(2.345), 2.35);
    assert.strictEqual(R.beratOf("2,5"), 2.5);
    assert.strictEqual(R.beratOf(0), null);
    assert.strictEqual(R.beratOf(0.001), null, "rounds to 0 → invalid");
  });
  await test("Excel serial, Date, ISO, LPB CSV month/day/year, day>12 swap, dd-mm-yyyy", () => {
    assert.strictEqual(R.parseLpbDate(46327), "2026-11-01");
    assert.strictEqual(R.parseLpbDate(new Date(Date.UTC(2026, 10, 30, 23, 0))), "2026-11-30");
    assert.strictEqual(R.parseLpbDate("2026-12-06 15:53:00"), "2026-12-06");
    assert.strictEqual(R.parseLpbDate("12/6/2026 15:53"), "2026-12-06");
    assert.strictEqual(R.parseLpbDate("25/11/2026"), "2026-11-25");
    assert.strictEqual(R.parseLpbDate("06-12-2026"), "2026-12-06");
    assert.strictEqual(R.parseLpbDate("46327"), "2026-11-01");
    for (const bad of ["", null, "kemarin", "13/13/2026", 5, "2026-13-01"]) assert.strictEqual(R.parseLpbDate(bad), null, String(bad));
  });
  await test("periods are YYYY-MM", () => {
    assert.ok(R.isPeriod("2026-11"));
    for (const bad of ["2026-13", "2026-1", "26-11", "2026-00", ""]) assert.ok(!R.isPeriod(bad), bad);
  });

  section("aggregator (worker side)");
  await test("Berat is kept per group, so any tier list adds up to the Grand Total; skipped rows counted", () => {
    const agg = new R.VolumeAggregator();
    agg.push(HEADERS);
    const rows = [
      lpbRow({ resi: "100", date: 46328, berat: 1 }),
      lpbRow({ resi: "101", date: 46328, berat: 4 }),
      lpbRow({ resi: "102", date: 46329, berat: 5 }),
      lpbRow({ resi: "103", date: 46330, berat: 7, vol: 7, ket: "30x20x10" }),
      lpbRow({ resi: "104", date: 46330, berat: 15 }),
      lpbRow({ resi: "105", date: 46330, berat: 30 }),
      lpbRow({ resi: "106", date: 46330, berat: 0 }),
      lpbRow({ resi: "107", date: 46330, berat: "" }),
      lpbRow({ resi: "108", date: 46330, berat: "abc" }),
      lpbRow({ resi: "100", date: 46330, berat: 9 }), // duplicate resi
      lpbRow({ resi: "109", date: "", berat: 2 }), // no date
      lpbRow({ resi: "110", date: 46358, berat: 2 }), // 2026-12-02
    ];
    rows.forEach((r) => agg.push(r));
    for (let i = 0; i < 50; i++) agg.push(new Array(67).fill(null)); // trailing empty rows of the export
    const res = agg.result();
    assert.deepStrictEqual(res.counts, { rows: 10, blank: 50, duplicate: 1, noDate: 1, invalid: 3, lossyResi: 0 });
    assert.deepStrictEqual(res.periods.map((p) => p.period), ["2026-11", "2026-12"]);
    const nov = res.periods[0];
    assert.deepStrictEqual([nov.rows, nov.invalid], [9, 3]);
    assert.deepStrictEqual(bucketsOf(nov, DEF), { "tier:1-4": 2, "tier:5": 1, "tier:6-10": 1, "tier:11-20": 1, "tier:21+": 1, t_invalid: 3, t_unmatched: 0 });
    // Another tier list, same stored groups — no reprocessing.
    assert.deepStrictEqual(bucketsOf(nov, T(["1-2", "3", "4", "8+"])), { "tier:1-2": 1, "tier:3": 0, "tier:4": 1, "tier:8+": 2, t_invalid: 3, t_unmatched: 2 });
    for (const tiers of [DEF, T(["1-2", "3", "4", "8+"]), T(["100+"])]) {
      assert.strictEqual(Object.values(bucketsOf(nov, tiers)).reduce((a, b) => a + b, 0), nov.rows, R.tiersText(tiers));
    }
    assert.deepStrictEqual([nov.dateMin, nov.dateMax], ["2026-11-02", "2026-11-04"]); // serial 46328 = 2026-11-02
    assert.deepStrictEqual(res.perwakilan, { TSI: 10 });
  });
  await test("aggregates carry only the analysed fields + Berat + measures — no resi, sender, recipient, phone or Berat Asli", () => {
    const agg = new R.VolumeAggregator();
    agg.push(HEADERS);
    agg.push(lpbRow({ resi: "998877665544", date: 46328, berat: 7, vol: 9, ket: "40x30x20", biaya: 25000 }));
    const res = agg.result();
    const text = JSON.stringify(res);
    for (const secret of ["998877665544", "Budi Pengirim Rahasia", "Siti Penerima Rahasia", "081234567890"]) assert.ok(!text.includes(secret), secret);
    assert.ok(!text.includes("999"), "Berat Asli (999) is not read");
    const g = res.periods[0].groups[0];
    assert.strictEqual(g.length, R.DIMENSION_KEYS.length + 1 + R.MEASURES.length);
    assert.strictEqual(g[BERAT_AT], 7);
    assert.deepStrictEqual(measuresOf(g), { rows_total: 1, sum_berat_volume: 9, sum_total_biaya: 25000 });
    assert.ok(!R.MEASURES.some((k) => /asli/.test(k)) && !Object.keys(R.mapHeader(HEADERS).index).some((k) => /asli/i.test(k)));
  });
  await test("measures: resi count, Σ Berat Volume (> 0 only); Ket. Volume is not read", () => {
    const agg = new R.VolumeAggregator();
    agg.push(HEADERS);
    agg.push(lpbRow({ resi: "1", date: 46328, berat: 3, vol: 7, ket: "30x30x30" }));
    agg.push(lpbRow({ resi: "2", date: 46328, berat: 5, vol: 0 }));
    agg.push(lpbRow({ resi: "3", date: 46328, berat: 4, vol: 2, ket: "0x0x0" }));
    agg.push(lpbRow({ resi: "4", date: 46328, berat: "", vol: 6 })); // invalid Berat: the whole volume weight counts
    agg.push(lpbRow({ resi: "5", date: 46328, berat: 5, vol: 5, ket: "-" }));
    const m = sumMeasures(agg.result().periods[0].groups);
    assert.deepStrictEqual(
      [m.rows_total, m.sum_berat_volume, m.sum_total_biaya],
      [5, 20, 50000]
    );
    assert.deepStrictEqual(Object.keys(m), ["rows_total", "sum_berat_volume", "sum_total_biaya"]);
  });
  await test("same fields + same Berat → one group; a resi saved by Excel as 9.99E+11 is not a duplicate", () => {
    const agg = new R.VolumeAggregator();
    agg.push(HEADERS);
    agg.push(lpbRow({ resi: "9.99E+11", date: 46328, berat: 1 }));
    agg.push(lpbRow({ resi: "9.99E+11", date: 46328, berat: 1 }));
    agg.push(lpbRow({ resi: "201", date: 46328, berat: 2 }));
    agg.push(lpbRow({ resi: "200", date: 46328, berat: 3, tujuan: "Kab. Ciamis" }));
    const res = agg.result();
    assert.strictEqual(res.counts.rows, 4);
    assert.strictEqual(res.counts.lossyResi, 2);
    const groups = res.periods[0].groups;
    assert.strictEqual(groups.length, 3);
    assert.strictEqual(measuresOf(groups.find((g) => g[BERAT_AT] === 1)).rows_total, 2);
  });
  await test("date basis Tgl. Manifest moves a row to the manifest month", () => {
    const agg = new R.VolumeAggregator({ dateBasis: "manifest" });
    agg.push(HEADERS);
    agg.push(lpbRow({ resi: "1", date: 46356, manifest: 46358, berat: 1 })); // trx 2026-11-30, manifest 2026-12-02
    assert.deepStrictEqual(agg.result().periods.map((p) => p.period), ["2026-12"]);
  });
  await test("missing required columns → COLUMNS_MISSING (no Berat Asli needed); no header → HEADER_NOT_FOUND; too many groups", () => {
    const agg = new R.VolumeAggregator();
    assert.throws(() => agg.push(["No Resi", "Berat", "Asal Kota"]), (e) => e.code === "COLUMNS_MISSING" && /Tgl\. Transaksi/.test(e.message) && !/Asli/.test(e.message));
    const ok = new R.VolumeAggregator();
    assert.strictEqual(ok.push(["No Resi", "Tgl. Transaksi", "Berat"]), true, "Berat Asli / Berat Volume are optional");
    assert.throws(() => new R.VolumeAggregator().result(), (e) => e.code === "HEADER_NOT_FOUND");
    const small = new R.VolumeAggregator({ maxGroups: 2 });
    small.push(HEADERS);
    small.push(lpbRow({ resi: "1", date: 46328, berat: 1, tujuan: "A" }));
    small.push(lpbRow({ resi: "2", date: 46328, berat: 1, tujuan: "B" }));
    assert.throws(() => small.push(lpbRow({ resi: "3", date: 46328, berat: 2, tujuan: "A" })), (e) => e.code === "TOO_MANY_GROUPS", "Berat is part of the group key");
  });
  await test("the header is found below title rows", () => {
    const agg = new R.VolumeAggregator();
    assert.strictEqual(agg.push(["LAPORAN LPB TSI"]), false);
    assert.strictEqual(agg.push([]), false);
    assert.strictEqual(agg.push(HEADERS), true);
    agg.push(lpbRow({ resi: "1", date: 46328, berat: 1 }));
    assert.strictEqual(agg.result().counts.rows, 1);
  });
  await test("wilayah check: the main Perwakilan must be the dest code of the chosen wilayah", () => {
    assert.strictEqual(R.perwakilanMismatch({ TSI: 100, GRT: 2 }, "TSI"), null);
    assert.deepStrictEqual(R.perwakilanMismatch({ GRT: 100 }, "TSI"), { expected: "TSI", found: "GRT" });
    assert.strictEqual(R.perwakilanMismatch({ GRT: 100 }, null), null, "no dest code → not checkable");
  });

  section("streaming readers (generated fixtures)");
  await test("CSV parser: quoted separators, escaped quotes, line breaks inside quotes, CRLF, BOM, ';' files", () => {
    const rows = [];
    const p = createCsvParser((r) => rows.push(r));
    const text = '\ufeffa,b,c\r\n1,"x, y","say ""hi"""\r\n2,"line1\nline2",z\r\n\r\n3,,\r\n';
    for (let i = 0; i < text.length; i += 3) p.write(text.slice(i, i + 3)); // tiny chunks
    p.end();
    assert.deepStrictEqual(rows, [["a", "b", "c"], ["1", "x, y", 'say "hi"'], ["2", "line1\nline2", "z"], ["3", "", ""]]);
    const semi = [];
    const p2 = createCsvParser((r) => semi.push(r));
    p2.write("No Resi;Berat\n1;2,5\n");
    p2.end();
    assert.deepStrictEqual(semi, [["No Resi", "Berat"], ["1", "2,5"]]);
  });
  await test("format detection by name + magic bytes (old .xls refused)", () => {
    const zip = Buffer.from([0x50, 0x4b, 3, 4]);
    const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0]);
    const txt = Buffer.from("No R");
    assert.strictEqual(detectFormat("LPB.xlsx", zip), "xlsx");
    assert.strictEqual(detectFormat("LPB.csv", txt), "csv");
    assert.strictEqual(detectFormat("LPB.xls", ole), null);
    assert.strictEqual(detectFormat("LPB.xlsx", txt), null);
    assert.strictEqual(detectFormat("LPB.csv", zip), null);
  });
  const rowsSmall = [
    HEADERS,
    lpbRow({ resi: "300", date: "11/1/2026 08:00", berat: 1 }),
    lpbRow({ resi: "301", date: "11/2/2026 09:00", berat: "6" }),
    lpbRow({ resi: "302", date: "12/1/2026 10:00", berat: "0" }),
    lpbRow({ resi: "303", date: "12/2/2026 10:00", berat: 25, tujuan: 'Kota "Banjar", Jabar' }),
  ];
  await test("CSV file → worker result (same as the aggregator)", async () => {
    const f = path.join(TMP, "lpb.csv");
    fs.writeFileSync(f, `\ufeff${csvOf(rowsSmall)}\r\n`);
    const res = await runWorker({ filePath: f, format: "csv", dateBasis: "transaksi", maxGroups: 1000 }, () => {});
    assert.deepStrictEqual(res.counts, { rows: 4, blank: 0, duplicate: 0, noDate: 0, invalid: 1, lossyResi: 0 });
    const b = res.periods.map((p) => [p.period, bucketsOf(p, DEF)]);
    assert.deepStrictEqual(b.map(([p, x]) => [p, x["tier:1-4"], x["tier:6-10"], x["tier:21+"], x.t_invalid]), [["2026-11", 1, 1, 0, 0], ["2026-12", 0, 0, 1, 1]]);
    const tujuan = res.periods[1].groups.map((g) => g[R.DIMENSION_KEYS.indexOf("tujuan_kota")]);
    assert.ok(tujuan.includes('Kota "Banjar", Jabar'));
  });
  await test("XLSX file (Excel serial dates, trailing empty rows, 2nd sheet ignored) streamed → same buckets; progress reported", async () => {
    const f = path.join(TMP, "lpb.xlsx");
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("LPB");
    ws.addRow(HEADERS);
    ws.addRow(lpbRow({ resi: "300", date: 46328, berat: 1 }));
    ws.addRow(lpbRow({ resi: "301", date: 46329, berat: 6 }));
    ws.addRow(lpbRow({ resi: "302", date: 46357, berat: 0 }));
    ws.addRow(lpbRow({ resi: "303", date: 46359, berat: 25 }));
    for (let i = 0; i < 20; i++) ws.addRow([null, null, null]).getCell(30).value = "";
    wb.addWorksheet("Other").addRow(["No Resi", "Berat"]);
    await wb.xlsx.writeFile(f);
    const progress = [];
    const res = await runWorker({ filePath: f, format: "xlsx", dateBasis: "transaksi", maxGroups: 1000 }, (m) => progress.push(m));
    assert.strictEqual(res.counts.rows, 4);
    assert.deepStrictEqual(res.periods.map((p) => [p.period, p.rows, p.invalid]), [["2026-11", 2, 0], ["2026-12", 2, 1]]);
    assert.ok(progress.length >= 1 && progress[progress.length - 1].bytes === fs.statSync(f).size, "last progress = whole file");
  });
  await test("readRows streams (never the whole file): a 20 000-row CSV", async () => {
    const f = path.join(TMP, "big.csv");
    const out = fs.createWriteStream(f);
    out.write(`${HEADERS.join(",")}\n`);
    for (let i = 0; i < 20000; i++) out.write(`${csvOf([lpbRow({ resi: String(500000 + i), date: "11/5/2026", berat: (i % 30) + 1 })])}\n`);
    await new Promise((r) => out.end(r));
    let n = 0;
    await readRows(f, "csv", () => n++);
    assert.strictEqual(n, 20001);
  });

  section("query / preset validation (custom field picker)");
  await test("defaults: every tier bucket + grand total; sort by period when grouped by period; page size ≤ 200", () => {
    const q = Q.normalizeQuery({ periodFrom: "2026-06", periodTo: "2026-11", groupBy: "period", pageSize: "1000" }, { mode: "all" }, DEF);
    assert.deepStrictEqual(q.metrics, ["tier:1-4", "tier:5", "tier:6-10", "tier:11-20", "tier:21+", "t_invalid", "t_unmatched", "grand_total"]);
    assert.deepStrictEqual([q.sort, q.dir, q.pageSize, q.page], ["period", "asc", 200, 1]);
  });
  await test("custom selection: fields (≤ 4, Berat too), metrics in a stable order, \"tiers\" expands, filters from JSON and f.<field>", () => {
    const q = Q.normalizeQuery({ periodFrom: "2026-11", groupBy: "tujuan_kota,zona", metrics: "sum_berat,tier:5,grand_total", filters: JSON.stringify({ zona: ["C", "D"] }), "f.cod": "Y|N" }, { mode: "all" }, DEF);
    assert.deepStrictEqual(q.groupBy, ["tujuan_kota", "zona"]);
    assert.deepStrictEqual(q.metrics, ["tier:5", "grand_total", "sum_berat"]);
    assert.deepStrictEqual(q.filters, { zona: ["C", "D"], cod: ["Y", "N"] });
    assert.strictEqual(q.periodTo, "2026-11");
    const tiers = T(["1-2", "3", "8+"]);
    assert.deepStrictEqual(Q.normalizeQuery({ periodFrom: "2026-11", metrics: "tiers" }, { mode: "all" }, tiers).metrics, ["tier:1-2", "tier:3", "tier:8+", "t_invalid", "t_unmatched"]);
    const byBerat = Q.normalizeQuery({ periodFrom: "2026-11", groupBy: "berat" }, { mode: "all" }, tiers);
    assert.deepStrictEqual([byBerat.groupBy, byBerat.sort, byBerat.dir], [["berat"], "berat", "asc"]);
  });
  await test("a tier removed since a preset was saved is dropped, not refused; other unknown metrics are refused", () => {
    const q = Q.normalizeQuery({ periodFrom: "2026-11", metrics: "tier:1-4,tier:99,grand_total" }, { mode: "all" }, T(["1-4", "5+"]));
    assert.deepStrictEqual(q.metrics, ["tier:1-4", "grand_total"]);
    for (const gone of ["sum_berat_asli", "volume_rows", "volume_share", "volume_over_rows", "selisih_volume", "ket_volume_rows"]) {
      assert.throws(() => Q.normalizeQuery({ periodFrom: "2026-11", metrics: gone }, { mode: "all" }, DEF), (e) => e.code === "VOLUME_METRIC_UNKNOWN", gone);
    }
  });
  await test("refused: unknown field / metric, > 4 fields, bad months, > 36 months, reversed range, > 50 filter values, Berat filter", () => {
    const bad = [
      [{ periodFrom: "2026-11", groupBy: "no_resi" }, "VOLUME_FIELD_UNKNOWN"],
      [{ periodFrom: "2026-11", groupBy: "pengirim" }, "VOLUME_FIELD_UNKNOWN"],
      [{ periodFrom: "2026-11", groupBy: "berat_asli" }, "VOLUME_FIELD_UNKNOWN"],
      [{ periodFrom: "2026-11", metrics: "sum(1)" }, "VOLUME_METRIC_UNKNOWN"],
      [{ periodFrom: "2026-11", metrics: "tier:1); DROP TABLE x;--" }, "VOLUME_METRIC_UNKNOWN"],
      [{ periodFrom: "2026-11", groupBy: "period,zona,cod,stage,partner" }, "VOLUME_GROUP_TOO_MANY"],
      [{ periodFrom: "2026-13" }, "VOLUME_PERIOD_INVALID"],
      [{ periodFrom: "2023-01", periodTo: "2026-11" }, "VOLUME_PERIOD_RANGE"],
      [{ periodFrom: "2026-11", periodTo: "2026-10" }, "VOLUME_PERIOD_ORDER"],
      [{ periodFrom: "2026-11", filters: { zona: Array.from({ length: 51 }, (_, i) => String(i)) } }, "VOLUME_FILTER_TOO_MANY"],
      [{ periodFrom: "2026-11", filters: { "a.zona); DROP TABLE x;--": ["1"] } }, "VOLUME_FIELD_UNKNOWN"],
      [{ periodFrom: "2026-11", filters: "{not json" }, "VOLUME_FILTER_INVALID"],
    ];
    for (const [input, code] of bad) assert.throws(() => Q.normalizeQuery(input, { mode: "all" }, DEF), (e) => e.code === code && e.status === 400, JSON.stringify(input));
  });
  await test("scope: a leader hub is forced to its wilayah, another wilayah → 403, no wilayah set → 403", () => {
    const scoped = { mode: "scoped", wilayahId: 7 };
    assert.strictEqual(Q.normalizeQuery({ periodFrom: "2026-11" }, scoped, DEF).wilayahId, 7);
    assert.throws(() => Q.normalizeQuery({ periodFrom: "2026-11", wilayahId: 8 }, scoped, DEF), (e) => e.status === 403 && e.code === "SCOPE_WILAYAH");
    assert.throws(() => Q.normalizeQuery({ periodFrom: "2026-11" }, { mode: "missing" }, DEF), (e) => e.status === 403 && e.code === "SCOPE_MISSING");
    assert.strictEqual(Q.normalizeQuery({ periodFrom: "2026-11", wilayahId: "8" }, { mode: "all" }, DEF).wilayahId, 8);
  });
  await test("built-in presets only use known fields and metrics (weight distribution by Berat included)", () => {
    for (const p of R.BUILTIN_PRESETS) {
      const q = Q.normalizeQuery({ periodFrom: "2026-11", groupBy: p.groupBy, metrics: p.metrics }, { mode: "all" }, DEF);
      assert.deepStrictEqual(q.groupBy, p.groupBy, p.key);
    }
    assert.ok(R.BUILTIN_PRESETS.some((p) => p.groupBy.includes("berat")));
  });

  section("SQL builder (aggregates only, tiers as numeric literals, values bound)");
  await test("tier metrics: inclusive range, single value, and up; outside = Berat set but no tier; invalid = Berat NULL", () => {
    const cat = Q.metricCatalog(T(["1-2", "3", "8+"]));
    const sql = Object.fromEntries(cat.map((m) => [m.key, m.sql]));
    assert.strictEqual(sql["tier:1-2"], "SUM(CASE WHEN a.berat BETWEEN 1 AND 2 THEN a.rows_total ELSE 0 END)");
    assert.strictEqual(sql["tier:3"], "SUM(CASE WHEN a.berat = 3 THEN a.rows_total ELSE 0 END)");
    assert.strictEqual(sql["tier:8+"], "SUM(CASE WHEN a.berat >= 8 THEN a.rows_total ELSE 0 END)");
    assert.strictEqual(sql.t_invalid, "SUM(CASE WHEN a.berat IS NULL THEN a.rows_total ELSE 0 END)");
    assert.strictEqual(sql.t_unmatched, "SUM(CASE WHEN a.berat IS NOT NULL AND NOT (a.berat BETWEEN 1 AND 2 OR a.berat = 3 OR a.berat >= 8) THEN a.rows_total ELSE 0 END)");
    assert.throws(() => Q.metricCatalog([{ id: "x", label: "x", min: "1); DROP TABLE users;--", max: null }]), /invalid tier bound/);
    assert.ok(!cat.some((m) => /asli/.test(m.key) || /asli/.test(m.sql)));
  });
  await test("summary SQL: generated aliases, every user value a parameter, page LIMIT/OFFSET", () => {
    const q = Q.normalizeQuery({ periodFrom: "2026-06", periodTo: "2026-11", wilayahId: 3, groupBy: "period,tujuan_kota", metrics: "grand_total,t_invalid", filters: { zona: ["C'; DROP TABLE users;--"] }, page: 2, pageSize: 10 }, { mode: "all" }, DEF);
    const s = Q.buildSummarySql(q, DEF);
    assert.ok(!s.rows.sql.includes("DROP"), "filter value not in the SQL text");
    assert.deepStrictEqual(s.rows.params, ["2026-06", "2026-11", 3, "C'; DROP TABLE users;--", 10, 10]);
    assert.ok(/GROUP BY s\.period, a\.tujuan_kota/.test(s.rows.sql));
    assert.ok(/SUM\(a\.rows_total\) AS m\d/.test(s.rows.sql));
    assert.deepStrictEqual(s.alias, { period: "g0", tujuan_kota: "g1", t_invalid: "m0", grand_total: "m1" });
    assert.ok(/FROM volume_aggregates a JOIN volume_snapshots s/.test(s.rows.sql));
    assert.ok(!/no_resi|pengirim|penerima/i.test(s.rows.sql));
    assert.ok(s.tree && s.count.sql.startsWith("SELECT COUNT(*) AS n FROM (SELECT s.period AS g0") && /WITH ROLLUP\) r WHERE r\.g0 IS NOT NULL$/.test(s.count.sql), "two fields: rollup lines counted");
    const one = Q.buildSummarySql(Q.normalizeQuery({ periodFrom: "2026-06", groupBy: "tujuan_kota" }, { mode: "all" }, DEF), DEF);
    assert.ok(!one.tree && one.count.sql.startsWith("SELECT COUNT(*) AS n FROM (SELECT 1"));
  });
  await test("export SQL: every group up to max + 1 (the 'too many' signal), no OFFSET; Berat grouping; numericRow", () => {
    const q = Q.normalizeQuery({ periodFrom: "2026-11", groupBy: "berat" }, { mode: "all" }, DEF);
    const s = Q.buildSummarySql(q, DEF, { limit: false, maxRows: 100 });
    assert.ok(/ LIMIT \?$/.test(s.rows.sql) && /GROUP BY a\.berat/.test(s.rows.sql));
    assert.strictEqual(s.rows.params[s.rows.params.length - 1], 101);
    const row = Q.numericRow({ g0: "2.50", m0: "3", m7: null }, q, s.alias);
    assert.strictEqual(row.berat, "2.5");
    assert.strictEqual(Q.numericRow({ g0: null }, q, s.alias).berat, "", "invalid Berat group");
  });
  await test("filter values SQL: the field's own filter is ignored, LIKE search escaped", () => {
    const q = Q.normalizeQuery({ periodFrom: "2026-11", filters: { zona: ["C"], cod: ["Y"] } }, { mode: "all" }, DEF);
    const s = Q.buildValuesSql(q, "zona", "50%_x");
    assert.ok(!/s\.zona|a\.zona IN/.test(s.sql), s.sql);
    assert.ok(s.params.includes("%50\\%\\_x%"));
    assert.throws(() => Q.buildValuesSql(q, "no_resi"), (e) => e.code === "VOLUME_FIELD_UNKNOWN");
  });

  section("exports (.csv, .xlsx with charts, .pdf report)");
  const expQ = Q.normalizeQuery({ periodFrom: "2026-11", groupBy: "tujuan_kota", metrics: "tier:1-4,grand_total" }, { mode: "all" }, DEF);
  const expRows = [
    { tujuan_kota: "Kota Banjar", grand_total: 10, "tier:1-4": 9 },
    { tujuan_kota: "", grand_total: 2, "tier:1-4": 2 },
    { tujuan_kota: "=HYPERLINK(\"x\")", grand_total: 1, "tier:1-4": 1 },
  ];
  await test("CSV: only the chosen field + metrics, in order, tier titles from the tier list, empty value label, formula guard", () => {
    const csv = X.toCsv(expQ, expRows, "id", DEF);
    const lines = csv.replace(/^\ufeff/, "").trim().split("\r\n");
    assert.strictEqual(lines[0], "Tujuan Kota,1-4 KG,Jumlah Resi");
    assert.strictEqual(lines[1], "Kota Banjar,9,10");
    assert.strictEqual(lines[2], "(kosong),2,2");
    assert.ok(lines[3].startsWith("\"'=HYPERLINK"), lines[3]);
    assert.strictEqual(X.toCsv(expQ, expRows, "en", DEF).split("\r\n")[0].replace(/^\ufeff/, ""), "Destination city,1-4 KG,Resi count");
    const bq = Q.normalizeQuery({ periodFrom: "2026-11", groupBy: "berat", metrics: "grand_total,t_unmatched" }, { mode: "all" }, DEF);
    const bcsv = X.toCsv(bq, [{ berat: "", grand_total: 3, t_unmatched: 0 }], "en", DEF).replace(/^\ufeff/, "").trim().split("\r\n");
    assert.deepStrictEqual(bcsv, ["Weight (kg),Outside the tiers,Resi count", "Invalid weight (<=0 / empty),0,3"]);
  });
  await test("XLSX: Pivot (chosen columns + Grand Total row), Charts (PNG images, proportional, ≤ 900 px) and Info sheets", async () => {
    const q = Q.normalizeQuery({ periodFrom: "2026-06", periodTo: "2026-11", groupBy: "tujuan_kota", metrics: "tier:1-4,grand_total", filters: { zona: ["C"] } }, { mode: "all" }, DEF);
    const charts = [{ title: "Resi per tier per month", png: pngOf(1920, 960) }, { title: "Tier share", png: pngOf(400, 300) }];
    const buf = await X.buildXlsx(q, expRows, { grand_total: 13, "tier:1-4": 12 }, { lang: "en", user: "tester", wilayahName: "Tasikmalaya", tiers: DEF, charts });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    assert.deepStrictEqual(wb.worksheets.map((w) => w.name), ["Pivot", "Charts", "Info"]);
    const ws = wb.getWorksheet("Pivot");
    assert.deepStrictEqual(ws.getRow(1).values.slice(1), ["Destination city", "1-4 KG", "Resi count"]);
    assert.deepStrictEqual(ws.getRow(2).values.slice(1), ["Kota Banjar", 9, 10]);
    assert.deepStrictEqual(ws.getRow(5).values.slice(1), ["Grand Total", 12, 13]);
    const cs = wb.getWorksheet("Charts");
    assert.strictEqual(cs.getImages().length, 2);
    assert.strictEqual(cs.getCell(1, 2).value, "Resi per tier per month");
    const exts = cs.getImages().map((im) => im.range.ext).filter(Boolean);
    if (exts.length === 2) {
      assert.deepStrictEqual([Math.round(exts[0].width), Math.round(exts[0].height)], [900, 450], "scaled to 900 px, same aspect ratio");
      assert.deepStrictEqual([Math.round(exts[1].width), Math.round(exts[1].height)], [400, 300], "small image kept at its size");
    }
    const text = JSON.stringify(wb.getWorksheet("Info").getSheetValues());
    assert.ok(text.includes("2026-06 (June) – 2026-11 (November)") && text.includes("Destination zone: C") && text.includes("Tasikmalaya") && text.includes("1-4 KG, 5 KG"), text);
    const plain = new ExcelJS.Workbook();
    await plain.xlsx.load(await X.buildXlsx(q, expRows, null, { lang: "id", tiers: DEF }));
    assert.deepStrictEqual(plain.worksheets.map((w) => w.name), ["Pivot", "Info"], "no Charts sheet without charts");
  });
  await test("group tree SQL: ≥ 2 fields → GROUP BY … WITH ROLLUP in a subquery, subtotal row before its block, sort inside the innermost group", () => {
    const q = Q.normalizeQuery({ periodFrom: "2026-06", periodTo: "2026-07", groupBy: "period,tujuan_kota,wilayah", metrics: "grand_total" }, { mode: "all" }, DEF);
    assert.deepStrictEqual(q.groupBy, ["wilayah", "period", "tujuan_kota"], "wilayah first, then period, then the rest");
    assert.ok(Q.treeGrouped(q) && !Q.treeGrouped(Q.normalizeQuery({ periodFrom: "2026-06", groupBy: "zona" }, { mode: "all" }, DEF)));
    assert.deepStrictEqual(Q.normalizeQuery({ periodFrom: "2026-06", groupBy: "tujuan_kota,wilayah" }, { mode: "all" }, DEF).groupBy, ["tujuan_kota", "wilayah"], "other selections keep the chip order");
    const s = Q.buildSummarySql(q, DEF);
    assert.ok(s.tree);
    assert.ok(/^SELECT r\.\* FROM \(SELECT .* GROUP BY w\.name, s\.period, a\.tujuan_kota WITH ROLLUP\) r WHERE r\.g0 IS NOT NULL ORDER BY /.test(s.rows.sql), s.rows.sql);
    assert.ok(/ORDER BY r\.g0 ASC, \(r\.g1 IS NULL\) DESC, r\.g1 ASC, \(r\.g2 IS NULL\) DESC, r\.g2 ASC LIMIT \? OFFSET \?$/.test(s.rows.sql), s.rows.sql);
    assert.ok(/^SELECT COUNT\(\*\) AS n FROM \(SELECT .* WITH ROLLUP\) r WHERE r\.g0 IS NOT NULL$/.test(s.count.sql));
    const sorted = Q.normalizeQuery({ periodFrom: "2026-06", groupBy: "wilayah,tujuan_kecamatan", metrics: "grand_total", sort: "grand_total", dir: "desc" }, { mode: "all" }, DEF);
    assert.ok(/ORDER BY r\.g0 ASC, \(r\.g1 IS NULL\) DESC, r\.m\d DESC, r\.g1 ASC/.test(Q.buildSummarySql(sorted, DEF).rows.sql), "metric sort inside each wilayah");
    const byW = Q.normalizeQuery({ periodFrom: "2026-06", groupBy: "period,wilayah", sort: "wilayah", dir: "desc" }, { mode: "all" }, DEF);
    assert.ok(/ORDER BY r\.g0 DESC, \(r\.g1 IS NULL\) DESC, r\.g1 ASC/.test(Q.buildSummarySql(byW, DEF).rows.sql));
    const berat = Q.normalizeQuery({ periodFrom: "2026-06", groupBy: "zona,berat" }, { mode: "all" }, DEF);
    const bs = Q.buildSummarySql(berat, DEF);
    assert.ok(bs.rows.sql.includes("IFNULL(a.berat, -1) AS g1"), "invalid Berat is -1, so NULL only means a subtotal");
    assert.deepStrictEqual(Q.numericRow({ g0: "C", g1: "-1.00", m0: "2" }, berat, bs.alias, true), { zona: "C", berat: "", _level: 2, ...Q.numericRow({ m0: "2" }, { groupBy: [], metrics: berat.metrics }, bs.alias) });
    assert.strictEqual(Q.numericRow({ g0: "C", g1: null }, berat, bs.alias, true)._level, 1, "subtotal of zona C");
    const flat = Q.buildSummarySql(Q.normalizeQuery({ periodFrom: "2026-06", groupBy: "wilayah,period" }, { mode: "all" }, DEF), DEF, { limit: false, maxRows: 10, flat: true });
    assert.ok(!flat.tree && !/ROLLUP/.test(flat.rows.sql), "flat (chart data): no rollup");
  });
  const TREE = require("../server/volume/tree");
  await test("group tree builder: Wilayah → Periode — wilayah once with subtotals, months indented; the same in csv / xlsx / pdf", async () => {
    const g = Q.normalizeQuery({ periodFrom: "2026-06", periodTo: "2026-07", groupBy: "period,wilayah", metrics: "tier:1-4,grand_total" }, { mode: "all" }, DEF);
    const rows = [
      { wilayah: "Cianjur", period: "", "tier:1-4": 3, grand_total: 4, _level: 1 },
      { wilayah: "Cianjur", period: "2026-06", "tier:1-4": 2, grand_total: 3, _level: 2 },
      { wilayah: "Cianjur", period: "2026-07", "tier:1-4": 1, grand_total: 1, _level: 2 },
      { wilayah: "Garut", period: "", "tier:1-4": 5, grand_total: 5, _level: 1 },
      { wilayah: "Garut", period: "2026-06", "tier:1-4": 5, grand_total: 5, _level: 2 },
    ];
    const e = TREE.pivotEntries(g, rows);
    assert.deepStrictEqual(e.map((x) => [x.type, x.level, x.type === "group" ? x.value : x.row.period]), [["group", 0, "Cianjur"], ["row", 1, "2026-06"], ["row", 1, "2026-07"], ["group", 0, "Garut"], ["row", 1, "2026-06"]]);
    assert.deepStrictEqual(e[0].values, { "tier:1-4": 3, grand_total: 4 }, "subtotals on the group row");
    assert.ok(!("_level" in e[1].row));
    assert.deepStrictEqual(TREE.leafRows(g, rows).length, 3);
    assert.deepStrictEqual(X.columnsOf(g, "id", DEF).map((c) => c.title), ["Wilayah / Periode", "Nama Bulan", "1-4 KG", "Jumlah Resi"], "no repeated Wilayah column");
    const csv = X.toCsv(g, rows, "id", DEF).replace(/^\ufeff/, "").trim().split("\r\n");
    assert.deepStrictEqual(csv, ["Wilayah / Periode,Nama Bulan,1-4 KG,Jumlah Resi", "Cianjur,,3,4", "2026-06,Juni,2,3", "2026-07,Juli,1,1", "Garut,,5,5", "2026-06,Juni,5,5"]);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await X.buildXlsx(g, rows, { "tier:1-4": 8, grand_total: 9 }, { lang: "id", tiers: DEF }));
    const ws = wb.getWorksheet("Pivot");
    assert.deepStrictEqual([2, 3, 4, 5, 6].map((r) => ws.getRow(r).getCell(1).value), ["Cianjur", "2026-06", "2026-07", "Garut", "2026-06"]);
    assert.deepStrictEqual([1, 2, 3, 4].map((c) => ws.getRow(2).getCell(c).value), ["Cianjur", null, 3, 4], "group row: wilayah + subtotals");
    assert.ok(ws.getRow(2).font.bold && ws.getRow(2).getCell(4).fill.fgColor.argb === "FFDCE6F5", "bold, shaded across");
    assert.strictEqual(ws.getRow(3).getCell(1).alignment.indent, 1, "months indented under the wilayah");
    assert.deepStrictEqual([ws.getRow(2).outlineLevel, ws.getRow(3).outlineLevel], [0, 1], "Excel outline: months collapse under their wilayah");
    assert.deepStrictEqual(ws.getRow(3).values.slice(1), ["2026-06", "Juni", 2, 3]);
    assert.deepStrictEqual(ws.getRow(7).values.slice(1), ["Grand Total", "", 8, 9]);
    const info = JSON.stringify(wb.getWorksheet("Info").getSheetValues());
    assert.ok(info.includes("1. Wilayah → 2. Periode"), info);
    const pdf = pdfText(X.buildPdfReport(g, rows, { "tier:1-4": 8, grand_total: 9 }, { lang: "id", tiers: DEF })).join("\n");
    assert.ok(pdf.includes("(Cianjur)") && pdf.includes("(Garut)") && pdf.includes("(Juni)"), "pdf group rows");
    assert.ok(pdf.indexOf("(Cianjur)") < pdf.indexOf("(Juli)") && pdf.indexOf("(Juli)") < pdf.indexOf("(Garut)"), "months under their wilayah");
  });
  await test("group tree builder: Wilayah → Tujuan Kecamatan, 3 levels (Wilayah → Periode → Gerai), a page starting mid-block repeats its parents", async () => {
    const q = Q.normalizeQuery({ periodFrom: "2026-06", groupBy: "wilayah,tujuan_kecamatan", metrics: "grand_total,avg_berat" }, { mode: "all" }, DEF);
    const rows = [
      { wilayah: "Cianjur", tujuan_kecamatan: "", grand_total: 7, avg_berat: 1.5, _level: 1 },
      { wilayah: "Cianjur", tujuan_kecamatan: "Cugenang", grand_total: 5, avg_berat: 1.2, _level: 2 },
      { wilayah: "Cianjur", tujuan_kecamatan: "", grand_total: 2, avg_berat: 2.25, _level: 2 },
    ];
    assert.deepStrictEqual(X.columnsOf(q, "en", DEF).map((c) => c.title), ["Wilayah / Destination district", "Resi count", "Average weight (kg)"]);
    const csv = X.toCsv(q, rows, "id", DEF).replace(/^\ufeff/, "").trim().split("\r\n");
    assert.deepStrictEqual(csv, ["Wilayah / Tujuan Kecamatan,Jumlah Resi,Rata-rata Berat (kg)", "Cianjur,7,1.5", "Cugenang,5,1.2", "(kosong),2,2.25"], "average subtotal from SQL, empty value label");
    const q3 = Q.normalizeQuery({ periodFrom: "2026-06", periodTo: "2026-07", groupBy: "wilayah,period,gerai_manifest", metrics: "grand_total" }, { mode: "all" }, DEF);
    // Page 2 starts inside Cianjur / 2026-07 (their group rows were on page 1).
    const page = [
      { wilayah: "Cianjur", period: "2026-07", gerai_manifest: "G2", grand_total: 1, _level: 3 },
      { wilayah: "Garut", period: "", gerai_manifest: "", grand_total: 4, _level: 1 },
      { wilayah: "Garut", period: "2026-06", gerai_manifest: "", grand_total: 4, _level: 2 },
      { wilayah: "Garut", period: "2026-06", gerai_manifest: "G9", grand_total: 4, _level: 3 },
    ];
    const e = TREE.pivotEntries(q3, page);
    assert.deepStrictEqual(e.map((x) => [x.type, x.level, x.type === "group" ? `${x.value}${x.continued ? "…" : ""}` : x.row.gerai_manifest]), [
      ["group", 0, "Cianjur…"], ["group", 1, "2026-07…"], ["row", 2, "G2"], ["group", 0, "Garut"], ["group", 1, "2026-06"], ["row", 2, "G9"],
    ]);
    assert.strictEqual(e[0].values, null, "a repeated parent has no subtotals (they are on its own page)");
    assert.deepStrictEqual(X.columnsOf(q3, "id", DEF).map((c) => c.title), ["Wilayah / Periode / Gerai Manifest", "Jumlah Resi"]);
    const lines = X.toCsv(q3, page, "id", DEF).replace(/^\ufeff/, "").trim().split("\r\n");
    assert.deepStrictEqual(lines.slice(1), ["Cianjur (lanjutan),", "2026-07 (Juli) (lanjutan),", "G2,1", "Garut,4", "2026-06 (Juni),4", "G9,4"]);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await X.buildXlsx(q3, page.slice(1), null, { lang: "id", tiers: DEF }));
    const ws = wb.getWorksheet("Pivot");
    assert.deepStrictEqual([2, 3, 4].map((r) => [ws.getRow(r).getCell(1).value, ws.getRow(r).outlineLevel, (ws.getRow(r).getCell(1).alignment && ws.getRow(r).getCell(1).alignment.indent) || 0]), [["Garut", 0, 0], ["2026-06 (Juni)", 1, 1], ["G9", 2, 2]]);
    const flatQ = Q.normalizeQuery({ periodFrom: "2026-06", groupBy: "zona", metrics: "grand_total" }, { mode: "all" }, DEF);
    assert.deepStrictEqual(TREE.pivotEntries(flatQ, [{ zona: "C", grand_total: 1 }]), [{ type: "row", level: 0, row: { zona: "C", grand_total: 1 } }], "one field: flat rows");
  });
  const CH = require("../server/volume/chart");
  await test("chart data rules: per-wilayah charts for every wilayah + Periode; chart metrics follow the chosen measures; months summed (average recomputed)", () => {
    const all = Q.normalizeQuery({ periodFrom: "2026-06", periodTo: "2026-07", groupBy: "wilayah,period", metrics: "tiers,grand_total,avg_berat,sum_total_biaya" }, { mode: "all" }, DEF);
    assert.ok(CH.perWilayahCharts(all));
    assert.ok(CH.perWilayahCharts({ ...all, groupBy: ["period"] }), "Periode alone, every wilayah");
    assert.ok(!CH.perWilayahCharts({ ...all, wilayahId: 3 }), "one wilayah: collective only");
    assert.ok(!CH.perWilayahCharts({ ...all, groupBy: ["wilayah", "zona"] }), "no Periode: no monthly chart per wilayah");
    const metrics = CH.chartMetricsOf(all, DEF);
    assert.deepStrictEqual(metrics, ["tier:1-4", "tier:5", "tier:6-10", "tier:11-20", "tier:21+", "t_invalid", "t_unmatched", "grand_total", "avg_berat", "sum_total_biaya"]);
    assert.deepStrictEqual(CH.readMetricsOf(metrics).slice(-1), ["sum_berat"], "Total berat read to recompute the average");
    const rows = [
      { wilayah: "Cianjur", period: "2026-06", grand_total: 4, t_invalid: 1, sum_berat: 6, avg_berat: 2, sum_total_biaya: 10.5 },
      { wilayah: "Garut", period: "2026-06", grand_total: 2, t_invalid: 0, sum_berat: 3, avg_berat: 1.5, sum_total_biaya: 0.25 },
      { wilayah: "Garut", period: "2026-07", grand_total: 1, t_invalid: 1, sum_berat: 0, avg_berat: null, sum_total_biaya: 1 },
    ];
    assert.deepStrictEqual(CH.sumByPeriod(rows, ["grand_total", "t_invalid", "avg_berat", "sum_total_biaya"]), [
      { period: "2026-06", grand_total: 6, t_invalid: 1, avg_berat: 1.8, sum_total_biaya: 10.75 },
      { period: "2026-07", grand_total: 1, t_invalid: 1, avg_berat: null, sum_total_biaya: 1 },
    ], "average = Σ berat / resi with a valid weight (9 / 5), not the mean of averages");
    assert.deepStrictEqual(CH.otherOf([{ grand_total: 3, avg_berat: 2 }], { grand_total: 5, avg_berat: 1.7 }, ["grand_total", "avg_berat"]), { grand_total: 2, avg_berat: null });
    assert.strictEqual(CH.otherOf([{ grand_total: 5 }], { grand_total: 5 }, ["grand_total"]), null);
    assert.strictEqual(CH.categoryDim({ groupBy: ["period", "berat", "zona"] }), "zona", "Berat has the histogram, not the category bars");
    assert.deepStrictEqual([CH.crossDims({ groupBy: ["zona", "status_sla"] }), CH.crossDims({ groupBy: ["period", "zona"] })], [["zona", "status_sla"], null]);
    const h = CH.beratBins([{ berat: "", grand_total: 2 }, { berat: "0.5", grand_total: 1 }, { berat: "1", grand_total: 3 }, { berat: "3.2", grand_total: 4 }, { berat: "45", grand_total: 1 }]);
    assert.strictEqual(h.invalid, 2);
    assert.deepStrictEqual(h.bins.slice(0, 4).map((b) => [b.key, b.from, b.to, b.grand_total]), [["1", 0, 1, 4], ["2", 1, 2, 0], ["3", 2, 3, 0], ["4", 3, 4, 4]], "1 kg buckets (empty ones kept: a histogram has no gaps)");
    assert.deepStrictEqual(h.bins[h.bins.length - 1], { key: ">30", from: 30, to: null, grand_total: 1 });
  });
  await test("XLSX charts: sheet \"Diagram\" (collective, one per row) + \"Diagram per Wilayah\" (two per row) — titles above, no overlap", async () => {
    const q = Q.normalizeQuery({ periodFrom: "2026-06", periodTo: "2026-07", groupBy: "wilayah,period", metrics: "tiers,grand_total" }, { mode: "all" }, DEF);
    const charts = [
      { title: "Resi per tier per bulan", png: pngOf(1920, 800), section: "collective" },
      { title: "Jumlah Resi per bulan", png: pngOf(1920, 700), section: "collective" },
      ...["Cianjur", "Garut", "Subang"].map((w) => ({ title: `${w} — Tier berat (KG) per bulan`, png: pngOf(840, 480), section: "wilayah" })),
    ];
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await X.buildXlsx(q, [], null, { lang: "id", tiers: DEF, charts }));
    assert.deepStrictEqual(wb.worksheets.map((w) => w.name), ["Pivot", "Diagram", "Diagram per Wilayah", "Info"]);
    const col = wb.getWorksheet("Diagram");
    assert.strictEqual(col.getImages().length, 2);
    const ci = col.getImages().map((im) => im.range.tl);
    assert.ok(ci[1].nativeRow > ci[0].nativeRow + 375 / 20, "the 2nd collective chart (900 × 375 px) starts below the 1st");
    const per = wb.getWorksheet("Diagram per Wilayah");
    const imgs = per.getImages();
    assert.strictEqual(imgs.length, 3);
    const tl = imgs.map((im) => [im.range.tl.nativeCol, im.range.tl.nativeRow]);
    assert.strictEqual(tl[0][1], tl[1][1], "two per row");
    assert.ok(tl[1][0] >= tl[0][0] + Math.ceil(560 / 64), "side by side without overlap");
    assert.ok(tl[2][1] > tl[0][1] + Math.ceil(320 / 20) && tl[2][0] === tl[0][0], "3rd wilayah on the next row, below the first two");
    const exts = imgs.map((im) => im.range.ext).filter(Boolean);
    if (exts.length === 3) assert.deepStrictEqual([Math.round(exts[0].width), Math.round(exts[0].height)], [560, 320], "scaled to 560 px, same aspect ratio");
    assert.strictEqual(per.getCell(tl[0][1], tl[0][0] + 1).value, "Cianjur — Tier berat (KG) per bulan", "title above its chart");
    const pdf = X.buildPdfReport(q, [], null, { lang: "id", tiers: DEF, charts: charts.map((c) => ({ ...c, png: undefined, jpeg: jpegOf(800, 400) })) }).toString("latin1");
    assert.strictEqual((pdf.match(/\/Subtype \/Image/g) || []).length, 2, "the PDF carries the collective charts only");
  });
  await test("month names (Nama Bulan): next to Periode in xlsx / csv / pdf, ID + EN; sheet \"Breakdown Tier\" with the stored months", async () => {
    assert.deepStrictEqual([X.monthName("2026-11", "id"), X.monthName("2026-05", "en"), X.monthName("2026-13", "id"), X.monthName("", "en")], ["November", "May", "", ""]);
    const q = Q.normalizeQuery({ periodFrom: "2026-10", periodTo: "2026-11", groupBy: "period", metrics: "tier:1-4,grand_total" }, { mode: "all" }, DEF);
    assert.deepStrictEqual(X.columnsOf(q, "id", DEF).map((c) => c.title), ["Periode", "Nama Bulan", "1-4 KG", "Jumlah Resi"]);
    const rows = [{ period: "2026-10", "tier:1-4": 2, grand_total: 3 }, { period: "2026-11", "tier:1-4": 4, grand_total: 4 }];
    const csv = X.toCsv(q, rows, "en", DEF).replace(/^\ufeff/, "").trim().split("\r\n");
    assert.deepStrictEqual(csv, ["Period,Month,1-4 KG,Resi count", "2026-10,October,2,3", "2026-11,November,4,4"]);
    const pq = Q.normalizeQuery({ periodFrom: "2026-10", groupBy: "tujuan_kota,period", metrics: "grand_total" }, { mode: "all" }, DEF);
    assert.deepStrictEqual(X.columnsOf(pq, "id", DEF).map((c) => c.title), ["Tujuan Kota / Periode", "Nama Bulan", "Jumlah Resi"], "Nama Bulan next to Periode as the last field");
    assert.strictEqual(X.groupText(X.LABELS.id, "id", { dim: "period", value: "2026-11" }), "2026-11 (November)", "Periode as a group row: month only next to it");
    const breakdown = [
      { period: "2026-11", wilayah: "Tasikmalaya", fileName: "LPB NOV.csv", total: 5, tiers: { "tier:1-4": 3, "tier:5": 1, t_invalid: 1 } },
      { period: "2026-10", wilayah: "Tasikmalaya", fileName: "LPB OKT.csv", total: 2, tiers: { "tier:1-4": 2 } },
    ];
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await X.buildXlsx({ ...q, wilayahId: 7 }, rows, { grand_total: 7, "tier:1-4": 6 }, { lang: "id", tiers: DEF, breakdown }));
    assert.deepStrictEqual(wb.worksheets.map((w) => w.name), ["Pivot", "Breakdown Tier", "Info"]);
    assert.deepStrictEqual(wb.getWorksheet("Pivot").getRow(2).values.slice(1, 3), ["2026-10", "Oktober"]);
    const bt = wb.getWorksheet("Breakdown Tier");
    assert.deepStrictEqual(bt.getRow(1).values.slice(1), ["Periode", "Nama Bulan", "File", "1-4 KG", "5 KG", "6-10 KG", "11-20 KG", "21+ KG", "Berat tidak valid (<=0 / kosong)", "Di luar tier", "Jumlah Resi"]);
    assert.deepStrictEqual(bt.getRow(2).values.slice(1), ["2026-11", "November", "LPB NOV.csv", 3, 1, 0, 0, 0, 1, 0, 5]);
    assert.deepStrictEqual([4, 5, 6, 9, 11].map((c) => bt.getRow(4).getCell(c).value), [5, 1, 0, 1, 7]);
    assert.strictEqual(bt.getRow(4).getCell(1).value, "Grand Total");
    const info = JSON.stringify(wb.getWorksheet("Info").getSheetValues());
    assert.ok(info.includes("2026-10 (Oktober) – 2026-11 (November)"), info);
    const all = new ExcelJS.Workbook();
    await all.xlsx.load(await X.buildXlsx(q, rows, null, { lang: "en", tiers: DEF, breakdown: [] }));
    assert.deepStrictEqual(all.getWorksheet("Tier breakdown").getRow(1).values.slice(1, 4), ["Period", "Month", "Wilayah"], "all wilayah → Wilayah column");
    assert.strictEqual(all.getWorksheet("Tier breakdown").getRow(2).values[1], "No stored month for this selection yet.");
  });
  await test("PDF: valid file, summary + charts (JPEG) + table; header repeated on every page; rows capped with a note", () => {
    const q = Q.normalizeQuery({ periodFrom: "2026-11", groupBy: "tujuan_kota", metrics: "tier:1-4,grand_total" }, { mode: "all" }, DEF);
    const rows = Array.from({ length: 1500 }, (_, i) => ({ tujuan_kota: `Kota ${i}`, "tier:1-4": i, grand_total: i + 1 }));
    const charts = [{ title: "Line", jpeg: jpegOf(1920, 900) }, { title: "Pie", jpeg: jpegOf(1920, 600) }];
    const buf = X.buildPdfReport(q, rows, { grand_total: 99, "tier:1-4": 98 }, { lang: "en", user: "tester", wilayahName: "Tasikmalaya", tiers: DEF, charts, maxRows: 1000 });
    const s = buf.toString("latin1");
    assert.ok(s.startsWith("%PDF-1.4") && s.trimEnd().endsWith("%%EOF"));
    const startxref = Number(/startxref\n(\d+)/.exec(s)[1]);
    assert.strictEqual(s.slice(startxref, startxref + 4), "xref", "xref offset");
    assert.strictEqual((s.match(/\/Subtype \/Image/g) || []).length, 2);
    assert.ok(/\/Width 1920 \/Height 900/.test(s));
    const pages = Number(/\/Type \/Pages \/Kids \[[^\]]*\] \/Count (\d+)/.exec(s)[1]);
    assert.ok(pages > 20, `pages ${pages}`);
    const content = pdfText(buf);
    assert.strictEqual(content.length, pages);
    const all = content.join("\n");
    assert.ok(all.includes("(Volume & Tier Analyzer \\227 Tasikmalaya)"), "title with an em dash in WinAnsi");
    assert.ok(all.includes("(Kota 999)") && !all.includes("(Kota 1000)"), "table capped at 1000 rows");
    assert.ok(all.includes("limited to 1000 of 1500 rows"));
    const headerPages = content.filter((c) => c.includes("(Destination city)")).length;
    assert.ok(headerPages >= pages - 1, `header on ${headerPages} of ${pages} pages`);
    assert.ok(content[pages - 1].includes(`${pages} / ${pages})`), "footer page numbers");
  });
  await test("PDF text helpers: WinAnsi (≥ → >=), width-based shortening with …, JPEG / PNG size", () => {
    assert.strictEqual(P.winAnsi("≥ 5 KG · 3"), ">= 5 KG \u00b7 3");
    assert.strictEqual(P.winAnsi("漢字"), "??");
    const long = "Tujuan Kecamatan yang sangat panjang sekali namanya";
    const f = P.fit(long, 60, 8);
    assert.ok(f.endsWith("\u2026") && P.textWidth(f, 8) <= 60, f);
    assert.strictEqual(P.fit("OK", 60, 8), "OK");
    assert.deepStrictEqual(P.jpegInfo(jpegOf(640, 480)), { width: 640, height: 480, components: 3 });
    assert.strictEqual(P.jpegInfo(Buffer.from("not a jpeg")), null);
    assert.deepStrictEqual(X.pngSize(pngOf(30, 20)), { width: 30, height: 20 });
    assert.strictEqual(X.pngSize(jpegOf(1, 1)), null);
  });

  section("temp files");
  await test("cleanTempDir deletes only the analyzer's own upload files; removeFile ignores missing files", () => {
    const { config } = require("../server/config");
    const saved = config.volume.tmpDir;
    config.volume.tmpDir = path.join(TMP, "queue");
    try {
      const queue = require("../server/volume/queue");
      const a = queue.tempPath();
      const b = queue.tempPath();
      fs.writeFileSync(a, "x");
      fs.writeFileSync(b, "y");
      const other = path.join(config.volume.tmpDir, "keep-me.txt");
      fs.writeFileSync(other, "z");
      assert.ok(path.basename(a).startsWith(queue.TEMP_PREFIX) && a.startsWith(config.volume.tmpDir));
      assert.strictEqual(queue.cleanTempDir(), 2);
      assert.deepStrictEqual(fs.readdirSync(config.volume.tmpDir), ["keep-me.txt"]);
      assert.strictEqual(queue.removeFile(a), false);
    } finally {
      config.volume.tmpDir = saved;
    }
  });

  section("permissions, migration, routes, audit");
  await test("registry: volume.view / upload / export / manage_tiers (module volume) = migration 032", () => {
    const reg = require("../server/permissionRegistry");
    const mine = reg.PERMISSIONS.filter((p) => p.module === "volume").map((p) => p.key);
    assert.deepStrictEqual(mine, ["volume.view", "volume.upload", "volume.export", "volume.manage_tiers"]);
    assert.ok(reg.MODULE_LABELS.volume);
    const sql = fs.readFileSync(path.join(ROOT, "database", "migrations", "032_volume_analyzer.sql"), "utf8");
    for (const p of reg.PERMISSIONS.filter((x) => x.module === "volume")) {
      assert.ok(sql.includes(`('${p.key}', 'volume', '${p.feature}', '${p.action}', '${p.description}')`), p.key);
    }
    const code = sql.replace(/--.*$/gm, "");
    assert.ok(/UNIQUE KEY `uq_volume_snapshot_period` \(`wilayah_id`, `period`\)/.test(code), "one snapshot per wilayah + month");
    assert.ok(/`berat` decimal\(10,2\) DEFAULT NULL/.test(code), "Berat kept per aggregate (tiers at query time)");
    assert.ok(/CREATE TABLE IF NOT EXISTS `volume_settings`/.test(code));
    assert.ok(!/no_resi|pengirim|penerima|telp|alamat|berat_asli|baseline/i.test(code), "no personal-data / Berat Asli / baseline columns");
    const rollback = fs.readFileSync(path.join(ROOT, "database", "migrations", "032_rollback.sql"), "utf8");
    for (const t of ["volume_aggregates", "volume_snapshots", "volume_jobs", "volume_presets", "volume_settings"]) assert.ok(rollback.includes(`DROP TABLE IF EXISTS \`${t}\``), t);
  });
  await test("routes: mount behind volume.view; upload / export / tier change need their own key; no baseline route", () => {
    const index = fs.readFileSync(path.join(ROOT, "server", "index.js"), "utf8");
    assert.ok(/app\.use\("\/api\/volume", auth\.requireAuth, requirePermission\("volume\.view"\), volumeRouter\)/.test(index));
    assert.ok(/require\("\.\/volume\/queue"\)\.recoverJobs\(\)/.test(index), "startup recovery + temp cleanup");
    const route = fs.readFileSync(path.join(ROOT, "server", "routes", "volume.js"), "utf8");
    assert.ok(/router\.post\("\/uploads", requirePermission\("volume\.upload"\)/.test(route));
    assert.ok(/router\.post\("\/export", requirePermission\("volume\.export"\)/.test(route));
    assert.ok(/router\.put\("\/tiers", requirePermission\("volume\.manage_tiers"\)/.test(route));
    assert.ok(/router\.get\("\/chart"/.test(route));
    assert.ok(!/baseline/i.test(route), "baseline import removed");
    assert.ok(!fs.existsSync(path.join(ROOT, "server", "volume", "baseline.js")));
    assert.ok(!/x-permission-token|bearerToken/i.test(route.replace(/^\s*\*.*$/gm, "")), "no SiCepat token handling in the analyzer");
  });
  await test("audit: every volume action lands in module volume with its own description (tier change, export with charts)", () => {
    const audit = require("../server/audit");
    for (const a of ["volume.upload_queued", "volume.upload_processed", "volume.upload_failed", "volume.period_replaced", "volume.tiers_updated", "volume.exported", "volume.preset_saved", "volume.preset_deleted"]) {
      assert.strictEqual(audit.moduleOf(a), "volume", a);
      const d = audit.describe(a, { file_name: "LPB.xlsx", wilayah: "Tasikmalaya", periods: ["2026-11"], period: "2026-11", rows: 5, format: "pdf", name: "P", tiers: "1-2, 3, 8+", count: 3, charts: 3 }, 1);
      assert.ok(d && !/^volume\./.test(d), `${a}: ${d}`);
    }
    assert.ok(/1-2, 3, 8\+/.test(audit.describe("volume.tiers_updated", { tiers: "1-2, 3, 8+", count: 3 })));
    assert.ok(/3 chart/.test(audit.describe("volume.exported", { rows: 5, format: "pdf", charts: 3 })));
  });

  section("frontend helpers (src/lib/volume.ts)");
  const V = loadTs("src/lib/volume.ts");
  await test("months: shift, range problems (order, > 36), period of a date", () => {
    assert.strictEqual(V.addMonths("2026-01", -1), "2025-12");
    assert.strictEqual(V.addMonths("2026-11", 2), "2027-01");
    assert.strictEqual(V.periodRangeProblem("2026-06", "2026-11"), null);
    assert.strictEqual(V.periodRangeProblem("2026-11", "2026-06"), "volume.periodOrder");
    assert.strictEqual(V.periodRangeProblem("2023-01", "2026-11"), "volume.periodTooLong");
    assert.strictEqual(V.periodRangeProblem("", "2026-11"), "volume.periodInvalid");
    assert.strictEqual(V.periodOf(new Date(2026, 10, 15)), "2026-11");
  });
  await test("field picker: ≤ 4 group-by fields; metrics keep the server order and at least one stays; presets expand \"tiers\"", () => {
    let g = [];
    for (const k of ["period", "zona", "cod", "stage", "partner"]) g = V.toggleGroupBy(g, k);
    assert.deepStrictEqual(g, ["period", "zona", "cod", "stage"]);
    assert.deepStrictEqual(V.toggleGroupBy(g, "zona"), ["period", "cod", "stage"]);
    const order = ["tier:1-4", "tier:5", "grand_total"];
    assert.deepStrictEqual(V.toggleMetric(["tier:5"], "tier:1-4", order), ["tier:1-4", "tier:5"]);
    assert.deepStrictEqual(V.toggleMetric(["tier:5"], "tier:5", order), ["tier:5"]);
    const tiers = T(["1-2", "8+"]);
    assert.deepStrictEqual(V.expandMetrics(["tiers", "grand_total"], tiers), ["tier:1-2", "tier:8+", "t_invalid", "t_unmatched", "grand_total"]);
  });
  await test("tier editor mirrors the server: same ids, same problems for the same input", () => {
    const inputs = [
      ["1-2", "3", "4", "8+"], ["8+", "1 - 2 kg", "3"], ["1-5", "4-8"], ["1-4", "4"], ["3", "3"], ["0"], ["5-2"], ["abc"], [], ["2,5-3"], [">=10", "1-9.99"],
    ];
    for (const list of inputs) {
      const s = R.validateTiers(list);
      const c = V.validateTiers(list);
      assert.strictEqual(c.ok, s.ok, JSON.stringify(list));
      if (s.ok) assert.deepStrictEqual(c.tiers, s.tiers, JSON.stringify(list));
      else assert.deepStrictEqual(c.problems.map((p) => p.code), s.errors.map((e) => e.code), JSON.stringify(list));
    }
    assert.deepStrictEqual(V.validateTiers(["1"], 0).problems, [{ code: "too_many", max: 0 }]);
  });
  await test("tier gaps: weights between two tiers are listed (they land in \"outside the tiers\")", () => {
    assert.deepStrictEqual(V.tierGaps(T(["1-2", "3", "4", "8+"])), ["4–8"]);
    assert.deepStrictEqual(V.tierGaps(T(["1-4", "5", "6-10", "11-20", "21+"])), []);
    assert.deepStrictEqual(V.tierGaps(T(["1-2", "5-6", "10+"])), ["2–5", "6–10"]);
  });
  await test("query params: filters as JSON (empty ones dropped), wilayah only when chosen; upload checks", () => {
    const p = V.queryParams({ periodFrom: "2026-06", periodTo: "2026-11", wilayahId: null, groupBy: ["period", "zona"], metrics: ["grand_total"], filters: { zona: ["C"], cod: [] }, page: 2 });
    assert.deepStrictEqual(p, { periodFrom: "2026-06", periodTo: "2026-11", groupBy: "period,zona", metrics: "grand_total", filters: '{"zona":["C"]}', page: 2 });
    assert.strictEqual(V.uploadProblem({ name: "LPB.xlsx", size: 10 }, 250, ["xlsx", "csv"]), null);
    assert.strictEqual(V.uploadProblem({ name: "LPB.xls", size: 10 }, 250, ["xlsx", "csv"]), "volume.fileType");
    assert.strictEqual(V.uploadProblem({ name: "LPB.csv", size: 0 }, 250, ["xlsx", "csv"]), "volume.fileEmpty");
    assert.strictEqual(V.uploadProblem({ name: "LPB.csv", size: 251 * 1048576 }, 250, ["xlsx", "csv"]), "volume.fileTooLarge");
    assert.strictEqual(V.tierSum({ "tier:1-4": 1, "tier:5": 2, t_invalid: 6, t_unmatched: 1 }), 10);
  });

  const TIERS2 = T(["1-4", "5+"]);
  const presetCfg = (key, extra = {}) => {
    const p = R.BUILTIN_PRESETS.find((x) => x.key === key);
    return { wilayahId: null, groupBy: p.groupBy, metrics: V.expandMetrics(p.metrics, TIERS2), charts: p.charts, ...extra };
  };
  await test("Tampilkan analisis calculates nothing metric-based: the gate only sets the scope of a fresh draft (no metric, Tren bulanan)", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "src/views/VolumeAnalyzerView.vue"), "utf8");
    const body = src.slice(src.indexOf("async function startAnalysis"), src.indexOf("\n}\n", src.indexOf("async function startAnalysis")));
    assert.ok(body.length > 100 && !/loadPivot|loadChart|exportAction/.test(body), "no pivot / chart / export on the gate");
    assert.ok(/metrics\.value = \[\]/.test(body) && /charts\.value = \[\.\.\.DEFAULT_CHARTS\]/.test(body) && /hasApplied\.value = false/.test(body), "fresh draft: no metric, default charts, not applied");
    assert.ok(/started\.value && hasApplied\.value/.test(src), "pivot / chart loads wait for the first Terapkan");
    assert.ok(/if \(!metrics\.value\.length\) \{\s*metricsMissing\.value = true\s*return/.test(src), "Terapkan without a metric: validation, no request");
  });

  await test("default 'Diagram ditampilkan' = Tren bulanan only (page, matrix and .xlsx export list)", () => {
    assert.deepStrictEqual(V.DEFAULT_CHARTS, ["trend"]);
    const cfg = { wilayahId: null, groupBy: ["period"], metrics: V.expandMetrics(["tiers", "grand_total"], TIERS2), charts: V.DEFAULT_CHARTS };
    const m = V.chartMatrix(cfg);
    assert.deepStrictEqual([m.visible, m.hidden], [["trend"], []], "only the trend, nothing hidden (the others are not chosen)");
    assert.deepStrictEqual(V.exportChartList(m, "tiers", ["Garut", "Subang"], "xlsx").map((c) => `${c.type}:${c.metric}`), ["trend:tiers", "trend:grand_total"], "the export draws only the ticked charts (no per-wilayah sheet)");
    assert.deepStrictEqual(V.chartMatrix({ ...cfg, wilayahId: 3, groupBy: ["zona"] }).hidden.map((h) => h.type), ["trend"], "trend without Periode: hidden with the reason, nothing else shown");
  });

  await test("LPB metric → chart matrix per preset: Tier per bulan, Tier per kota tujuan, Volume per gerai, SLA per zona, Sebaran berat", () => {
    const monthly = V.chartMatrix(presetCfg("tier_monthly"));
    assert.deepStrictEqual(monthly.metrics, ["tiers", "grand_total"]);
    assert.deepStrictEqual(monthly.visible, ["trend", "compare", "bar", "donut", "mix", "wilayah"], "trend + Tier Mix + bar / donut, compare + per wilayah for every wilayah");
    assert.deepStrictEqual(V.chartMatrix(presetCfg("tier_monthly", { wilayahId: 3 })).hidden.map((h) => [h.type, h.reason]), [["compare", "volume.chartNeedAllWilayah"], ["wilayah", "volume.chartNeedAllWilayah"]], "one wilayah: compare / per wilayah hidden with the reason");
    const kota = V.chartMatrix(presetCfg("tier_by_tujuan"));
    assert.deepStrictEqual([kota.visible, kota.hidden, kota.categoryDim], [["bar", "donut", "topn"], [{ type: "trend", reason: "volume.chartNeedPeriod" }], "tujuan_kota"], "Top-N kota + bar / donut; trend hidden without Periode");
    assert.deepStrictEqual(V.chartMatrix(presetCfg("tier_by_tujuan", { groupBy: ["tujuan_kota", "period"] })).visible, ["trend", "bar", "donut", "topn"], "+ Periode → trend");
    const gerai = V.chartMatrix(presetCfg("volume_by_gerai"));
    assert.deepStrictEqual([gerai.visible, gerai.combo], [["combo", "topn"], { bar: ["grand_total", "sum_berat_volume"], line: ["sum_total_biaya"] }], "Top-N gerai + combo (resi / volume weight vs charge)");
    assert.ok(!gerai.metrics.includes("tiers") && !gerai.visible.includes("mix"), "no tier chart without tiers");
    const sla = V.chartMatrix(presetCfg("sla_by_zona"));
    assert.deepStrictEqual([sla.visible, sla.crossDims, sla.metrics], [["bar", "cross"], ["zona", "status_sla"], ["grand_total"]], "Zona × Status SLA stacked, SLA counts not KG tiers");
    const berat = V.chartMatrix(presetCfg("weight_distribution"));
    assert.deepStrictEqual([berat.visible, berat.categoryDim], [["bar", "donut", "mix", "histogram"], null], "tier bar / donut + Tier Mix + Berat histogram");
    assert.ok(R.BUILTIN_PRESETS.every((p) => p.charts.every((c) => V.CHART_TYPES.includes(c))) && JSON.stringify(R.CHART_TYPES) === JSON.stringify(V.CHART_TYPES), "same chart types on both sides");
  });
  await test("every weight tier off: no tier chart (Tier Mix not available), the charts use the active measures; nothing chartable → reasons", () => {
    const off = V.chartMatrix({ wilayahId: null, groupBy: ["period", "tujuan_kecamatan"], metrics: ["sum_berat", "avg_berat"] });
    assert.deepStrictEqual(off.metrics, ["sum_berat", "avg_berat"], "chart metrics = the active measures");
    assert.strictEqual(off.available.mix, "volume.chartNeedTiers");
    assert.ok(off.hidden.some((h) => h.type === "mix"), "chosen Tier Mix → shown as hidden with the reason");
    assert.deepStrictEqual(off.variants.donut, ["sum_berat"], "no donut of an average");
    assert.strictEqual(V.variantFor(off, "trend", "tiers"), "sum_berat", "a stale 'tiers' pick falls back to an active measure");
    assert.strictEqual(V.chartMatrix({ wilayahId: 1, groupBy: [], metrics: ["avg_berat"] }).visible.join(","), "bar,combo", "no field, no Periode: the bar + Jumlah resi vs Rata-rata (combo)");
    const onlyInvalid = V.chartMatrix({ wilayahId: 1, groupBy: ["period"], metrics: ["t_invalid"] });
    assert.ok(onlyInvalid.metrics.includes("tiers"), "an invalid / outside bucket alone still is a tier chart");
    assert.deepStrictEqual(V.chartMatrix({ wilayahId: 1, groupBy: ["period"], metrics: ["grand_total"], charts: [] }).visible, [], "nothing chosen → empty (the page says so)");
    assert.ok(V.HIGH_CARDINALITY.includes("tujuan_kecamatan") && V.HIGH_CARDINALITY.includes("partner"));
    assert.strictEqual(V.categoryDim(["period", "berat", "zona"]), "zona");
    assert.deepStrictEqual(V.crossDims(["period", "zona", "status_sla"]), CH.crossDims({ groupBy: ["period", "zona", "status_sla"] }), "same rule as the server");
  });
  await test("export list follows the shown charts: collective (each metric), then comparing wilayah, combo, Top-N; per wilayah for .xlsx only", () => {
    const m = V.chartMatrix({ wilayahId: null, groupBy: ["period", "gerai_manifest"], metrics: ["tier:1-4", "grand_total", "sum_total_biaya"], charts: ["trend", "compare", "combo", "topn", "mix", "wilayah"] });
    const list = V.exportChartList(m, "grand_total", ["Cianjur", "Garut"], "xlsx");
    assert.deepStrictEqual(list.map((c) => [c.group, c.type, c.metric, c.wilayah || ""]), [
      ["collective", "trend", "tiers", ""], ["collective", "trend", "grand_total", ""], ["collective", "trend", "sum_total_biaya", ""], ["collective", "mix", "tiers", ""],
      ["compare", "compare", "grand_total", ""],
      ["combo", "combo", "grand_total", ""],
      ["topn", "topn", "tiers", ""], ["topn", "topn", "grand_total", ""], ["topn", "topn", "sum_total_biaya", ""],
      ["wilayah", "wilayah", "grand_total", "Cianjur"], ["wilayah", "wilayah", "grand_total", "Garut"],
    ]);
    assert.ok(V.exportChartList(m, "tiers", ["Cianjur"], "pdf").every((c) => c.section === "collective"), "pdf: collective only");
    assert.deepStrictEqual(V.exportChartList(m, "tiers", ["Cianjur"], "csv"), []);
    assert.strictEqual(V.exportChartList({ ...m, visible: m.visible.filter((t) => t !== "wilayah") }, "tiers", ["A"], "xlsx").filter((c) => c.section === "wilayah").length, 0, "per wilayah toggled off → none");
    assert.ok(V.treeGrouped(["wilayah", "tujuan_kecamatan"]) && !V.treeGrouped(["period"]));
    assert.strictEqual(V.perWilayahCharts({ wilayahId: null, groupBy: ["period"] }), CH.perWilayahCharts({ wilayahId: null, groupBy: ["period"] }), "same rule as the server");
  });
  await test("presets carry their charts: built-in + saved (normalized, older presets = every chart)", () => {
    assert.deepStrictEqual(R.normalizeCharts(["histogram", "trend", "nope"]), ["trend", "histogram"]);
    assert.deepStrictEqual(R.normalizeCharts(undefined), [...R.CHART_TYPES]);
  });

  section("charts (src/lib/volumeChart.ts)");
  const C = loadTs("src/lib/volumeChart.ts");
  const L = { invalid: "Invalid", unmatched: "Outside", folded: (m) => `≥ ${m} KG (combined)`, other: "Other", empty: "(empty)", total: "Grand Total" };
  await test("ordinal colours: one blue ramp light → dark; ≤ 5 tiers each their own step", () => {
    assert.deepStrictEqual(C.rampFor(1), ["#257de0"]);
    assert.deepStrictEqual(C.rampFor(2), ["#84b9f3", "#0f4a96"]);
    assert.deepStrictEqual(C.rampFor(5), [...C.TIER_RAMP]);
    const s = C.chartSeries(DEF, { t_invalid: 0, t_unmatched: 0 }, L);
    assert.deepStrictEqual(s.map((x) => x.label), ["1-4 KG", "5 KG", "6-10 KG", "11-20 KG", "21+ KG"]);
    assert.deepStrictEqual(s.map((x) => x.color), [...C.TIER_RAMP]);
  });
  await test("> 5 tiers: the 5th series folds the rest (\"≥ 5 KG\"), the table keeps every tier; greys only when present", () => {
    const tiers = T(["1", "2", "3", "4", "5", "6", "7", "8+"]);
    const s = C.chartSeries(tiers, { t_invalid: 3, t_unmatched: 0 }, L);
    assert.deepStrictEqual(s.map((x) => x.label), ["1 KG", "2 KG", "3 KG", "4 KG", "≥ 5 KG (combined)", "Invalid"]);
    assert.deepStrictEqual(s[4].keys, ["tier:5", "tier:6", "tier:7", "tier:8+"]);
    assert.strictEqual(s[5].color, C.INVALID_COLOR);
    assert.strictEqual(C.seriesValue({ "tier:5": 1, "tier:6": 2, "tier:8+": 4 }, s[4]), 7);
  });
  await test("line (small multiples), bar (vertical, one colour per bar) and pie SVG: marks with hover text, labels escaped", () => {
    const s = C.chartSeries(T(["1-2", "3+"]), { t_invalid: 1, t_unmatched: 0 }, L);
    const fmt = (n) => String(n);
    const line = C.lineChartSvg({ title: "t", periods: ["2026-10", "2026-11"], rows: [{ "tier:1-2": 5, "tier:3+": 1, t_invalid: 0 }, { "tier:1-2": 7, "tier:3+": 2, t_invalid: 1 }], series: s, fmt });
    assert.ok(line.startsWith("<svg") && /viewBox="0 0 960 \d+"/.test(line));
    assert.strictEqual((line.match(/<polyline/g) || []).length, 3, "one line per series panel");
    assert.ok(line.includes('data-tip="1-2 KG · 2026-11: 7"'));
    const bars = C.categoryBars({ names: ["<script>x</script>", "Bandung", "Other"], rows: [{ "tier:1-2": 3, "tier:3+": 1, t_invalid: 0 }, { "tier:1-2": 2 }, { "tier:1-2": 1, "tier:3+": 0, t_invalid: 1 }], series: s, otherLast: true, fmt, totalLabel: "Resi count" });
    assert.deepStrictEqual(bars.map((x) => x.value), [4, 2, 2], "bar value = resi of every series");
    assert.deepStrictEqual(bars.map((x) => x.color), [C.BAR_COLORS[0], C.BAR_COLORS[1], C.OTHER_COLOR], "one colour per bar, Other grey");
    assert.strictEqual(bars[0].tip, "<script>x</script>\nResi count: 4\n1-2 KG: 3\n3+ KG: 1", "tip: name, total, non-zero tiers");
    const bar = C.barChartSvg({ title: "t", bars, fmt });
    assert.ok(!bar.includes("<script>") && bar.includes("&lt;script&gt;"));
    assert.strictEqual((bar.match(/<path [^>]*data-tip/g) || []).length, 3, "one vertical bar per category");
    assert.strictEqual((bar.match(/<rect [^>]*data-bar=/g) || []).length, 3, "one hover target per bar");
    assert.ok(bar.includes("stroke-dasharray"), "dashed grid");
    assert.ok(/<rect [^>]*rx="9" fill="#1b64be"/.test(bar), "Y values in pill badges");
    assert.ok(bar.includes("Resi count: 4&#10;1-2 KG: 3"), "multi-line tip kept in the attribute");
    const tb = C.tierBars({ totals: { "tier:1-2": 6, "tier:3+": 3, t_invalid: 1 }, series: s, fmt, pct: (n) => `${n}%` });
    assert.deepStrictEqual(tb.map((x) => [x.label, x.value, x.color]), s.map((x, i) => [x.label, [6, 3, 1][i], x.color]));
    assert.strictEqual(tb[0].tip, "1-2 KG\n6 (60%)");
    const zero = C.barChartSvg({ title: "t", bars: [{ label: "a", value: 0, color: "#000", tip: "a" }], fmt });
    assert.strictEqual((zero.match(/<path /g) || []).length, 0, "a zero bar draws no mark");
    assert.deepStrictEqual(C.wrapLabel("Kab. Tasikmalaya Selatan Raya", 10), ["Kab.", "Tasikmala…"]);
    assert.deepStrictEqual(C.wrapLabel("Kota Bandung", 14), ["Kota Bandung"]);
    assert.deepStrictEqual(C.wrapLabel("Kota Bandung Barat", 8), ["Kota", "Bandung…"]);
    const pie = C.pieChartSvg({ title: "t", totals: { "tier:1-2": 6, "tier:3+": 3, t_invalid: 1 }, series: s, fmt, pct: (n) => `${n}%`, totalLabel: "Grand Total" });
    assert.strictEqual((pie.match(/<path /g) || []).length, 3);
    assert.ok(pie.includes("6 · 60%") && pie.includes(">10<"));
    const one = C.pieChartSvg({ title: "t", totals: { "tier:1-2": 4, "tier:3+": 0, t_invalid: 0 }, series: s, fmt, pct: (n) => `${n}%`, totalLabel: "x" });
    assert.ok(/<circle [^>]*data-tip="1-2 KG: 4 \(100%\)"/.test(one), "a single 100 % slice is a ring");
    assert.deepStrictEqual(C.svgSize(pie), { width: 960, height: 300 });
  });
  await test("measure charts + per-wilayah stacked bars: one colour per measure, dashed grid + Y pills, 2 px gaps, legend, hover texts", () => {
    const fmt = (n) => String(n);
    const m = C.measureSeries("sum_berat", "Total berat (kg)");
    assert.deepStrictEqual([m.keys, m.color], [["sum_berat"], C.BAR_COLORS[0]]);
    const pb = C.periodBars({ labels: ["Jun 2026", "Jul 2026"], tips: ["Juni 2026 (2026-06)", "Juli 2026 (2026-07)"], rows: [{ sum_berat: 12.5 }, { sum_berat: 3 }], series: m, fmt });
    assert.deepStrictEqual(pb.map((b) => [b.label, b.value, b.color]), [["Jun 2026", 12.5, m.color], ["Jul 2026", 3, m.color]], "one colour: the same measure every month");
    assert.strictEqual(pb[0].tip, "Juni 2026 (2026-06)\nTotal berat (kg): 12.5");
    const avgLine = C.lineChartSvg({ title: "t", periods: ["2026-06", "2026-07"], rows: [{ avg_berat: 1.5 }, { avg_berat: 2 }], series: [C.measureSeries("avg_berat", "Avg")], fmt, showTotal: false });
    assert.ok(!avgLine.includes(">3.5<"), "no sum of averages in the panel corner");
    const s = C.chartSeries(T(["1-2", "3+"]), { t_invalid: 1, t_unmatched: 0 }, L);
    const st = C.stackedBarChartSvg({ title: "Cianjur", labels: ["Jun 2026", "Jul 2026"], tips: ["Juni", "Juli"], rows: [{ "tier:1-2": 5, "tier:3+": 2, t_invalid: 1 }, { "tier:1-2": 0, "tier:3+": 4, t_invalid: 0 }], series: s, fmt, totalLabel: "Grand Total", width: 560 });
    assert.ok(/viewBox="0 0 560 \d+"/.test(st));
    assert.strictEqual((st.match(/data-tip="Juni&#10;/g) || []).length, 4, "3 segments + the column target in June");
    assert.ok(st.includes('data-tip="Juni&#10;3+ KG: 2"') && st.includes('data-tip="Juli&#10;Grand Total: 4"'));
    assert.ok(st.includes("stroke-dasharray") && /<rect [^>]*rx="9" fill="#1b64be"/.test(st), "bar styling kept");
    assert.ok(/>8</.test(st) && />4</.test(st), "column totals on top");
    assert.ok(st.includes(">1-2 KG<") && st.includes(">Invalid<"), "legend");
    const seg = /<rect x="([\d.]+)" y="([\d.]+)" width="[\d.]+" height="([\d.]+)" fill="#84b9f3"/.exec(st);
    assert.ok(seg, "lower segment drawn as a rect");
  });
  await test("chart engine: trend anchor, compare (normal / % share), combo (two panels, no 2nd axis), Top-N, 100 % Tier Mix, donut folding < 3 %", () => {
    const fmt = (n) => String(n);
    const line = C.lineChartSvg({ title: "t", periods: ["2026-06", "2026-07"], rows: [{ grand_total: 4 }, { grand_total: 8 }], series: [C.measureSeries("grand_total", "Resi")], fmt, anchorLabel: "avg" });
    assert.ok(/data-anchor="mean"/.test(line) && line.includes(">avg 6<"), "thin mean anchor line");
    const cmp = (share) => C.multiLineChartSvg({ title: "c", labels: ["Jun", "Jul"], tips: ["Juni", "Juli"], series: [{ label: "A", color: C.CATEGORICAL[0], values: [3, 1] }, { label: "B", color: C.CATEGORICAL[1], values: [1, 3] }], fmt, share });
    assert.strictEqual((cmp(false).match(/<polyline/g) || []).length, 2, "one line per wilayah on one canvas");
    assert.ok(cmp(false).includes('data-tip="A · Juni: 3"'));
    assert.ok(cmp(true).includes('data-tip="A · Juni: 75% (3)"') && cmp(true).includes(">100%<"), "% share of the month total");
    const combo = C.comboChartSvg({ title: "x", labels: ["G1", "G2"], tips: ["G1", "G2"], bar: { label: "Resi", values: [10, 5], fmt }, line: { label: "Biaya", values: [1000, NaN], fmt } });
    assert.strictEqual((combo.match(/<path [^>]*data-tip/g) || []).length, 2, "bars");
    assert.strictEqual((combo.match(/<circle [^>]*data-tip/g) || []).length, 1, "line points (a missing value is skipped)");
    assert.ok(combo.includes(">Resi<") && combo.includes(">Biaya<"), "each panel titled with its measure");
    const pills = (combo.match(/rx="9" fill="#1b64be"/g) || []).length;
    assert.ok(pills >= 6, "each panel has its own Y scale in pills");
    const top = C.hbarChartSvg({ title: "top", bars: [{ label: "Kecamatan Panjang Sekali Namanya Lebih Dari", value: 9, color: C.BAR_COLORS[0], tip: "a" }, { label: "B", value: 3, color: C.OTHER_COLOR, tip: "b" }], fmt });
    assert.strictEqual((top.match(/data-hbar=/g) || []).length, 2);
    assert.ok(top.includes("…") && top.includes("stroke-dasharray"), "long names shortened, dashed grid");
    const s = C.chartSeries(T(["1-2", "3+"]), { t_invalid: 1, t_unmatched: 0 }, L);
    const mix = C.stackedBarChartSvg({ title: "mix", labels: ["Jun"], tips: ["Juni"], rows: [{ "tier:1-2": 3, "tier:3+": 1, t_invalid: 0 }], series: s, fmt, totalLabel: "Total", percent: true });
    assert.ok(mix.includes('data-tip="Juni&#10;1-2 KG: 75% (3)"') && mix.includes(">100%<"), "100 % stacked with % and the count");
    const folded = C.foldSmall([{ label: "A", value: 90, color: "#1" }, { label: "B", value: 8, color: "#2" }, { label: "C", value: 1, color: "#3" }, { label: "D", value: 1, color: "#4" }], 3, "Lainnya");
    assert.deepStrictEqual(folded.map((x) => [x.label, x.value]), [["A", 90], ["B", 8], ["Lainnya", 2]], "< 3 % folded into Lainnya");
    assert.strictEqual(C.foldSmall([{ label: "A", value: 99, color: "#1" }, { label: "B", value: 1, color: "#2" }], 3, "L").length, 2, "a single small slice stays itself");
    const ss = C.shareSeries(folded);
    assert.deepStrictEqual([ss.totals.s2, ss.series[2].label], [2, "Lainnya"]);
  });
  await test("nice axis scale", () => {
    assert.deepStrictEqual(C.niceScale(0), { max: 1, step: 1 });
    assert.deepStrictEqual(C.niceScale(87, 4), { max: 100, step: 25 });
    assert.deepStrictEqual(C.niceScale(152637, 4), { max: 200000, step: 50000 });
  });

  fs.rmSync ? fs.rmSync(TMP, { recursive: true, force: true }) : fs.rmdirSync(TMP, { recursive: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
