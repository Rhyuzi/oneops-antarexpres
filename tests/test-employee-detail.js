"use strict";

/**
 * Unit tests — self-service detail karyawan pure rules (server/employees/detailRules.js):
 *   field validation (bank BCA 10 / BRI 15 digits, bank chosen first, tanggungan
 *   integer, email, WhatsApp normalization, status perkawinan), upload type by
 *   magic bytes, Data Warrior folder name per employee, masked NIK, signed token
 *   (tamper / expiry / other secret).
 *
 *   node tests/test-employee-detail.js
 */

const assert = require("assert");
const D = require("../server/employees/detailRules");

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok    ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL  ${name}\n        ${err.message}`);
  }
}

const VALID = {
  alamat: "Jl. Mangkubumi No. 12 RT 01/02",
  kecamatan: "Mangkubumi",
  kabupaten: "Kota Tasikmalaya",
  email: " Asep@Example.com ",
  nomor_wa: "0812-3456-7890",
  status_perkawinan: "kawin",
  jumlah_tanggungan: "2",
  bank: "bca",
  no_rekening: "123 456 7890",
};

console.log("Field validation");
test("valid form: normalized values, no errors", () => {
  const { value, errors } = D.validateDetail(VALID);
  assert.deepStrictEqual(errors, {});
  assert.deepStrictEqual(value, {
    alamat: "Jl. Mangkubumi No. 12 RT 01/02",
    kecamatan: "Mangkubumi",
    kabupaten: "Kota Tasikmalaya",
    email: "asep@example.com",
    nomor_wa: "6281234567890",
    status_perkawinan: "kawin",
    jumlah_tanggungan: 2,
    bank: "BCA",
    no_rekening: "1234567890",
  });
});
test("every field required", () => {
  const { errors } = D.validateDetail({});
  assert.deepStrictEqual(errors, {
    alamat: "REQUIRED", kecamatan: "REQUIRED", kabupaten: "REQUIRED", email: "REQUIRED", nomor_wa: "REQUIRED",
    status_perkawinan: "REQUIRED", jumlah_tanggungan: "REQUIRED", bank: "REQUIRED", no_rekening: "BANK_FIRST",
  });
});
test("bank: only BCA / BRI; account number digits only with the bank's length (BCA 10, BRI 15); bank first", () => {
  const e = (over) => D.validateDetail({ ...VALID, ...over }).errors;
  assert.deepStrictEqual(e({ bank: "MANDIRI" }), { bank: "INVALID", no_rekening: "BANK_FIRST" });
  assert.deepStrictEqual(e({ bank: "", no_rekening: "1234567890" }), { bank: "REQUIRED", no_rekening: "BANK_FIRST" });
  assert.deepStrictEqual(e({ no_rekening: "123456789" }), { no_rekening: "LENGTH_BCA" });
  assert.deepStrictEqual(e({ no_rekening: "12345678901" }), { no_rekening: "LENGTH_BCA" });
  assert.deepStrictEqual(e({ no_rekening: "12345abc90" }), { no_rekening: "DIGITS_ONLY" });
  assert.deepStrictEqual(e({ bank: "BRI", no_rekening: "1234567890" }), { no_rekening: "LENGTH_BRI" });
  assert.deepStrictEqual(e({ bank: "BRI", no_rekening: "0123-01-012345-50-1" }), {});
  assert.strictEqual(D.validateDetail({ ...VALID, bank: "BRI", no_rekening: "0123-01-012345-50-1" }).value.no_rekening, "012301012345501");
  assert.deepStrictEqual(e({ bank: "BCA", no_rekening: "" }), { no_rekening: "REQUIRED" });
});
test("jumlah tanggungan: whole number 0–20 (number or numeric text)", () => {
  const e = (v) => D.validateDetail({ ...VALID, jumlah_tanggungan: v }).errors.jumlah_tanggungan;
  assert.strictEqual(e(0), undefined);
  assert.strictEqual(e("0"), undefined);
  assert.strictEqual(e(20), undefined);
  assert.strictEqual(e("1.5"), "NOT_INTEGER");
  assert.strictEqual(e("-1"), "NOT_INTEGER");
  assert.strictEqual(e("dua"), "NOT_INTEGER");
  assert.strictEqual(e(21), "TOO_MANY");
  assert.strictEqual(e(""), "REQUIRED");
  assert.strictEqual(D.validateDetail({ ...VALID, jumlah_tanggungan: 3 }).value.jumlah_tanggungan, 3);
});
test("email, WhatsApp (Indonesian mobile, normalized 628…), status perkawinan, text lengths", () => {
  const e = (over) => D.validateDetail({ ...VALID, ...over }).errors;
  assert.deepStrictEqual(e({ email: "asep@" }), { email: "INVALID" });
  assert.deepStrictEqual(e({ nomor_wa: "12345" }), { nomor_wa: "INVALID" });
  assert.strictEqual(D.validateDetail({ ...VALID, nomor_wa: "+62 812 3456 7890" }).value.nomor_wa, "6281234567890");
  assert.deepStrictEqual(e({ status_perkawinan: "menikah" }), { status_perkawinan: "INVALID" });
  for (const s of D.STATUS_PERKAWINAN) assert.deepStrictEqual(e({ status_perkawinan: s }), {});
  assert.deepStrictEqual(e({ alamat: "Jl. A" }), { alamat: "TOO_SHORT" });
  assert.deepStrictEqual(e({ alamat: "x".repeat(501) }), { alamat: "TOO_LONG" });
  assert.deepStrictEqual(e({ kecamatan: "ab" }), { kecamatan: "TOO_SHORT" });
});

console.log("Uploads");
test("file type by magic bytes: jpg, png, webp, heic, pdf; anything else refused", () => {
  const t = (bytes) => (D.detectFile(Buffer.from(bytes)) || {}).ext || null;
  assert.strictEqual(t([0xff, 0xd8, 0xff, 0xe0, 0, 0]), "jpg");
  assert.strictEqual(t([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]), "png");
  assert.strictEqual(D.detectFile(Buffer.from("RIFF\x00\x00\x00\x00WEBPVP8 ", "latin1")).ext, "webp");
  assert.strictEqual(D.detectFile(Buffer.from("\x00\x00\x00\x18ftypheic\x00\x00", "latin1")).ext, "heic");
  assert.strictEqual(D.detectFile(Buffer.from("%PDF-1.7\n")).mime, "application/pdf");
  assert.strictEqual(t([0x4d, 0x5a, 0x90, 0x00]), null, "exe");
  assert.strictEqual(D.detectFile(Buffer.from("<svg xmlns=")), null, "svg (script risk)");
  assert.strictEqual(D.detectFile(Buffer.alloc(0)), null);
});

console.log("Data Warrior folder / identity");
test("folder name per employee: readable name, unsafe characters removed, NIK fallback", () => {
  assert.strictEqual(D.folderNameFor("Asep  mubarok", "AJA1"), "Asep mubarok");
  assert.strictEqual(D.folderNameFor('Dewi/Sari: "A"*?', "AJA1"), "Dewi Sari A");
  assert.strictEqual(D.folderNameFor("..Budi..", "AJA1"), "Budi");
  assert.strictEqual(D.folderNameFor("  / : ", "AJA22120063"), "AJA22120063");
  assert.strictEqual(D.folderNameFor("x".repeat(200), "N").length, 150);
});
test("masked NIK for public search results", () => {
  assert.strictEqual(D.maskNik("AJA22120063"), "AJA•••063");
  assert.strictEqual(D.maskNik("A0012345"), "A00•••345");
  assert.strictEqual(D.maskNik("AJA1"), "AJ•••");
});
test("token: bound to employee + NIK hash, expires after 30 minutes, tamper / other secret refused", () => {
  const now = 1_700_000_000_000;
  const tok = D.signToken(42, "aja22120063", "s3cret", now);
  assert.deepStrictEqual(D.verifyToken(tok, "s3cret", now + 1000), { employeeId: 42, nikHash: D.nikHash("AJA22120063") });
  assert.strictEqual(D.verifyToken(tok, "s3cret", now + D.TOKEN_TTL_MS + 1), null, "expired");
  assert.strictEqual(D.verifyToken(tok, "other", now), null, "other secret");
  const [data, sig] = tok.split(".");
  const forged = Buffer.from(JSON.stringify({ e: 43, n: D.nikHash("AJA22120063"), x: now + 99999 })).toString("base64url");
  assert.strictEqual(D.verifyToken(`${forged}.${sig}`, "s3cret", now), null, "payload swapped");
  assert.strictEqual(D.verifyToken(`${data}.x${sig.slice(1)}`, "s3cret", now), null, "signature changed");
  assert.strictEqual(D.verifyToken("garbage", "s3cret", now), null);
  assert.strictEqual(D.verifyToken(null, "s3cret", now), null);
  assert.notStrictEqual(D.nikHash("AJA1"), D.nikHash("AJA2"));
});

console.log("Data Warrior document folder");
test("employee documents default to 'Archive/data karyawan/<Nama Karyawan>' (EMPLOYEE_DOCUMENT_FOLDER overrides)", () => {
  const { config } = require("../server/config");
  if (!process.env.EMPLOYEE_DOCUMENT_FOLDER) assert.strictEqual(config.employees.documentFolderPath, "Archive/data karyawan");
  assert.strictEqual(config.employees.ktpFolderPath, undefined, "the old KTP setting is gone");
  assert.strictEqual(`${config.employees.documentFolderPath}/${D.folderNameFor("Asep  mubarok", "AJA1")}`.endsWith("data karyawan/Asep mubarok"), !process.env.EMPLOYEE_DOCUMENT_FOLDER);
});

console.log("Photo size limit");
test("KTP / KK limit is 2 MB (<= 2 MB accepted)", () => {
  assert.strictEqual(D.MAX_FILE_BYTES, 2 * 1024 * 1024);
});

console.log("Hold Pembayaran");
const H = require("../server/employees/paymentHoldRules");
test("hold: category fraud / operational / finance / other, reason 10–1000 characters", () => {
  assert.deepStrictEqual(H.validateHold({ category: "FRAUD", reason: "  Indikasi  fraud COD bulan Oktober " }), { value: { category: "fraud", reason: "Indikasi fraud COD bulan Oktober" }, errors: {} });
  assert.deepStrictEqual(H.validateHold({}).errors, { category: "REQUIRED", reason: "REQUIRED" });
  assert.deepStrictEqual(H.validateHold({ category: "gaji", reason: "pendek" }).errors, { category: "INVALID", reason: "TOO_SHORT" });
  assert.deepStrictEqual(H.validateHold({ category: "other", reason: "x".repeat(1001) }).errors, { reason: "TOO_LONG" });
  for (const c of H.HOLD_CATEGORIES) assert.deepStrictEqual(H.validateHold({ category: c, reason: "Alasan yang cukup panjang" }).errors, {});
});
test("release needs a note (who approved / why it is safe to pay)", () => {
  assert.deepStrictEqual(H.validateRelease({ note: "Sudah diverifikasi Finance" }).errors, {});
  assert.deepStrictEqual(H.validateRelease({}).errors, { note: "REQUIRED" });
  assert.deepStrictEqual(H.validateRelease({ note: "ok" }).errors, { note: "TOO_SHORT" });
});
test("payment status: an active hold wins over everything; no / reopened details = incomplete", () => {
  assert.strictEqual(H.paymentStatus({ hold_id: 5, detail_submitted_at: "2026-12-01" }), "held");
  assert.strictEqual(H.paymentStatus({ hold_id: 5 }), "held");
  assert.strictEqual(H.paymentStatus({ detail_submitted_at: "2026-12-01" }), "payable");
  assert.strictEqual(H.paymentStatus({ detail_submitted_at: "2026-12-01", detail_reopened_at: "2026-12-02" }), "incomplete");
  assert.strictEqual(H.paymentStatus({}), "incomplete");
  assert.strictEqual(H.paymentStatus(null), "incomplete");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
