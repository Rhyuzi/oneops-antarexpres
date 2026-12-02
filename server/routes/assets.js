"use strict";

/**
 * Asset Management API (Mobil & Gudang). Mounted in server/index.js:
 * /api/assets behind requireAuth + requirePermission("asset_management.view").
 *
 *   GET    /meta                  view     { canManage, options: {roles, users}, defaultRecipients }
 *   GET    /                      view     ?type&ownership&due&search&page&pageSize
 *   GET    /:id                   view     asset + its own recipients
 *   POST   /                      manage   create
 *   PUT    /recipients/default    manage   { roles: [names], users: [ids] } — global default
 *   PUT    /:id                   manage   update
 *   DELETE /:id                   manage   delete (its reminders go with it)
 *
 * Every mutation writes an audit row (asset.created | asset.updated |
 * asset.deleted | asset.default_recipients_updated) with before/after.
 */

const express = require("express");
const { requirePermission } = require("../modulePermissions");
const { logAudit } = require("../audit");
const svc = require("../assets/service");
const lr = require("../assets/leaseReminder");

const router = express.Router();
const MANAGE = "asset_management.manage";

function fail(res, err) {
  if (lr.isMissingTable(err)) {
    return res.status(503).json({ ok: false, code: "TABLE_MISSING", message: "Asset tables are missing. Run database migration 018." });
  }
  const status = err.status && err.status < 500 ? err.status : 500;
  if (status >= 500) console.error("[assets]", err.dbMessage || err.message);
  return res.status(status).json({
    ok: false,
    code: err.code && status < 500 ? err.code : undefined,
    message: status >= 500 ? "Asset request failed." : err.message,
  });
}

function idParam(req) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new svc.AssetError("Asset not found.", 404, "NOT_FOUND");
  return id;
}

const canManage = (req) => Boolean(req.user && ((req.user.roles || []).includes("super_admin") || (req.user.permissions && req.user.permissions.has(MANAGE))));

router.get("/meta", async (req, res) => {
  try {
    const manage = canManage(req);
    return res.json({
      ok: true,
      canManage: manage,
      options: manage ? await svc.recipientOptions() : { roles: [], users: [] },
      defaultRecipients: await svc.getDefaultRecipients(),
      window: { from: lr.WINDOW_MAX, to: lr.WINDOW_MIN },
      slots: lr.SLOTS,
    });
  } catch (err) {
    return fail(res, err);
  }
});

router.get("/", async (req, res) => {
  try {
    return res.json({ ok: true, ...(await svc.list(req.query)) });
  } catch (err) {
    return fail(res, err);
  }
});

router.put("/recipients/default", requirePermission(MANAGE), async (req, res) => {
  try {
    const out = await svc.setDefaultRecipients(req.body || {});
    await logAudit({
      req,
      action: "asset.default_recipients_updated",
      entityType: "asset",
      before: out.before,
      after: out.after,
      metadata: { roles: out.after.roles, users: out.after.users },
    });
    return res.json({ ok: true, recipients: out.recipients });
  } catch (err) {
    return fail(res, err);
  }
});

router.get("/:id", async (req, res) => {
  try {
    return res.json({ ok: true, asset: await svc.getAsset(idParam(req)) });
  } catch (err) {
    return fail(res, err);
  }
});

router.post("/", requirePermission(MANAGE), async (req, res) => {
  try {
    const r = await svc.create(req.body || {}, req.user.id);
    await logAudit({ req, action: "asset.created", entityType: "asset", entityId: r.id, after: r.after, metadata: { label: r.after.label, ownership: r.after.ownership } });
    return res.status(201).json({ ok: true, asset: r.asset });
  } catch (err) {
    return fail(res, err);
  }
});

router.put("/:id", requirePermission(MANAGE), async (req, res) => {
  try {
    const r = await svc.update(idParam(req), req.body || {}, req.user.id);
    const changed = Object.keys(r.after).filter((k) => JSON.stringify(r.after[k]) !== JSON.stringify(r.before[k]));
    await logAudit({ req, action: "asset.updated", entityType: "asset", entityId: r.id, before: r.before, after: r.after, metadata: { label: r.after.label, fields: changed } });
    return res.json({ ok: true, asset: r.asset });
  } catch (err) {
    return fail(res, err);
  }
});

router.delete("/:id", requirePermission(MANAGE), async (req, res) => {
  try {
    const r = await svc.remove(idParam(req));
    await logAudit({ req, action: "asset.deleted", entityType: "asset", entityId: r.id, before: r.before, metadata: { label: r.before.label } });
    return res.json({ ok: true, id: r.id });
  } catch (err) {
    return fail(res, err);
  }
});

module.exports = router;
