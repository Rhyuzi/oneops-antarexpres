"use strict";

/**
 * Insentif API. Mounted in server/index.js: /api/incentive behind requireAuth +
 * requirePermission("incentive.view") (+ a 30 MB JSON body: Excel files travel as base64).
 *
 *   GET  /settings           view             matrix, wilayah schemes, LAST MILE gerai, coordinators, ASSCORD
 *   PUT  /settings           manage_settings  save (audit incentive.settings_updated)
 *   POST /settings/import    manage_settings  { file } previous INSENTIF workbook → proposal (not saved)
 *   POST /calculate          view             { file, period? } KPI Subcon → preview (audit incentive.calculated)
 *   POST /export             export           { file, period? } → INSENTIF .xlsx (audit incentive.exported)
 *
 * The uploaded files are processed in memory and never stored.
 */

const express = require("express");
const { requirePermission } = require("../modulePermissions");
const { logAudit } = require("../audit");
const svc = require("../incentive/service");
const { IncentiveError } = require("../incentive/rules");
const { buildWorkbook, fileName } = require("../incentive/workbook");

const router = express.Router();
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const dwSource = require("../dataWarriorSource");
// Files from Data Warrior ({ source: "data_warrior", fileId }) are read on the server with the same checks
// (folder permission, extension, size) and then decoded like a local upload.
const dwFile = dwSource.resolveBody("file", { module: "incentive", exts: ["xlsx","xls"], maxBytes: MAX_FILE_BYTES });
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

function fail(res, err) {
  if (svc.isMissingTable(err)) {
    return res.status(503).json({ ok: false, code: "TABLE_MISSING", message: "Incentive tables are missing. Run database migration 019." });
  }
  const status = err.status && err.status < 500 ? err.status : 500;
  if (status >= 500) console.error("[incentive]", err.dbMessage || err.message);
  return res.status(status).json({
    ok: false,
    code: err.code && status < 500 ? err.code : undefined,
    message: status >= 500 ? "Incentive request failed." : err.message,
  });
}

function decodeFile(input) {
  if (!input || typeof input !== "object" || typeof input.data !== "string" || !input.data) {
    throw new IncentiveError("An Excel file is required.", 400, "FILE_REQUIRED");
  }
  const name = String(input.name || "upload.xlsx").slice(0, 200);
  if (!/\.(xlsx|xls)$/i.test(name)) throw new IncentiveError("Only .xlsx or .xls files are supported.", 400, "FILE_TYPE");
  const buffer = Buffer.from(input.data, "base64");
  if (!buffer.length || buffer.length > MAX_FILE_BYTES) throw new IncentiveError("The file is empty or larger than 10 MB.", 400, "FILE_SIZE");
  return { name, buffer };
}

const period = (b) => String((b && b.period) || "").replace(/\s+/g, " ").trim().slice(0, 60);
const can = (req, key) => Boolean(req.user && ((req.user.roles || []).includes("super_admin") || (req.user.permissions && req.user.permissions.has(key))));

/** Audit details of a run (no per-gerai data). */
const runDetails = (file, r) => ({
  file: file.name,
  period: r.period,
  rows: r.rawRows,
  gerai: r.totals.gerai,
  areas: r.areas.map((a) => a.area),
  skipped: r.skipped.length,
  total_coord: r.totals.coord,
  total_asscord: r.totals.asscord,
  total_cod: r.totals.cod,
  total_district: r.totals.district,
});

router.get("/settings", async (req, res) => {
  try {
    return res.json({ ok: true, canManage: can(req, "incentive.manage_settings"), canExport: can(req, "incentive.export"), ...(await svc.settingsView()) });
  } catch (err) {
    return fail(res, err);
  }
});

router.put("/settings", requirePermission("incentive.manage_settings"), async (req, res) => {
  try {
    const out = await svc.saveSettings(req.body || {}, req.user.id);
    await logAudit({
      req,
      action: "incentive.settings_updated",
      entityType: "incentive_settings",
      before: out.before,
      after: out.after,
      metadata: { coordinators: out.after.coordinators.length, asscord: out.after.asscord.length, kpi_areas: out.after.kpi_areas },
    });
    return res.json({ ok: true, canManage: true, canExport: can(req, "incentive.export"), ...(await svc.settingsView()) });
  } catch (err) {
    return fail(res, err);
  }
});

router.post("/settings/import", requirePermission("incentive.manage_settings"), dwFile, async (req, res) => {
  try {
    const file = decodeFile((req.body || {}).file);
    return res.json({ ok: true, proposal: await svc.importProposal(file.buffer) });
  } catch (err) {
    return fail(res, err);
  }
});

router.post("/calculate", dwFile, async (req, res) => {
  try {
    const file = decodeFile((req.body || {}).file);
    const { result } = await svc.run(file.buffer, { period: period(req.body) });
    await logAudit({ req, action: "incentive.calculated", entityType: "incentive", metadata: runDetails(file, result) });
    return res.json({ ok: true, result, fileName: fileName(result.period) });
  } catch (err) {
    return fail(res, err);
  }
});

router.post("/export", requirePermission("incentive.export"), dwFile, async (req, res) => {
  try {
    const file = decodeFile((req.body || {}).file);
    const { kpi, result, matrix } = await svc.run(file.buffer, { period: period(req.body) });
    const buffer = await buildWorkbook({ kpi, result, matrix });
    const name = fileName(result.period);
    await logAudit({ req, action: "incentive.exported", entityType: "incentive", metadata: { ...runDetails(file, result), output: name } });
    res.setHeader("Content-Type", XLSX_MIME);
    res.setHeader("Content-Disposition", `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.setHeader("Content-Length", buffer.length);
    res.setHeader("Cache-Control", "no-store");
    return res.end(buffer);
  } catch (err) {
    return fail(res, err);
  }
});

module.exports = router;
