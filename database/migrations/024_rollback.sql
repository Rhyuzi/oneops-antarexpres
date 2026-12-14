-- Rollback of 024_drop_serial.sql — uploaded files keep their names.
SET NAMES utf8mb4;

DROP TABLE IF EXISTS `storage_settings`;

DELETE FROM `role_permissions`
 WHERE `permission_id` IN (SELECT `id` FROM (SELECT `id` FROM `permissions` WHERE `permission_key` = 'data_warrior.drop_serial') AS x);
DELETE FROM `permissions` WHERE `permission_key` = 'data_warrior.drop_serial';
