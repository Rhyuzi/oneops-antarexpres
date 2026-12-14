"use strict";

/**
 * Ops SLA Check API. Mounted in server/index.js: /api/ops behind requireAuth +
 * requirePermission("ops.view").
 *
 *   GET    /meta                        view    wilayah, gerai, last import, today (WIB), rights
 *   POST   /import?sessionId=           import  raw file body, name in X-File-Name (audit ops.imported)
 *   DELETE /data?lists=1               import  all imported LPB data, optionally the lists too (audit ops.data_deleted)
 *   GET    /sessions                    view    newest 50 lists
 *   POST   /sessions                    check   { wilayah_id, hub_id?, reference_date?, name? } (audit ops.session_created)
 *   GET    /sessions/:id                view    ?status&search&page&pageSize
 *   DELETE /sessions/:id                check   creator or Super Admin (audit ops.session_deleted)
 *   POST   /sessions/:id/items          check   { resi } → onto the list, not checked yet
 *   DELETE /sessions/:id/items/:itemId  check
 *   POST   /sessions/:id/check          check   { keys? } → results (audit ops.checked)
 *
 * The LPB export is ~27 MB, so it travels as a raw body (not base64 JSON) and
 * is only read after the ops.import check. It is never stored.
 */

const express = require("express");
const { requirePermission } = require("../modulePermissions");
const { logAudit } = require("../audit");
const svc = require("../ops/service");
const { OpsError } = require("../ops/lpbFile");

const router = express.Router();
const json = express.json({ limit: "1mb" });
const rawFile = express.raw({ type: () => true, limit: "60mb" });
const can = (req, key) => Boolean(req.user && ((req.user.roles || []).includes("super_admin") || (req.user.permissions && req.user.permissions.has(key))));

function fail(res, err) {
  if (svc.isMissingTable(err)) return res.status(503).json({ ok: false, code: "TABLE_MISSING", message: "Ops tables are missing. Run database migration 023." });
  if (err && err.type === "entity.too.large") return res.status(413).json({ ok: false, code: "FILE_SIZE", message: "The file is larger than 60 MB." });
  const known = err instanceof OpsError;
  if (!known) console.error("[ops]", err.dbMessage || err.message);
  return res.status(known ? err.status : 500).json({ ok: false, code: known ? err.code : undefined, message: known ? err.message : "Ops request failed." });
}
const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    fail(res, err);
  }
};

router.get("/meta", handle(async (req, res) => {
  res.json({ ok: true, canCheck: can(req, "ops.check"), canImport: can(req, "ops.import"), ...(await svc.meta()) });
}));

router.post("/import", requirePermission("ops.import"), (req, res, next) => rawFile(req, res, (err) => (err ? fail(res, err) : next())), handle(async (req, res) => {
  let name = "lpb.csv";
  try {
    name = decodeURIComponent(req.get("X-File-Name") || name).replace(/[\\/]/g, "_").slice(0, 200);
  } catch (_) { /* malformed header: keep the default */ }
  if (!/\.(csv|xlsx|xls)$/i.test(name)) throw new OpsError("Only .xlsx, .xls or .csv files are supported.", 400, "FILE_TYPE");
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new OpsError("An .xlsx or .csv file is required.", 400, "FILE_REQUIRED");
  const sessionId = Number(req.query.sessionId) || null;
  if (sessionId && !can(req, "ops.check")) throw new OpsError("Adding resi to a list requires the Input & check resi permission.", 403, "FORBIDDEN");
  const out = await svc.importFile(req.body, name, { sessionId }, req.user.id);
  await logAudit({ req, action: "ops.imported", entityType: "ops_import", metadata: { file: name, rows: out.total, saved: out.saved, invalid: out.invalid, snapshot_date: out.snapshotDate, added: out.added, session: out.session } });
  res.json({ ok: true, result: out });
}));

router.delete("/data", requirePermission("ops.import"), handle(async (req, res) => {
  const lists = req.query.lists === "1";
  if (lists && !can(req, "ops.check")) throw new OpsError("Deleting lists requires the Input & check resi permission.", 403, "FORBIDDEN");
  const out = await svc.deleteData({ lists }, req.user);
  await logAudit({ req, action: "ops.data_deleted", entityType: "ops_import", metadata: out });
  res.json({ ok: true, ...out });
}));

router.get("/sessions", handle(async (_req, res) => res.json({ ok: true, sessions: await svc.listSessions() })));

router.post("/sessions", requirePermission("ops.check"), json, handle(async (req, res) => {
  const session = await svc.createSession(req.body, req.user.id);
  await logAudit({ req, action: "ops.session_created", entityType: "ops_session", entityId: session.id, metadata: { name: session.name, wilayah: session.wilayah, hub: session.hub, reference_date: session.reference_date } });
  res.status(201).json({ ok: true, session });
}));

router.get("/sessions/:id", handle(async (req, res) => res.json({ ok: true, ...(await svc.sessionDetail(req.params.id, req.query)) })));

router.delete("/sessions/:id", requirePermission("ops.check"), handle(async (req, res) => {
  const s = await svc.deleteSession(req.params.id, req.user);
  await logAudit({ req, action: "ops.session_deleted", entityType: "ops_session", entityId: s.id, metadata: { name: s.name, wilayah: s.wilayah } });
  res.json({ ok: true });
}));

router.post("/sessions/:id/items", requirePermission("ops.check"), json, handle(async (req, res) => {
  res.json({ ok: true, ...(await svc.addItems(req.params.id, (req.body || {}).resi)) });
}));

router.delete("/sessions/:id/items/:itemId", requirePermission("ops.check"), handle(async (req, res) => {
  await svc.removeItem(req.params.id, req.params.itemId);
  res.json({ ok: true });
}));

router.post("/sessions/:id/check", requirePermission("ops.check"), json, handle(async (req, res) => {
  const keys = Array.isArray((req.body || {}).keys) ? req.body.keys : null;
  const out = await svc.checkSession(req.params.id, { keys });
  await logAudit({ req, action: "ops.checked", entityType: "ops_session", entityId: out.session.id, metadata: { name: out.session.name, place: out.session.hub || out.session.wilayah, reference_date: out.referenceDate, checked: out.checked, ...out.counts } });
  res.json({ ok: true, referenceDate: out.referenceDate, checked: out.checked, counts: out.counts, summary: out.summary, item: out.item });
}));

module.exports = router;
