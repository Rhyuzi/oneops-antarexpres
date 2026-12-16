"use strict";

/**
 * ZIP PDF → JPG — unit tests (no DB, no server; real PDFium rendering):
 *   names, 1-page and multi-page PDFs, the new ZIP, files that cannot be
 *   converted, refused archives, temp files.
 *
 *   node tests/test-pdf-converter.js
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const jpeg = require("jpeg-js");
const JSZip = require("jszip");
const { convertZip, inspectZip, createNames, scaleFor, LIMITS } = require("../server/pdfConverter/convert");
const jobs = require("../server/pdfConverter/jobs");
const registry = require("../server/permissionRegistry");
const { moduleOf, ACTIONS } = require("../server/audit");
const { makePdf, makeZip, patch, markEncrypted } = require("./pdf-fixtures");

const RED = "1 0 0";
const GREEN = "0 1 0";
const BLUE = "0 0 1";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oneops-pdf-test-"));
const input = path.join(dir, "input.zip");
const output = path.join(dir, "output.zip");

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (err) { failed++; console.log(`  FAIL ${name}\n       ${String(err.stack || err).split("\n").slice(0, 4).join("\n       ")}`); }
}
async function convert(files, options = {}) {
  fs.writeFileSync(input, Buffer.isBuffer(files) ? files : await makeZip(files));
  const result = await convertZip({ input, output, ...options });
  const zip = await JSZip.loadAsync(fs.readFileSync(output), { checkCRC32: true });
  return { result, zip, names: Object.keys(zip.files) };
}
/** Main colour of a JPG: "r" / "g" / "b". */
async function colour(zip, name) {
  const img = jpeg.decode(await zip.file(name).async("nodebuffer"));
  const at = (Math.floor(img.height / 2) * img.width + Math.floor(img.width / 2)) * 4;
  const px = [img.data[at], img.data[at + 1], img.data[at + 2]];
  return { c: "rgb"[px.indexOf(Math.max(...px))], w: img.width, h: img.height };
}
const refused = async (zip, code, limits = LIMITS) => {
  fs.writeFileSync(input, zip);
  await assert.rejects(inspectZip(input, limits), (e) => { assert.strictEqual(e.code, code, e.message); return true; });
  await assert.rejects(convertZip({ input, output, limits }), (e) => e.code === code);
};

(async () => {
  console.log("conversion");
  await test("1 page → name.jpg; several pages → name_p1.jpg …; any case, sub-folders, other files unchanged", async () => {
    const { result, zip, names } = await convert([
      ["satu.pdf", makePdf([RED])],
      ["Arsip/2026/BANYAK.PDF", makePdf([RED, GREEN, BLUE])],
      ["Arsip/catatan.txt", "halo"],
      ["foto.png", Buffer.from([1, 2, 3, 0, 255])],
    ]);
    assert.deepStrictEqual(names.filter((n) => !n.endsWith("/")).sort(), ["Arsip/2026/BANYAK_p1.jpg", "Arsip/2026/BANYAK_p2.jpg", "Arsip/2026/BANYAK_p3.jpg", "Arsip/catatan.txt", "foto.png", "satu.jpg"]);
    assert.deepStrictEqual({ ...result, bytes: 0 }, { files: 4, pdfs: 2, converted: 2, pages: 4, failed: [], bytes: 0 });
    assert.strictEqual(result.bytes, fs.statSync(output).size);
    assert.deepStrictEqual(await Promise.all(["satu.jpg", "Arsip/2026/BANYAK_p1.jpg", "Arsip/2026/BANYAK_p2.jpg", "Arsip/2026/BANYAK_p3.jpg"].map(async (n) => (await colour(zip, n)).c)), ["r", "r", "g", "b"], "right page, right colours");
    const { w, h } = await colour(zip, "satu.jpg");
    assert.ok(Math.abs(w - 1653) <= 3 && Math.abs(h - 2339) <= 3, `A4 at 200 DPI: ${w}x${h}`);
    assert.strictEqual(await zip.file("Arsip/catatan.txt").async("string"), "halo");
    assert.deepStrictEqual([...(await zip.file("foto.png").async("nodebuffer"))], [1, 2, 3, 0, 255]);
  });
  await test("no name clashes: existing JPGs and equal PDF names keep every file", async () => {
    const { names } = await convert([["a.pdf", makePdf([RED])], ["A.jpg", "asli"], ["a.PDF", makePdf([GREEN])], ["b.pdf", makePdf([RED, RED])], ["b_p2.jpg", "asli"]]);
    assert.deepStrictEqual(names.sort(), ["A.jpg", "a (1).jpg", "a (2).jpg", "b (1)_p1.jpg", "b (1)_p2.jpg", "b_p2.jpg"]);
  });
  await test("damaged and password-protected PDFs are kept and listed; the next PDF still works", async () => {
    const bad = Buffer.from("bukan pdf");
    const { result, zip, names } = await convert([["x/rusak.pdf", bad], ["rahasia.pdf", makePdf([RED], { password: "abc" })], ["ok.pdf", makePdf([BLUE])]], { locale: "id" });
    assert.deepStrictEqual(result.failed, [{ name: "x/rusak.pdf", reason: "damaged" }, { name: "rahasia.pdf", reason: "password" }]);
    assert.strictEqual(result.converted, 1);
    assert.ok(names.includes("ok.jpg") && names.includes("catatan-konversi.txt"), names.join());
    assert.ok((await zip.file("x/rusak.pdf").async("nodebuffer")).equals(bad));
    const notes = await zip.file("catatan-konversi.txt").async("string");
    assert.ok(/rusak\.pdf \(rusak/.test(notes) && /rahasia\.pdf \(dilindungi kata sandi\)/.test(notes), notes);
  });
  await test("progress reaches the total; a poster page is scaled down", async () => {
    const seen = [];
    await convert([["a.pdf", makePdf([RED, RED])], ["b.pdf", makePdf([RED])]], { onProgress: (p) => seen.push(p) });
    assert.deepStrictEqual(seen[seen.length - 1], { done: 2, total: 2, pages: 3 });
    assert.ok(Math.abs(scaleFor(595, 842) - 200 / 72) < 1e-9);
    assert.ok(5000 * scaleFor(5000, 14400) <= 5000 && 14400 * scaleFor(5000, 14400) <= 5000.001);
  });
  await test("names(): equal names, ignoring case", () => {
    const n = createNames();
    assert.deepStrictEqual([n.file("d/a.txt"), n.file("D/A.TXT"), n.file("noext"), n.file("noext")], ["d/a.txt", "D/A (1).TXT", "noext", "noext (1)"]);
  });
  await test("macOS metadata is left out", async () => {
    const { result, names } = await convert([["a.pdf", makePdf([RED])], ["__MACOSX/._a.pdf", "x"], [".DS_Store", "x"]]);
    assert.deepStrictEqual([names, result.failed], [["a.jpg"], []]);
  });

  console.log("refused archives");
  await test("not a ZIP, damaged, empty, without PDFs", async () => {
    await refused(Buffer.from("bukan zip"), "ZIP_INVALID");
    await refused(Buffer.alloc(0), "ZIP_INVALID");
    const good = await makeZip([["a.pdf", makePdf([RED])]]);
    await refused(good.slice(0, good.length - 30), "ZIP_INVALID");
    await refused(await makeZip([]), "NO_PDF");
    await refused(await makeZip([["a.txt", "x"], ["pdf", "x"]]), "NO_PDF");
  });
  await test("zip slip: ../, ..\\, absolute and drive paths are refused; nothing is written outside", async () => {
    const zip = await makeZip([["xx/evil.pdf", makePdf([RED])]]);
    for (const evil of ["../evil.pdf", "..\\evil.pdf", "/xxevil.pdf", "C:/evil.pdf"]) {
      await refused(patch(zip, "xx/evil.pdf", evil), "ZIP_UNSAFE_PATH");
    }
    assert.ok(!fs.existsSync(path.join(dir, "..", "evil.pdf")));
  });
  await test("encrypted ZIP; too many files; extracted size; a lying size field; too many pages", async () => {
    const zip = await makeZip([["a.pdf", makePdf([RED, RED, RED])], ["b.txt", "x".repeat(5000)]]);
    await refused(markEncrypted(zip), "ZIP_ENCRYPTED");
    await refused(zip, "ZIP_TOO_MANY_FILES", { ...LIMITS, maxEntries: 1 });
    await refused(zip, "ZIP_TOO_LARGE", { ...LIMITS, maxExtractedBytes: 4000 });
    await refused(zip, "ZIP_TOO_LARGE", { ...LIMITS, maxEntryBytes: 4000 });
    fs.writeFileSync(input, zip);
    await assert.rejects(convertZip({ input, output, limits: { ...LIMITS, maxPages: 2 } }), (e) => e.code === "TOO_MANY_PAGES");
    await assert.rejects(convertZip({ input, output, limits: { ...LIMITS, maxOutputBytes: 1000 } }), (e) => e.code === "OUTPUT_TOO_LARGE");
    // 1 MB of zeros declared as 10 bytes.
    const bomb = await new JSZip().file("a.pdf", Buffer.alloc(1 << 20)).generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    const at = bomb.indexOf(Buffer.from([0x50, 0x4b, 1, 2]));
    bomb.writeUInt32LE(10, at + 24);
    fs.writeFileSync(input, bomb);
    await assert.rejects(convertZip({ input, output }), (e) => e.code === "ZIP_INVALID");
  });

  console.log("temp files, permission, audit");
  await test("no page files are left next to the output", () => {
    assert.deepStrictEqual(fs.readdirSync(dir).filter((f) => f.includes(".page")), []);
  });
  await test("left-overs of a stopped server are deleted, recent folders are not", async () => {
    const old = await jobs.createTempDir();
    const fresh = await jobs.createTempDir();
    fs.writeFileSync(path.join(old, "output.zip"), "x");
    const past = new Date(Date.now() - jobs.STALE_MS - 60000);
    fs.utimesSync(old, past, past);
    await jobs.cleanupStale();
    assert.deepStrictEqual([fs.existsSync(old), fs.existsSync(fresh)], [false, true]);
    await jobs.removeDir(fresh);
    assert.ok(!fs.existsSync(fresh));
  });
  await test("permission in sync with migration 026 (granted to no role); audit module", () => {
    const sql = fs.readFileSync(path.join(__dirname, "..", "database/migrations/026_pdf_converter.sql"), "utf8");
    const p = registry.PERMISSIONS.find((x) => x.key === "pdf_converter.view");
    assert.ok(sql.includes(`('${p.key}', '${p.module}', '${p.feature}', '${p.action}', '${p.description}')`));
    assert.ok(!/role_permissions/.test(sql));
    assert.ok(registry.computeEffectivePermissions(["super_admin"], new Map()).has(p.key));
    for (const a of [ACTIONS.PDF_CONVERTER_CONVERTED, ACTIONS.PDF_CONVERTER_FAILED, ACTIONS.PDF_CONVERTER_DOWNLOADED]) assert.strictEqual(moduleOf(a), "pdf_converter");
  });

  for (const f of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, f));
  fs.rmdirSync(dir);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
