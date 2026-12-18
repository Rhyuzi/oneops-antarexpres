-- ============================================================================
-- 028_leader_hub_scope.sql — role "leader_hub" + per-account wilayah scope
-- for 3PL Loader → Scan resi. Requires 007 (roles / permissions), 014
-- (master_wilayah / master_wilayah_kota) and 027 (loader.scan_* permissions).
--
-- A leader hub scans only for the wilayah set on their account (and, when
-- kota_ids is set, only for those cabang; NULL = every cabang of the wilayah).
-- A leader hub without a scope row cannot scan until an admin sets one in
-- Account Management. Users without the leader hub role ignore the row;
-- super_admin is never restricted.
--
-- The role gets the four scan permissions by default; a Super Admin can
-- change that in Access Management. Idempotent.
-- ============================================================================

SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS `user_scan_scope` (
  `user_id`     INT UNSIGNED   NOT NULL,
  `wilayah_id`  INT UNSIGNED   NOT NULL COMMENT 'master_wilayah.id',
  `kota_ids`    VARCHAR(1000)  NULL DEFAULT NULL COMMENT 'comma-separated master_wilayah_kota.id; NULL = all cabang of the wilayah',
  `updated_by`  INT UNSIGNED   NULL DEFAULT NULL,
  `created_at`  TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`  TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`user_id`),
  KEY `idx_user_scan_scope_wilayah` (`wilayah_id`),
  CONSTRAINT `fk_user_scan_scope_user` FOREIGN KEY (`user_id`)
    REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `fk_user_scan_scope_wilayah` FOREIGN KEY (`wilayah_id`)
    REFERENCES `master_wilayah` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `fk_user_scan_scope_updated_by` FOREIGN KEY (`updated_by`)
    REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Early installs created this role as 'koordinator': rename it (assignments
-- and scopes are kept).
UPDATE `roles` SET `name` = 'leader_hub',
       `description` = 'Leader Hub wilayah — Scan resi 3PL for the wilayah set on the account'
 WHERE `name` = 'koordinator'
   AND NOT EXISTS (SELECT 1 FROM (SELECT `id` FROM `roles` WHERE `name` = 'leader_hub') x);

INSERT IGNORE INTO `roles` (`name`, `description`) VALUES
  ('leader_hub', 'Leader Hub wilayah — Scan resi 3PL for the wilayah set on the account');

INSERT IGNORE INTO `role_permissions` (`role_id`, `permission_id`)
SELECT r.id, p.id
  FROM `roles` r
  JOIN `permissions` p ON p.`permission_key` IN ('scan_resi.view', 'scan_resi.scan', 'scan_resi.export', 'scan_resi.delete')
 WHERE r.`name` = 'leader_hub';
