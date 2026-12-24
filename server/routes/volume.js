"use strict";

/**
 * Volume, Tier & Custom Data Analyzer API (server/volume, migration 032).
 * Mounted in server/index.js behind requireAuth + requirePermission("volume.view").
 * Uses the normal session (cookie / Bearer of AX Core) only — never the
 * SiCepat rechecker tokens (x-permission-token) of the Number Rechecking flow.
 *
 *   GET    /options                          wilayah (narrowed to the scope), fields, metrics, tiers, presets, limits
 *   GET    /tiers                            the weight tier list (dynamic, e.g. 1-2, 3, 8+)
 *   PUT    /tiers  volume.manage_tiers       { tiers: ["1-2", "3", "8+"] } — validated (format, > 0, no overlap);
 *                                            applies at once to every stored month (no reprocessing)
 *   GET    /snapshots?wilayahId&periodFrom&periodTo&sort&dir&page&pageSize
 *                                                     stored months with their tier breakdown (paged)
 *   GET    /summary?periodFrom&periodTo&wilayahId&groupBy&metrics&filters&sort&dir&page&pageSize
 *          aggregated pivot page (≤ 200 lines) + totals — never raw rows; entries = the page laid out
 *          as the group tree (server/volume/tree.js: group rows with subtotals, nested by field order)
 *   GET    /chart?…same query…               chart data: tier buckets + the chosen measures per month, per
 *                                            first field (top 12 + the rest), in total, and per wilayah ×
 *                                            month when every wilayah + Periode is chosen — aggregates only
 *   GET    /values?dim&q&…                   values of one field for the filter picker (≤ 50)
 *   POST   /export  volume.export            { …query, format: "xlsx"|"pdf"|"csv", lang, charts: [{ title,
 *                                            png, jpeg, section: "collective"|"wilayah" }] } → pivot (+ charts)
 *                                            of the chosen fields / metrics / months (≤ VOLUME_EXPORT_MAX_ROWS lines)
 *   POST   /uploads?wilayahId&dateBasis&fileName   volume.upload — the raw file as the body
 *                                            (application/octet-stream, ≤ VOLUME_MAX_UPLOAD_MB), queued
 *   GET    /jobs, /jobs/:id                  upload jobs: queued / processing / done / failed + progress
 *   GET/POST/DELETE /presets[/:id]           saved field / metric selections (own; shared ones readable)
 *
 * A leader hub only sees / uploads its own wilayah (server/loader/scanScope.js).
 * Audit: volume.upload_queued / upload_processed / upload_failed / period_replaced /
 * tiers_updated / exported / preset_saved / preset_deleted.
 */

const express = require("express");
const fs = require("fs");
const { requirePermission } = require("../modulePermissions");
const { logAudit, clientIp } = require("../audit");
const { config } = require("../config");
const scanScope = require("../loader/scanScope");
const store = require("../volume/store");
const queue = require("../volume/queue");
const tierStore = require("../volume/tiers");
const { detectFormat } = require("../volume/reader");
const { toCsv, buildXlsx, buildPdfReport, pngSize, leafRows } = require("../volume/export");
const chartRules = require("../volume/chart");
const { jpegInfo } = require("../volume/pdf");
const dwSource = require("../dataWarriorSource");
const { VolumeError, normalizeQuery, metricCatalog, tierBucketKeys, defaultMetrics } = require("../volume/query");
const { DIMENSIONS, BUILTIN_PRESETS, MAX_TIERS, tiersText, normalizeCharts } = require("../volume/rules");

const router = express.Router();
const json = express.json({ limit: "256kb" });
// Export bodies carry the chart images (collective + one per wilayah, PNG or JPEG, base64).
const exportJson = express.json({ limit: "48mb" });
const MB = 1024 * 1024;
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const MAX_CHARTS = 40; // collective charts (every shown chart type × chosen measure)
const MAX_WILAYAH_CHARTS = 200; // section "wilayah": one chart per wilayah
const MAX_WILAYAH_ROWS = 20000; // chart data per wilayah × month
const MAX_CROSS_ROWS = 5000; // field 1 × field 2 combinations (stacked chart)
const MAX_BERAT_ROWS = 20000; // distinct Berat values (binned for the histogram)
const MAX_CHART_BYTES = 2 * MB; // one decoded image
const MAX_CHART_PX = 4000;
const CHART_CATEGORIES = 12;

function fail(res, err) {
  if (store.isMissingTable(err)) {
    return res.status(503).json({ ok: false, code: "VOLUME_NOT_INSTALLED", message: "The volume analyzer is not installed. Run database/migrations/032_volume_analyzer.sql." });
  }
  const status = err && err.status && err.status < 500 ? err.status : 500;
  if (status >= 500) console.error("[volume]", err && (err.sqlMessage || err.message));
  if (res.headersSent) return res.end();
  return res.status(status).json({
    ok: false,
    message: status >= 500 ? "The volume data could not be loaded. Try again." : err.message,
    ...(status < 500 && err.code ? { code: err.code } : {}),
    ...(status < 500 && err.details ? { details: err.details } : {}),
  });
}

const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((err) => fail(res, err));
const isSuperAdmin = (req) => Boolean(req.user && req.user.roles && req.user.roles.includes("super_admin"));
const canManageTiers = (req) => isSuperAdmin(req) || Boolean(req.user.permissions && req.user.permissions.has("volume.manage_tiers"));
const actorOf = (req) => ({ username: req.user.username, full_name: req.user.full_name, roles: req.user.roles || [] });
const tierView = (t) => ({ id: t.id, label: t.label, min: t.min, max: t.max });

/** Scope of the caller; "missing" → 403. */
async function scopeOf(req) {
  const scope = await scanScope.scopeOfUser(req.user);
  if (scope.mode === "missing") {
    throw new VolumeError("Your account has no wilayah set. Ask an admin to set it in Account Management.", "SCOPE_MISSING", 403);
  }
  return scope;
}

/** A wilayah the caller may upload to. */
async function writableWilayah(req, rawId) {
  const scope = await scopeOf(req);
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) throw new VolumeError("Choose the wilayah of the file.", "VOLUME_WILAYAH_REQUIRED");
  if (scope.mode === "scoped" && scope.wilayahId !== id) {
    throw new VolumeError("Your account can only upload for its own wilayah.", "SCOPE_WILAYAH", 403);
  }
  const w = await store.getWilayah(id);
  if (!w) throw new VolumeError("The selected wilayah does not exist in Master Data.", "WILAYAH_UNKNOWN");
  return w;
}


const cleanName = (v, fallback) => String(v || fallback).replace(/[\\/\r\n\t"]/g, "_").trim().slice(0, 200) || fallback;

/**
 * Stream the request body to a temp file (no buffering of the file in memory),
 * refusing it past maxBytes. Resolves { path, size, head }.
 */
function receiveFile(req, maxBytes, declaredSize) {
  return new Promise((resolve, reject) => {
    const declared = declaredSize !== undefined ? Number(declaredSize) : Number(req.headers && req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) {
      reject(new VolumeError(`The file is larger than ${Math.round(maxBytes / MB)} MB.`, "VOLUME_FILE_TOO_LARGE", 413, { maxMb: Math.round(maxBytes / MB) }));
      req.resume();
      return;
    }
    const target = queue.tempPath();
    const out = fs.createWriteStream(target, { flags: "wx" });
    let size = 0;
    let head = Buffer.alloc(0);
    let done = false;
    const abort = (err) => {
      if (done) return;
      done = true;
      req.unpipe(out);
      out.destroy();
      queue.removeFile(target);
      if (typeof req.resume === "function") req.resume();
      reject(err);
    };
    req.on("data", (chunk) => {
      size += chunk.length;
      if (head.length < 8) head = Buffer.concat([head, chunk.slice(0, 8 - head.length)]);
      if (size > maxBytes) abort(new VolumeError(`The file is larger than ${Math.round(maxBytes / MB)} MB.`, "VOLUME_FILE_TOO_LARGE", 413, { maxMb: Math.round(maxBytes / MB) }));
    });
    req.on("aborted", () => abort(new VolumeError("The upload was interrupted.", "VOLUME_UPLOAD_ABORTED")));
    req.on("error", (e) => abort(e));
    out.on("error", (e) => abort(e));
    out.on("finish", () => {
      if (done) return;
      done = true;
      if (!size) {
        queue.removeFile(target);
        reject(new VolumeError("The file is empty.", "VOLUME_FILE_EMPTY"));
        return;
      }
      resolve({ path: target, size, head });
    });
    req.pipe(out);
  });
}

/** Chart images of an export body → [{ title, png, jpeg }] (validated; bad ones refused). */
function readCharts(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new VolumeError("Invalid chart images.", "VOLUME_CHART_INVALID");
  const wilayahN = list.filter((c) => c && c.section === "wilayah").length;
  if (wilayahN > MAX_WILAYAH_CHARTS || list.length - wilayahN > MAX_CHARTS) throw new VolumeError("Invalid chart images.", "VOLUME_CHART_INVALID");
  return list.map((c) => {
    const decode = (b64) => {
      if (b64 === undefined || b64 === null || b64 === "") return null;
      if (typeof b64 !== "string" || !/^[A-Za-z0-9+/=\s]+$/.test(b64)) throw new VolumeError("Invalid chart images.", "VOLUME_CHART_INVALID");
      const buf = Buffer.from(b64, "base64");
      if (buf.length > MAX_CHART_BYTES) throw new VolumeError("Invalid chart images.", "VOLUME_CHART_INVALID");
      return buf;
    };
    const png = decode(c && c.png);
    const jpeg = decode(c && c.jpeg);
    const ps = png ? pngSize(png) : null;
    const js = jpeg ? jpegInfo(jpeg) : null;
    if ((png && !ps) || (jpeg && !js) || (!png && !jpeg)) throw new VolumeError("Invalid chart images.", "VOLUME_CHART_INVALID");
    for (const s of [ps, js].filter(Boolean)) {
      if (!(s.width > 0 && s.height > 0 && s.width <= MAX_CHART_PX && s.height <= MAX_CHART_PX)) throw new VolumeError("Invalid chart images.", "VOLUME_CHART_INVALID");
    }
    const group = String((c && c.group) || "").replace(/\s+/g, " ").slice(0, 60);
    return { title: String((c && c.title) || "").replace(/\s+/g, " ").slice(0, 120), png, jpeg, section: c && c.section === "wilayah" ? "wilayah" : "collective", group };
  });
}

// ---------------------------------------------------------------------------
// Read side
// ---------------------------------------------------------------------------

router.get("/options", wrap(async (req, res) => {
  const scope = await scanScope.scopeOfUser(req.user);
  const all = scope.mode === "missing" ? [] : await store.listWilayah();
  const wilayah = scope.mode === "scoped" ? all.filter((w) => Number(w.id) === scope.wilayahId) : all;
  const { tiers, isDefault } = await tierStore.getTiers();
  res.json({
    ok: true,
    scope: scanScope.scopeView(scope),
    wilayah: wilayah.map((w) => ({ id: Number(w.id), name: w.name, destCode: w.dest_code || null })),
    dimensions: DIMENSIONS.map((d) => ({ key: d.key, header: d.header })),
    metrics: metricCatalog(tiers).map((m) => ({ key: m.key, kind: m.kind, ...(m.tier ? { tier: m.tier } : {}), ...(m.bucket ? { bucket: true } : {}) })),
    tiers: tiers.map(tierView),
    tiersDefault: isDefault,
    defaultMetrics: defaultMetrics(tiers),
    presets: BUILTIN_PRESETS,
    limits: {
      maxUploadMb: config.volume.maxUploadMb,
      exportMaxRows: config.volume.exportMaxRows,
      pdfMaxRows: config.volume.pdfMaxRows,
      maxTiers: MAX_TIERS,
      concurrency: config.volume.concurrency,
    },
  });
}));

router.get("/tiers", wrap(async (req, res) => {
  const { tiers, isDefault, updatedAt } = await tierStore.getTiers();
  res.json({ ok: true, tiers: tiers.map(tierView), isDefault, updatedAt, canManage: canManageTiers(req) });
}));

router.put("/tiers", requirePermission("volume.manage_tiers"), json, wrap(async (req, res) => {
  const b = req.body || {};
  const { before, after } = await tierStore.saveTiers(b.tiers, req.user.id);
  await logAudit({
    req,
    action: "volume.tiers_updated",
    entityType: "volume_settings",
    metadata: { count: after.length, tiers: tiersText(after) },
    before: { tiers: tiersText(before) },
    after: { tiers: tiersText(after) },
  });
  res.json({ ok: true, tiers: after.map(tierView) });
}));

router.get("/snapshots", wrap(async (req, res) => {
  const scope = await scopeOf(req);
  let wilayahId = req.query.wilayahId ? Number(req.query.wilayahId) : null;
  if (scope.mode === "scoped") wilayahId = scope.wilayahId;
  const ok = (p) => (p && /^\d{4}-(0[1-9]|1[0-2])$/.test(String(p)) ? String(p) : null);
  const { tiers } = await tierStore.getTiers();
  const out = await store.listSnapshots(
    {
      wilayahId,
      periodFrom: ok(req.query.periodFrom),
      periodTo: ok(req.query.periodTo),
      sort: ["period", "wilayah", "total"].includes(req.query.sort) ? req.query.sort : "period",
      dir: req.query.dir === "asc" ? "asc" : "desc",
    },
    tiers,
    { page: req.query.page, pageSize: req.query.pageSize }
  );
  res.json({ ok: true, ...out });
}));

router.get("/summary", wrap(async (req, res) => {
  const { tiers } = await tierStore.getTiers();
  const q = normalizeQuery(req.query, await scopeOf(req), tiers);
  const r = await store.summary(q, tiers);
  res.json({ ok: true, query: q, ...r, page: q.page, pageSize: q.pageSize });
}));

/**
 * Chart data for the current selection (same months, wilayah, filters, tiers;
 * metrics = every tier bucket + Jumlah resi + the other chosen measures):
 *   byPeriod   per month (line chart / bars per month)
 *   byCategory per value of the first non-period field (bar chart): the 12
 *              biggest + "other" (the rest, summed; not for the average)
 *   totals     in total (pie chart)
 *   byWilayah  every wilayah + Periode chosen: per wilayah × month (the
 *              per-wilayah charts); byPeriod is then summed from it (one scan)
 *   byCross    two fields other than Periode / Berat: per field 1 × field 2 (stacked chart)
 *   byBerat    Berat chosen: resi per 1 kg bucket (histogram)
 */
router.get("/chart", wrap(async (req, res) => {
  const { tiers } = await tierStore.getTiers();
  const scope = await scopeOf(req);
  const base = normalizeQuery(req.query, scope, tiers);
  const metrics = chartRules.chartMetricsOf(base, tiers);
  let byPeriod;
  let totals;
  let byWilayah = null;
  if (chartRules.perWilayahCharts(base)) {
    const read = chartRules.readMetricsOf(metrics);
    const q = { ...base, groupBy: ["wilayah", "period"], metrics: read, sort: "wilayah", dir: "asc" };
    const r = await store.allRows(q, tiers, MAX_WILAYAH_ROWS, { flat: true });
    byWilayah = r.rows;
    byPeriod = chartRules.sumByPeriod(r.rows, metrics);
    totals = r.totals;
  } else {
    const r = await store.allRows({ ...base, groupBy: ["period"], metrics, sort: "period", dir: "asc" }, tiers, 100);
    byPeriod = r.rows;
    totals = r.totals;
  }
  const dim = chartRules.categoryDim(base);
  let byCategory = null;
  if (dim) {
    const q = { ...base, groupBy: [dim], metrics, sort: "grand_total", dir: "desc", page: 1, pageSize: CHART_CATEGORIES };
    const top = await store.summary(q, tiers);
    byCategory = { dim, rows: top.rows, other: chartRules.otherOf(top.rows, top.totals, metrics), groups: top.total };
  }
  // Field 1 × field 2 (stacked: Zona × Status SLA) and the Berat histogram.
  let byCross = null;
  const cross = chartRules.crossDims(base);
  if (cross) {
    const q = { ...base, groupBy: cross, metrics, sort: "grand_total", dir: "desc" };
    try {
      byCross = { dims: cross, rows: (await store.allRows(q, tiers, MAX_CROSS_ROWS, { flat: true })).rows, tooMany: false };
    } catch (err) {
      if (err.code !== "VOLUME_EXPORT_TOO_MANY") throw err;
      byCross = { dims: cross, rows: [], tooMany: true };
    }
  }
  let byBerat = null;
  if (base.groupBy.includes("berat")) {
    const q = { ...base, groupBy: ["berat"], metrics: ["grand_total"], sort: "berat", dir: "asc" };
    byBerat = chartRules.beratBins((await store.allRows(q, tiers, MAX_BERAT_ROWS, { flat: true })).rows);
  }
  res.json({ ok: true, tiers: tiers.map(tierView), metrics, byPeriod, byCategory, totals, byWilayah, byCross, byBerat });
}));

router.get("/values", wrap(async (req, res) => {
  const { tiers } = await tierStore.getTiers();
  const q = normalizeQuery(req.query, await scopeOf(req), tiers);
  res.json({ ok: true, values: await store.dimensionValues(q, String(req.query.dim || ""), req.query.q ? String(req.query.q) : "") });
}));

router.post("/export", requirePermission("volume.export"), exportJson, wrap(async (req, res) => {
  const b = req.body || {};
  const { tiers } = await tierStore.getTiers();
  const q = normalizeQuery(b, await scopeOf(req), tiers);
  const format = b.format === "csv" ? "csv" : b.format === "pdf" ? "pdf" : "xlsx";
  const lang = b.lang === "en" ? "en" : "id";
  const charts = format === "csv" ? [] : readCharts(b.charts);
  const { rows, totals } = await store.allRows(q, tiers, config.volume.exportMaxRows);
  const wilayah = q.wilayahId ? await store.getWilayah(q.wilayahId) : null;
  const range = q.periodFrom === q.periodTo ? q.periodFrom : `${q.periodFrom}_${q.periodTo}`;
  const name = `AXCore-Volume-${wilayah ? wilayah.name.replace(/[^A-Za-z0-9]+/g, "") : "Semua"}-${range}.${format}`;
  // The monthly tier breakdown of the same wilayah + months (.xlsx sheet "Breakdown Tier").
  const breakdown = format === "xlsx" ? (await store.listSnapshots({ wilayahId: q.wilayahId, periodFrom: q.periodFrom, periodTo: q.periodTo }, tiers)).snapshots : [];
  const ctx = { lang, user: req.user.username, wilayahName: wilayah ? wilayah.name : null, tiers, charts, breakdown };
  let body;
  if (format === "csv") body = toCsv(q, rows, lang, tiers);
  else if (format === "pdf") body = buildPdfReport(q, rows, totals, { ...ctx, maxRows: config.volume.pdfMaxRows });
  else body = await buildXlsx(q, rows, totals, ctx);
  await logAudit({
    req,
    action: "volume.exported",
    entityType: "volume_export",
    metadata: {
      format,
      rows: leafRows(q, rows).length,
      charts: charts.length,
      chart_titles: charts.map((c) => c.title),
      wilayah: wilayah ? wilayah.name : null,
      period_from: q.periodFrom,
      period_to: q.periodTo,
      group_by: q.groupBy,
      metrics: q.metrics,
      tiers: tiersText(tiers),
      filters: Object.keys(q.filters),
    },
  });
  res.set("Content-Disposition", `attachment; filename="${name}"`);
  res.set("Cache-Control", "no-store");
  if (format === "csv") res.type("text/csv; charset=utf-8");
  else if (format === "pdf") res.type("application/pdf");
  else res.type(XLSX_MIME);
  return res.send(body);
}));

// ---------------------------------------------------------------------------
// Upload queue
// ---------------------------------------------------------------------------

router.post("/uploads", requirePermission("volume.upload"), wrap(async (req, res) => {
  const wilayah = await writableWilayah(req, req.query.wilayahId);
  const dateBasis = req.query.dateBasis === "manifest" ? "manifest" : "transaksi";
  const fileName = cleanName(req.query.fileName, "LPB.xlsx");
  if (queue.queueFull()) throw new VolumeError("The processing queue is full. Try again in a few minutes.", "VOLUME_QUEUE_FULL", 429);
  const file = await receiveFile(req, config.volume.maxUploadMb * MB);
  await queueUpload(req, res, { wilayah, dateBasis, fileName, file, source: { source: "local" } });
}));

/**
 * LPB from Data Warrior: { fileId, wilayahId, dateBasis } (JSON). The file is
 * checked like a download (folder can_download, .xlsx / .csv, ≤ the upload
 * limit) and streamed from storage straight to the temp file — never held in
 * memory — then queued exactly like a local upload.
 */
router.post("/uploads/data-warrior", requirePermission("volume.upload"), express.json({ limit: "16kb" }), wrap(async (req, res) => {
  const body = req.body || {};
  const wilayah = await writableWilayah(req, body.wilayahId);
  const dateBasis = body.dateBasis === "manifest" ? "manifest" : "transaksi";
  if (queue.queueFull()) throw new VolumeError("The processing queue is full. Try again in a few minutes.", "VOLUME_QUEUE_FULL", 429);
  let ref;
  try {
    ref = await dwSource.streamReference(req, { source: "data_warrior", fileId: body.fileId }, { module: "volume", exts: ["xlsx", "csv"], maxBytes: config.volume.maxUploadMb * MB });
  } catch (err) {
    if (err instanceof dwSource.SourceError) return dwSource.fail(res, err);
    throw err;
  }
  const fileName = cleanName(ref.name, "LPB.xlsx");
  const file = await receiveFile(ref.stream, config.volume.maxUploadMb * MB, ref.size);
  req.fileSources = { file: { source: "data_warrior", file_id: Number(ref.file.id), file_name: fileName } };
  await queueUpload(req, res, { wilayah, dateBasis, fileName, file, source: { source: "data_warrior", file_id: Number(ref.file.id) } });
}));

/** Shared tail of both upload routes: format check, enqueue, audit, 202. */
async function queueUpload(req, res, { wilayah, dateBasis, fileName, file, source }) {
  const format = detectFormat(fileName, file.head);
  if (!format) {
    queue.removeFile(file.path);
    throw new VolumeError("Upload the LPB as .xlsx or .csv (an old .xls must be saved as .xlsx first).", "VOLUME_FORMAT");
  }
  const job = await queue.enqueue({
    userId: req.user.id,
    actor: actorOf(req),
    ip: clientIp(req),
    wilayah,
    fileName,
    fileSize: file.size,
    format,
    dateBasis,
    filePath: file.path,
  });
  await logAudit({
    req,
    action: "volume.upload_queued",
    entityType: "volume_job",
    entityId: job.publicId,
    metadata: { file_name: fileName, file_size: file.size, format, wilayah: wilayah.name, date_basis: dateBasis, source: source.source, ...(source.file_id ? { data_warrior_file_id: source.file_id } : {}) },
  });
  res.status(202).json({ ok: true, job: queue.view(job) });
}

router.get("/jobs", wrap(async (req, res) => {
  res.json({ ok: true, jobs: await queue.listJobs(req.user.id, { all: isSuperAdmin(req) }) });
}));

router.get("/jobs/:id", wrap(async (req, res) => {
  const live = queue.getJob(req.params.id);
  if (live && (Number(live.userId) === Number(req.user.id) || isSuperAdmin(req))) return res.json({ ok: true, job: queue.view(live) });
  const list = await queue.listJobs(req.user.id, { all: isSuperAdmin(req), limit: 50 });
  const job = list.find((j) => j.id === req.params.id);
  if (!job) return res.status(404).json({ ok: false, code: "VOLUME_JOB_NOT_FOUND", message: "The job no longer exists." });
  return res.json({ ok: true, job });
}));

// ---------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------

router.get("/presets", wrap(async (req, res) => {
  res.json({ ok: true, presets: await store.listPresets(req.user.id) });
}));

router.post("/presets", json, wrap(async (req, res) => {
  const b = req.body || {};
  const name = String(b.name || "").replace(/\s+/g, " ").trim().slice(0, 80);
  if (!name) throw new VolumeError("Give the preset a name.", "VOLUME_PRESET_NAME");
  // Validated with the same rules as a query (fields, metrics, filters).
  const { tiers } = await tierStore.getTiers();
  const q = normalizeQuery({ groupBy: b.groupBy, metrics: b.metrics, filters: b.filters || {} }, { mode: "all" }, tiers, { periodOptional: true });
  // All tier buckets chosen → saved as "tiers" so the preset follows later tier changes.
  const buckets = tierBucketKeys(tiers);
  const metrics = buckets.every((k) => q.metrics.includes(k)) ? ["tiers", ...q.metrics.filter((k) => !buckets.includes(k))] : q.metrics;
  const preset = await store.savePreset(req.user.id, { name, groupBy: q.groupBy, metrics, filters: q.filters, charts: normalizeCharts(b.charts), shared: Boolean(b.shared) });
  await logAudit({ req, action: "volume.preset_saved", entityType: "volume_preset", entityId: preset.id, metadata: { name, group_by: q.groupBy, metrics, charts: preset.charts, shared: preset.shared } });
  res.json({ ok: true, preset });
}));

router.delete("/presets/:id", wrap(async (req, res) => {
  const removed = await store.deletePreset(req.user.id, Number(req.params.id), isSuperAdmin(req));
  await logAudit({ req, action: "volume.preset_deleted", entityType: "volume_preset", entityId: removed.id, metadata: { name: removed.name } });
  res.json({ ok: true });
}));

module.exports = router;
