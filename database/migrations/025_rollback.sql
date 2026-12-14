-- Rollback of 025_drop_referensi.sql — back to the names of 024.
SET NAMES utf8mb4;

INSERT IGNORE INTO `permissions` (`permission_key`, `module`, `feature`, `action`, `description`) VALUES
  ('data_warrior.drop_serial', 'data_warrior', 'Serial number on folder drop', 'upload', 'Files of a dropped folder are stored as "<serial number> - <file name>" while a Super Admin has the mode switched on');

INSERT IGNORE INTO `role_permissions` (`role_id`, `permission_id`)
SELECT rp.`role_id`, n.`id`
  FROM `role_permissions` rp
  JOIN `permissions` o ON o.`id` = rp.`permission_id` AND o.`permission_key` = 'data_warrior.drop_referensi'
  JOIN `permissions` n ON n.`permission_key` = 'data_warrior.drop_serial';

DELETE rp FROM `role_permissions` rp
  JOIN `permissions` o ON o.`id` = rp.`permission_id`
 WHERE o.`permission_key` = 'data_warrior.drop_referensi';
DELETE FROM `permissions` WHERE `permission_key` = 'data_warrior.drop_referensi';

-- Setting: the current on / off state is kept.
INSERT IGNORE INTO `storage_settings` (`setting_key`, `setting_value`, `updated_by`)
SELECT 'drop_serial_enabled', `setting_value`, `updated_by` FROM `storage_settings` WHERE `setting_key` = 'drop_referensi_enabled';
DELETE FROM `storage_settings` WHERE `setting_key` = 'drop_referensi_enabled';
