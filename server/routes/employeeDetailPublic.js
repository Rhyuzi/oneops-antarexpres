"use strict";

/**
 * PUBLIC (no login) — employee self-service detail form. Mounted in
 * server/index.js at /api/public/employee-detail WITHOUT requireAuth.
 *
 *   POST /search   { q }              name (≥ 3 chars) or exact NIK → ≤ 10 matches, masked NIK
 *   POST /verify   { id, nik }        full NIK must match → { token, employee, status }
 *   POST /submit   header X-Employee-Form-Token + { fields…, foto_ktp, foto_kk }
 *                                     → details saved, photos in Data Warrior
 *                                       (audit employee.detail_submitted + file.upload;
 *                                       a re-submit replaces the old photos: file.delete)
 *
 * Protection without a login:
 *   - the NIK is the identity check; tokens are HMAC-signed, bound to the
 *     employee + its NIK, valid 30 minutes
 *   - the form locks after a submit (only an admin "reopen" allows another),
 *     so nobody can overwrite somebody's submitted details
 *   - submitted details are never returned by these endpoints
 *   - in-memory rate limits per IP (and per employee for /verify)
 *   - the body parser of /submit only runs after the token header was
 *     verified (6 MB = two 2 MB photos); /search and /verify accept 4 KB bodies
 */

const express = require("express");
const { logAudit, ACTIONS } = require("../audit");
const svc = require("../employees/detailService");
const { EmployeeError } = require("../employees/rules");

const router = express.Router();
const small = express.json({ limit: "4kb" });
// 2 photos x 2 MB as base64 (+33%) + the text fields; anything bigger is refused before it is parsed.
const large = express.json({ limit: "6mb" });

const buckets = new Map();
/** true while `key` stays within `max` hits per `windowMs`. */
function allow(key, max, windowMs) {
  const now = Date.now();
  const b = buckets.get(key) || { count: 0, reset: now + windowMs };
  if (now > b.reset) {
    b.count = 0;
    b.reset = now + windowMs;
  }
  b.count += 1;
  buckets.set(key, b);
  if (buckets.size > 5000) for (const [k, v] of buckets) if (now > v.reset) buckets.delete(k);
  return b.count <= max;
}
const ipOf = (req) => String(req.ip || (req.socket && req.socket.remoteAddress) || "unknown");
const tooMany = (res) => res.status(429).json({ ok: false, code: "RATE_LIMITED", message: "Too many requests. Try again later." });

function fail(res, err) {
  if (err && (err.code === "ER_NO_SUCH_TABLE" || err.errno === 1146)) {
    return res.status(503).json({ ok: false, code: "TABLE_MISSING", message: "The employee form is not available yet." });
  }
  if (err && err.type === "entity.too.large") return res.status(413).json({ ok: false, code: "TOO_LARGE", message: "The photos are too large (max 2 MB each)." });
  const status = err instanceof EmployeeError && err.status ? err.status : 500;
  if (status >= 500 && status !== 503) console.error("[employee-form]", err.dbMessage || err.message);
  return res.status(status).json({
    ok: false,
    code: status < 500 || status === 503 ? err.code : undefined,
    message: status >= 500 && status !== 503 ? "The form could not be saved. Try again." : err.message,
    ...(err.fields ? { fields: err.fields } : {}),
  });
}

router.post("/search", small, async (req, res) => {
  if (!allow(`search:${ipOf(req)}`, 30, 60 * 1000)) return tooMany(res);
  try {
    return res.json({ ok: true, results: await svc.search((req.body || {}).q) });
  } catch (err) {
    return fail(res, err);
  }
});

router.post("/verify", small, async (req, res) => {
  const { id, nik } = req.body || {};
  if (!allow(`verify:${ipOf(req)}`, 20, 15 * 60 * 1000) || !allow(`verify-emp:${Number(id) || 0}`, 8, 15 * 60 * 1000)) return tooMany(res);
  try {
    return res.json({ ok: true, ...(await svc.verify(id, nik)) });
  } catch (err) {
    return fail(res, err);
  }
});

/** Token header checked BEFORE the large body is parsed. */
async function requireFormToken(req, res, next) {
  if (!allow(`submit:${ipOf(req)}`, 15, 60 * 60 * 1000)) return tooMany(res);
  try {
    req.formEmployee = await svc.employeeOfToken(req.get("X-Employee-Form-Token"));
    req.formToken = req.get("X-Employee-Form-Token");
    return next();
  } catch (err) {
    return fail(res, err);
  }
}

router.post("/submit", requireFormToken, (req, res, next) => large(req, res, (err) => (err ? fail(res, err) : next())), async (req, res) => {
  try {
    const out = await svc.submit(req.formToken, req.body || {});
    for (const [kind, f] of Object.entries(out.files)) {
      await logAudit({
        req,
        action: ACTIONS.FILE_UPLOAD,
        entityType: "file",
        entityId: f.id,
        after: { file_name: f.fileName, folder_id: out.folder.id, size: f.size, mime_type: f.mime },
        metadata: { file_name: f.fileName, folder_id: out.folder.id, size: f.size, source: "employee_form", document: kind, employee_nik: out.employee.nik },
      });
    }
    for (const f of (out.replaced && out.replaced.files) || []) {
      await logAudit({
        req,
        action: ACTIONS.FILE_DELETE,
        entityType: "file",
        entityId: f.id,
        before: { file_name: f.fileName, folder_id: f.folderId },
        metadata: { file_name: f.fileName, folder_id: f.folderId, source: "employee_form_replace", employee_nik: out.employee.nik, r2_failed: out.replaced.r2.failed || 0 },
      });
    }
    await logAudit({
      req,
      action: "employee.detail_submitted",
      entityType: "employee",
      entityId: out.employee.id,
      metadata: { nik: out.employee.nik, name: out.employee.name, branch: out.employee.branch, folder: out.folder.path, ktp_file: out.files.ktp.fileName, kk_file: out.files.kk.fileName, resubmitted: out.resubmitted, replaced_files: out.replaced ? out.replaced.files.map((f) => f.fileName) : [] },
    });
    return res.status(201).json({ ok: true, folder: out.folder.path, resubmitted: out.resubmitted });
  } catch (err) {
    return fail(res, err);
  }
});

/** Tests only. */
router.resetRateLimits = () => buckets.clear();

module.exports = router;
