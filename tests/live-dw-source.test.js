"use strict";

/**
 * Integration test (local DB, fake R2, no server): Data Warrior as an upload
 * source through the REAL routers.
 *  - /api/data-warrior-source/files: only folders with can_view + can_download
 *    (nearest grant, inherited), filters, compatibility / limit flags;
 *  - /files/:id/content: bytes for in-browser readers; 403 / 400 refusals;
 *  - a module route takes { source: "data_warrior", fileId }: bulk folders
 *    (created from a Data Warrior .csv), Insentif (the module's own parser
 *    error = the bytes reached it), Volume LPB (streamed, real worker, done);
 *  - audit: file.used_as_input + file_source on the module's audit rows.
 *
 *   node tests/live-dw-source.test.js
 *
 * Creates "ZZ DW Source …" folders / files / a wilayah / a leader user and
 * removes them at the end (audit rows stay).
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const assert = require("assert");
const { Readable } = require("stream");
const express = require("express");
const { query, pool } = require("../server/db");
const { config } = require("../server/config");
const r2 = require("../server/r2");
const { requirePermission } = require("../server/modulePermissions");

config.volume.tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "axcore-dwsrc-live-"));
const queue = require("../server/volume/queue");

// Fake R2: objects by key.
const OBJECTS = new Map();
r2.setClientForTests({
  async send(cmd) {
    const name = cmd.constructor && cmd.constructor.name;
    const key = cmd.input && cmd.input.Key;
    if (name === "GetObjectCommand") {
      if (!OBJECTS.has(key)) {
        const e = new Error("NoSuchKey");
        e.name = "NoSuchKey";
        throw e;
      }
      return { Body: Readable.from([OBJECTS.get(key)]) };
    }
    return {};
  },
});

let currentUser = null;
const app = express();
app.use(express.json({ limit: "30mb" }));
app.use((req, _res, next) => {
  req.user = currentUser;
  next();
});
app.use("/api/data-warrior-source", requirePermission("data_warrior.view"), require("../server/routes/dataWarriorSource"));
app.use("/api/storage", require("../server/routes/storage"));
app.use("/api/incentive", require("../server/routes/incentive"));
app.use("/api/volume", requirePermission("volume.view"), require("../server/routes/volume"));

let base;
function request(method, p, json) {
  return new Promise((resolve, reject) => {
    const payload = json !== undefined ? Buffer.from(JSON.stringify(json)) : null;
    const headers = payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {};
    const req = http.request(`${base}${p}`, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        let body = null;
        try {
          body = JSON.parse(buf.toString("utf8"));
        } catch (_) {
          /* binary */
        }
        resolve({ status: res.statusCode, headers: res.headers, json: body, buf });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const auditOf = async (action, entityId) => {
  const rows = await query("SELECT * FROM storage_audit_logs WHERE action = ? AND (? IS NULL OR entity_id = ?) ORDER BY id DESC LIMIT 1", [action, entityId || null, entityId || null]);
  if (!rows[0]) return null;
  const m = typeof rows[0].metadata === "string" ? JSON.parse(rows[0].metadata) : rows[0].metadata;
  return m.details || m;
};

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok    ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL  ${name}\n        ${err.message}`);
  }
}

const HEAD = ["No Resi", "Tgl. Transaksi", "Tgl. Manifest", "Pengirim", "Nama Penerima Barang", "Perwakilan", "Asal Kota", "Tujuan Kota", "Zona Tujuan", "Layanan", "Berat", "Berat Volume", "Ket. Volume", "Total Biaya", "Gerai Manifest", "Status SLA", "Cod"];
const lpbCsv = (code) =>
  Buffer.from(
    [HEAD.join(","), ...[["D1", 2], ["D2", 7], ["D3", 30]].map(([r, b]) => [r, "11/3/2026 08:00", "11/3/2026 08:00", "P", "Q", code, "Kab. Bogor", "Kota Tasikmalaya", "C", "REGULER", b, 0, "0x0x0", 10000, "GERAI A", "ONTIME", "N"].join(","))].join("\r\n") + "\r\n"
  );

async function main() {
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  console.log("Data Warrior as an upload source (in-process, local DB, fake R2)\n");

  const stamp = Date.now().toString(36).toUpperCase();
  const [admin] = await query("SELECT id, username, full_name FROM users WHERE username = 'superadmin'");
  const superUser = { id: admin.id, username: admin.username, full_name: admin.full_name, roles: ["super_admin"], permissions: new Set() };
  const [leaderRole] = await query("SELECT id FROM roles WHERE name = 'leader_hub'");
  const [hrRole] = await query("SELECT id FROM roles WHERE name = 'hr'");
  assert.ok(leaderRole && hrRole, "roles leader_hub + hr exist");
  const leaderId = (await query("INSERT INTO users (username, email, full_name, password_hash, is_active, status) VALUES (?, ?, 'Leader DW', 'x', 1, 'active')", [`zzdw${stamp.toLowerCase()}`, `zzdw${stamp.toLowerCase()}@example.invalid`])).insertId;
  const leader = { id: leaderId, username: `zzdw${stamp.toLowerCase()}`, full_name: "Leader DW", roles: ["leader_hub"], permissions: new Set(["data_warrior.view", "incentive.view", "incentive.manage_settings"]) };
  const hrUser = { id: leaderId, username: "hr-x", full_name: "HR", roles: ["hr"], permissions: new Set(["data_warrior.view"]) };
  const noDw = { id: leaderId, username: "nodw", full_name: "No DW", roles: ["leader_hub"], permissions: new Set(["incentive.view"]) };

  const mkFolder = async (name, parent) => (await query("INSERT INTO storage_folders (parent_id, name, created_by) VALUES (?, ?, ?)", [parent, name, admin.id])).insertId;
  const ops = await mkFolder(`ZZ DW Source ${stamp}`, null);
  const lpb = await mkFolder("LPB", ops);
  const secret = await mkFolder(`ZZ DW Secret ${stamp}`, null);
  const target = await mkFolder(`ZZ DW Target ${stamp}`, null);
  await query("INSERT INTO storage_folder_permissions (folder_id, role_id, can_view, can_download) VALUES (?, ?, 1, 1)", [ops, leaderRole.id]);
  await query("INSERT INTO storage_folder_permissions (folder_id, role_id, can_view, can_download) VALUES (?, ?, 1, 0)", [secret, leaderRole.id]);
  await query("INSERT INTO storage_folder_permissions (folder_id, role_id, can_view, can_download) VALUES (?, ?, 1, 0)", [ops, hrRole.id]);
  const mkFile = async (folder, name, body, size) => {
    const key = `zz-dw-src/${stamp}/${name}`;
    OBJECTS.set(key, body);
    const ext = name.split(".").pop().toLowerCase();
    return (await query(
      "INSERT INTO storage_files (folder_id, file_name, original_name, mime_type, file_extension, file_size, storage_provider, bucket_name, object_key, uploaded_by) VALUES (?, ?, ?, 'application/octet-stream', ?, ?, 'r2', 'test', ?, ?)",
      [folder, name, name, ext, size === undefined ? body.length : size, key, admin.id]
    )).insertId;
  };
  const code = `Z${stamp.slice(-4)}`;
  const fLpb = await mkFile(lpb, `LPB ${stamp}.csv`, lpbCsv(code));
  const fNames = await mkFile(lpb, `Folders ${stamp}.csv`, Buffer.from("Nama Folder\r\nAlpha\r\nBeta\r\nAlpha\r\n"));
  const fPdf = await mkFile(lpb, `Catatan ${stamp}.pdf`, Buffer.from("%PDF-1.4"));
  const fBig = await mkFile(lpb, `Besar ${stamp}.xlsx`, Buffer.from("x"), 40 * 1024 * 1024);
  const fJunk = await mkFile(ops, `KPI ${stamp}.xlsx`, Buffer.from("not really a workbook"));
  const fSecret = await mkFile(secret, `Gaji ${stamp}.xlsx`, Buffer.from("x"));
  const wId = (await query("INSERT INTO master_wilayah (name, name_key, dest_code) VALUES (?, ?, ?)", [`ZZ DW Wilayah ${stamp}`, `zzdwwilayah${stamp.toLowerCase()}`, code])).insertId;

  const cleanup = async () => {
    await query("DELETE FROM volume_snapshots WHERE wilayah_id = ?", [wId]).catch(() => {});
    await query("DELETE FROM volume_aggregates WHERE wilayah_id = ?", [wId]).catch(() => {});
    await query("DELETE FROM volume_jobs WHERE wilayah_id = ?", [wId]).catch(() => {});
    await query("DELETE FROM master_wilayah WHERE id = ?", [wId]).catch(() => {});
    await query("DELETE FROM storage_files WHERE object_key LIKE ?", [`zz-dw-src/${stamp}/%`]);
    await query("DELETE FROM storage_folders WHERE parent_id IN (?, ?, ?)", [ops, lpb, target]);
    await query("DELETE FROM storage_folders WHERE id IN (?, ?, ?)", [lpb, secret, target]);
    await query("DELETE FROM storage_folders WHERE id = ?", [ops]);
    await query("DELETE FROM users WHERE id = ?", [leaderId]);
  };

  try {
    await test("picker list: only folders with view + download (inherited), compatible formats, limit flags", async () => {
      currentUser = leader;
      const r = await request("GET", `/api/data-warrior-source/files?exts=xlsx,xls&limitMb=10&search=${stamp}`);
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      const names = r.json.files.map((f) => f.name).sort();
      assert.deepStrictEqual(names, [`Besar ${stamp}.xlsx`, `KPI ${stamp}.xlsx`], "xlsx only; the Secret folder (view without download) is hidden");
      const big = r.json.files.find((f) => f.id === fBig);
      assert.deepStrictEqual([big.compatible, big.withinLimit, big.folderPath], [true, false, `ZZ DW Source ${stamp} / LPB`]);
      assert.ok(r.json.folders.some((f) => f.id === lpb) && !r.json.folders.some((f) => f.id === secret), "folder filter options = downloadable folders");
      const all = await request("GET", `/api/data-warrior-source/files?exts=xlsx&compatibleOnly=0&search=${stamp}&folderId=${lpb}&sort=name`);
      assert.deepStrictEqual(all.json.files.map((f) => [f.name.split(" ")[0], f.compatible]), [["Besar", true], ["Catatan", false], ["Folders", false], ["LPB", false]]);
      const small = await request("GET", `/api/data-warrior-source/files?exts=xlsx,csv&maxMb=1&search=${stamp}`);
      assert.ok(!small.json.files.some((f) => f.id === fBig), "size filter");
      const future = await request("GET", `/api/data-warrior-source/files?exts=csv&from=2099-01-01&search=${stamp}`);
      assert.strictEqual(future.json.total, 0, "date filter");
      currentUser = hrUser;
      const hr = await request("GET", `/api/data-warrior-source/files?exts=xlsx,csv&search=${stamp}`);
      assert.strictEqual(hr.json.total, 0, "view without download → nothing to pick");
      currentUser = noDw;
      assert.strictEqual((await request("GET", "/api/data-warrior-source/files?exts=xlsx")).status, 403, "data_warrior.view required");
    });

    await test("browse (file-manager picker): Root → folder → sub-folder with breadcrumb; hidden / forbidden folders refused", async () => {
      currentUser = leader;
      const root = await request("GET", "/api/data-warrior-source/browse?exts=xlsx,csv&limitMb=10");
      assert.strictEqual(root.status, 200, JSON.stringify(root.json));
      assert.ok(root.json.folders.some((f) => f.id === ops) && !root.json.folders.some((f) => f.id === secret), "Secret (view without download) not listed");
      assert.deepStrictEqual([root.json.folder, root.json.files.length], [null, 0]);
      const top = await request("GET", `/api/data-warrior-source/browse?folderId=${ops}&exts=xlsx,csv&limitMb=10`);
      assert.deepStrictEqual(top.json.breadcrumb.map((c) => c.id), [ops]);
      assert.deepStrictEqual(top.json.folders.map((f) => [f.id, f.fileCount]), [[lpb, 3]], "LPB: 2 csv + 1 xlsx compatible");
      assert.deepStrictEqual(top.json.files.map((f) => f.id), [fJunk]);
      const sub = await request("GET", `/api/data-warrior-source/browse?folderId=${lpb}&exts=xlsx,csv&limitMb=10&compatibleOnly=0`);
      assert.deepStrictEqual(sub.json.breadcrumb.map((c) => c.id), [ops, lpb]);
      assert.deepStrictEqual(sub.json.files.map((f) => f.name.split(" ")[0]), ["Besar", "Catatan", "Folders", "LPB"], "name order");
      assert.deepStrictEqual(sub.json.files.filter((f) => !f.compatible || !f.withinLimit).map((f) => f.id).sort(), [fBig, fPdf].sort());
      assert.strictEqual((await request("GET", `/api/data-warrior-source/browse?folderId=${secret}`)).status, 403, "view-only folder");
      currentUser = noDw;
      assert.strictEqual((await request("GET", "/api/data-warrior-source/browse")).status, 403, "data_warrior.view required");
    });

    await test("content endpoint (in-browser readers): bytes; refused without download / other format", async () => {
      currentUser = leader;
      const ok = await request("GET", `/api/data-warrior-source/files/${fNames}/content?module=number_rechecking&exts=xlsx,csv`);
      assert.strictEqual(ok.status, 200);
      assert.strictEqual(ok.buf.toString(), "Nama Folder\r\nAlpha\r\nBeta\r\nAlpha\r\n");
      assert.ok(/attachment/.test(ok.headers["content-disposition"]) && ok.headers["x-content-type-options"] === "nosniff");
      assert.strictEqual((await request("GET", `/api/data-warrior-source/files/${fSecret}/content?exts=xlsx`)).status, 403);
      const pdf = await request("GET", `/api/data-warrior-source/files/${fPdf}/content?exts=pdf`);
      assert.strictEqual(pdf.status, 400, "only spreadsheets are served here");
      assert.strictEqual(pdf.json.code, "DW_FILE_TYPE");
      const used = await auditOf("file.used_as_input", fNames);
      assert.strictEqual(used.used_by, "number_rechecking");
    });

    await test("bulk folders from a Data Warrior .csv: created like a local file; audit has file_source", async () => {
      currentUser = superUser;
      const r = await request("POST", "/api/storage/folders/bulk", { parentId: target, file: { source: "data_warrior", fileId: fNames, name: "x" } });
      assert.ok(r.status === 200 || r.status === 201, JSON.stringify(r.json));
      assert.deepStrictEqual(r.json.created.map((c) => c.name), ["Alpha", "Beta"]);
      const a = await auditOf("folder.bulk_create");
      assert.deepStrictEqual(a.file_source, { source: "data_warrior", file_id: fNames, file_name: `Folders ${stamp}.csv` });
      const bad = await request("POST", "/api/storage/folders/bulk", { parentId: target, file: { source: "data_warrior", fileId: fPdf } });
      assert.deepStrictEqual([bad.status, bad.json.code], [400, "DW_FILE_TYPE"]);
    });

    await test("Insentif: a Data Warrior file goes through the module's own parser (its error, not FILE_REQUIRED); refused without access", async () => {
      currentUser = leader;
      const r = await request("POST", "/api/incentive/settings/import", { file: { source: "data_warrior", fileId: fJunk } });
      assert.ok(r.status >= 400 && r.status < 500, JSON.stringify(r.json));
      assert.ok(!["FILE_REQUIRED", "FILE_TYPE", "FILE_SIZE"].includes(r.json.code), `decoded and parsed: ${JSON.stringify(r.json)}`);
      const big = await request("POST", "/api/incentive/settings/import", { file: { source: "data_warrior", fileId: fBig } });
      assert.deepStrictEqual([big.status, big.json.code, big.json.message], [413, "DW_FILE_TOO_LARGE", "The Data Warrior file is larger than 10 MB."]);
      const secretR = await request("POST", "/api/incentive/settings/import", { file: { source: "data_warrior", fileId: fSecret } });
      assert.deepStrictEqual([secretR.status, secretR.json.code], [403, "DW_FORBIDDEN"]);
    });

    await test("Volume LPB from Data Warrior: streamed to the queue, real worker, months filled; audit source", async () => {
      currentUser = superUser;
      const r = await request("POST", "/api/volume/uploads/data-warrior", { fileId: fLpb, wilayahId: wId, dateBasis: "transaksi" });
      assert.strictEqual(r.status, 202, JSON.stringify(r.json));
      let job = null;
      for (let i = 0; i < 600 && !(job && ["done", "failed"].includes(job.status)); i++) {
        await new Promise((res) => setTimeout(res, 100));
        job = (await request("GET", `/api/volume/jobs/${r.json.job.id}`)).json.job;
      }
      assert.strictEqual(job.status, "done", JSON.stringify(job));
      assert.strictEqual(job.fileName, `LPB ${stamp}.csv`);
      const [snap] = await query("SELECT total_rows FROM volume_snapshots WHERE wilayah_id = ?", [wId]);
      assert.strictEqual(Number(snap.total_rows), 3);
      const a = await auditOf("volume.upload_queued");
      assert.deepStrictEqual([a.source, a.data_warrior_file_id], ["data_warrior", fLpb]);
      const pdf = await request("POST", "/api/volume/uploads/data-warrior", { fileId: fPdf, wilayahId: wId });
      assert.deepStrictEqual([pdf.status, pdf.json.code], [400, "DW_FILE_TYPE"]);
      assert.deepStrictEqual(fs.readdirSync(config.volume.tmpDir), [], "no temp file left");
    });
  } finally {
    await cleanup();
    server.close();
    await queue.shutdown?.().catch?.(() => {});
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch(async (err) => {
  console.error(err);
  process.exit(1);
});
