-- ============================================================================
-- 024_drop_serial.sql — Data Warrior: serial number mode for dropped folders.
-- Requires 001 (users) and 007 (permissions).
--
-- storage_settings          key/value settings of Data Warrior
--   drop_serial_enabled     '1' = a folder drop asks for a serial number and
--                           stores files as "<serial number> - <file name>";
--                           '0' / no row = normal folder drop (default).
--                           Changed by a Super Admin only.
--
-- Permission (MUST stay in sync with server/permissionRegistry.js):
--   data_warrior.drop_serial   the role may use the mode. Not granted to any
--                              role here: a Super Admin grants it in Access
--                              Management (super_admin always has it).
-- Numbers 018 and 023 are used by other branches.
-- Idempotent (re-running keeps the current setting).
-- ============================================================================

SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS `storage_settings` (
  `setting_key`   VARCHAR(64)  NOT NULL,
  `setting_value` VARCHAR(255) NOT NULL,
  `updated_by`    INT UNSIGNED NULL DEFAULT NULL,
  `updated_at`    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`setting_key`),
  CONSTRAINT `fk_storage_settings_user` FOREIGN KEY (`updated_by`)
    REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO `storage_settings` (`setting_key`, `setting_value`) VALUES ('drop_serial_enabled', '0');

INSERT IGNORE INTO `permissions` (`permission_key`, `module`, `feature`, `action`, `description`) VALUES
  ('data_warrior.drop_serial', 'data_warrior', 'Serial number on folder drop', 'upload', 'Files of a dropped folder are stored as "<serial number> - <file name>" while a Super Admin has the mode switched on');
