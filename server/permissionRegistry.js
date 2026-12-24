"use strict";

/**
 * Centralized permission registry — the SINGLE source of truth for every
 * module-level permission in OneOps.
 *
 * - permission_key: stable `module.action` identifier used by backend
 *   middleware, the database, and the frontend (never rename a key once
 *   shipped; keys are data).
 * - The migration database/migrations/007_create_role_permissions.sql seeds
 *   these exact rows into the `permissions` table.
 * - super_admin bypasses module permission checks entirely (hard rule in
 *   code, not a database row) and is the only role that can manage roles.
 */

const PERMISSIONS = [
  // --- Data Warrior -------------------------------------------------------
  {
    key: "data_warrior.view",
    module: "data_warrior",
    feature: "Access module",
    action: "view",
    description: "Open Data Warrior and browse folders/files (folder permissions still apply)",
  },
  {
    key: "data_warrior.create_folder",
    module: "data_warrior",
    feature: "Create folders",
    action: "create",
    description: "Create folders (also requires folder-level can_create_folder)",
  },
  {
    key: "data_warrior.upload",
    module: "data_warrior",
    feature: "Upload files",
    action: "upload",
    description: "Upload files (also requires folder-level can_upload)",
  },
  {
    key: "data_warrior.download",
    module: "data_warrior",
    feature: "Download files",
    action: "download",
    description: "Download files (also requires folder-level can_download)",
  },
  {
    key: "data_warrior.preview",
    module: "data_warrior",
    feature: "Preview files",
    action: "view",
    description: "Preview documents inline (also requires folder-level can_preview)",
  },
  {
    key: "data_warrior.rename",
    module: "data_warrior",
    feature: "Rename files & folders",
    action: "edit",
    description: "Rename (also requires folder-level can_rename)",
  },
  {
    key: "data_warrior.move",
    module: "data_warrior",
    feature: "Move files & folders",
    action: "edit",
    description: "Move (also requires folder-level can_move)",
  },
  {
    key: "data_warrior.delete",
    module: "data_warrior",
    feature: "Delete files & folders",
    action: "delete",
    description: "Delete (also requires folder-level can_delete)",
  },
  {
    key: "data_warrior.drop_referensi",
    module: "data_warrior",
    feature: "Reference number on folder drop",
    action: "upload",
    description: 'Files of a dropped folder are stored as "<no_referensi>_<file name>_REVISI.<ext>" while a Super Admin has the mode switched on',
  },
  {
    key: "data_warrior.manage_permissions",
    module: "data_warrior",
    feature: "Manage folder permissions",
    action: "manage",
    description: "Configure per-folder role permissions (also requires folder-level can_manage_permissions)",
  },

  // --- Number Rechecking ----------------------------------------------------
  {
    key: "number_rechecking.view",
    module: "number_rechecking",
    feature: "Access module",
    action: "view",
    description: "Open the Number Rechecking page",
  },
  {
    key: "number_rechecking.run",
    module: "number_rechecking",
    feature: "Run rechecking",
    action: "create",
    description: "Execute AWB rechecking through the SiCepat proxy",
  },
  {
    key: "number_rechecking.export",
    module: "number_rechecking",
    feature: "Export results",
    action: "export",
    description: "Download the results Excel (button-level; result data is produced locally in the browser)",
  },

  // --- Access Management (super_admin reserved) ------------------------------
  {
    key: "access_management.view",
    module: "access_management",
    feature: "Access module",
    action: "view",
    description: "See the Access Management section (reserved for super_admin)",
  },
  {
    key: "access_management.manage_roles",
    module: "access_management",
    feature: "Manage roles",
    action: "manage",
    description: "Create, edit, delete roles (reserved for super_admin)",
  },
  {
    key: "access_management.manage_permissions",
    module: "access_management",
    feature: "Manage permissions",
    action: "manage",
    description: "Configure module and folder permissions (reserved for super_admin)",
  },
  {
    key: "access_management.manage_users",
    module: "access_management",
    feature: "Manage user-role assignments",
    action: "manage",
    description: "Assign users to roles (reserved for super_admin)",
  },

  // --- Account Management -----------------------------------------------------
  {
    key: "account_management.view",
    module: "account_management",
    feature: "Access module",
    action: "view",
    description: "View user accounts list and details",
  },
  {
    key: "account_management.create",
    module: "account_management",
    feature: "Create accounts",
    action: "create",
    description: "Create user accounts and send invitations",
  },
  {
    key: "account_management.edit",
    module: "account_management",
    feature: "Edit profiles",
    action: "edit",
    description: "Edit user profile information",
  },
  {
    key: "account_management.assign_roles",
    module: "account_management",
    feature: "Assign roles",
    action: "manage",
    description: "Change role assignments (never super_admin unless you are super_admin)",
  },
  {
    key: "account_management.activate",
    module: "account_management",
    feature: "Activate accounts",
    action: "manage",
    description: "Activate accounts",
  },
  {
    key: "account_management.deactivate",
    module: "account_management",
    feature: "Deactivate accounts",
    action: "manage",
    description: "Deactivate / suspend accounts",
  },
  {
    key: "account_management.send_invitation",
    module: "account_management",
    feature: "Send invitations",
    action: "manage",
    description: "Send / resend account invitation emails",
  },
  {
    key: "account_management.reset_password",
    module: "account_management",
    feature: "Trigger password reset",
    action: "manage",
    description: "Trigger a password-reset email for a user",
  },
  {
    key: "account_management.delete",
    module: "account_management",
    feature: "Delete accounts",
    action: "delete",
    description: "Delete user accounts (blocked for last super admin)",
  },

  // --- Automation Loader Kodepos ------------------------------------------------
  {
    key: "loader.view",
    module: "loader",
    feature: "Access module",
    action: "view",
    description: "Open the 3PL Loader page",
  },
  {
    key: "loader.run",
    module: "loader",
    feature: "Process loader files",
    action: "create",
    description: "Upload the 3PL template + rechecked Excel and download the loader file",
  },
  {
    key: "loader.recheck",
    module: "loader",
    feature: "Recheck numbers via API",
    action: "create",
    description: "Run the loader in API mode: look up every Resi at SiCepat with the user's rechecker token",
  },
  {
    key: "loader.manage_settings",
    module: "loader",
    feature: "View all loader jobs",
    action: "manage",
    description: "See every user's loader jobs in the loader history (reference data is managed in Master Data)",
  },
  // --- Scan Resi 3PL: its own module (migration 027), scan per wilayah + cabang.
  {
    key: "scan_resi.view",
    module: "scan_resi",
    feature: "Open resi scan",
    action: "view",
    description: "Open Scan Resi 3PL and see processed / not processed resi per wilayah + cabang",
  },
  {
    key: "scan_resi.scan",
    module: "scan_resi",
    feature: "Scan resi",
    action: "create",
    description: "Scan or paste resi and finish / reopen the operation",
  },
  {
    key: "scan_resi.export",
    module: "scan_resi",
    feature: "Export scanned resi",
    action: "export",
    description: "Download the scanned resi as Excel in the TEMPLATE 3PL format",
  },
  {
    key: "scan_resi.delete",
    module: "scan_resi",
    feature: "Delete processed resi",
    action: "delete",
    description: "Remove scanned resi that are already processed in the Loader Kodepos from the scan list",
  },
  {
    key: "scan_resi.delete_unprocessed",
    module: "scan_resi",
    feature: "Delete not processed resi",
    action: "delete",
    description: "Remove scanned resi that are not processed yet in the Loader Kodepos (wrong scan) from the scan list",
  },
  {
    key: "scan_resi.history",
    module: "scan_resi",
    feature: "Scan history",
    action: "view",
    description: "Open the scan history of past dates (date range, wilayah, cabang, status, resi search); export needs Export scanned resi too",
  },
  {
    key: "scan_resi.history_delete_all",
    module: "scan_resi",
    feature: "Delete all in scan history",
    action: "delete",
    description: "Delete every scanned resi that matches the scan history filter (all pages, processed and not processed) in one action; needs Scan history too",
  },

  // --- Volume, Tier & Custom Data Analyzer (migration 032) -----------------
  // Aggregates of the LPB TSI files only; a leader hub sees its own wilayah.
  {
    key: "volume.view",
    module: "volume",
    feature: "Access module",
    action: "view",
    description: "Open the Volume & Tier Analyzer: monthly tier breakdown, pivot and charts by field, saved presets (a leader hub only sees its own wilayah)",
  },
  {
    key: "volume.upload",
    module: "volume",
    feature: "Upload LPB files",
    action: "upload",
    description: "Upload LPB TSI files (.xlsx / .csv) to the processing queue; a month uploaded again replaces that month",
  },
  {
    key: "volume.export",
    module: "volume",
    feature: "Export pivot & charts",
    action: "download",
    description: "Download the aggregated pivot with its charts (chosen fields, metrics and periods) as .xlsx / .pdf, or the table as .csv — never raw rows",
  },
  {
    key: "volume.manage_tiers",
    module: "volume",
    feature: "Manage weight tiers",
    action: "edit",
    description: "Change the weight tiers (e.g. 1-2, 3, 8+) used by every pivot, chart and export; applied at once to all stored months",
  },

  // --- Master Data: loader reference data (gerai/HUB, Kota_Tujuan → wilayah, kodepos)
  // The 3PL Loader only READS these (loader.view); every change happens here.
  {
    key: "master_data.view",
    module: "master_data",
    feature: "Access module",
    action: "view",
    description: "Open Master Data and browse the reference tables (read-only)",
  },
  {
    key: "master_data.manage",
    module: "master_data",
    feature: "Manage reference data",
    action: "manage",
    description: "Create, edit, delete and import gerai/HUB → KOTA PENERIMA, Kota_Tujuan → wilayah and the kodepos reference",
  },
  {
    key: "master_data.audit",
    module: "master_data",
    feature: "View Master Data audit trail",
    action: "view",
    description: "See who changed which reference record, with before/after values",
  },

  // --- Insentif (KPI Subcon SiCepat → INSENTIF workbook) -----------------------
  {
    key: "incentive.view",
    module: "incentive",
    feature: "Access module",
    action: "view",
    description: "Open Insentif, upload a KPI Subcon file and preview the incentive calculation",
  },
  {
    key: "incentive.export",
    module: "incentive",
    feature: "Export incentive workbook",
    action: "export",
    description: "Download the INSENTIF .xlsx (Query result, INSENTIF, BREAKDOWN, MATRICS)",
  },
  {
    key: "incentive.manage_settings",
    module: "incentive",
    feature: "Manage incentive settings",
    action: "manage",
    description: "Edit the KPI matrix, area schemes, district coordinators and assistant coordinators",
  },

  // --- Data Karyawan (migration 020) -----------------------------------------
  {
    key: "employee.view",
    module: "employee",
    feature: "Access module",
    action: "view",
    description: "Open Data Karyawan and browse employees with their cabang, department, hub and wilayah",
  },
  {
    key: "employee.create",
    module: "employee",
    feature: "Create & bulk upload employees",
    action: "create",
    description: "Add one employee or bulk upload the Finance employee file (.xlsx/.csv)",
  },
  {
    key: "employee.edit",
    module: "employee",
    feature: "Edit employees",
    action: "edit",
    description: "Change an employee's NIK, name, cabang and department",
  },
  {
    key: "employee.delete",
    module: "employee",
    feature: "Delete employees",
    action: "delete",
    description: "Delete employees",
  },
  {
    key: "employee.view_detail",
    module: "employee",
    feature: "View employee details & KTP/KK",
    action: "view",
    description: "See the details employees submitted (address, contact, bank account) and open their KTP / KK photos",
  },
  {
    key: "employee.payment_hold",
    module: "employee",
    feature: "Hold employee payments",
    action: "manage",
    description: "Place or release a payment hold (fraud / problem); held employees are blocked from every payment",
  },
  {
    key: "employee.payment_recap",
    module: "employee",
    feature: "Payment recap",
    action: "export",
    description: "See and download the payment recap: payable employees with bank accounts, held and incomplete ones",
  },
  {
    key: "employee.manage_master",
    module: "employee",
    feature: "Manage cabang & departments",
    action: "manage",
    description: "Map NAMA CABANG to an existing hub/wilayah and manage the departments of each cabang",
  },

  // --- Audit Trail (read-only by design: no create/edit/delete keys) ----------
  {
    key: "audit_trail.view",
    module: "audit_trail",
    feature: "Access module",
    action: "view",
    description: "View the audit trail and audit record details (read-only)",
  },
];

const PERMISSION_KEYS = PERMISSIONS.map((p) => p.key);

const MODULE_LABELS = {
  data_warrior: "Data Warrior",
  number_rechecking: "Number Rechecking",
  access_management: "Access Management",
  account_management: "Account Management",
  audit_trail: "Audit Trail",
  loader: "3PL Loader",
  scan_resi: "Scan Resi 3PL",
  volume: "Volume & Tier Analyzer",
  master_data: "Master Data",
  incentive: "Insentif",
  employee: "Data Karyawan",
};

function isValidKey(key) {
  return PERMISSION_KEYS.includes(key);
}

/**
 * Pure: computes a user's effective permission key set from their roles.
 * super_admin bypasses with everything; otherwise the union of the user's
 * roles' granted keys. Used by tests and the request middleware.
 */
function computeEffectivePermissions(roleNames, grantedKeysByRole) {
  const names = roleNames || [];
  if (names.includes("super_admin")) return new Set(PERMISSION_KEYS);
  const out = new Set();
  for (const name of names) {
    for (const key of grantedKeysByRole.get(name) || []) out.add(key);
  }
  return out;
}

module.exports = {
  PERMISSIONS,
  PERMISSION_KEYS,
  MODULE_LABELS,
  isValidKey,
  computeEffectivePermissions,
};
