-- Rollback of 029_scan_delete_unprocessed.sql: drops the
-- scan_resi.delete_unprocessed permission and its role grants.
SET NAMES utf8mb4;
DELETE rp FROM `role_permissions` rp
  JOIN `permissions` p ON p.id = rp.permission_id
 WHERE p.`permission_key` = 'scan_resi.delete_unprocessed';
DELETE FROM `permissions` WHERE `permission_key` = 'scan_resi.delete_unprocessed';
