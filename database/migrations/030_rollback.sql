-- Rollback of 030_scan_history.sql: drops the scan_resi.history permission
-- and its role grants (the scan data itself is untouched).
SET NAMES utf8mb4;
DELETE rp FROM `role_permissions` rp
  JOIN `permissions` p ON p.id = rp.permission_id
 WHERE p.`permission_key` = 'scan_resi.history';
DELETE FROM `permissions` WHERE `permission_key` = 'scan_resi.history';
