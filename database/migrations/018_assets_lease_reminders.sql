-- ============================================================================
-- 018_assets_lease_reminders.sql — Asset management (Mobil & Gudang) + lease
-- expiry reminders (H-10 … H-7). Requires 001 (users, roles), 007 (permissions).
--
-- assets
--   One row per car (Mobil) or warehouse (Gudang). plate_no is required for
--   Mobil and NULL for Gudang (enforced by the API). Only ownership = 'sewa'
--   gets reminders, counted towards end_date.
--   recipient_mode: 'default' = the global default recipients,
--                   'custom'  = this asset's own rows in asset_notification_recipients.
--
-- asset_notification_recipients
--   asset_id NULL = global default list; otherwise the asset's own list.
--   recipient_type 'role' (role_id) or 'user' (user_id). super_admin is never
--   stored: Super Admins always receive reminders (full access).
--
-- asset_lease_reminders
--   Materialised reminders per recipient. UNIQUE (asset_id, user_id, due_date,
--   reminder_day, slot) makes generation idempotent: the 10:00 / 12:00 /
--   15:00 WIB scheduler and the login trigger use INSERT IGNORE, so several
--   workers (Phusion Passenger) or a restart never create duplicates.
--   dismissed_at = the user closed it (×); the asset itself is never changed.
--
-- Idempotent (re-running is safe on MariaDB 10.3+ / MySQL 8).
-- ============================================================================

SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS `assets` (
  `id`             INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `vendor_name`    VARCHAR(150) NOT NULL,
  `asset_type`     ENUM('mobil','gudang') NOT NULL,
  `plate_no`       VARCHAR(20)  NULL DEFAULT NULL COMMENT 'No Pol (Mobil only)',
  `location`       VARCHAR(200) NOT NULL,
  `ownership`      ENUM('sewa','milik') NOT NULL,
  `start_date`     DATE NULL DEFAULT NULL,
  `end_date`       DATE NULL DEFAULT NULL,
  `recipient_mode` ENUM('default','custom') NOT NULL DEFAULT 'default',
  `notes`          VARCHAR(500) NULL DEFAULT NULL,
  `created_by`     INT UNSIGNED NULL DEFAULT NULL,
  `updated_by`     INT UNSIGNED NULL DEFAULT NULL,
  `created_at`     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_assets_type` (`asset_type`, `ownership`),
  KEY `idx_assets_end` (`ownership`, `end_date`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `asset_notification_recipients` (
  `id`             INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `asset_id`       INT UNSIGNED NULL DEFAULT NULL COMMENT 'NULL = global default',
  `recipient_type` ENUM('role','user') NOT NULL,
  `role_id`        INT UNSIGNED NULL DEFAULT NULL,
  `user_id`        INT UNSIGNED NULL DEFAULT NULL,
  `created_at`     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_anr_asset` (`asset_id`),
  CONSTRAINT `fk_anr_asset` FOREIGN KEY (`asset_id`) REFERENCES `assets` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_anr_role` FOREIGN KEY (`role_id`) REFERENCES `roles` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_anr_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `asset_lease_reminders` (
  `id`            INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `asset_id`      INT UNSIGNED NOT NULL,
  `user_id`       INT UNSIGNED NOT NULL,
  `due_date`      DATE NOT NULL COMMENT 'assets.end_date when generated',
  `reminder_day`  TINYINT UNSIGNED NOT NULL COMMENT 'days before due_date (10 … 7)',
  `slot`          ENUM('login','10:00','12:00','15:00') NOT NULL,
  `reminder_date` DATE NOT NULL COMMENT 'WIB date the reminder belongs to',
  `payload`       TEXT NULL DEFAULT NULL COMMENT 'JSON snapshot: vendor, type, plate, location',
  `read_at`       DATETIME NULL DEFAULT NULL,
  `dismissed_at`  DATETIME NULL DEFAULT NULL,
  `created_at`    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_lease_reminder` (`asset_id`, `user_id`, `due_date`, `reminder_day`, `slot`),
  KEY `idx_lr_user` (`user_id`, `reminder_date`, `dismissed_at`),
  CONSTRAINT `fk_lr_asset` FOREIGN KEY (`asset_id`) REFERENCES `assets` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_lr_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- MUST stay in sync with server/permissionRegistry.js
INSERT IGNORE INTO `permissions` (`permission_key`, `module`, `feature`, `action`, `description`) VALUES
  ('asset_management.view', 'asset_management', 'Access module', 'view', 'Open Asset Management and browse cars / warehouses (read-only)'),
  ('asset_management.manage', 'asset_management', 'Manage assets', 'manage', 'Create, edit and delete assets and set lease reminder recipients');
