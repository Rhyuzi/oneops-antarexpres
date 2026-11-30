-- ============================================================================
-- 017_storage_delete_approval.sql — Data Warrior "Notify on delete" / delete
-- approval. Requires 002, 003.
--
-- storage_folders.delete_approval / storage_files.delete_approval
--   NULL = inherit from the parent folder (default), 1 = deleting needs Super
--   Admin approval (ACC), 0 = explicitly not required (overrides a parent).
--   Set by Super Admin only. A non-Super Admin delete of a protected item (or
--   of a folder containing one) creates a pending request instead of deleting.
--
-- storage_delete_requests — the approval queue (pending / approved / rejected)
--   with a snapshot of the target (name, path, affected folders / files).
-- storage_notifications — in-app notifications (request created → Super
--   Admins; approved / rejected → requester).
-- Idempotent (re-running is safe on MariaDB 10.3+).
-- ============================================================================

SET NAMES utf8mb4;

ALTER TABLE `storage_folders`
  ADD COLUMN IF NOT EXISTS `delete_approval` TINYINT(1) NULL DEFAULT NULL
  COMMENT 'NULL inherit, 1 approval required, 0 not required';

ALTER TABLE `storage_files`
  ADD COLUMN IF NOT EXISTS `delete_approval` TINYINT(1) NULL DEFAULT NULL
  COMMENT 'NULL inherit from folder, 1 approval required, 0 not required';

CREATE TABLE IF NOT EXISTS `storage_delete_requests` (
  `id`            INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `status`        ENUM('pending','approved','rejected') NOT NULL DEFAULT 'pending',
  `target_type`   ENUM('folder','file') NOT NULL,
  `target_id`     INT UNSIGNED NOT NULL,
  `target_name`   VARCHAR(255) NOT NULL,
  `target_path`   VARCHAR(1000) NULL DEFAULT NULL,
  `folder_count`  INT UNSIGNED NOT NULL DEFAULT 0,
  `file_count`    INT UNSIGNED NOT NULL DEFAULT 0,
  `total_bytes`   BIGINT UNSIGNED NOT NULL DEFAULT 0,
  `snapshot`      LONGTEXT NULL DEFAULT NULL COMMENT 'JSON snapshot of the target',
  `requested_by`  INT UNSIGNED NULL DEFAULT NULL,
  `requested_at`  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `decided_by`    INT UNSIGNED NULL DEFAULT NULL,
  `decided_at`    DATETIME NULL DEFAULT NULL,
  `decision_note` VARCHAR(500) NULL DEFAULT NULL,
  `result`        LONGTEXT NULL DEFAULT NULL COMMENT 'JSON: deleted counts / R2 result',
  PRIMARY KEY (`id`),
  KEY `idx_dr_status` (`status`, `requested_at`),
  KEY `idx_dr_target` (`target_type`, `target_id`, `status`),
  KEY `idx_dr_requester` (`requested_by`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `storage_notifications` (
  `id`          INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `user_id`     INT UNSIGNED NOT NULL,
  `type`        VARCHAR(40)  NOT NULL COMMENT 'delete_requested | delete_approved | delete_rejected',
  `request_id`  INT UNSIGNED NULL DEFAULT NULL,
  `payload`     TEXT NULL DEFAULT NULL COMMENT 'JSON: name, path, actor, note',
  `read_at`     DATETIME NULL DEFAULT NULL,
  `created_at`  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_notif_user` (`user_id`, `read_at`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
