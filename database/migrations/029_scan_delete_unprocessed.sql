-- ============================================================================
-- 029_scan_delete_unprocessed.sql — Scan Resi 3PL: permission to delete
-- scanned resi that are NOT processed yet (wrong scan) from the scan list.
-- Requires 027 (scan_resi module).
--
-- Not granted to any role here (super_admin always has it): a Super Admin
-- grants it in Access Management. Idempotent.
-- MUST stay in sync with server/permissionRegistry.js.
-- ============================================================================

SET NAMES utf8mb4;

INSERT INTO `permissions` (`permission_key`, `module`, `feature`, `action`, `description`) VALUES
  ('scan_resi.delete_unprocessed', 'scan_resi', 'Delete not processed resi', 'delete', 'Remove scanned resi that are not processed yet in the Loader Kodepos (wrong scan) from the scan list')
ON DUPLICATE KEY UPDATE `module` = VALUES(`module`), `feature` = VALUES(`feature`), `action` = VALUES(`action`), `description` = VALUES(`description`);
