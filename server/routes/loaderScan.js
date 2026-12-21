"use strict";

/**
 * 3PL Loader → Scan resi API (server/loader/scan.js, migration 027).
 * Mounted in server/index.js behind requireAuth + requirePermission("scan_resi.view").
 *
 *   GET  /options                                    wilayah → cabang (Master Data)
 *   GET  /sounds                                     recorded cabang voices { branchKey: url } (sounds/cabang/)
 *   GET  /sounds/:file                               one of those files (404 when not listed)
 *   GET  /batch?wilayahId&kotaId&date                batch of that day + counts (null when nothing yet)
 *   POST /scan            scan_resi.scan                { wilayahId, kotaId, resi: string | string[] } — always today (Asia/Jakarta)
 *   POST /batches/:id/close | /reopen   scan_resi.scan  operation finished / continue scanning
 *   GET  /batches/:id/items?status=all|processed|unprocessed&q&page&pageSize
 *   GET  /batches/:id/export?status=…   scan_resi.export → .xlsx (Sheet1, 41 TEMPLATE 3PL columns)
 *   POST /batches/:id/delete-processed  scan_resi.delete  { itemIds?: number[] } — remove ALREADY
 *        processed resi from the scan list (all of them when itemIds is left out); never a
 *        resi that is not processed yet
 *   POST /batches/:id/delete-unprocessed  scan_resi.delete_unprocessed  { itemIds?: number[] } —
 *        remove resi that are NOT processed yet (wrong scan); never an already processed resi
 *   GET  /history?dateFrom&dateTo&wilayahId&kotaId&status&q&page&pageSize   scan_resi.history
 *        every scan of a date range (past days too, at most 92 days), newest first, with a
 *        summary; status all|processed|unprocessed|rescanned; narrowed to the caller's scope
 *   GET  /history/export?…   scan_resi.history + scan_resi.export → .xlsx (TEMPLATE 3PL)
 *   POST /history/delete  scan_resi.history + scan_resi.history_delete_all (migration 031)
 *        { dateFrom, dateTo, wilayahId, kotaId, status, q } — "Hapus semua": every resi that
 *        matches the history filter (all pages, processed and not processed), in the caller's scope
 *
 * A scanned resi is "not processed" until the Loader Kodepos produces a
 * loader file from a template that contains it (scan.markProcessed, called
 * from routes/loader.js and loader/jobs.js).
 *
 * Every scan names its wilayah + cabang: missing or not matching
 * (cabang of another wilayah) → 400, so nothing is ever recorded without them.
 * A leader hub is limited to the wilayah (+ cabang) set on the account
 * (server/loader/scanScope.js, migration 028) → 403 SCOPE_* otherwise.
 * The operational date of a scan is set by the server, never by the client.
 */

const express = require("express");
const { requirePermission } = require("../modulePermissions");
const { logAudit } = require("../audit");
const scan = require("../loader/scan");
const scanScope = require("../loader/scanScope");
const scanSounds = require("../loader/scanSounds");
const { config } = require("../config");
const { query } = require("../db");

const router = express.Router();
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

function fail(res, err) {
  if (err && (err.code === "ER_NO_SUCH_TABLE" || err.errno === 1146)) {
    return res.status(503).json({ ok: false, code: "SCAN_NOT_INSTALLED", message: "Resi scan is not installed. Run database/migrations/027_loader_scan.sql." });
  }
  const status = err && err.status && err.status < 500 ? err.status : 500;
  if (status >= 500) console.error("[loader-scan]", err && (err.sqlMessage || err.message));
  return res.status(status).json({
    ok: false,
    message: status >= 500 ? "The scan could not be saved. Try again." : err.message,
    ...(status < 500 && err.code ? { code: err.code } : {}),
    ...(status < 500 && err.details ? { details: err.details } : {}),
  });
}

const auditCtx = (b) => ({ batch_id: Number(b.id), wilayah: b.wilayah_name, cabang: b.kota_name, date: b.op_date });

/** Scope of the caller; a batch / context outside it → 403. */
async function allowed(req, wilayahId, kotaId) {
  const scope = await scanScope.scopeOfUser(req.user);
  scanScope.assertAllowed(scope, wilayahId, kotaId);
  return scope;
}

// Recorded cabang voices (server/loader/scanSounds.js). Read-only, scan_resi.view
// (the mount) is enough; nothing to audit.
router.get("/sounds", (_req, res) => {
  res.set("Cache-Control", "no-store");
  return res.json({ ok: true, sounds: scanSounds.listBranchSounds(config.scanSounds.dir) });
});
router.get("/sounds/:file", (req, res) => {
  const f = scanSounds.soundFile(config.scanSounds.dir, req.params.file);
  if (!f) return res.status(404).json({ ok: false, error: "Sound not found.", code: "SOUND_NOT_FOUND" });
  res.type(f.mime);
  // The URL carries ?v=<mtime>: a replaced recording gets a new URL.
  res.set("Cache-Control", "private, max-age=86400");
  return res.sendFile(f.abs);
});

router.get("/options", async (req, res) => {
  try {
    const scope = await scanScope.scopeOfUser(req.user);
    return res.json({
      ok: true,
      today: scan.jakartaDate(),
      scope: scanScope.scopeView(scope),
      wilayah: scanScope.filterOptions(await scan.loadOptions(), scope),
    });
  } catch (err) {
    return fail(res, err);
  }
});

router.get("/batch", async (req, res) => {
  try {
    const ctx = await scan.resolveContext(req.query);
    await allowed(req, ctx.wilayahId, ctx.kotaId);
    const b = await scan.findBatch(ctx);
    return res.json({ ok: true, date: ctx.date, batch: b ? scan.batchView(b, await scan.countsOf(b.id)) : null });
  } catch (err) {
    return fail(res, err);
  }
});

router.post("/scan", requirePermission("scan_resi.scan"), async (req, res) => {
  try {
    // The date is never taken from the client: a scan always lands on today.
    const ctx = await scan.resolveContext({ ...(req.body || {}), date: undefined });
    try {
      await allowed(req, ctx.wilayahId, ctx.kotaId);
    } catch (err) {
      if (err && err.status === 403) {
        await logAudit({
          req,
          action: "loader.scan_denied",
          entityType: "loader_scan_batch",
          result: "failure",
          metadata: { reason: err.code, wilayah: ctx.wilayahName, cabang: ctx.kotaName, date: ctx.date },
        });
      }
      throw err;
    }
    const { batch, results } = await scan.recordScans(ctx, (req.body || {}).resi, req.user);
    const by = (s) => results.filter((r) => r.status === s);
    const counts = await scan.countsOf(batch.id);
    await logAudit({
      req,
      action: "loader.scan_recorded",
      entityType: "loader_scan_batch",
      entityId: batch.id,
      metadata: {
        ...auditCtx(batch),
        scanned: results.length,
        ok: by("ok").length,
        already_processed: results.filter((r) => r.processed).length,
        duplicate: by("duplicate").length,
        invalid: by("invalid").length,
        resi: results.slice(0, 20).map((r) => r.resi),
      },
    });
    return res.json({ ok: true, batch: scan.batchView(await scan.getBatchById(batch.id), counts), results });
  } catch (err) {
    return fail(res, err);
  }
});

for (const [path, closed] of [["close", true], ["reopen", false]]) {
  router.post(`/batches/:id/${path}`, requirePermission("scan_resi.scan"), async (req, res) => {
    try {
      const batch = await scan.getBatchById(req.params.id);
      await allowed(req, batch.wilayah_id, batch.kota_id);
      const updated = await scan.setClosed(batch, closed, req.user.id);
      const counts = await scan.countsOf(batch.id);
      await logAudit({
        req,
        action: closed ? "loader.scan_closed" : "loader.scan_reopened",
        entityType: "loader_scan_batch",
        entityId: batch.id,
        metadata: { ...auditCtx(batch), scanned: counts.total, processed: counts.processed, unprocessed: counts.unprocessed },
      });
      return res.json({ ok: true, batch: scan.batchView(updated, counts) });
    } catch (err) {
      return fail(res, err);
    }
  });
}

router.get("/batches/:id/items", async (req, res) => {
  try {
    const batch = await scan.getBatchById(req.params.id);
    await allowed(req, batch.wilayah_id, batch.kota_id);
    const out = await scan.listItems(batch.id, { status: req.query.status, q: req.query.q, page: req.query.page, pageSize: req.query.pageSize });
    // The table shows the resi and its state; the template columns only travel in the export.
    out.items = out.items.map(({ data, ...rest }) => rest);
    return res.json({ ok: true, batch: scan.batchView(batch, await scan.countsOf(batch.id)), ...out });
  } catch (err) {
    return fail(res, err);
  }
});

router.post("/batches/:id/delete-processed", requirePermission("scan_resi.delete"), async (req, res) => {
  try {
    const batch = await scan.getBatchById(req.params.id);
    await allowed(req, batch.wilayah_id, batch.kota_id);
    const body = req.body || {};
    const all = body.itemIds === undefined || body.itemIds === null;
    const { deleted, skipped } = await scan.deleteProcessedItems(batch.id, all ? null : body.itemIds);
    const counts = await scan.countsOf(batch.id);
    if (deleted.length) {
      await logAudit({
        req,
        action: "loader.scan_items_deleted",
        entityType: "loader_scan_batch",
        entityId: batch.id,
        metadata: { ...auditCtx(batch), all, deleted: deleted.length, skipped, resi: deleted.slice(0, 20), remaining: counts.total },
      });
    }
    return res.json({ ok: true, deleted: deleted.length, skipped, batch: scan.batchView(batch, counts) });
  } catch (err) {
    return fail(res, err);
  }
});

router.post("/batches/:id/delete-unprocessed", requirePermission("scan_resi.delete_unprocessed"), async (req, res) => {
  try {
    const batch = await scan.getBatchById(req.params.id);
    await allowed(req, batch.wilayah_id, batch.kota_id);
    const body = req.body || {};
    const all = body.itemIds === undefined || body.itemIds === null;
    const { deleted, skipped } = await scan.deleteUnprocessedItems(batch.id, all ? null : body.itemIds);
    const counts = await scan.countsOf(batch.id);
    if (deleted.length) {
      await logAudit({
        req,
        action: "loader.scan_unprocessed_deleted",
        entityType: "loader_scan_batch",
        entityId: batch.id,
        metadata: { ...auditCtx(batch), all, deleted: deleted.length, skipped, resi: deleted.slice(0, 20), remaining: counts.total },
      });
    }
    return res.json({ ok: true, deleted: deleted.length, skipped, batch: scan.batchView(batch, counts) });
  } catch (err) {
    return fail(res, err);
  }
});

// History (scan_resi.history): every scan of a date range, narrowed to the caller's scope.
router.get("/history", requirePermission("scan_resi.history"), async (req, res) => {
  try {
    const scope = await scanScope.scopeOfUser(req.user);
    const out = await scan.listHistory(req.query, scope);
    out.items = out.items.map(({ data, ...rest }) => rest);
    return res.json({ ok: true, today: scan.jakartaDate(), ...out });
  } catch (err) {
    return fail(res, err);
  }
});

router.get("/history/export", requirePermission("scan_resi.history"), requirePermission("scan_resi.export"), async (req, res) => {
  try {
    const scope = await scanScope.scopeOfUser(req.user);
    const { filter: f, items } = await scan.listHistory(req.query, scope, { all: true });
    const names = {};
    if (f.wilayahId) names.wilayah = ((await query("SELECT name FROM master_wilayah WHERE id = ?", [f.wilayahId]))[0] || {}).name;
    if (f.kotaId) names.cabang = ((await query("SELECT kota FROM master_wilayah_kota WHERE id = ?", [f.kotaId]))[0] || {}).kota;
    const buffer = scan.buildExportWorkbook(items);
    const filename = scan.historyFileName(f, names);
    await logAudit({
      req,
      action: "loader.scan_history_exported",
      entityType: "loader_scan_batch",
      metadata: {
        date_from: f.dateFrom,
        date_to: f.dateTo,
        wilayah: names.wilayah || null,
        cabang: names.cabang || null,
        status: f.status,
        q: f.q || null,
        rows: items.length,
        output: filename,
      },
    });
    return sendXlsx(res, buffer, filename);
  } catch (err) {
    return fail(res, err);
  }
});

// "Hapus semua" has its own key: it removes both kinds, so the per-kind delete keys are not needed.
router.post("/history/delete", requirePermission("scan_resi.history"), requirePermission("scan_resi.history_delete_all"), async (req, res) => {
  try {
    const scope = await scanScope.scopeOfUser(req.user);
    const r = await scan.deleteHistory(req.body || {}, scope, { processed: true, unprocessed: true });
    const f = r.filter;
    if (r.deleted) {
      const names = {};
      if (f.wilayahId) names.wilayah = ((await query("SELECT name FROM master_wilayah WHERE id = ?", [f.wilayahId]))[0] || {}).name;
      if (f.kotaId) names.cabang = ((await query("SELECT kota FROM master_wilayah_kota WHERE id = ?", [f.kotaId]))[0] || {}).kota;
      await logAudit({
        req,
        action: "loader.scan_history_deleted",
        entityType: "loader_scan_batch",
        metadata: {
          date_from: f.dateFrom,
          date_to: f.dateTo,
          wilayah: names.wilayah || null,
          cabang: names.cabang || null,
          status: f.status,
          q: f.q || null,
          deleted: r.deleted,
          processed: r.processed,
          unprocessed: r.unprocessed,
          skipped: r.skipped,
          batches: r.batches,
          resi: r.resi,
        },
      });
    }
    return res.json({ ok: true, deleted: r.deleted, processed: r.processed, unprocessed: r.unprocessed, skipped: r.skipped, batches: r.batches });
  } catch (err) {
    return fail(res, err);
  }
});

function sendXlsx(res, buffer, filename) {
  res.setHeader("Content-Type", XLSX_MIME);
  res.setHeader("Content-Disposition", `attachment; filename="${filename.replace(/[^\x20-\x7E]/g, "_").replace(/"/g, "'")}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.setHeader("Cache-Control", "no-store");
  return res.send(buffer);
}

router.get("/batches/:id/export", requirePermission("scan_resi.export"), async (req, res) => {
  try {
    const batch = await scan.getBatchById(req.params.id);
    await allowed(req, batch.wilayah_id, batch.kota_id);
    const status = scan.STATUSES.includes(req.query.status) ? req.query.status : "all";
    const { items } = await scan.listItems(batch.id, { status, all: true });
    const buffer = scan.buildExportWorkbook(items);
    const filename = scan.exportFileName(batch, status);
    await logAudit({ req, action: "loader.scan_exported", entityType: "loader_scan_batch", entityId: batch.id, metadata: { ...auditCtx(batch), status, rows: items.length, output: filename } });
    return sendXlsx(res, buffer, filename);
  } catch (err) {
    return fail(res, err);
  }
});

module.exports = router;
