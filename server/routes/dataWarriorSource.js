"use strict";

/**
 * /api/data-warrior-source — Data Warrior as an upload source (picker).
 * Mounted behind requireAuth + data_warrior.view (server/index.js); every file
 * is checked again against the folder permissions (can_view + can_download).
 *
 *   GET /files               picker list (search, folder, updated from/to, size,
 *                            format compatibility for the calling module)
 *   GET /browse              one folder level for the file-manager picker:
 *                            breadcrumb, sub-folders leading to downloadable
 *                            files, files of the folder (folderId empty = Root)
 *   GET /files/:id/content   the bytes, for modules that read the spreadsheet in
 *                            the browser (Number Rechecking). Spreadsheets only,
 *                            ≤ CONTENT_MAX_MB; never an R2 URL.
 *
 * Modules that read the file on the server take the reference itself
 * ({ source: "data_warrior", fileId }) — server/dataWarriorSource.js.
 */

const express = require("express");
const src = require("../dataWarriorSource");

const router = express.Router();

/** Spreadsheet formats a module can read; anything else is never served here. */
const CONTENT_EXTS = ["xlsx", "xls", "csv"];
const CONTENT_MAX_MB = 30;
const MODULES = new Set(["number_rechecking", "loader", "employee", "incentive", "master_data", "storage", "volume"]);
const moduleOf = (v) => (MODULES.has(String(v)) ? String(v) : "other");

router.get("/files", async (req, res) => {
  try {
    const q = req.query || {};
    const maxMb = Number(q.limitMb);
    const out = await src.listFiles(req.user, {
      search: q.search,
      folderId: q.folderId,
      from: q.from,
      to: q.to,
      maxMb: q.maxMb,
      exts: q.exts,
      compatibleOnly: q.compatibleOnly !== "0",
      maxBytes: maxMb > 0 ? maxMb * src.MB : null,
      sort: q.sort,
      dir: q.dir,
      page: q.page,
      pageSize: q.pageSize,
    });
    return res.json({ ok: true, ...out });
  } catch (err) {
    if (err instanceof src.SourceError) return src.fail(res, err);
    return res.status(500).json({ ok: false, message: "The Data Warrior files could not be loaded." });
  }
});

router.get("/browse", async (req, res) => {
  try {
    const q = req.query || {};
    const maxMb = Number(q.limitMb);
    const out = await src.browseFolder(req.user, {
      folderId: q.folderId,
      search: q.search,
      exts: q.exts,
      compatibleOnly: q.compatibleOnly !== "0",
      maxBytes: maxMb > 0 ? maxMb * src.MB : null,
      sort: q.sort,
      dir: q.dir,
      page: q.page,
      pageSize: q.pageSize,
    });
    return res.json({ ok: true, ...out });
  } catch (err) {
    if (err instanceof src.SourceError) return src.fail(res, err);
    return res.status(500).json({ ok: false, message: "The Data Warrior files could not be loaded." });
  }
});

router.get("/files/:id/content", async (req, res) => {
  try {
    const wanted = src.extList(req.query.exts).filter((e) => CONTENT_EXTS.includes(e));
    const limitMb = Math.min(CONTENT_MAX_MB, Number(req.query.maxMb) > 0 ? Number(req.query.maxMb) : CONTENT_MAX_MB);
    const out = await src.readReference(
      req,
      { source: "data_warrior", fileId: req.params.id },
      { exts: wanted.length ? wanted : CONTENT_EXTS, maxBytes: limitMb * src.MB, module: moduleOf(req.query.module) }
    );
    const ascii = out.name.replace(/[^\x20-\x7E]/g, "_").replace(/"/g, "'");
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Disposition", `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(out.name)}`);
    res.setHeader("Content-Length", out.buffer.length);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.end(out.buffer);
  } catch (err) {
    if (err instanceof src.SourceError) return src.fail(res, err);
    return res.status(500).json({ ok: false, message: "The Data Warrior files could not be loaded." });
  }
});

module.exports = router;
module.exports.CONTENT_EXTS = CONTENT_EXTS;
module.exports.CONTENT_MAX_MB = CONTENT_MAX_MB;
