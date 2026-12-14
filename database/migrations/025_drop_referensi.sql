-- ============================================================================
-- 025_drop_referensi.sql — Data Warrior: the serial number mode of 024 is now
-- the "no referensi" mode. Requires 024.
--
--   setting     drop_serial_enabled        → drop_referensi_enabled
--   permission  data_warrior.drop_serial   → data_warrior.drop_referensi
--
-- The on / off state and the roles that were granted the permission are kept.
-- Files already uploaded keep their names. Idempotent.
-- Permission MUST stay in sync with server/permissionRegistry.js.
-- ============================================================================

SET NAMES utf8mb4;

INSERT IGNORE INTO `permissions` (`permission_key`, `module`, `feature`, `action`, `description`) VALUES
  ('data_warrior.drop_referensi', 'data_warrior', 'Reference number on folder drop', 'upload', 'Files of a dropped folder are stored as "<no_referensi>_<file name>_REVISI.<ext>" while a Super Admin has the mode switched on');

INSERT IGNORE INTO `role_permissions` (`role_id`, `permission_id`)
SELECT rp.`role_id`, n.`id`
  FROM `role_permissions` rp
  JOIN `permissions` o ON o.`id` = rp.`permission_id` AND o.`permission_key` = 'data_warrior.drop_serial'
  JOIN `permissions` n ON n.`permission_key` = 'data_warrior.drop_referensi';

DELETE rp FROM `role_permissions` rp
  JOIN `permissions` o ON o.`id` = rp.`permission_id`
 WHERE o.`permission_key` = 'data_warrior.drop_serial';
DELETE FROM `permissions` WHERE `permission_key` = 'data_warrior.drop_serial';

-- Setting: the current on / off state is kept.
INSERT IGNORE INTO `storage_settings` (`setting_key`, `setting_value`, `updated_by`)
SELECT 'drop_referensi_enabled', `setting_value`, `updated_by` FROM `storage_settings` WHERE `setting_key` = 'drop_serial_enabled';
DELETE FROM `storage_settings` WHERE `setting_key` = 'drop_serial_enabled';

INSERT IGNORE INTO `storage_settings` (`setting_key`, `setting_value`) VALUES ('drop_referensi_enabled', '0');
