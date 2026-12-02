-- Rollback of 018_assets_lease_reminders.sql (drops asset data and reminders!).
SET NAMES utf8mb4;
DROP TABLE IF EXISTS `asset_lease_reminders`;
DROP TABLE IF EXISTS `asset_notification_recipients`;
DROP TABLE IF EXISTS `assets`;
DELETE rp FROM `role_permissions` rp JOIN `permissions` p ON p.id = rp.permission_id
 WHERE p.permission_key IN ('asset_management.view', 'asset_management.manage');
DELETE FROM `permissions` WHERE `permission_key` IN ('asset_management.view', 'asset_management.manage');
