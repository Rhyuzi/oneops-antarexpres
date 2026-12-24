"use strict";

/**
 * Data Karyawan API. Mounted in server/index.js: /api/employees behind
 * requireAuth + requirePermission("employee.view") (+ a 30 MB JSON body:
 * upload files travel as base64).
 *
 *   GET    /meta                         view            wilayah, hubs, cabang (+ departments)
 *   GET    /                             view            ?search&wilayahId&branchId&departmentId&page&pageSize
 *   POST   /                             create          one employee (audit employee.created)
 *   PUT    /:id                          edit            NIK / name / cabang / department (audit employee.updated)
 *   DELETE /:id                          delete          (audit employee.deleted)
 *   GET    /:id/detail                   view_detail     submitted self-service details + KTP/KK references
 *   GET    /:id/documents/:kind          view_detail     ktp | kk → inline preview URL (audit file.preview)
 *   POST   /:id/detail/reopen            edit            let the employee submit again (audit employee.detail_reopened)
 *   (the list returns detail_status per row + detailSummary; ?detailStatus=filled|empty|reopened)
 *   GET    /:id/payment-hold             view            active hold + history
 *   POST   /:id/payment-hold             payment_hold    { category, reason } (audit employee.payment_hold_placed)
 *   POST   /:id/payment-hold/release     payment_hold    { note } (audit employee.payment_hold_released)
 *   GET    /payment-recap                payment_recap   payable / held / incomplete; ?format=xlsx (audit employee.payment_recap_exported)
 *   POST   /bulk/preview                 create         { file, createMissing } → per-row validation, nothing saved
 *   POST   /bulk/commit                  create          { file, createMissing } → valid rows inserted (audit employee.bulk_uploaded)
 *   POST   /branches                     manage_master   cabang → hub/wilayah (audit employee.branch_created)
 *   PUT    /branches/:id                 manage_master   (audit employee.branch_updated)
 *   DELETE /branches/:id                 manage_master   (audit employee.branch_deleted)
 *   POST   /branches/:id/departments     manage_master   (audit employee.department_created)
 *   DELETE /departments/:id              manage_master   (audit employee.department_deleted)
 *
 * createMissing (create cabang / departments that the file names but the DB
 * does not have yet) additionally requires employee.manage_master.
 * Uploaded files are processed in memory and never stored.
 */

const express = require("express");
const { requirePermission } = require("../modulePermissions");
const { logAudit } = require("../audit");
const svc = require("../employees/service");
const detail = require("../employees/detailService");
const hold = require("../employees/paymentHold");
const { EmployeeError } = require("../employees/rules");

const router = express.Router();
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const dwSource = require("../dataWarriorSource");
// Files from Data Warrior ({ source: "data_warrior", fileId }) are read on the server with the same checks
// (folder permission, extension, size) and then decoded like a local upload.
const dwFile = dwSource.resolveBody("file", { module: "employee", exts: ["xlsx","xls","csv"], maxBytes: MAX_FILE_BYTES });

const can = (req, key) => Boolean(req.user && ((req.user.roles || []).includes("super_admin") || (req.user.permissions && req.user.permissions.has(key))));

function fail(res, err) {
  if (svc.isMissingTable(err)) {
    return res.status(503).json({ ok: false, code: "TABLE_MISSING", message: "Employee tables are missing. Run database migration 020." });
  }
  const status = err instanceof EmployeeError && err.status ? err.status : 500;
  if (status >= 500) console.error("[employees]", err.dbMessage || err.message);
  return res.status(status).json({
    ok: false,
    code: status < 500 ? err.code : undefined,
    message: status >= 500 ? "Employee request failed." : err.message,
    ...(status < 500 && err.fields ? { fields: err.fields } : {}),
    ...(status < 500 && err.held ? { held: err.held } : {}),
  });
}

function decodeFile(input) {
  if (!input || typeof input !== "object" || typeof input.data !== "string" || !input.data) {
    throw new EmployeeError("An .xlsx or .csv file is required.", 400, "FILE_REQUIRED");
  }
  const name = String(input.name || "upload.xlsx").slice(0, 200);
  if (!/\.(xlsx|xls|csv)$/i.test(name)) throw new EmployeeError("Only .xlsx, .xls or .csv files are supported.", 400, "FILE_TYPE");
  const buffer = Buffer.from(input.data, "base64");
  if (!buffer.length || buffer.length > MAX_FILE_BYTES) throw new EmployeeError("The file is empty or larger than 10 MB.", 400, "FILE_SIZE");
  return { name, buffer };
}

/** createMissing is only honoured with employee.manage_master. */
function createMissingOf(req) {
  const wanted = Boolean((req.body || {}).createMissing);
  if (wanted && !can(req, "employee.manage_master")) {
    throw new EmployeeError("Creating cabang or departments from the file requires the Manage cabang & departments permission.", 403, "FORBIDDEN_CREATE_MISSING");
  }
  return wanted;
}

router.get("/meta", async (req, res) => {
  try {
    return res.json({
      ok: true,
      canCreate: can(req, "employee.create"),
      canEdit: can(req, "employee.edit"),
      canDelete: can(req, "employee.delete"),
      canViewDetail: can(req, "employee.view_detail"),
      canHold: can(req, "employee.payment_hold"),
      canPaymentRecap: can(req, "employee.payment_recap"),
      canManageMaster: can(req, "employee.manage_master"),
      ...(await svc.meta()),
    });
  } catch (err) {
    return fail(res, err);
  }
});

router.get("/", async (req, res) => {
  try {
    return res.json({ ok: true, ...(await svc.list(req.query || {})) });
  } catch (err) {
    return fail(res, err);
  }
});

router.post("/", requirePermission("employee.create"), async (req, res) => {
  try {
    const out = await svc.createEmployee(req.body || {}, req.user.id);
    await logAudit({ req, action: "employee.created", entityType: "employee", entityId: out.id, after: out.after, metadata: { nik: out.after.nik, branch: out.after.branch, department: out.after.department } });
    return res.status(201).json({ ok: true, employee: out.row });
  } catch (err) {
    return fail(res, err);
  }
});

router.put("/:id(\\d+)", requirePermission("employee.edit"), async (req, res) => {
  try {
    const out = await svc.updateEmployee(req.params.id, req.body || {}, req.user.id);
    await logAudit({ req, action: "employee.updated", entityType: "employee", entityId: out.id, before: out.before, after: out.after, metadata: { nik: out.after.nik, branch: out.after.branch, department: out.after.department } });
    return res.json({ ok: true, employee: out.row });
  } catch (err) {
    return fail(res, err);
  }
});

router.delete("/:id(\\d+)", requirePermission("employee.delete"), async (req, res) => {
  try {
    const out = await svc.deleteEmployee(req.params.id);
    await logAudit({ req, action: "employee.deleted", entityType: "employee", entityId: out.id, before: out.before, metadata: { nik: out.before.nik, branch: out.before.branch } });
    return res.json({ ok: true });
  } catch (err) {
    return fail(res, err);
  }
});

// --- self-service detail form (migration 021) ---------------------------------------------

router.get("/:id(\\d+)/detail", requirePermission("employee.view_detail"), async (req, res) => {
  try {
    return res.json({ ok: true, canReopen: can(req, "employee.edit"), ...(await detail.adminDetail(req.params.id)) });
  } catch (err) {
    return fail(res, err);
  }
});

/** Inline preview URL of the KTP / KK — gated by employee.view_detail, not by folder permissions. */
router.get("/:id(\\d+)/documents/:kind(ktp|kk)", requirePermission("employee.view_detail"), async (req, res) => {
  try {
    const out = await detail.documentUrl(req.params.id, req.params.kind);
    await logAudit({ req, action: "file.preview", entityType: "file", entityId: out.file.id, metadata: { file_name: out.file.fileName, source: "employee_detail", employee_nik: out.nik } });
    return res.json({ ok: true, url: out.url, file: out.file });
  } catch (err) {
    return fail(res, err);
  }
});

router.post("/:id(\\d+)/detail/reopen", requirePermission("employee.edit"), async (req, res) => {
  try {
    const out = await detail.reopen(req.params.id, req.user.id);
    await logAudit({ req, action: "employee.detail_reopened", entityType: "employee", entityId: Number(req.params.id), metadata: { nik: out.nik } });
    return res.json({ ok: true });
  } catch (err) {
    return fail(res, err);
  }
});

// --- Hold Pembayaran (migration 022) --------------------------------------------------------

router.get("/:id(\\d+)/payment-hold", async (req, res) => {
  try {
    return res.json({ ok: true, canHold: can(req, "employee.payment_hold"), ...(await hold.holdInfo(req.params.id)) });
  } catch (err) {
    return fail(res, err);
  }
});

router.post("/:id(\\d+)/payment-hold", requirePermission("employee.payment_hold"), async (req, res) => {
  try {
    const out = await hold.placeHold(req.params.id, req.body || {}, req.user.id);
    await logAudit({ req, action: "employee.payment_hold_placed", entityType: "employee", entityId: Number(out.employee.id), after: { payment_hold: true, category: out.hold.category, reason: out.hold.reason }, metadata: { nik: out.employee.nik, name: out.employee.name, category: out.hold.category } });
    return res.status(201).json({ ok: true });
  } catch (err) {
    return fail(res, err);
  }
});

router.post("/:id(\\d+)/payment-hold/release", requirePermission("employee.payment_hold"), async (req, res) => {
  try {
    const out = await hold.releaseHold(req.params.id, req.body || {}, req.user.id);
    await logAudit({ req, action: "employee.payment_hold_released", entityType: "employee", entityId: Number(out.employee.id), before: { payment_hold: true, category: out.hold.category, reason: out.hold.reason }, after: { payment_hold: false, release_note: out.note }, metadata: { nik: out.employee.nik, name: out.employee.name } });
    return res.json({ ok: true });
  } catch (err) {
    return fail(res, err);
  }
});

/** Payment recap: ?format=xlsx downloads Siap Dibayar / HOLD / Belum Lengkap (audited). */
router.get("/payment-recap", requirePermission("employee.payment_recap"), async (req, res) => {
  try {
    const recap = await hold.paymentRecap(req.query || {});
    if (String((req.query || {}).format) !== "xlsx") return res.json({ ok: true, ...recap });
    const buffer = await hold.recapWorkbook(recap, { generatedBy: req.user.username || "" });
    const name = `Rekap Pembayaran Karyawan ${new Date().toISOString().slice(0, 10)}.xlsx`;
    await logAudit({ req, action: "employee.payment_recap_exported", entityType: "employee", metadata: { file: name, ...recap.summary } });
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.setHeader("Cache-Control", "no-store");
    return res.end(buffer);
  } catch (err) {
    return fail(res, err);
  }
});

router.post("/bulk/preview", requirePermission("employee.create"), dwFile, async (req, res) => {
  try {
    const createMissing = createMissingOf(req);
    const file = decodeFile((req.body || {}).file);
    return res.json({ ok: true, preview: await svc.preview(file.buffer, file.name, { createMissing }) });
  } catch (err) {
    return fail(res, err);
  }
});

router.post("/bulk/commit", requirePermission("employee.create"), dwFile, async (req, res) => {
  try {
    const createMissing = createMissingOf(req);
    const file = decodeFile((req.body || {}).file);
    const out = await svc.commit(file.buffer, file.name, { createMissing }, req.user.id);
    if (out.inserted > 0) {
      await logAudit({
        req,
        action: "employee.bulk_uploaded",
        entityType: "employee",
        metadata: {
          file: file.name,
          rows: out.summary.total,
          inserted: out.inserted,
          invalid: out.summary.invalid,
          created_branches: out.createdBranches.map((b) => b.name),
          created_departments: out.createdDepartments.length,
        },
      });
    }
    return res.json({ ok: true, result: out });
  } catch (err) {
    return fail(res, err);
  }
});

router.post("/branches", requirePermission("employee.manage_master"), async (req, res) => {
  try {
    const out = await svc.createBranch(req.body || {}, req.user.id);
    await logAudit({ req, action: "employee.branch_created", entityType: "employee_branch", entityId: out.id, after: out.after, metadata: { branch: out.after.name, hub: out.after.hub, wilayah: out.after.wilayah } });
    return res.status(201).json({ ok: true, id: out.id });
  } catch (err) {
    return fail(res, err);
  }
});

router.put("/branches/:id", requirePermission("employee.manage_master"), async (req, res) => {
  try {
    const out = await svc.updateBranch(req.params.id, req.body || {}, req.user.id);
    await logAudit({ req, action: "employee.branch_updated", entityType: "employee_branch", entityId: out.id, before: out.before, after: out.after, metadata: { branch: out.after.name, hub: out.after.hub, wilayah: out.after.wilayah, employees: out.employees } });
    return res.json({ ok: true, id: out.id, employees: out.employees });
  } catch (err) {
    return fail(res, err);
  }
});

router.delete("/branches/:id", requirePermission("employee.manage_master"), async (req, res) => {
  try {
    const out = await svc.deleteBranch(req.params.id);
    await logAudit({ req, action: "employee.branch_deleted", entityType: "employee_branch", entityId: out.id, before: out.before, metadata: { branch: out.before.name } });
    return res.json({ ok: true });
  } catch (err) {
    return fail(res, err);
  }
});

router.post("/branches/:id/departments", requirePermission("employee.manage_master"), async (req, res) => {
  try {
    const out = await svc.createDepartment(req.params.id, req.body || {}, req.user.id);
    await logAudit({ req, action: "employee.department_created", entityType: "employee_department", entityId: out.id, after: out.after, metadata: { branch: out.after.branch, department: out.after.name } });
    return res.status(201).json({ ok: true, id: out.id });
  } catch (err) {
    return fail(res, err);
  }
});

router.delete("/departments/:id", requirePermission("employee.manage_master"), async (req, res) => {
  try {
    const out = await svc.deleteDepartment(req.params.id);
    await logAudit({ req, action: "employee.department_deleted", entityType: "employee_department", entityId: out.id, before: out.before, metadata: { branch: out.before.branch, department: out.before.name } });
    return res.json({ ok: true });
  } catch (err) {
    return fail(res, err);
  }
});

module.exports = router;
