"use strict";

/**
 * Self-service detail karyawan — pure rules (no DB / no R2), unit-tested in
 * tests/test-employee-detail.js:
 *   validateDetail   the form fields (bank BCA 10 digits / BRI 15, tanggungan integer, …)
 *   detectFile       KTP / KK upload type from the file's magic bytes (never the client MIME)
 *   folderNameFor    Data Warrior folder name for an employee (readable, filesystem-safe)
 *   maskNik          NIK shown in public search results ("AJA•••063")
 *   signToken / verifyToken   short-lived HMAC token issued after the NIK check
 */

const crypto = require("crypto");
const { normalizePhone } = require("../recheck/phone");
const { clean } = require("./rules");

const STATUS_PERKAWINAN = ["belum_kawin", "kawin", "cerai_hidup", "cerai_mati"];
const BANKS = { BCA: 10, BRI: 15 }; // account number length per bank
const MAX_TANGGUNGAN = 20;
const MAX_FILE_BYTES = 2 * 1024 * 1024; // KTP / KK: max 2 MB each (<= 2 MB accepted)
const TOKEN_TTL_MS = 30 * 60 * 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/**
 * @returns {{ value, errors }} errors = { field: CODE } (empty when valid).
 * value is normalized: trimmed text, nomor_wa 628…, tanggungan number, bank upper case.
 */
function validateDetail(input) {
  const i = input || {};
  const errors = {};
  const value = {};

  const alamat = clean(i.alamat, 600);
  if (!alamat) errors.alamat = "REQUIRED";
  else if (alamat.length < 10) errors.alamat = "TOO_SHORT";
  else if (alamat.length > 500) errors.alamat = "TOO_LONG";
  value.alamat = alamat;

  for (const f of ["kecamatan", "kabupaten"]) {
    const v = clean(i[f], 150);
    if (!v) errors[f] = "REQUIRED";
    else if (v.length < 3) errors[f] = "TOO_SHORT";
    else if (v.length > 100) errors[f] = "TOO_LONG";
    value[f] = v;
  }

  const email = clean(i.email, 200).toLowerCase();
  if (!email) errors.email = "REQUIRED";
  else if (email.length > 150 || !EMAIL_RE.test(email)) errors.email = "INVALID";
  value.email = email;

  const wa = normalizePhone(i.nomor_wa);
  if (wa.issue === "empty") errors.nomor_wa = "REQUIRED";
  else if (!wa.valid) errors.nomor_wa = "INVALID";
  value.nomor_wa = wa.value;

  const status = String(i.status_perkawinan || "");
  if (!status) errors.status_perkawinan = "REQUIRED";
  else if (!STATUS_PERKAWINAN.includes(status)) errors.status_perkawinan = "INVALID";
  value.status_perkawinan = status;

  const rawT = i.jumlah_tanggungan;
  const tStr = rawT === null || rawT === undefined ? "" : String(rawT).trim();
  if (tStr === "") errors.jumlah_tanggungan = "REQUIRED";
  else if (!/^\d+$/.test(tStr)) errors.jumlah_tanggungan = "NOT_INTEGER";
  else if (Number(tStr) > MAX_TANGGUNGAN) errors.jumlah_tanggungan = "TOO_MANY";
  value.jumlah_tanggungan = /^\d+$/.test(tStr) ? Number(tStr) : null;

  const bank = String(i.bank || "").trim().toUpperCase();
  if (!bank) errors.bank = "REQUIRED";
  else if (!BANKS[bank]) errors.bank = "INVALID";
  value.bank = bank;

  // Spaces / dashes / dots are typing aids; anything else is refused.
  const rek = String(i.no_rekening === null || i.no_rekening === undefined ? "" : i.no_rekening).replace(/[\s.-]/g, "");
  if (!rek) errors.no_rekening = BANKS[bank] ? "REQUIRED" : "BANK_FIRST";
  else if (!/^\d+$/.test(rek)) errors.no_rekening = "DIGITS_ONLY";
  else if (BANKS[bank] && rek.length !== BANKS[bank]) errors.no_rekening = bank === "BCA" ? "LENGTH_BCA" : "LENGTH_BRI";
  else if (!BANKS[bank]) errors.no_rekening = "BANK_FIRST";
  value.no_rekening = rek;

  return { value, errors };
}

/** Type of an uploaded KTP / KK by magic bytes: jpg | png | webp | heic | pdf, else null. */
function detectFile(buffer) {
  const b = buffer || Buffer.alloc(0);
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: "jpg", mime: "image/jpeg" };
  if (b.length >= 8 && b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ext: "png", mime: "image/png" };
  if (b.length >= 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return { ext: "webp", mime: "image/webp" };
  if (b.length >= 12 && b.toString("ascii", 4, 8) === "ftyp" && /^(heic|heix|hevc|hevx|mif1|msf1|heim|heis)$/.test(b.toString("ascii", 8, 12))) return { ext: "heic", mime: "image/heic" };
  if (b.length >= 5 && b.toString("ascii", 0, 5) === "%PDF-") return { ext: "pdf", mime: "application/pdf" };
  return null;
}

/**
 * Data Warrior folder name for an employee: the name as written in the master,
 * minus characters folders cannot hold (/ \ : * ? " < > | control), spaces
 * collapsed, max 150. Falls back to the NIK.
 */
function folderNameFor(name, nik) {
  const safe = String(name || "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .replace(/\.+$/, "")
    .slice(0, 150)
    .trim();
  return safe || String(nik || "karyawan");
}

/** "AJA22120063" → "AJA•••063" (short NIKs keep 2 characters). */
function maskNik(nik) {
  const s = String(nik || "");
  if (s.length >= 8) return `${s.slice(0, 3)}•••${s.slice(-3)}`;
  return `${s.slice(0, 2)}•••`;
}

const secretOf = (secret) => String(secret || "employee-detail-form");
const nikHash = (nik) => crypto.createHash("sha256").update(String(nik || "").toUpperCase()).digest("base64url").slice(0, 16);

/** Token for one employee + its current NIK, valid TOKEN_TTL_MS. */
function signToken(employeeId, nik, secret, now = Date.now()) {
  const data = Buffer.from(JSON.stringify({ e: Number(employeeId), n: nikHash(nik), x: now + TOKEN_TTL_MS })).toString("base64url");
  const sig = crypto.createHmac("sha256", secretOf(secret)).update(`edf.${data}`).digest("base64url");
  return `${data}.${sig}`;
}

/** @returns {{ employeeId, nikHash } | null} null = tampered, malformed or expired. */
function verifyToken(token, secret, now = Date.now()) {
  if (typeof token !== "string" || token.length > 500) return null;
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const data = token.slice(0, dot);
  const sig = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(crypto.createHmac("sha256", secretOf(secret)).update(`edf.${data}`).digest("base64url"));
  if (sig.length !== expected.length || !crypto.timingSafeEqual(sig, expected)) return null;
  let p;
  try {
    p = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
  } catch (_) {
    return null;
  }
  if (!p || !(Number(p.e) > 0) || typeof p.n !== "string" || !(Number(p.x) > now)) return null;
  return { employeeId: Number(p.e), nikHash: p.n };
}

module.exports = {
  STATUS_PERKAWINAN,
  BANKS,
  MAX_FILE_BYTES,
  TOKEN_TTL_MS,
  validateDetail,
  detectFile,
  folderNameFor,
  maskNik,
  nikHash,
  signToken,
  verifyToken,
};
