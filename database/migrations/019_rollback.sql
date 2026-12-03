-- Rollback of 019_incentive.sql (drops incentive settings; master_wilayah keeps its rows).
SET NAMES utf8mb4;
DROP TABLE IF EXISTS `incentive_hub_settings`;
DROP TABLE IF EXISTS `incentive_coordinator_hubs`;
DROP TABLE IF EXISTS `incentive_coordinators`;
DROP TABLE IF EXISTS `incentive_area_settings`;
DROP TABLE IF EXISTS `incentive_settings`;
ALTER TABLE `master_wilayah` DROP INDEX IF EXISTS `uq_master_wilayah_dest`;
ALTER TABLE `master_wilayah` DROP COLUMN IF EXISTS `dest_code`;
DELETE rp FROM `role_permissions` rp JOIN `permissions` p ON p.id = rp.permission_id
 WHERE p.permission_key IN ('incentive.view', 'incentive.export', 'incentive.manage_settings');
DELETE FROM `permissions` WHERE `permission_key` IN ('incentive.view', 'incentive.export', 'incentive.manage_settings');
