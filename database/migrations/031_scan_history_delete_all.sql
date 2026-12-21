-- ============================================================================
-- 031_scan_history_delete_all.sql — Scan Resi 3PL: permission for
-- "Hapus semua" in the scan history (every resi matching the filter, all
-- pages, processed and not processed). Requires 030 (scan_resi.history).
--
-- Not granted to any role here (super_admin always has it): a Super Admin
-- grants it in Access Management. Idempotent.
-- MUST stay in sync with server/permissionRegistry.js.
-- ============================================================================

SET NAMES utf8mb4;

INSERT INTO `permissions` (`permission_key`, `module`, `feature`, `action`, `description`) VALUES
  ('scan_resi.history_delete_all', 'scan_resi', 'Delete all in scan history', 'delete', 'Delete every scanned resi that matches the scan history filter (all pages, processed and not processed) in one action; needs Scan history too')
ON DUPLICATE KEY UPDATE `module` = VALUES(`module`), `feature` = VALUES(`feature`), `action` = VALUES(`action`), `description` = VALUES(`description`);
