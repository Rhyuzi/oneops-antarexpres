-- Rollback of 027_loader_scan.sql: drops the scan tables (all scan data and the
-- processed-resi history are lost)
-- and the four scan_resi.* permissions with their role grants.
SET NAMES utf8mb4;
DELETE rp FROM `role_permissions` rp
  JOIN `permissions` p ON p.id = rp.permission_id
 WHERE p.`permission_key` IN ('scan_resi.view', 'scan_resi.scan', 'scan_resi.export', 'scan_resi.delete');
DELETE FROM `permissions` WHERE `permission_key` IN ('scan_resi.view', 'scan_resi.scan', 'scan_resi.export', 'scan_resi.delete');
DROP TABLE IF EXISTS `loader_processed_resi`;
DROP TABLE IF EXISTS `loader_scan_items`;
DROP TABLE IF EXISTS `loader_scan_batches`;
