"use strict";

/**
 * Unit tests — Data Karyawan pure rules (server/employees/rules.js), no DB:
 *   - Finance file reader: note row + merged header, extra spaces, .csv (comma /
 *     semicolon, BOM, leading zeros kept), header not found, row limit
 *   - NAMA CABANG → existing gerai/HUB matching (type / DEST CODE tie-breaks,
 *     ambiguous, unmatched, generic tokens) and wilayah by DEST CODE
 *   - bulk validation: NIK format / duplicate in file / already registered,
 *     required fields, cabang not registered vs createMissing, departments per
 *     cabang (registered in one cabang ≠ registered in another), spacing
 *   - the "invalid rows" CSV of the UI can be uploaded again
 *   - tmp/data karyawan.xlsx (if present): every cabang maps to the expected hub
 *     and all rows are valid with createMissing
 *
 *   node tests/test-employees.js
 */

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const XLSX = require("xlsx");
const R = require("../server/employees/rules");

const consoleError = console.error;
console.error = (...args) => { if (!/Bad uncompressed size/.test(String(args[0]))) consoleError(...args); };

const SAMPLE = path.join(__dirname, "..", "tmp", "data karyawan.xlsx");
const TOTAL = 15;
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
    if (r === "skip") { skipped++; console.log(`  skip  ${name} (sample not in tmp/)`); return; }
    passed++;
    console.log(`  ok    ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL  ${name}\n        ${err.message}`);
  }
}

// DATAHUB hubs (subset of migration 012) + the wilayah of migration 014/019.
const HUBS = [
  ["tasikmalayamangkubumilm", "Tasikmalaya Mangkubumi LM", "TSI", "LAST MILE"],
  ["tasikmalayamangkubumifm", "Tasikmalaya Mangkubumi FM", "TSI", "FIRST MILE"],
  ["tasikmalayasingaparnalm", "Tasikmalaya Singaparna LM", "TSI", "LAST MILE"],
  ["tasikmalayasingaparnafm", "Tasikmalaya Singaparna FM", "TSI", "FIRST MILE"],
  ["tasikmalayasortation", "Tasikmalaya Sortation", "TSI", "SORTATION"],
  ["ciamisbanjarlm", "Ciamis Banjar LM", "TSI", "LAST MILE"],
  ["pangandaranlm", "Pangandaran LM", "TSI", "LAST MILE"],
  ["garuttarogonglm", "Garut Tarogong LM", "GRT", "LAST MILE"],
  ["garutsortation", "Garut Sortation", "GRT", "SORTATION"],
  ["garutsukaweningmariparilm", "Garut Sukawening Maripari LM", "GRT", "LAST MILE"],
  ["subangjalancagaklm", "Subang Jalan Cagak LM", "SBG", "LAST MILE"],
  ["sukabumipusatlm", "Sukabumi Pusat LM", "SMI", "LAST MILE"],
  ["sukabuminagraklm", "Sukabumi Nagrak LM", "SMI", "LAST MILE"],
  ["sukabumidayeuhluhurfm", "Sukabumi Dayeuhluhur FM", "SMI", "FIRST MILE"],
  ["sukabumisortation", "Sukabumi Sortation", "SMI", "SORTATION"],
  ["sukabumicisaatlm", "Sukabumi Cisaat LM", "SMI", "LAST MILE"],
  ["sukabumicitepuslm", "Sukabumi Citepus LM", "SMI", "LAST MILE"],
  ["sukabumisagarantenlm", "Sukabumi Sagaranten LM", "SMI", "LAST MILE"],
  ["sukabumiparungkuda1lm", "Sukabumi Parungkuda 1 LM", "SMI", "LAST MILE"],
  ["sukabumiparungkuda1fm", "Sukabumi Parungkuda 1 FM", "SMI", "FIRST MILE"],
  ["cianjurpusatlm", "Cianjur Pusat LM", "CJR", "LAST MILE"],
  ["cianjurpusatfm", "Cianjur Pusat FM", "CJR", "FIRST MILE"],
  ["ciamispusatlm", "Ciamis Pusat LM", "TSI", "LAST MILE"],
].map(([hub_key, hub, dest_code, hub_type], i) => ({ id: i + 1, hub_key, hub, dest_code, hub_type }));
const hubId = (key) => HUBS.find((h) => h.hub_key === key).id;
const WILAYAH = [
  { id: 1, name: "Subang", dest_code: "SBG" },
  { id: 2, name: "Tasikmalaya", dest_code: "TSI" },
  { id: 3, name: "Sukabumi", dest_code: "SMI" },
  { id: 4, name: "Garut", dest_code: "GRT" },
];

function xlsxBuffer(aoa, merges) {
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  if (merges) ws["!merges"] = merges;
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}
const HEADER = ["NO", "NO INDUK KARYAWAN", "NAMA KARYAWAN", "NAMA CABANG", "NAMA DEPARTEMEN"];
/** The Finance layout: note row, header merged over two rows, data from row 4. */
const financeFile = (rows) =>
  xlsxBuffer(
    [["Catatan : tanda * wajib diisi"], HEADER, [], ...rows.map((r, i) => [String(i + 1), ...r])],
    [0, 1, 2, 3, 4].map((c) => ({ s: { r: 1, c }, e: { r: 2, c } }))
  );

const ctx = (over = {}) => ({ hubs: HUBS, wilayah: WILAYAH, branches: [], departments: [], existingNiks: new Set(), createMissing: false, ...over });

(async () => {
  console.log("File reader");
  await test("Finance layout: note row + merged header skipped, spaces collapsed, spreadsheet row numbers", () => {
    const f = R.readEmployeeFile(financeFile([[" AJA22120063 ", "Asep  Mubarok", "TSI  - MANGKUBUMI", "A1 - LAST MILE KOORDINATOR "], ["", "", "", ""], ["AJA22120082", "Aditya", "TSI - MANGKUBUMI", "1  - LAST MILE SIGESIT CPP"]]), "data.xlsx");
    assert.strictEqual(f.headerRow, 2);
    assert.strictEqual(f.rows.length, 2, "empty row skipped");
    assert.deepStrictEqual(f.rows[0], { row: 4, nik: "AJA22120063", name: "Asep Mubarok", branch: "TSI - MANGKUBUMI", department: "A1 - LAST MILE KOORDINATOR" });
    assert.strictEqual(f.rows[1].row, 6);
    assert.strictEqual(f.rows[1].department, "1 - LAST MILE SIGESIT CPP");
  });
  await test("header aliases (NIK / Cabang / Departemen, '*' marks) and columns in any order", () => {
    const f = R.readEmployeeFile(xlsxBuffer([["Data karyawan"], ["Departemen*", "NIK *", "Nama", "Cabang"], ["SC - SECURITY", "A0012345", "Budi", "GRT - GARUT TAROGONG"]]), "x.xlsx");
    assert.deepStrictEqual(f.rows[0], { row: 3, nik: "A0012345", name: "Budi", branch: "GRT - GARUT TAROGONG", department: "SC - SECURITY" });
  });
  await test(".csv: comma and semicolon separated, BOM, leading zeros kept, extra columns ignored", () => {
    const comma = Buffer.from("﻿NO,NO INDUK KARYAWAN,NAMA KARYAWAN,NAMA CABANG,NAMA DEPARTEMEN,ALASAN\r\n1,00123,\"Siti, A\",TSI - MANGKUBUMI,SC - SECURITY,x\r\n", "utf8");
    const a = R.readEmployeeFile(comma, "k.csv");
    assert.deepStrictEqual(a.rows[0], { row: 2, nik: "00123", name: "Siti, A", branch: "TSI - MANGKUBUMI", department: "SC - SECURITY" });
    const semi = Buffer.from("Catatan\nNO;NO INDUK KARYAWAN;NAMA KARYAWAN;NAMA CABANG;NAMA DEPARTEMEN\n1;AJA1;Budi;GRT - GARUT TAROGONG;2 - LAST MILE SIGESIT CPD\n", "utf8");
    const b = R.readEmployeeFile(semi, "k.csv");
    assert.deepStrictEqual(b.rows[0], { row: 3, nik: "AJA1", name: "Budi", branch: "GRT - GARUT TAROGONG", department: "2 - LAST MILE SIGESIT CPD" });
  });
  await test("no employee header → HEADER_NOT_FOUND; more than 5000 rows → TOO_MANY_ROWS", () => {
    assert.throws(() => R.readEmployeeFile(xlsxBuffer([["A", "B"], [1, 2]]), "x.xlsx"), (e) => e.code === "HEADER_NOT_FOUND" && e.status === 400);
    const many = Array.from({ length: R.MAX_ROWS + 1 }, (_, i) => [`AJA${i}`, "x", "TSI - MANGKUBUMI", "D"]);
    assert.throws(() => R.readEmployeeFile(financeFile(many), "x.xlsx"), (e) => e.code === "TOO_MANY_ROWS");
  });

  console.log("NAMA CABANG → gerai/HUB");
  await test("matches the hub after ' - ' (LM preferred, FM / SORTATION when named, abbreviations ignored)", () => {
    const m = (n) => (R.matchHub(n, HUBS).hub || {}).hub_key;
    assert.strictEqual(m("TSI  - MANGKUBUMI"), "tasikmalayamangkubumilm");
    assert.strictEqual(m("TASIK - SINGAPARNA"), "tasikmalayasingaparnalm");
    assert.strictEqual(m("SMI - SUKABUMI DAYEUHLUHUR FM"), "sukabumidayeuhluhurfm");
    assert.strictEqual(m("SORT - GARUT SORTATION"), "garutsortation");
    assert.strictEqual(m("SMI - SUKABUMI SORTATION"), "sukabumisortation");
    assert.strictEqual(m("NGK - SMI NAGRAK"), "sukabuminagraklm");
    assert.strictEqual(m("BANJAR - CMI BANJAR"), "ciamisbanjarlm");
    assert.strictEqual(m("PNG - PANGANDARAN RAYA"), "pangandaranlm");
    assert.strictEqual(m("GRT - SUKAWENING"), "garutsukaweningmariparilm");
    assert.strictEqual(m("SUBANG - SUBANG JALANCAGAK"), "subangjalancagaklm");
    assert.strictEqual(m("SUKABUMI - SUKABUMI PUSAT"), "sukabumipusatlm");
    assert.strictEqual(m("SMI PRKD - SUKABUMI PARUNGKUDA"), "sukabumiparungkuda1lm");
  });
  await test("unmatched / generic-only names are not guessed; ties without a rule are ambiguous", () => {
    assert.strictEqual(R.matchHub("HEAD OFFICE - JAKARTA", HUBS).reason, "unmatched");
    assert.strictEqual(R.matchHub("SMI - SUKABUMI KOTA", HUBS).reason, "unmatched", "'sukabumi' alone is too generic");
    const twins = [{ id: 1, hub_key: "alphalm", hub: "Alpha LM", hub_type: "LAST MILE", dest_code: "AAA" }, { id: 2, hub_key: "alphalm2", hub: "Alpha LM 2", hub_type: "LAST MILE", dest_code: "BBB" }];
    const amb = R.matchHub("X - ALPHA", twins);
    assert.strictEqual(amb.reason, "ambiguous");
    assert.deepStrictEqual(amb.candidates.map((h) => h.id), [1, 2]);
    assert.strictEqual(R.matchHub("BBB - ALPHA", twins).hub.id, 2, "DEST CODE before ' - ' breaks the tie");
  });
  await test("wilayah follows the hub DEST CODE (master_wilayah.dest_code)", () => {
    assert.strictEqual(R.wilayahOfHub(HUBS[0], WILAYAH).name, "Tasikmalaya");
    assert.strictEqual(R.wilayahOfHub(HUBS.find((h) => h.dest_code === "CJR"), WILAYAH), null);
  });

  console.log("Bulk validation");
  const base = (over = {}) => ({ row: 4, nik: "AJA1", name: "Budi", branch: "TSI - MANGKUBUMI", department: "SC - SECURITY", ...over });
  await test("NIK: required, format, duplicate in file (later row), already registered; name required", () => {
    const rows = R.validateRows(
      [base({ row: 4, nik: "aja1" }), base({ row: 5, nik: " AJA1 " }), base({ row: 6, nik: "" }), base({ row: 7, nik: "AJ A2" }), base({ row: 8, nik: "AJA9" }), base({ row: 9, nik: "AJA3", name: "" })],
      ctx({ createMissing: true, existingNiks: new Set(["AJA9"]) })
    );
    const codes = rows.map((r) => r.errors.map((e) => e.code));
    assert.deepStrictEqual(codes, [[], ["NIK_DUPLICATE_FILE"], ["NIK_REQUIRED"], ["NIK_INVALID"], ["NIK_EXISTS"], ["NAME_REQUIRED"]]);
    assert.strictEqual(rows[0].nik, "AJA1", "upper-cased");
    assert.deepStrictEqual(rows[1].errors[0].params, { row: 4 });
    assert.strictEqual(rows[0].status, "valid");
    assert.strictEqual(rows[1].status, "invalid");
  });
  await test("cabang: required / unmatched / ambiguous / hub without wilayah / not registered unless createMissing", () => {
    const rows = R.validateRows(
      [base({ nik: "A01", branch: "" }), base({ nik: "A02", branch: "HEAD OFFICE - JAKARTA" }), base({ nik: "A03", branch: "CJR - CIANJUR PUSAT" }), base({ nik: "A04" })],
      ctx()
    );
    assert.deepStrictEqual(rows.map((r) => r.errors[0].code), ["BRANCH_REQUIRED", "BRANCH_UNMATCHED", "BRANCH_NO_WILAYAH", "BRANCH_NOT_REGISTERED"]);
    assert.deepStrictEqual(rows[3].errors[0].params, { hub: "Tasikmalaya Mangkubumi LM" });
    const ok = R.validateRows([base()], ctx({ createMissing: true }))[0];
    assert.deepStrictEqual([ok.status, ok.newBranch, ok.newDepartment, ok.hubId, ok.wilayahId, ok.wilayah], ["valid", true, true, hubId("tasikmalayamangkubumilm"), 2, "Tasikmalaya"]);
  });
  await test("registered cabang: hub/wilayah from the cabang, department must belong to THAT cabang", () => {
    const branches = [
      { id: 10, name: "TSI - MANGKUBUMI", name_key: "tsimangkubumi", hub_id: hubId("tasikmalayamangkubumilm"), wilayah_id: 2 },
      { id: 11, name: "GRT - GARUT TAROGONG", name_key: "grtgaruttarogong", hub_id: hubId("garuttarogonglm"), wilayah_id: 4 },
    ];
    const departments = [{ id: 100, branch_id: 10, name: "SC - SECURITY", name_key: "sc - security" }];
    const rows = R.validateRows(
      [base({ nik: "AJB1", department: "sc  -  security" }), base({ nik: "AJB2", branch: "GRT - GARUT TAROGONG" }), base({ nik: "AJB3", branch: "GRT  -  GARUT TAROGONG", department: "" })],
      ctx({ branches, departments })
    );
    assert.deepStrictEqual([rows[0].status, rows[0].branchId, rows[0].departmentId, rows[0].department, rows[0].newBranch], ["valid", 10, 100, "SC - SECURITY", false], "spacing / case normalized to the registered spelling");
    assert.deepStrictEqual(rows[1].errors, [{ code: "DEPARTMENT_UNKNOWN", params: { branch: "GRT - GARUT TAROGONG" } }], "registered in Mangkubumi, not in Tarogong");
    assert.deepStrictEqual([rows[1].branchId, rows[1].wilayah], [11, "Garut"]);
    assert.deepStrictEqual(rows[2].errors.map((e) => e.code), ["DEPARTMENT_REQUIRED"]);
    const created = R.validateRows([base({ nik: "AJB2", branch: "GRT - GARUT TAROGONG" })], ctx({ branches, departments, createMissing: true }))[0];
    assert.deepStrictEqual([created.status, created.newDepartment, created.departmentId], ["valid", true, null]);
  });
  await test("punctuation keeps departments apart (CPD ≠ CPD++, 1800 ≠ 1800/2000)", () => {
    assert.notStrictEqual(R.departmentKey("2 - LAST MILE SIGESIT CPD"), R.departmentKey("2 - LAST MILE SIGESIT CPD++"));
    assert.notStrictEqual(R.departmentKey("1 - LAST MILE SIGESIT CPP 1800"), R.departmentKey("1 - LAST MILE SIGESIT CPP 1800/2000"));
    assert.strictEqual(R.departmentKey("A1 - LAST MILE KOORDINATOR "), R.departmentKey("a1  - last mile koordinator"));
  });
  await test("summary: totals, new cabang (with hub/wilayah) and new departments per cabang", () => {
    const rows = R.validateRows(
      [base({ nik: "AJC1" }), base({ nik: "AJC2", department: "SC  - SECURITY" }), base({ nik: "AJC3", branch: "GRT - GARUT TAROGONG" }), base({ nik: "" })],
      ctx({ createMissing: true })
    );
    const s = R.summarize(rows);
    assert.deepStrictEqual([s.total, s.valid, s.invalid], [4, 3, 1]);
    assert.deepStrictEqual(s.newBranches, [
      { name: "TSI - MANGKUBUMI", hub: "Tasikmalaya Mangkubumi LM", wilayah: "Tasikmalaya", rows: 3 },
      { name: "GRT - GARUT TAROGONG", hub: "Garut Tarogong LM", wilayah: "Garut", rows: 1 },
    ]);
    assert.deepStrictEqual(s.newDepartments.map((d) => [d.branch, d.name, d.rows]), [["TSI - MANGKUBUMI", "SC - SECURITY", 3], ["GRT - GARUT TAROGONG", "SC - SECURITY", 1]]);
  });
  await test("UI 'invalid rows' CSV (src/lib/employeeApi.ts) can be uploaded again", async () => {
    const esbuild = require("esbuild");
    const out = await esbuild.build({ entryPoints: [path.join(__dirname, "..", "src", "lib", "employeeApi.ts")], bundle: true, platform: "node", format: "cjs", write: false, logLevel: "silent", external: ["axios"] });
    const mod = { exports: {} };
    new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
    const bad = [{ row: 9, nik: "AJA7", name: 'Dewi "D", S', branch: "TSI - MANGKUBUMI", department: "SC - SECURITY", status: "invalid", errors: [] }];
    const csv = mod.exports.invalidRowsCsv(bad, () => "NIK sudah terdaftar; x");
    const back = R.readEmployeeFile(Buffer.from(csv, "utf8"), "invalid.csv");
    assert.deepStrictEqual(back.rows, [{ row: 2, nik: "AJA7", name: 'Dewi "D", S', branch: "TSI - MANGKUBUMI", department: "SC - SECURITY" }]);
  });

  console.log("Sample in tmp/");
  await test("data karyawan.xlsx: header found under the note row, every cabang maps to its hub", () => {
    if (!fs.existsSync(SAMPLE)) return "skip";
    const f = R.readEmployeeFile(fs.readFileSync(SAMPLE), path.basename(SAMPLE));
    assert.strictEqual(f.headerRow, 2);
    assert.ok(f.rows.length > 700, `rows ${f.rows.length}`);
    assert.strictEqual(f.rows[0].row, 4);
    const expected = {
      "TSI - MANGKUBUMI": "tasikmalayamangkubumilm", "SORT - GARUT SORTATION": "garutsortation", "SMI - SUKABUMI DAYEUHLUHUR FM": "sukabumidayeuhluhurfm",
      "NGK - SMI NAGRAK": "sukabuminagraklm", "PNG - PANGANDARAN RAYA": "pangandaranlm", "SMI SGRT - SUKABUMI SAGARANTEN": "sukabumisagarantenlm",
    };
    for (const [name, key] of Object.entries(expected)) {
      assert.ok(f.rows.some((r) => r.branch === name), `cabang ${name} in sample`);
      assert.strictEqual((R.matchHub(name, HUBS).hub || {}).hub_key, key, name);
    }
  });
  await test("data karyawan.xlsx: unique NIKs, all rows valid with createMissing (DB hubs not needed for these cabang)", () => {
    if (!fs.existsSync(SAMPLE)) return "skip";
    const f = R.readEmployeeFile(fs.readFileSync(SAMPLE), path.basename(SAMPLE));
    const known = new Set(["tsimangkubumi", "sortgarutsortation", "smisukabumidayeuhluhurfm", "ngksminagrak", "pngpangandaranraya", "smisgrtsukabumisagaranten", "tasiksingaparna", "grtgaruttarogong", "smisukabumisortation", "sukabumisukabumipusat", "smicisaatsukabumicisaat", "smictpssukabumicitepus", "banjarcmibanjar", "ciamisciamispusat", "grtsukawening", "subangsubangjalancagak", "smiprkdsukabumiparungkuda"]);
    const rows = f.rows.filter((r) => known.has(R.branchKey(r.branch)));
    const v = R.validateRows(rows, ctx({ createMissing: true }));
    const bad = v.filter((r) => r.status !== "valid");
    assert.deepStrictEqual(bad.map((r) => `${r.row}: ${r.errors.map((e) => e.code)}`), []);
    assert.strictEqual(new Set(v.map((r) => r.nik)).size, v.length);
  });

  console.log(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ""}`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
