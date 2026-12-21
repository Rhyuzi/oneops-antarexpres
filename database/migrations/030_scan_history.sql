-- ============================================================================
-- 030_scan_history.sql — Scan Resi 3PL: scan history of past dates
-- (date range, wilayah, cabang, status, resi search, export).
-- Requires 027 (scan_resi module) and 028 (leader_hub role).
--
-- Granted to every role that can already open Scan Resi 3PL (scan_resi.view)
-- — the operational roles — EXCEPT leader_hub: a leader hub scans for today
-- and does not need the history (a Super Admin can still grant it in Access
-- Management; it then stays limited to the account's wilayah).
-- super_admin always has it. Idempotent.
-- MUST stay in sync with server/permissionRegistry.js.
-- ============================================================================

SET NAMES utf8mb4;

INSERT INTO `permissions` (`permission_key`, `module`, `feature`, `action`, `description`) VALUES
  ('scan_resi.history', 'scan_resi', 'Scan history', 'view', 'Open the scan history of past dates (date range, wilayah, cabang, status, resi search); export needs Export scanned resi too')
ON DUPLICATE KEY UPDATE `module` = VALUES(`module`), `feature` = VALUES(`feature`), `action` = VALUES(`action`), `description` = VALUES(`description`);

INSERT IGNORE INTO `role_permissions` (`role_id`, `permission_id`)
SELECT rp.`role_id`, h.`id`
  FROM `role_permissions` rp
  JOIN `permissions` v ON v.`id` = rp.`permission_id` AND v.`permission_key` = 'scan_resi.view'
  JOIN `roles` r ON r.`id` = rp.`role_id` AND r.`name` <> 'leader_hub'
  JOIN `permissions` h ON h.`permission_key` = 'scan_resi.history';
