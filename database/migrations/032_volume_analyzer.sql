-- ============================================================================
-- 032_volume_analyzer.sql — Volume, Tier & Custom Data Analyzer (AX Core).
--
-- Stores ONLY aggregates of the LPB TSI files (67 columns): one snapshot per
-- wilayah + month (YYYY-MM) and its aggregated rows (counts + volume sums per
-- combination of the analysed fields AND the Berat value). No resi number,
-- sender, recipient, phone or address is ever stored.
--
--   volume_snapshots   one row per (wilayah, period): re-uploading the same
--                      month REPLACES it (idempotent, no double counting)
--   volume_aggregates  pivot cube of a snapshot (deleted with it). Berat is a
--                      key (NULL = empty / 0 / not a number), so the weight
--                      tiers are applied when reading: a changed tier list
--                      recomputes every pivot without reprocessing a file
--   volume_settings    workspace settings, e.g. "tiers" (JSON: ["1-2","3","8+"])
--   volume_jobs        upload queue history: queued / processing / done / failed
--   volume_presets     saved field / metric selections (per account, optionally shared)
--
-- Permissions (super_admin always has all): volume.view, volume.upload,
-- volume.export, volume.manage_tiers. Not granted to any role here.
-- Idempotent. MUST stay in sync with server/permissionRegistry.js.
--
-- An EARLIER draft of 032 (with tier_* / berat_asli columns and the baseline
-- import) must be removed first with 032_rollback.sql — it holds no source data.
-- ============================================================================

SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS `volume_snapshots` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `wilayah_id` int(10) unsigned NOT NULL,
  `period` char(7) NOT NULL COMMENT 'YYYY-MM',
  `file_name` varchar(255) DEFAULT NULL,
  `date_basis` enum('transaksi','manifest') DEFAULT NULL,
  `total_rows` int(10) unsigned NOT NULL DEFAULT 0 COMMENT 'Grand Total = every tier + invalid + unmatched',
  `invalid_rows` int(10) unsigned NOT NULL DEFAULT 0 COMMENT 'Berat empty, 0, negative or not a number',
  `date_min` date DEFAULT NULL,
  `date_max` date DEFAULT NULL,
  `job_id` int(10) unsigned DEFAULT NULL,
  `uploaded_by` int(10) unsigned DEFAULT NULL,
  `created_at` timestamp NOT NULL DEFAULT current_timestamp(),
  `updated_at` timestamp NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_volume_snapshot_period` (`wilayah_id`, `period`),
  KEY `idx_volume_snapshot_period` (`period`),
  CONSTRAINT `fk_volume_snapshot_wilayah` FOREIGN KEY (`wilayah_id`) REFERENCES `master_wilayah` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `fk_volume_snapshot_user` FOREIGN KEY (`uploaded_by`) REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `volume_aggregates` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `snapshot_id` int(10) unsigned NOT NULL,
  `asal_kota` varchar(100) NOT NULL DEFAULT '',
  `tujuan_kota` varchar(100) NOT NULL DEFAULT '',
  `tujuan_kecamatan` varchar(100) NOT NULL DEFAULT '',
  `zona` varchar(100) NOT NULL DEFAULT '',
  `layanan` varchar(100) NOT NULL DEFAULT '',
  `gerai_manifest` varchar(100) NOT NULL DEFAULT '',
  `gerai_terakhir` varchar(100) NOT NULL DEFAULT '',
  `status_sla` varchar(100) NOT NULL DEFAULT '',
  `final_status` varchar(100) NOT NULL DEFAULT '',
  `last_status` varchar(100) NOT NULL DEFAULT '',
  `cod` varchar(100) NOT NULL DEFAULT '',
  `partner` varchar(100) NOT NULL DEFAULT '',
  `stage` varchar(100) NOT NULL DEFAULT '',
  `berat` decimal(10,2) DEFAULT NULL COMMENT 'Berat (kg) of these rows; NULL = empty / 0 / not a number',
  `rows_total` int(10) unsigned NOT NULL DEFAULT 0,
  `sum_berat_volume` decimal(16,2) NOT NULL DEFAULT 0,
  `sum_total_biaya` decimal(18,2) NOT NULL DEFAULT 0,
  PRIMARY KEY (`id`),
  KEY `idx_volume_agg_snapshot` (`snapshot_id`, `berat`),
  CONSTRAINT `fk_volume_agg_snapshot` FOREIGN KEY (`snapshot_id`) REFERENCES `volume_snapshots` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `volume_settings` (
  `setting_key` varchar(50) NOT NULL,
  `value` text NOT NULL,
  `updated_by` int(10) unsigned DEFAULT NULL,
  `updated_at` timestamp NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`setting_key`),
  CONSTRAINT `fk_volume_settings_user` FOREIGN KEY (`updated_by`) REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `volume_jobs` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `public_id` char(32) NOT NULL,
  `user_id` int(10) unsigned DEFAULT NULL,
  `wilayah_id` int(10) unsigned DEFAULT NULL,
  `status` enum('queued','processing','done','failed') NOT NULL DEFAULT 'queued',
  `file_name` varchar(255) DEFAULT NULL,
  `file_size` bigint(20) unsigned NOT NULL DEFAULT 0,
  `date_basis` enum('transaksi','manifest') DEFAULT NULL,
  `progress_pct` tinyint(3) unsigned NOT NULL DEFAULT 0,
  `rows_read` int(10) unsigned NOT NULL DEFAULT 0,
  `summary` text DEFAULT NULL COMMENT 'JSON: periods, counts — no row data',
  `error_code` varchar(50) DEFAULT NULL,
  `error_message` varchar(300) DEFAULT NULL,
  `created_at` timestamp NOT NULL DEFAULT current_timestamp(),
  `started_at` datetime DEFAULT NULL,
  `finished_at` datetime DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_volume_job_public` (`public_id`),
  KEY `idx_volume_job_user` (`user_id`, `created_at`),
  CONSTRAINT `fk_volume_job_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `fk_volume_job_wilayah` FOREIGN KEY (`wilayah_id`) REFERENCES `master_wilayah` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `volume_presets` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `user_id` int(10) unsigned NOT NULL,
  `name` varchar(80) NOT NULL,
  `config` text NOT NULL COMMENT 'JSON: groupBy, metrics, filters',
  `shared` tinyint(1) NOT NULL DEFAULT 0,
  `created_at` timestamp NOT NULL DEFAULT current_timestamp(),
  `updated_at` timestamp NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_volume_preset_name` (`user_id`, `name`),
  CONSTRAINT `fk_volume_preset_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO `permissions` (`permission_key`, `module`, `feature`, `action`, `description`) VALUES
  ('volume.view', 'volume', 'Access module', 'view', 'Open the Volume & Tier Analyzer: monthly tier breakdown, pivot and charts by field, saved presets (a leader hub only sees its own wilayah)'),
  ('volume.upload', 'volume', 'Upload LPB files', 'upload', 'Upload LPB TSI files (.xlsx / .csv) to the processing queue; a month uploaded again replaces that month'),
  ('volume.export', 'volume', 'Export pivot & charts', 'download', 'Download the aggregated pivot with its charts (chosen fields, metrics and periods) as .xlsx / .pdf, or the table as .csv — never raw rows'),
  ('volume.manage_tiers', 'volume', 'Manage weight tiers', 'edit', 'Change the weight tiers (e.g. 1-2, 3, 8+) used by every pivot, chart and export; applied at once to all stored months')
ON DUPLICATE KEY UPDATE `module` = VALUES(`module`), `feature` = VALUES(`feature`), `action` = VALUES(`action`), `description` = VALUES(`description`);
