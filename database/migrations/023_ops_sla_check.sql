-- ============================================================================
-- 023_ops_sla_check.sql — Ops: input / import resi, then check SLA + place.
-- Requires 001 (users), 007 (permissions), 012 (loader_hub_kota),
-- 014 (master_wilayah) and 019 (master_wilayah.dest_code).
--
-- ops_imports        one row per imported LPB export (file, counts, snapshot date)
-- ops_resi           latest known data per resi from those exports. Only what the
--                    check needs: NO sender / recipient names, phones or notes.
--                    resi_key = digits without leading zeros (same rule as the loader)
--                    due_date = Tgl. Over SLA (External)
--                    snapshot_date = the day the export was made
-- ops_sessions       a checking list: the place being worked on (wilayah, optionally
--                    one gerai/HUB) and the reference date (NULL = the day of the check)
-- ops_session_items  the resi put on the list first; filled in by the check
--
-- SLA = reference date - Tgl. Over SLA (External), in days (server/ops/rules.js).
--
-- Permissions (MUST stay in sync with server/permissionRegistry.js):
--   ops.view / ops.check / ops.import
-- Idempotent (MariaDB 10.3+ / MySQL 8).
-- ============================================================================

SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS `ops_imports` (
  `id`             INT UNSIGNED  NOT NULL AUTO_INCREMENT,
  `file_name`      VARCHAR(200)  NOT NULL,
  `rows_total`     INT UNSIGNED  NOT NULL DEFAULT 0,
  `rows_saved`     INT UNSIGNED  NOT NULL DEFAULT 0,
  `rows_invalid`   INT UNSIGNED  NOT NULL DEFAULT 0,
  `snapshot_date`  DATE          NULL DEFAULT NULL,
  `imported_by`    INT UNSIGNED  NULL DEFAULT NULL,
  `created_at`     DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  CONSTRAINT `fk_ops_import_user` FOREIGN KEY (`imported_by`)
    REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `ops_resi` (
  `resi_key`          VARCHAR(30)   NOT NULL,
  `perwakilan`        VARCHAR(20)   NULL DEFAULT NULL COMMENT 'destination DEST CODE, e.g. GRT',
  `tujuan_kota`       VARCHAR(100)  NULL DEFAULT NULL,
  `tujuan_kecamatan`  VARCHAR(100)  NULL DEFAULT NULL,
  `gerai_terakhir`    VARCHAR(150)  NULL DEFAULT NULL,
  `last_status`       VARCHAR(40)   NULL DEFAULT NULL,
  `final_status`      VARCHAR(40)   NULL DEFAULT NULL COMMENT 'DLV | RTS | BROKEN; NULL = still open',
  `due_date`          DATE          NULL DEFAULT NULL COMMENT 'Tgl. Over SLA (External)',
  `over_sla`          SMALLINT      NULL DEFAULT NULL COMMENT 'Over SLA (External) as exported',
  `snapshot_date`     DATE          NULL DEFAULT NULL,
  `import_id`         INT UNSIGNED  NULL DEFAULT NULL,
  `updated_at`        TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`resi_key`),
  KEY `idx_ops_resi_import` (`import_id`),
  CONSTRAINT `fk_ops_resi_import` FOREIGN KEY (`import_id`)
    REFERENCES `ops_imports` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `ops_sessions` (
  `id`              INT UNSIGNED  NOT NULL AUTO_INCREMENT,
  `name`            VARCHAR(150)  NOT NULL,
  `wilayah_id`      INT UNSIGNED  NOT NULL,
  `hub_id`          INT UNSIGNED  NULL DEFAULT NULL,
  `reference_date`  DATE          NULL DEFAULT NULL COMMENT 'NULL = the day of the check (WIB)',
  `checked_at`      DATETIME      NULL DEFAULT NULL,
  `created_by`      INT UNSIGNED  NULL DEFAULT NULL,
  `created_at`      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_ops_session_created` (`created_at`),
  CONSTRAINT `fk_ops_session_wilayah` FOREIGN KEY (`wilayah_id`)
    REFERENCES `master_wilayah` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `fk_ops_session_hub` FOREIGN KEY (`hub_id`)
    REFERENCES `loader_hub_kota` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `fk_ops_session_user` FOREIGN KEY (`created_by`)
    REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `ops_session_items` (
  `id`              INT UNSIGNED  NOT NULL AUTO_INCREMENT,
  `session_id`      INT UNSIGNED  NOT NULL,
  `resi_key`        VARCHAR(30)   NOT NULL,
  `resi`            VARCHAR(40)   NOT NULL COMMENT 'as typed / imported',
  `status`          VARCHAR(20)   NOT NULL DEFAULT 'waiting' COMMENT 'waiting | must_deliver | can_pending | out_of_range | mismatch | done | incomplete | not_found',
  `reason`          VARCHAR(30)   NULL DEFAULT NULL,
  `sla`             INT           NULL DEFAULT NULL,
  `resi_place`      VARCHAR(150)  NULL DEFAULT NULL COMMENT 'wilayah / gerai the resi belongs to',
  `reference_date`  DATE          NULL DEFAULT NULL,
  `checked_at`      DATETIME      NULL DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_ops_session_resi` (`session_id`, `resi_key`),
  KEY `idx_ops_session_status` (`session_id`, `status`),
  CONSTRAINT `fk_ops_item_session` FOREIGN KEY (`session_id`)
    REFERENCES `ops_sessions` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO `permissions` (`permission_key`, `module`, `feature`, `action`, `description`) VALUES
  ('ops.view', 'ops', 'Access module', 'view', 'Open Ops SLA Check and see the checking lists with their results'),
  ('ops.check', 'ops', 'Input & check resi', 'create', 'Create checking lists, add resi and run the SLA / place check'),
  ('ops.import', 'ops', 'Import LPB data', 'upload', 'Import the LPB export (.csv/.xlsx) that the check reads');
