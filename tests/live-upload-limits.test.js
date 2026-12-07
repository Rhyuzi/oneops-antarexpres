"use strict";

/**
 * Integration test — Data Warrior upload size (POST /api/storage/files/upload-url),
 * local DB, the real storage router (super_admin, a temporary ZZTEST folder):
 *   - 10 MB → presigned, largeFile false
 *   - 60 MB / 2 GB → presigned (no 413 any more), largeFile true, warnMb 50
 *   - 5 GiB + 1 byte → 413 "File exceeds the 5120 MB limit."
 *   - the finalize token stays valid ~12 h (slow big uploads)
 * Presigning needs the R2 settings (signing is offline, nothing is uploaded);
 * without them the presign-dependent checks are skipped.
 *
 *   node tests/live-upload-limits.test.js
 */

const http = require("http");
const assert = require("assert");
const express = require("express");
const { query, pool } = require("../server/db");
const { config, r2Configured } = require("../server/config");
const { PERMISSION_KEYS } = require("../server/permissionRegistry");

const SA = { id: 1, username: "superadmin", roles: ["super_admin"], permissions: new Set(PERMISSION_KEYS) };
const app = express();
app.use(express.json());
app.use("/api/storage", (req, _res, next) => { req.user = SA; next(); }, require("../server/routes/storage"));
let base;
function post(url, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(`${base}${url}`, { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => { let json = null; try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch (_) {} resolve({ status: res.statusCode, json }); });
    });
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    const r = await fn();
    if (r === "skip") { console.log(`  skip  ${name} (R2 not configured)`); return; }
    passed++;
    console.log(`  ok    ${name}`);
  } catch (err) { failed++; console.log(`  FAIL  ${name}\n        ${err.message}`); }
}

const MB = 1024 * 1024;
(async () => {
  const server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  await query("DELETE FROM storage_folders WHERE name = 'ZZTEST upload limits' AND parent_id IS NULL");
  const folder = await query("INSERT INTO storage_folders (parent_id, name) VALUES (NULL, 'ZZTEST upload limits')");
  const folderId = Number(folder.insertId);
  const ask = (fileSize, fileName = "video.mp4", mimeType = "video/mp4") => post("/api/storage/files/upload-url", { folderId, fileName, fileSize, mimeType });
  const ext = config.upload.allowedExtensions.includes("mp4") ? "mp4" : "pdf";
  const file = ext === "mp4" ? ["video.mp4", "video/mp4"] : ["dokumen.pdf", "application/pdf"];

  await test("10 MB → presigned upload, no warning", async () => {
    if (!r2Configured()) return "skip";
    const r = await ask(10 * MB, ...file);
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.deepStrictEqual([r.json.largeFile, r.json.warnMb, typeof r.json.uploadUrl], [false, Math.round(config.r2.maxFileSize / MB), "string"]);
  });
  await test("60 MB and 2 GB → still presigned (no 413), flagged largeFile with the warning threshold", async () => {
    if (!r2Configured()) return "skip";
    for (const size of [60 * MB, 2048 * MB]) {
      const r = await ask(size, ...file);
      assert.strictEqual(r.status, 200, `${size}: ${JSON.stringify(r.json)}`);
      assert.deepStrictEqual([r.json.largeFile, r.json.warnMb], [true, Math.round(config.r2.maxFileSize / MB)]);
    }
  });
  await test("finalize token valid for presign expiry + 12 h", async () => {
    if (!r2Configured()) return "skip";
    const r = await ask(60 * MB, ...file);
    const payload = JSON.parse(Buffer.from(r.json.uploadToken.split(".")[1], "base64url").toString("utf8"));
    assert.ok(payload.e > Date.now() + 11.9 * 3600 * 1000, `deadline ${new Date(payload.e).toISOString()}`);
  });
  await test("above 5 GiB (single-PUT ceiling) → 413 with a clear message", async () => {
    const r = await ask(5 * 1024 * MB + 1, ...file);
    assert.deepStrictEqual([r.status, r.json.message], [413, "File exceeds the 5120 MB limit."]);
  });

  await query("DELETE FROM storage_folders WHERE id = ?", [folderId]);
  server.close();
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async (err) => {
  console.error(err);
  process.exit(1);
});
