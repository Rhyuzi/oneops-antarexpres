-- ============================================================================
-- 027_loader_scan.sql — 3PL Loader: scan resi per wilayah + cabang.
-- Requires 007 (permissions) and 014 (master_wilayah / master_wilayah_kota).
--
-- One batch per wilayah + cabang + operational date; one item per scanned
-- resi. A scanned resi is NOT processed until the Loader Kodepos turns a
-- template that contains it into a loader file (file or API mode): then it is
-- in loader_processed_resi and counts as processed.
--
-- Wilayah / cabang names are stored as a snapshot (no foreign key), so Master
-- Data can still rename or delete a kota without breaking old batches.
-- row_data never holds phone numbers (No HP Pengirim / No HP Penerima are
-- dropped).
--
-- Permissions (module scan_resi) are not granted to any role here: a Super Admin grants them in
-- Access Management (super_admin always has them). Idempotent.
-- MUST stay in sync with server/permissionRegistry.js.
-- ============================================================================

SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS `loader_scan_batches` (
  `id`           INT UNSIGNED  NOT NULL AUTO_INCREMENT,
  `wilayah_id`   INT UNSIGNED  NOT NULL COMMENT 'master_wilayah.id',
  `kota_id`      INT UNSIGNED  NOT NULL COMMENT 'master_wilayah_kota.id (cabang)',
  `wilayah_name` VARCHAR(100)  NOT NULL COMMENT 'snapshot, e.g. Tasikmalaya',
  `kota_name`    VARCHAR(100)  NOT NULL COMMENT 'snapshot, e.g. Ciamis',
  `op_date`      DATE          NOT NULL COMMENT 'operational date (Asia/Jakarta)',
  `status`       VARCHAR(10)   NOT NULL DEFAULT 'open' COMMENT 'open | closed',
  `created_by`   INT UNSIGNED  NULL DEFAULT NULL,
  `closed_by`    INT UNSIGNED  NULL DEFAULT NULL,
  `closed_at`    TIMESTAMP     NULL DEFAULT NULL,
  `created_at`   TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`   TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_loader_scan_batch` (`wilayah_id`, `kota_id`, `op_date`),
  KEY `idx_loader_scan_batch_date` (`op_date`),
  CONSTRAINT `fk_loader_scan_batch_creator` FOREIGN KEY (`created_by`)
    REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `fk_loader_scan_batch_closer` FOREIGN KEY (`closed_by`)
    REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `loader_scan_items` (
  `id`              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `batch_id`        INT UNSIGNED    NOT NULL,
  `resi`            VARCHAR(40)     NOT NULL COMMENT 'upper case, no spaces',
  `scanned_at`      TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'first scan',
  `scanned_by`      INT UNSIGNED    NULL DEFAULT NULL,
  `scan_count`      INT UNSIGNED    NOT NULL DEFAULT 1,
  `last_scanned_at` TIMESTAMP       NULL DEFAULT NULL,
  `created_at`      TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_loader_scan_item` (`batch_id`, `resi`),
  KEY `idx_loader_scan_item_resi` (`resi`),
  CONSTRAINT `fk_loader_scan_item_batch` FOREIGN KEY (`batch_id`)
    REFERENCES `loader_scan_batches` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `fk_loader_scan_item_user` FOREIGN KEY (`scanned_by`)
    REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `loader_processed_resi` (
  `resi`          VARCHAR(40)   NOT NULL COMMENT 'upper case, no spaces',
  `processed_at`  TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'last Loader Kodepos run with this resi',
  `processed_by`  INT UNSIGNED  NULL DEFAULT NULL,
  `mode`          VARCHAR(10)   NOT NULL DEFAULT 'file' COMMENT 'file | api',
  `loader_job`    VARCHAR(40)   NULL DEFAULT NULL COMMENT 'loader_jobs.public_id',
  `template_name` VARCHAR(200)  NULL DEFAULT NULL,
  `wilayah_name`  VARCHAR(100)  NULL DEFAULT NULL,
  `kota_name`     VARCHAR(100)  NULL DEFAULT NULL,
  `row_data`      LONGTEXT      NULL DEFAULT NULL COMMENT 'TEMPLATE 3PL columns (JSON) — never phone numbers',
  PRIMARY KEY (`resi`),
  CONSTRAINT `fk_loader_processed_user` FOREIGN KEY (`processed_by`)
    REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO `permissions` (`permission_key`, `module`, `feature`, `action`, `description`) VALUES
  ('scan_resi.view',   'scan_resi', 'Open resi scan',        'view',   'Open Scan Resi 3PL and see processed / not processed resi per wilayah + cabang'),
  ('scan_resi.scan',   'scan_resi', 'Scan resi',             'create', 'Scan or paste resi and finish / reopen the operation'),
  ('scan_resi.export', 'scan_resi', 'Export scanned resi',   'export', 'Download the scanned resi as Excel in the TEMPLATE 3PL format'),
  ('scan_resi.delete', 'scan_resi', 'Delete processed resi', 'delete', 'Remove scanned resi that are already processed in the Loader Kodepos from the scan list')
ON DUPLICATE KEY UPDATE `module` = VALUES(`module`), `feature` = VALUES(`feature`), `action` = VALUES(`action`), `description` = VALUES(`description`);

-- Installs that ran an earlier 027 have the keys as loader.scan_*: move their
-- role grants to the scan_resi.* keys, then drop the old keys. Safe to re-run,
-- also when the new keys were already created by the app.
INSERT IGNORE INTO `role_permissions` (`role_id`, `permission_id`)
SELECT rp.`role_id`, np.`id`
  FROM `role_permissions` rp
  JOIN `permissions` op ON op.`id` = rp.`permission_id`
  JOIN `permissions` np ON np.`permission_key` = CASE op.`permission_key`
         WHEN 'loader.scan_view'   THEN 'scan_resi.view'
         WHEN 'loader.scan'        THEN 'scan_resi.scan'
         WHEN 'loader.scan_export' THEN 'scan_resi.export'
         WHEN 'loader.scan_delete' THEN 'scan_resi.delete' END
 WHERE op.`permission_key` IN ('loader.scan_view', 'loader.scan', 'loader.scan_export', 'loader.scan_delete');
DELETE FROM `permissions` WHERE `permission_key` IN ('loader.scan_view', 'loader.scan', 'loader.scan_export', 'loader.scan_delete');
