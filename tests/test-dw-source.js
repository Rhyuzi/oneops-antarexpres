"use strict";

/**
 * Unit tests (fake DB + fake R2, no network) for Data Warrior as an upload
 * source — server/dataWarriorSource.js and src/lib/dataWarriorSource.ts:
 *  - a reference is resolved only with folder can_view + can_download (nearest
 *    grant wins, Super Admin bypasses), the module's extensions and size limit;
 *  - the size is checked on the stored size and again while reading;
 *  - resolveBody turns a reference into { name, data } for the module's own
 *    decoder, keeps local payloads untouched and records the source;
 *  - audit: file.used_as_input (Data Warrior) + file_source on module audits;
 *  - every route that reads an uploaded file takes the reference.
 *
 *   node tests/test-dw-source.js
 */

const path = require("path");
const fs = require("fs");
const assert = require("assert");
const { Readable } = require("stream");
const esbuild = require("esbuild");

// --- fake DB ------------------------------------------------------------------------------
const FOLDERS = [
  { id: 1, parent_id: null, name: "Operasional" },
  { id: 2, parent_id: 1, name: "LPB" },
  { id: 3, parent_id: null, name: "HR" },
  { id: 4, parent_id: 3, name: "Arsip" },
];
const ROLES = [{ id: 10, name: "leader_hub" }, { id: 11, name: "finance" }, { id: 1, name: "super_admin" }];
const PERMS = [
  // leader_hub: view + download on Operasional (inherited by LPB)
  { folder_id: 1, role_id: 10, can_view: 1, can_download: 1 },
  // finance: view only on HR (no download)
  { folder_id: 3, role_id: 11, can_view: 1, can_download: 0 },
  // finance: view + download on HR / Arsip only
  { folder_id: 4, role_id: 11, can_view: 1, can_download: 1 },
];
const FILES = [
  { id: 100, folder_id: 2, file_name: "LPB NOV.xlsx", file_extension: "xlsx", file_size: 2048, mime_type: "x", object_key: "k/100" },
  { id: 101, folder_id: 2, file_name: "notes.pdf", file_extension: "pdf", file_size: 100, mime_type: "x", object_key: "k/101" },
  { id: 102, folder_id: 2, file_name: "big.xlsx", file_extension: "xlsx", file_size: 50 * 1024 * 1024, mime_type: "x", object_key: "k/102" },
  { id: 103, folder_id: 3, file_name: "gaji.xlsx", file_extension: "xlsx", file_size: 100, mime_type: "x", object_key: "k/103" },
  { id: 104, folder_id: 2, file_name: "liar.xlsx", file_extension: "xlsx", file_size: 10, mime_type: "x", object_key: "k/104" }, // stored size lies
  { id: 105, folder_id: 4, file_name: "arsip gaji.csv", file_extension: "csv", file_size: 10, mime_type: "x", object_key: "k/105" },
];
/** Rows of the browse queries: folder ids are the numeric params, extensions the string ones. */
const browseRows = (sql, params) => {
  const ids = params.filter((v) => typeof v === "number");
  const exts = /LOWER\(fl.file_extension\) IN/.test(sql) ? params.filter((v) => typeof v === "string" && !v.startsWith("%")) : null;
  return FILES.filter((f) => ids.includes(f.folder_id) && (!exts || exts.includes(f.file_extension)));
};
const audits = [];
async function query(sql, params = []) {
  if (/FROM storage_folders WHERE deleted_at IS NULL/.test(sql)) return FOLDERS;
  if (/FROM roles/.test(sql)) return ROLES;
  if (/FROM storage_folder_permissions/.test(sql)) return PERMS.filter((p) => params.includes(p.folder_id));
  if (/FROM storage_files WHERE id = \?/.test(sql)) return FILES.filter((f) => f.id === Number(params[0]));
  if (/FROM storage_folders WHERE id IN/.test(sql)) return FOLDERS.filter((f) => params.includes(f.id)).map((f) => ({ id: f.id, updated_at: "2026-12-01 10:00:00" }));
  if (/COUNT\(\*\) AS n FROM storage_files fl/.test(sql)) {
    const rows = browseRows(sql, params);
    return [...new Set(rows.map((r) => r.folder_id))].map((id) => ({ folder_id: id, n: rows.filter((r) => r.folder_id === id).length }));
  }
  if (/COUNT\(\*\) AS total FROM storage_files fl/.test(sql)) return [{ total: browseRows(sql, params.slice(0, params.length)).length }];
  if (/FROM storage_files fl LEFT JOIN users/.test(sql)) return browseRows(sql, params.slice(0, -2)).map((f) => ({ ...f, updated_at: "2026-12-02 09:00:00", uploaded_by_name: "Tester" }));
  if (/INSERT INTO storage_audit_logs/.test(sql)) {
    audits.push({ action: params[1], metadata: params.find((p) => typeof p === "string" && p.startsWith("{")) });
    return { insertId: audits.length };
  }
  return [];
}
require.cache[require.resolve("../server/db")] = { id: "db", filename: "db", loaded: true, exports: { query, pool: null, checkDb: async () => ({ ok: true }) } };

const r2 = require("../server/r2");
const BODIES = { "k/100": Buffer.from("PK-xlsx-bytes"), "k/104": Buffer.alloc(3 * 1024 * 1024, 1) };
r2.setClientForTests({
  async send(cmd) {
    const key = cmd.input && cmd.input.Key;
    if (!BODIES[key]) {
      const e = new Error("NoSuchKey");
      e.name = "NoSuchKey";
      throw e;
    }
    const buf = BODIES[key];
    const chunks = [];
    for (let i = 0; i < buf.length; i += 64 * 1024) chunks.push(buf.slice(i, i + 64 * 1024));
    return { Body: Readable.from(chunks) };
  },
});

const src = require("../server/dataWarriorSource");
require("../server/permissions").invalidateRolesCache();

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL  ${name}\n    ${err && err.stack ? err.stack.split("\n").slice(0, 3).join("\n    ") : err}`);
  }
}
const leader = { id: 7, username: "lh", roles: ["leader_hub"] };
const finance = { id: 8, username: "fin", roles: ["finance"] };
const superAdmin = { id: 1, username: "sa", roles: ["super_admin"] };
const reqOf = (user, body) => ({ user, body, headers: {}, socket: {}, get: () => "" });
async function rejects(p, code, status) {
  try {
    await p;
  } catch (err) {
    assert.strictEqual(err.code, code, `code ${err.code} (${err.message})`);
    if (status) assert.strictEqual(err.status, status);
    return err;
  }
  throw new Error(`expected ${code}`);
}

function loadTs(rel, external = []) {
  const out = esbuild.buildSync({ entryPoints: [path.join(__dirname, "..", rel)], bundle: true, platform: "node", format: "cjs", write: false, target: "node14", logLevel: "silent", external });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

(async () => {
  console.log("server/dataWarriorSource.js");
  await test("helpers: extension lists, references", () => {
    assert.deepStrictEqual(src.extList(".xlsx, .XLS,csv,,bad ext"), ["xlsx", "xls", "csv"]);
    assert.deepStrictEqual(src.extList(["xlsx", "xlsx"]), ["xlsx"]);
    assert.strictEqual(src.extOf("a.b.XLSX"), "xlsx");
    assert.strictEqual(src.extOf("noext"), "");
    assert.ok(src.isReference({ source: "data_warrior", fileId: 1 }));
    assert.ok(!src.isReference({ name: "a.xlsx", data: "AA==" }));
  });

  await test("reference resolved with can_download (inherited grant): bytes, name, audit file.used_as_input", async () => {
    audits.length = 0;
    const out = await src.readReference(reqOf(leader), { source: "data_warrior", fileId: 100 }, { module: "loader", exts: ["xlsx", "xls"], maxBytes: 10 * 1024 * 1024 });
    assert.strictEqual(out.name, "LPB NOV.xlsx");
    assert.strictEqual(out.buffer.toString(), "PK-xlsx-bytes");
    assert.strictEqual(out.file.folderPath, "Operasional / LPB");
    assert.strictEqual(audits.length, 1);
    assert.strictEqual(audits[0].action, "file.used_as_input");
    assert.ok(/"used_by":"loader"/.test(audits[0].metadata) && /LPB NOV\.xlsx/.test(audits[0].metadata));
  });

  await test("refused: no grant (403), view without download (403), deleted / unknown (404), bad id (400)", async () => {
    const opts = { module: "loader", exts: ["xlsx"], maxBytes: 10 * 1024 * 1024 };
    await rejects(src.readReference(reqOf(finance), { source: "data_warrior", fileId: 100 }, opts), "DW_FORBIDDEN", 403);
    await rejects(src.readReference(reqOf(finance), { source: "data_warrior", fileId: 103 }, opts), "DW_FORBIDDEN", 403);
    await rejects(src.readReference(reqOf(leader), { source: "data_warrior", fileId: 103 }, opts), "DW_FORBIDDEN", 403);
    await rejects(src.readReference(reqOf(leader), { source: "data_warrior", fileId: 999 }, opts), "DW_FILE_NOT_FOUND", 404);
    await rejects(src.readReference(reqOf(leader), { source: "data_warrior", fileId: "x" }, opts), "DW_FILE_REQUIRED", 400);
  });

  await test("Super Admin bypasses folder grants (still format + size checked)", async () => {
    const out = await src.authorizeFile(superAdmin, 103, { exts: ["xlsx"], maxBytes: 1024 });
    assert.strictEqual(out.file_name, "gaji.xlsx");
    await rejects(src.authorizeFile(superAdmin, 101, { exts: ["xlsx"] }), "DW_FILE_TYPE", 400);
  });

  await test("format + size: the module's extensions; stored size checked before reading, real size while reading", async () => {
    await rejects(src.readReference(reqOf(leader), { source: "data_warrior", fileId: 101 }, { exts: ["xlsx", "xls"], maxBytes: 1e7 }), "DW_FILE_TYPE", 400);
    const big = await rejects(src.readReference(reqOf(leader), { source: "data_warrior", fileId: 102 }, { exts: ["xlsx"], maxBytes: 10 * 1024 * 1024 }), "DW_FILE_TOO_LARGE", 413);
    assert.strictEqual(big.message, "The Data Warrior file is larger than 10 MB.");
    await rejects(src.readReference(reqOf(leader), { source: "data_warrior", fileId: 104 }, { exts: ["xlsx"], maxBytes: 1024 * 1024 }), "DW_FILE_TOO_LARGE", 413);
  });

  await test("resolveBody: reference → { name, data } for the module decoder; local untouched; sources recorded", async () => {
    const mw = src.resolveBody(["template", "rechecked"], { module: "loader", exts: ["xlsx", "xls"], maxBytes: 10 * 1024 * 1024 });
    const local = { name: "r.xlsx", data: "QUJD" };
    const req = reqOf(leader, { template: { source: "data_warrior", fileId: 100, name: "ignored" }, rechecked: local });
    let nexted = false;
    await mw(req, { status: () => assert.fail("no error expected") }, () => (nexted = true));
    assert.ok(nexted);
    assert.deepStrictEqual(req.body.template, { name: "LPB NOV.xlsx", data: Buffer.from("PK-xlsx-bytes").toString("base64") });
    assert.strictEqual(req.body.rechecked, local);
    assert.deepStrictEqual(src.fileSourceOf(req), {
      template: { source: "data_warrior", file_id: 100, file_name: "LPB NOV.xlsx" },
      rechecked: { source: "local" },
    });
  });

  await test("resolveBody: a refused reference answers 4xx JSON (code + message) and stops", async () => {
    const mw = src.resolveBody("file", { module: "employee", exts: ["xlsx", "xls", "csv"], maxBytes: 10 * 1024 * 1024 });
    let status = 0;
    let body = null;
    const res = { status(s) { status = s; return { json: (b) => (body = b) }; } };
    await mw(reqOf(finance, { file: { source: "data_warrior", fileId: 100 } }), res, () => assert.fail("must not continue"));
    assert.strictEqual(status, 403);
    assert.deepStrictEqual({ ok: body.ok, code: body.code }, { ok: false, code: "DW_FORBIDDEN" });
    assert.strictEqual(body.message, "You do not have access to this Data Warrior file.");
  });

  await test("streamReference (Volume LPB): checks first, then a stream (no buffering)", async () => {
    const out = await src.streamReference(reqOf(leader), { source: "data_warrior", fileId: 100 }, { module: "volume", exts: ["xlsx", "csv"], maxBytes: 250 * 1024 * 1024 });
    assert.strictEqual(typeof out.stream.pipe, "function");
    assert.strictEqual(out.size, 2048);
    await rejects(src.streamReference(reqOf(leader), { source: "data_warrior", fileId: 101 }, { exts: ["xlsx", "csv"] }), "DW_FILE_TYPE");
  });

  await test("audit: module audits of the request carry file_source", async () => {
    audits.length = 0;
    const { logAudit } = require("../server/audit");
    const req = reqOf(leader, {});
    req.fileSources = { file: { source: "data_warrior", file_id: 100, file_name: "LPB NOV.xlsx" } };
    await logAudit({ req, action: "master_data.import", entityType: "master_data" });
    assert.ok(/"file_source":\{"source":"data_warrior","file_id":100/.test(audits[0].metadata), audits[0].metadata);
    const desc = require("../server/audit").describe;
    if (desc) assert.ok(/as the upload of 3PL Loader/.test(desc("file.used_as_input", { file_name: "a.xlsx", used_by: "loader" })));
  });

  await test("browse (file manager): Root lists only folders leading to a downloadable file; breadcrumb + sub-folders + files", async () => {
    let r = await src.browseFolder(leader, { exts: "xlsx", compatibleOnly: true });
    assert.deepStrictEqual([r.folder, r.breadcrumb, r.folders.map((f) => f.name), r.files.length], [null, [], ["Operasional"], 0], "Root: HR hidden from leader_hub, no files at Root");
    r = await src.browseFolder(leader, { folderId: 1, exts: "xlsx", compatibleOnly: true });
    assert.deepStrictEqual(r.breadcrumb, [{ id: 1, name: "Operasional" }]);
    assert.deepStrictEqual(r.folders.map((f) => [f.name, f.fileCount, f.hasSubfolders]), [["LPB", 3, false]], "LPB holds 3 xlsx");
    assert.strictEqual(r.folder.canDownload, true);
    r = await src.browseFolder(leader, { folderId: 2, exts: "xlsx", compatibleOnly: true, maxBytes: 10 * src.MB });
    assert.deepStrictEqual(r.breadcrumb.map((c) => c.name), ["Operasional", "LPB"]);
    assert.deepStrictEqual(r.files.map((f) => [f.name, f.compatible, f.withinLimit]).sort(), [["LPB NOV.xlsx", true, true], ["big.xlsx", true, false], ["liar.xlsx", true, true]]);
    assert.strictEqual(r.files[0].folderPath, "Operasional / LPB");
    r = await src.browseFolder(leader, { folderId: 2, exts: "xlsx", compatibleOnly: false });
    assert.deepStrictEqual(r.files.find((f) => f.name === "notes.pdf").compatible, false, "other formats shown, marked");
  });
  await test("browse: a folder outside the user's reach → 403; view-only folder leads to its downloadable sub-folder only", async () => {
    await rejects(src.browseFolder(leader, { folderId: 3 }), "DW_FORBIDDEN", 403);
    await rejects(src.browseFolder(leader, { folderId: 999 }), "DW_FORBIDDEN", 403);
    let r = await src.browseFolder(finance, { exts: "xlsx,csv" });
    assert.deepStrictEqual(r.folders.map((f) => f.name), ["HR"]);
    r = await src.browseFolder(finance, { folderId: 3, exts: "xlsx,csv" });
    assert.deepStrictEqual([r.folder.canDownload, r.files.length, r.folders.map((f) => [f.name, f.fileCount])], [false, 0, [["Arsip", 1]]], "HR: no download → no files, Arsip listed");
    r = await src.browseFolder(finance, { folderId: 4, exts: "xlsx,csv" });
    assert.deepStrictEqual(r.files.map((f) => f.name), ["arsip gaji.csv"]);
    r = await src.browseFolder(superAdmin, { exts: "xlsx" });
    assert.deepStrictEqual(r.folders.map((f) => f.name), ["HR", "Operasional"], "Super Admin sees every top folder");
  });
  await test("routes: every server-side file upload accepts a Data Warrior reference", () => {
    const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");
    const checks = [
      ["server/routes/employees.js", /router\.post\("\/bulk\/preview", [^\n]*dwFile/],
      ["server/routes/employees.js", /router\.post\("\/bulk\/commit", [^\n]*dwFile/],
      ["server/routes/incentive.js", /router\.post\("\/settings\/import", [^\n]*dwFile/],
      ["server/routes/incentive.js", /router\.post\("\/calculate", dwFile/],
      ["server/routes/incentive.js", /router\.post\("\/export", [^\n]*dwFile/],
      ["server/routes/masterData.js", /router\.post\("\/:entity\/import", [^\n]*dwFile/],
      ["server/routes/loader.js", /router\.post\("\/process", [^\n]*dwFiles/],
      ["server/routes/loader.js", /router\.post\("\/precheck", [^\n]*dwFiles/],
      ["server/routes/loader.js", /router\.post\("\/jobs", [^\n]*dwFiles/],
      ["server/routes/storage.js", /router\.post\("\/folders\/bulk", dwBulkFile/],
      ["server/routes/volume.js", /router\.post\("\/uploads\/data-warrior", requirePermission\("volume\.upload"\)/],
      ["server/index.js", /app\.use\("\/api\/data-warrior-source", auth\.requireAuth, requirePermission\("data_warrior\.view"\)/],
    ];
    for (const [f, re] of checks) assert.ok(re.test(read(f)), `${f}: ${re}`);
  });

  console.log("src/lib/dataWarriorSource.ts + upload components");
  const L = loadTs("src/lib/dataWarriorSource.ts", ["axios"]);
  await test("frontend helpers: accept → extensions, local checks, payloads", async () => {
    assert.deepStrictEqual(L.extsOf(".xlsx, .xls"), ["xlsx", "xls"]);
    assert.strictEqual(L.extLabel(["xlsx", "csv"]), ".xlsx, .csv");
    const f = { name: "a.CSV", size: 5 };
    assert.strictEqual(L.localProblem(f, ["xlsx"], null), "type");
    assert.strictEqual(L.localProblem(f, ["csv"], 4), "size");
    assert.strictEqual(L.localProblem(f, ["csv"], 10), null);
    const dw = { id: 5, name: "LPB.xlsx", size: 9, ext: "xlsx" };
    const p = L.pickedDw(dw);
    assert.deepStrictEqual([p.source, p.name, p.size], ["data_warrior", "LPB.xlsx", 9]);
    assert.deepStrictEqual(await L.toUploadPayload(p), { name: "LPB.xlsx", source: "data_warrior", fileId: 5 });
  });

  await test("audit of the codebase: no module upload keeps a bare <input type=\"file\"> outside the shared components", () => {
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
    const vue = walk(path.join(__dirname, "..", "src")).filter((f) => f.endsWith(".vue"));
    const rel = (f) => path.relative(path.join(__dirname, ".."), f).replace(/\\/g, "/");
    // Exempt: the shared upload components; uploads INTO Data Warrior (storage upload dialog / drop);
    // the public employee self-service form (no login → no Data Warrior).
    const EXEMPT = /^src\/components\/upload\/|^src\/views\/EmployeeDetailFormView\.vue$|^src\/components\/storage\/(?!BulkFolderDialog)/;
    const bare = vue.filter((f) => !EXEMPT.test(rel(f)) && /type="file"/.test(fs.readFileSync(f, "utf8"))).map(rel);
    assert.deepStrictEqual(bare, []);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
