"use strict";

/**
 * Integration test — ZIP PDF → JPG (local DB for the audit trail, in-process
 * router with the gates of server/index.js, real worker thread and PDFium):
 *   permission, upload → progress → download, temp files, owner only, cancel,
 *   interrupted download, invalid input.
 *
 *   node tests/live-pdf-converter.test.js
 */

const assert = require("assert");
const fs = require("fs");
const http = require("http");
const path = require("path");
const express = require("express");
const JSZip = require("jszip");
const { config } = require("../server/config");
const { query, pool } = require("../server/db");
const { requirePermission } = require("../server/modulePermissions");
const jobs = require("../server/pdfConverter/jobs");
const { makePdf, makeZip, patch } = require("./pdf-fixtures");

let currentUser = null;
const app = express();
app.use((req, _res, next) => { req.user = currentUser; next(); });
app.use("/api/pdf-converter", requirePermission("pdf_converter.view"), require("../server/routes/pdfConverter"));
let base;

function request(method, url, body, { type = "application/zip", abortAfter = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}/api/pdf-converter${url}`, { method, headers: body ? { "Content-Type": type, "Content-Length": body.length } : {} }, (res) => {
      const chunks = [];
      res.on("data", (c) => {
        chunks.push(c);
        if (abortAfter) { req.destroy(); resolve({ status: res.statusCode, aborted: true }); }
      });
      res.on("error", () => {});
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString("utf8")); } catch (_) {}
        resolve({ status: res.statusCode, json, buf, headers: res.headers });
      });
    });
    req.on("error", (e) => (abortAfter ? undefined : reject(e)));
    if (body) req.write(body);
    req.end();
  });
}
const post = (name, body, options) => request("POST", `/jobs?name=${encodeURIComponent(name)}&locale=id`, body, options);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, label) {
  for (let i = 0; i < 300; i++) {
    const v = await check();
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`timeout: ${label}`);
}
const finished = (id) => until(async () => {
  const { job } = (await request("GET", `/jobs/${id}`)).json;
  return ["queued", "running"].includes(job.status) ? null : job;
}, "job finished");
const tempDirs = () => { try { return fs.readdirSync(jobs.ROOT); } catch (_) { return []; } };

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok    ${name}`); }
  catch (err) { failed++; console.log(`  FAIL  ${name}\n        ${err.message}`); }
}

async function main() {
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  console.log("ZIP PDF → JPG (in-process, local DB)\n");
  const [admin] = await query("SELECT id FROM users WHERE username = 'superadmin'");
  const [finance] = await query("SELECT id FROM users WHERE username = 'finance'");
  const SA = { id: admin.id, roles: ["super_admin"], permissions: new Set() };
  const USER = { id: finance.id, roles: ["finance"], permissions: new Set(["pdf_converter.view"]) };
  const NONE = { ...USER, permissions: new Set(["data_warrior.view"]) };
  const [{ last }] = await query("SELECT COALESCE(MAX(id), 0) AS last FROM storage_audit_logs");
  const audit = async (action) => {
    const [row] = await query("SELECT * FROM storage_audit_logs WHERE action = ? AND id > ? ORDER BY id DESC LIMIT 1", [action, last]);
    return row && { user: Number(row.user_id), ...(typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata) };
  };
  const before = tempDirs().length;
  const zip = await makeZip([["Arsip/ktp.pdf", makePdf(["1 0 0"])], ["Arsip/kontrak.PDF", makePdf(["1 0 0", "0 1 0"])], ["baca.txt", "halo"], ["rusak.pdf", "x"]]);

  await test("without the permission → 403; super_admin is allowed without a grant", async () => {
    currentUser = NONE;
    assert.strictEqual((await request("GET", "/")).status, 403);
    assert.strictEqual((await post("a.zip", zip)).status, 403);
    currentUser = SA;
    const r = await request("GET", "/");
    assert.deepStrictEqual([r.status, r.json.job, r.json.maxUploadBytes], [200, null, config.pdfConverter.maxUploadBytes]);
  });

  let id;
  await test("upload → 202, converted in the background, input deleted, audited", async () => {
    currentUser = USER;
    const r = await post("Dokumen Nov.zip", zip);
    assert.strictEqual(r.status, 202, JSON.stringify(r.json));
    id = r.json.job.id;
    const job = await finished(id);
    assert.deepStrictEqual([job.status, job.outputName, job.result.converted, job.result.pages, job.result.failed.length], ["done", "converted-Dokumen Nov.zip", 2, 3, 1]);
    assert.deepStrictEqual(fs.readdirSync(path.join(jobs.ROOT, id)), ["output.zip"]);
    assert.strictEqual((await request("GET", "/")).json.job.id, id, "found again after a reload");
    const a = await until(() => audit("pdf_converter.converted"), "audit");
    assert.deepStrictEqual([a.user, a.result, a.details.file, a.details.pages, a.details.failed_files], [USER.id, "success", "Dokumen Nov.zip", 3, ["rusak.pdf"]]);
  });
  await test("another user, even a Super Admin, cannot see, download or delete the job", async () => {
    currentUser = SA;
    for (const [m, u] of [["GET", ""], ["GET", "/download"], ["DELETE", ""]]) assert.strictEqual((await request(m, `/jobs/${id}${u}`)).status, 404, m + u);
    currentUser = USER;
  });
  await test("HEAD deletes nothing; download → the new ZIP; then the temp files are gone and it is audited", async () => {
    assert.strictEqual((await request("HEAD", `/jobs/${id}/download`)).status, 200);
    const r = await request("GET", `/jobs/${id}/download`);
    assert.strictEqual(r.status, 200);
    assert.ok(r.headers["content-disposition"].includes('filename="converted-Dokumen Nov.zip"'), r.headers["content-disposition"]);
    const out = await JSZip.loadAsync(r.buf, { checkCRC32: true });
    assert.deepStrictEqual(Object.keys(out.files).filter((n) => !n.endsWith("/")).sort(), ["Arsip/kontrak_p1.jpg", "Arsip/kontrak_p2.jpg", "Arsip/ktp.jpg", "baca.txt", "catatan-konversi.txt", "rusak.pdf"]);
    await until(() => !fs.existsSync(path.join(jobs.ROOT, id)), "temp folder deleted");
    assert.strictEqual((await request("GET", `/jobs/${id}`)).json.job.status, "downloaded");
    assert.strictEqual((await request("GET", `/jobs/${id}/download`)).status, 410);
    assert.strictEqual((await until(() => audit("pdf_converter.downloaded"), "audit")).details.output, "converted-Dokumen Nov.zip");
  });
  await test("an interrupted download can be repeated", async () => {
    // Incompressible copy, larger than the socket buffers.
    const big = require("crypto").randomBytes(40 * 1024 * 1024);
    const job = await finished((await post("besar.zip", await makeZip([["a.pdf", makePdf(["1 0 0"])], ["big.bin", big]]))).json.job.id);
    assert.ok((await request("GET", `/jobs/${job.id}/download`, null, { abortAfter: 1 })).aborted);
    const again = await until(async () => { const r = await request("GET", `/jobs/${job.id}/download`); return r.status === 409 ? null : r; }, "second download");
    assert.deepStrictEqual([again.status, again.buf.length], [200, job.result.bytes]);
  });
  await test("one job per user; other users wait in the queue; cancel stops it and deletes the files", async () => {
    const slow = await makeZip([["a.pdf", makePdf(Array(60).fill("1 0 0"))]]);
    const first = (await post("lama.zip", slow)).json.job;
    const second = await post("lagi.zip", zip);
    assert.deepStrictEqual([second.status, second.json.code], [409, "BUSY"]);
    currentUser = SA;
    const waiting = (await post("antre.zip", zip)).json.job;
    assert.strictEqual(waiting.status, "queued");
    currentUser = USER;
    assert.strictEqual((await request("DELETE", `/jobs/${first.id}`)).status, 200);
    assert.strictEqual((await request("GET", `/jobs/${first.id}`)).status, 404);
    await until(() => !fs.existsSync(path.join(jobs.ROOT, first.id)), "cancelled files deleted");
    currentUser = SA;
    assert.strictEqual((await finished(waiting.id)).status, "done", "the queue goes on");
    await request("DELETE", `/jobs/${waiting.id}`);
  });
  await test("invalid input: extension, MIME type, size, content, path, no PDF → 4xx and no temp files", async () => {
    currentUser = USER;
    const check = async (expected, name, body, options) => {
      const r = await post(name, body, options);
      assert.deepStrictEqual([r.status, r.json.code], expected, name);
    };
    await check([400, "FILE_TYPE"], "a.rar", zip);
    await check([400, "FILE_TYPE"], "a.zip", zip, { type: "text/plain" });
    await check([400, "ZIP_INVALID"], "a.zip", Buffer.from("bukan zip"));
    await check([400, "NO_PDF"], "a.zip", await makeZip([["a.txt", "x"]]));
    await check([400, "ZIP_UNSAFE_PATH"], "a.zip", patch(await makeZip([["xx/evil.pdf", "x"]]), "xx/evil", "../evil"));
    const max = config.pdfConverter.maxUploadBytes;
    config.pdfConverter.maxUploadBytes = 100;
    try { await check([413, "UPLOAD_TOO_LARGE"], "a.zip", zip); } finally { config.pdfConverter.maxUploadBytes = max; }
    assert.strictEqual(tempDirs().length, before, "no temp folder left");
  });

  server.close();
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
