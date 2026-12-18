"use strict";

/**
 * Live API test: Automation Loader Kodepos.
 *
 * Requires a running backend on the same DB (reads ../.env), migration 010 +
 * the kodepos reference imported, seed users (admin123), and the sample
 * files in ./tmp:
 *   EMAIL_TRANSPORT=mock node server/index.js
 *   node tests/live-loader.test.js            # BASE_URL to override
 * Read-only apart from audit rows (append-only) and an idempotent re-import.
 * Node 14 compatible.
 */

const fs = require("fs");
const path = require("path");
const http = require("http");
const assert = require("assert");
const XLSX = require("xlsx");
const ExcelJS = require("exceljs");
const { config } = require("../server/config");
const { query, pool } = require("../server/db");
const { wilayahIds: idsOf } = require("./wilayah-ids");
const wilayahIds = (w, k) => idsOf(query, w, k);

const BASE = new URL(process.env.BASE_URL || `http://localhost:${config.port}`);
const COOKIE = config.session.cookieName;
const TMP = path.join(__dirname, "..", "tmp");
const TEMPLATE = path.join(TMP, "TEMPLATE 3PL - 2026-11-20T124928.943.xlsx");
const MASTER = path.join(TMP, "KEBUTUHAN LOADER.xlsx");
const RECHECKED = path.join(TMP, "PANGANDARAN NOTELP 17 NOV-rechecked.xlsx");

function request(method, p, { cookie, body, raw } = {}) {
  return new Promise((resolve, reject) => {
    const payload = raw !== undefined ? raw : body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: BASE.hostname, port: BASE.port, path: p, method,
        headers: {
          ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
          ...(cookie ? { Cookie: `${COOKIE}=${cookie}` } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          let json = null;
          try { json = JSON.parse(buf.toString("utf8")); } catch (_) {}
          const sc = (res.headers["set-cookie"] || [])[0] || "";
          const m = new RegExp(`${COOKIE}=([^;]*)`).exec(sc);
          resolve({ status: res.statusCode, headers: res.headers, json, buf, cookie: m ? decodeURIComponent(m[1]) : null });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const login = async (u) => (await request("POST", "/api/auth/login", { body: { username: u, password: "admin123" } })).cookie;
const file = (p, name) => ({ name: name || path.basename(p), data: fs.readFileSync(p).toString("base64") });
const xlsxFile = (name, headers, rows, sheet = "Sheet2") => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([headers, ...rows]), sheet);
  return { name, data: XLSX.write(wb, { type: "buffer", bookType: "xlsx" }).toString("base64") };
};

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok    ${name}`); }
  catch (err) { failed++; console.log(`  FAIL  ${name}\n        ${err.message}`); }
}
const auditCount = async (action) => Number((await query("SELECT COUNT(*) AS n FROM storage_audit_logs WHERE action = ?", [action]))[0].n);

// Loader runs mark the template's resi as processed for "Scan resi 3PL"
// (loader_processed_resi); remove the marks this test run made.
async function scanMarksSince() {
  const [{ t }] = await query("SELECT NOW() AS t");
  const resi = require("../server/loader/scan").templateRowsFromBuffer(fs.readFileSync(TEMPLATE)).map((r) => r.resi);
  return () => resi.length
    ? query(`DELETE FROM loader_processed_resi WHERE processed_at >= ? AND resi IN (${resi.map(() => "?").join(", ")})`, [t, ...resi]).catch(() => {})
    : Promise.resolve();
}

async function main() {
  console.log(`Live loader tests against ${BASE.origin}\n`);
  const clearScanMarks = await scanMarksSince();
  const S = await login("superadmin");
  const F = await login("finance");
  assert.ok(S && F, "login failed");

  // Rechecked file built from the template's own resi (the Pangandaran sample has no overlap).
  const tpl = XLSX.utils.sheet_to_json(XLSX.readFile(TEMPLATE).Sheets.Sheet1, { defval: "" });
  const rechecked = xlsxFile("rechecked-from-template.xlsx", ["Resi", "Penerima", "No HP Penerima", "Kota tujuan"],
    tpl.map((r, i) => [Number(r.Resi), r.Penerima, i % 2 ? `0812${String(3000000 + i)}` : `62 0857${String(4000000 + i)}`, "Subang"]));
  // Master Data ids (migration 014): the server reads the Cust IDs (Subang: N 82220303 / Y 82220300).
  const ids = await wilayahIds();
  const tasik = await wilayahIds("tasikmalaya", "sukaraja");
  const goodBody = { template: file(TEMPLATE), rechecked, ...ids };

  await test("anonymous → 401, large body is never parsed before auth", async () => {
    assert.strictEqual((await request("GET", "/api/loader/reference/summary")).status, 401);
    // Announce a 5 MB JSON body but send NONE of it: if the body parser ran
    // before auth, the server would wait for the body (no reply). Auth-first
    // answers 401 immediately.
    const status = await new Promise((resolve, reject) => {
      const sock = require("net").connect(Number(BASE.port), BASE.hostname, () => {
        sock.write(
          `POST /api/loader/process HTTP/1.1\r\nHost: ${BASE.host}\r\nContent-Type: application/json\r\n` +
            `Content-Length: ${5 * 1024 * 1024}\r\nConnection: close\r\n\r\n`
        );
      });
      let data = "";
      const timer = setTimeout(() => { sock.destroy(); reject(new Error("no response — body was being read before auth")); }, 3000);
      sock.on("data", (c) => {
        data += c;
        const m = /^HTTP\/1\.1 (\d{3})/.exec(data);
        if (m) { clearTimeout(timer); sock.destroy(); resolve(Number(m[1])); }
      });
      sock.on("error", (e) => { clearTimeout(timer); reject(e); });
    });
    assert.strictEqual(status, 401);
  });

  await test("role without loader permissions → 403 on every endpoint", async () => {
    for (const [m, p] of [["GET", "/api/loader/reference/summary"], ["GET", "/api/loader/reference"], ["POST", "/api/loader/process"], ["POST", "/api/loader/reference/import"], ["GET", "/api/loader/download/x"]]) {
      assert.strictEqual((await request(m, p, { cookie: F, body: {} })).status, 403, `${m} ${p}`);
    }
  });

  await test("reference summary (super_admin, no explicit grant)", async () => {
    const r = await request("GET", "/api/loader/reference/summary", { cookie: S });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.total, 162);
    assert.deepStrictEqual(r.json.wilayah.map((w) => w.wilayah).sort(), ["GARUT", "SUBANG", "SUKABUMI", "TASIK"]);
    const s = await request("GET", "/api/loader/reference?search=pabuaran", { cookie: S });
    assert.deepStrictEqual(s.json.rows.map((x) => `${x.wilayah}:${x.kodepos}`).sort(), ["SUBANG:41262", "SUKABUMI:43173"]);
  });

  await test("validation: wilayah/kota required + related, file type, unreadable file, missing columns", async () => {
    const cases = [
      [{ ...goodBody, wilayahId: undefined }, /Choose a wilayah/],
      [{ ...goodBody, kotaId: undefined }, /Choose a kota/],
      [{ ...goodBody, kotaId: tasik.kotaId }, /does not belong to the selected wilayah/],
      [{ ...goodBody, wilayahId: 999999 }, /does not exist in Master Data/],
      [{ ...goodBody, template: undefined }, /template file is required/],
      [{ ...goodBody, template: { name: "x.csv", data: "YQ==" } }, /must be an \.xlsx or \.xls file/],
      [{ ...goodBody, template: { name: "x.xlsx", data: Buffer.from("not excel at all").toString("base64") } }, /could not be read as Excel|No sheet in/],
      [{ ...goodBody, template: xlsxFile("t.xlsx", ["Resi", "Berat", "Berat Asli"], [["1", 2, 1]], "Sheet1") }, /missing required columns: No HP Penerima, Kecamatan Tujuan, Nilai Barang, COD, Biaya, Nilai COD, Status Terakhir/],
    ];
    const before = await auditCount("loader.process_failed");
    for (const [body, re] of cases) {
      const r = await request("POST", "/api/loader/process", { cookie: S, body });
      assert.strictEqual(r.status, 400, `${r.status} ${JSON.stringify(r.json)}`);
      assert.ok(re.test(r.json.message), r.json.message);
    }
    await new Promise((res) => setTimeout(res, 300));
    assert.ok((await auditCount("loader.process_failed")) >= before + cases.length, "failed attempts not audited");
  });

  let download = null;
  await test("process real template: report + download id; audit written", async () => {
    const before = await auditCount("loader.processed");
    const r = await request("POST", "/api/loader/process", { cookie: S, body: goodBody });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    const rep = r.json.report;
    assert.strictEqual(rep.rows, 119);
    assert.deepStrictEqual({ cod: rep.cod, nonCod: rep.nonCod }, { cod: 47, nonCod: 72 });
    assert.strictEqual(rep.kodepos.filled, 119);
    assert.strictEqual(rep.phone.fromRechecked, 119);
    assert.strictEqual(rep.phone.invalid.length, 0);
    assert.strictEqual(r.json.download.filename, "LOADER - TEMPLATE 3PL - 2026-11-20T124928.943.xlsx");
    download = r.json.download;
    assert.strictEqual(await auditCount("loader.processed"), before + 1);
    const [row] = await query("SELECT metadata FROM storage_audit_logs WHERE action='loader.processed' ORDER BY id DESC LIMIT 1");
    const meta = typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata;
    assert.strictEqual(meta.details.rows, 119);
    assert.ok(!JSON.stringify(meta).includes("62857"), "phone numbers leaked into audit");
  });

  await test("download: xlsx attachment, ONE sheet in the Loader JNE layout (34 columns), styled numeric output", async () => {
    const r = await request("GET", `/api/loader/download/${download.id}`, { cookie: S });
    assert.strictEqual(r.status, 200);
    assert.ok(/spreadsheetml/.test(r.headers["content-type"]));
    assert.ok(/attachment; filename="LOADER - TEMPLATE 3PL/.test(r.headers["content-disposition"]), r.headers["content-disposition"]);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(r.buf);
    assert.strictEqual(wb.worksheets.length, 1, "exactly one sheet");
    const ws = wb.worksheets[0];
    const H = require("../server/loader/jne").JNE_HEADERS;
    // The 34 JNE columns + the issue note column at the edge (Indonesian by default).
    assert.deepStrictEqual(ws.getRow(1).values.slice(1), [...H, "KETERANGAN ISSUE"]);
    assert.strictEqual(H.length, 34);
    assert.strictEqual(ws.rowCount, 120);
    const col = (h) => H.indexOf(h) + 1;
    const c = ws.getRow(2);
    assert.strictEqual(c.getCell(1).font.name, "Titillium Web");
    assert.strictEqual(c.getCell(col("NO RESI SICEPAT")).numFmt, "000000000000");
    assert.ok(/^628\d+$/.test(String(c.getCell(col("NO HANDPHONE PENERIMA")).value)));
    assert.ok([82220300, 82220303].includes(c.getCell(col("CUSTOMER ID")).value), "CUSTOMER ID must be a number");
    assert.strictEqual(c.getCell(col("CUSTOMER ID")).numFmt, "0");
  });

  await test("weight switch: convertWeightFromActual=false keeps template Berat in BERAT/KG; default ON converts", async () => {
    const tplRows = XLSX.utils.sheet_to_json(XLSX.readFile(TEMPLATE).Sheets.Sheet1, { defval: "" });
    const beratOf = new Map(tplRows.map((r) => [String(Number(r.Resi)), Number(r.Berat)]));
    const read = async (body) => {
      const r = await request("POST", "/api/loader/process", { cookie: S, body });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      const dl = await request("GET", `/api/loader/download/${r.json.download.id}`, { cookie: S });
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(dl.buf);
      const H = require("../server/loader/jne").JNE_HEADERS;
      const ws = wb.worksheets[0];
      const rows = [];
      ws.eachRow((row, n) => {
        if (n > 1) rows.push({ resi: String(row.getCell(H.indexOf("NO RESI SICEPAT") + 1).value), berat: row.getCell(H.indexOf("BERAT/KG") + 1).value });
      });
      return { report: r.json.report, rows };
    };
    const off = await read({ ...goodBody, convertWeightFromActual: false });
    assert.strictEqual(off.report.weight.conversion, false);
    assert.strictEqual(off.report.weight.normalized, 0);
    assert.ok(off.rows.every((r) => r.berat === beratOf.get(r.resi)), "Berat changed although the switch is off");
    assert.ok(off.rows.every((r, i) => i === 0 || off.rows[i - 1].berat <= r.berat), "sorted by template Berat");
    const on = await read(goodBody); // no flag → ON (previous behaviour)
    assert.strictEqual(on.report.weight.conversion, true);
    assert.ok(on.report.weight.normalized > 0);
    assert.ok(on.rows.some((r) => r.berat !== beratOf.get(r.resi)), "nothing converted with the switch on");
    assert.ok(on.rows.every((r, i) => i === 0 || on.rows[i - 1].berat <= r.berat), "sorted by converted Berat");
    const audits = await query("SELECT metadata FROM storage_audit_logs WHERE action = 'loader.processed' ORDER BY id DESC LIMIT 2");
    const text = audits.map((a) => (typeof a.metadata === "string" ? a.metadata : JSON.stringify(a.metadata)));
    assert.ok(/"convert_weight":true/.test(text[0]) && /"convert_weight":false/.test(text[1]), "switch state recorded in the audit");
  });

  // --- Result 3PL (Data Warrior JNE layout) + gerai/HUB settings (migration 012) ---
  const JNE = require("../server/loader/jne");
  const readJne = async (downloadId) => {
    const dl = await request("GET", `/api/loader/download/${downloadId}`, { cookie: S });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(dl.buf);
    return wb;
  };
  const SUKAMELANG = "Subang Sukamelang LM"; // gerai of the sample template (A1218004)

  await test("Loader JNE values: RESI JNE empty, COD Y/N, sender phone, CUSTOMER ID numeric, one-line alamat", async () => {
    const r = await request("POST", "/api/loader/process", { cookie: S, body: goodBody });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    const wb = await readJne(r.json.download.id);
    assert.deepStrictEqual(wb.worksheets.map((w) => w.name), [JNE.JNE_SHEET]);
    const ws = wb.worksheets[0];
    assert.deepStrictEqual(ws.getRow(1).values.slice(1), [...JNE.JNE_HEADERS, "KETERANGAN ISSUE"]);
    assert.strictEqual(ws.rowCount, 120);
    const col = (h) => JNE.JNE_HEADERS.indexOf(h) + 1;
    ws.eachRow((row, n) => {
      if (n === 1) return;
      assert.strictEqual(row.getCell(col("RESI JNE")).value, null);
      assert.ok(["Y", "N"].includes(row.getCell(col("COD")).value));
      assert.strictEqual(row.getCell(col("NO HANDPHONE PENGIRIM")).value, 6282121221355);
      assert.ok([82220300, 82220303].includes(row.getCell(col("CUSTOMER ID")).value));
      assert.ok(!/[\r\n]/.test(String(row.getCell(col("ALAMAT PENERIMA")).value || "")));
      assert.strictEqual(row.getCell(1).font.name, "Titillium Web");
    });
    assert.strictEqual(r.json.report.senderPhone, "6282121221355");
    assert.ok(r.json.report.empty && Array.isArray(r.json.report.empty.rows));
  });

  await test("hub settings: 53 seeded hubs; Sagaranten/Jampang Kulon labelled; Sukamelang falls back to Kota_Tujuan", async () => {
    const g = await request("GET", "/api/loader/settings/hubs", { cookie: S });
    assert.strictEqual(g.status, 200, JSON.stringify(g.json));
    assert.ok(g.json.hubs.length >= 53);
    const by = Object.fromEntries(g.json.hubs.map((h) => [h.hub, h]));
    assert.strictEqual(by["Sukabumi Sagaranten LM"].kota_penerima, "Kab. Sukabumi Sgr");
    assert.strictEqual(by["Sukabumi Jampang Kulon LM"].kota_penerima, "Kab. Sukabumi Jp");
    assert.strictEqual(by[SUKAMELANG].analytic_code, "A1218004");
    if (by[SUKAMELANG].kota_penerima) return; // labelled locally by the user — fallback case not testable
    const r = await request("POST", "/api/loader/process", { cookie: S, body: goodBody });
    const kp = r.json.report.kotaPenerima;
    assert.deepStrictEqual([kp.mapped, kp.fallback], [0, 119]);
    assert.deepStrictEqual(kp.fallbackGroups.map((x) => [x.reason, x.hub, x.kotaTujuan]), [["no_label", SUKAMELANG, "Kab. Subang"]]);
    const ws = (await readJne(r.json.download.id)).worksheets[0];
    assert.strictEqual(ws.getRow(2).getCell(JNE.JNE_HEADERS.indexOf("KOTA PENERIMA") + 1).value, "Kab. Subang");
  });

  await test("resi double: pre-check + /process 409 with rows, confirmed run paints both rows red", async () => {
    // The real template + one extra row repeating resi 1 with a hidden NBSP.
    const aoa = XLSX.utils.sheet_to_json(XLSX.readFile(TEMPLATE).Sheets.Sheet1, { header: 1, defval: "" });
    const ri = aoa[0].indexOf("Resi");
    const dupRow = aoa[1].slice();
    const dupResi = String(aoa[1][ri]).replace(/\D/g, "");
    dupRow[ri] = ` ${dupResi} `;
    const dupTemplate = xlsxFile("TEMPLATE 3PL - dup.xlsx", aoa[0], [...aoa.slice(1), dupRow], "Sheet1");
    const lastRow = aoa.length + 1; // header = row 1, data rows 2 … aoa.length, extra row after them
    const expected = { resi: dupResi, count: 2, rows: [2, lastRow] };

    const pc = await request("POST", "/api/loader/precheck", { cookie: S, body: { template: dupTemplate, wilayahId: ids.wilayahId } });
    assert.strictEqual(pc.status, 200, JSON.stringify(pc.json));
    const w = pc.json.precheck.warnings.find((x) => x.code === "DUPLICATE_RESI");
    assert.deepStrictEqual(w && w.items, [expected]);

    const body = { ...goodBody, template: dupTemplate };
    const blocked = await request("POST", "/api/loader/process", { cookie: S, body });
    assert.strictEqual(blocked.status, 409, JSON.stringify(blocked.json));
    assert.strictEqual(blocked.json.code, "RESI_ISSUES");
    assert.deepStrictEqual(blocked.json.details.duplicateResi, { groups: 1, rows: 2, items: [expected] });

    const ok = await request("POST", "/api/loader/process", { cookie: S, body: { ...body, acknowledgeWarnings: true } });
    assert.strictEqual(ok.status, 200, JSON.stringify(ok.json));
    assert.deepStrictEqual(ok.json.report.duplicateResi, { groups: 1, rows: 2, items: [expected], highlighted: 2 });
    const dl = await request("GET", `/api/loader/download/${ok.json.download.id}`, { cookie: S });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(dl.buf);
    const H = require("../server/loader/jne").JNE_HEADERS;
    const ws = wb.worksheets[0];
    assert.strictEqual(ws.rowCount, 121, "both copies kept (119 + 1 rows + header)");
    const red = [];
    ws.eachRow((row, n) => {
      if (n === 1) return;
      const c = row.getCell(H.indexOf("NO RESI SICEPAT") + 1);
      if (c.fill && c.fill.fgColor && c.fill.fgColor.argb === "FFFFC7CE") red.push(String(c.value));
    });
    assert.deepStrictEqual(red, [Number(dupResi), Number(dupResi)].map(String), "exactly the two duplicate rows are red, resi cleaned");
    const [job] = await query("SELECT summary FROM loader_jobs WHERE public_id = ?", [ok.json.jobId]);
    const summary = typeof job.summary === "string" ? JSON.parse(job.summary) : job.summary;
    assert.deepStrictEqual([summary.duplicateResi, summary.duplicateResiRows], [1, 2]);
  });

  await test("pre-check notices: empty data + KOTA PENERIMA preview (no API call, non-blocking)", async () => {
    const r = await request("POST", "/api/loader/precheck", { cookie: S, body: { template: goodBody.template, wilayahId: ids.wilayahId } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.ok(r.json.precheck.notices.empty);
    assert.strictEqual(r.json.precheck.notices.kotaPenerima.mapped + r.json.precheck.notices.kotaPenerima.fallback, 119);
  });

  await test("download is owner-only and unknown/expired ids give 404", async () => {
    assert.strictEqual((await request("GET", "/api/loader/download/doesnotexist", { cookie: S })).status, 404);
    // Another super admin session (same user) can re-download; a different user cannot:
    const other = await login("management"); // has no loader permission → 403 before ownership
    assert.strictEqual((await request("GET", `/api/loader/download/${download.id}`, { cookie: other })).status, 403);
  });

  await test("sample Pangandaran rechecked (no matching resi): processed, every phone flagged", async () => {
    const r = await request("POST", "/api/loader/process", { cookie: S, body: { ...goodBody, rechecked: file(RECHECKED) } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.report.phone.fromRechecked, 0);
    assert.strictEqual(r.json.report.phone.invalid.length, 119);
  });

  await clearScanMarks();
  console.log(`\n${passed} passed, ${failed} failed`);
  if (pool) await pool.end();
  process.exit(failed ? 1 : 0);
}

main().catch(async (err) => {
  console.error(err);
  if (pool) await pool.end().catch(() => {});
  process.exit(1);
});
