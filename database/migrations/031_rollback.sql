-- Rollback of 031_scan_history_delete_all.sql: drops the
-- scan_resi.history_delete_all permission and its role grants.
SET NAMES utf8mb4;
DELETE rp FROM `role_permissions` rp
  JOIN `permissions` p ON p.id = rp.permission_id
 WHERE p.`permission_key` = 'scan_resi.history_delete_all';
DELETE FROM `permissions` WHERE `permission_key` = 'scan_resi.history_delete_all';
