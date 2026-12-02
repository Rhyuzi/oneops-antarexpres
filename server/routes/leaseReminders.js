"use strict";

/**
 * Lease expiry reminders of the signed-in user (sent by "System").
 * Mounted in server/index.js: /api/lease-reminders behind requireAuth only —
 * recipients (e.g. Finance) do not need the Asset Management module; the
 * recipient lists decide who gets a reminder.
 *
 *   GET  /              active reminders of today (opening the list = login trigger + slot catch-up)
 *   POST /read          { ids: [..] } mark read
 *   POST /:id/dismiss   close (×) — hides it for this user; the asset is not changed
 */

const express = require("express");
const lr = require("../assets/leaseReminder");

const router = express.Router();

function fail(res, err) {
  // Reminders are optional: before migration 018 the list is simply empty.
  if (lr.isMissingTable(err)) return res.json({ ok: true, reminders: [], unavailable: true });
  console.error("[lease-reminders]", err.dbMessage || err.message);
  return res.status(500).json({ ok: false, message: "Reminder request failed." });
}

router.get("/", async (req, res) => {
  try {
    return res.json({ ok: true, reminders: await lr.listActive(req.user.id) });
  } catch (err) {
    return fail(res, err);
  }
});

router.post("/read", async (req, res) => {
  try {
    return res.json({ ok: true, updated: await lr.markRead(req.user.id, (req.body || {}).ids) });
  } catch (err) {
    return fail(res, err);
  }
});

router.post("/:id/dismiss", async (req, res) => {
  try {
    const id = Number(req.params.id);
    const closed = Number.isInteger(id) && id > 0 ? await lr.dismiss(req.user.id, id) : null;
    if (closed === null) return res.status(404).json({ ok: false, message: "Reminder not found." });
    return res.json({ ok: true, closed });
  } catch (err) {
    return fail(res, err);
  }
});

module.exports = router;
