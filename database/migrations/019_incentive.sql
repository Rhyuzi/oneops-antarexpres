-- ============================================================================
-- 019_incentive.sql — Insentif (KPI Subcon SiCepat → INSENTIF workbook).
-- Requires 001, 007, 012 (loader_hub_kota), 014 (master_wilayah).
--
-- No wilayah / gerai data is duplicated: the KPI GRANULAR_AREA is matched to
-- loader_hub_kota (analytic_code, else hub name), the hub's DATAHUB DEST CODE
-- to master_wilayah.dest_code (new column, editable in Master Data → Wilayah),
-- and the wilayah name becomes the AREA of the INSENTIF sheet.
--
-- incentive_settings          key → JSON (KPI matrix: tiers, fees, bobot, gate 95%,
--                             SLA scheme amounts, INSENTIF COD, district default)
-- incentive_area_settings     per wilayah: scheme 'kpi' (4-component breakdown
--                             like BREAKDOWN INSENTIF TSI) or 'sla' (SLA tiers)
-- incentive_coordinators      DISTRIC COORD blocks (name as written, own tier amounts)
-- incentive_coordinator_hubs  gerai of each district coordinator (a gerai has one)
-- incentive_hub_settings      gerai with an assistant coordinator (INSENTIF ASSCORD)
-- Idempotent (MariaDB 10.3+ / MySQL 8).
-- ============================================================================

SET NAMES utf8mb4;

ALTER TABLE `master_wilayah`
  ADD COLUMN IF NOT EXISTS `dest_code` VARCHAR(20) NULL DEFAULT NULL
  COMMENT 'DATAHUB DEST CODE of the wilayah gerai (loader_hub_kota.dest_code), e.g. TSI';
ALTER TABLE `master_wilayah`
  ADD UNIQUE KEY IF NOT EXISTS `uq_master_wilayah_dest` (`dest_code`);

-- Link the existing wilayah to their DATAHUB dest codes (only where still empty).
UPDATE `master_wilayah` SET `dest_code` = 'TSI' WHERE `name_key` = 'tasikmalaya' AND `dest_code` IS NULL;
UPDATE `master_wilayah` SET `dest_code` = 'GRT' WHERE `name_key` = 'garut' AND `dest_code` IS NULL;
UPDATE `master_wilayah` SET `dest_code` = 'SBG' WHERE `name_key` = 'subang' AND `dest_code` IS NULL;
UPDATE `master_wilayah` SET `dest_code` = 'SMI' WHERE `name_key` = 'sukabumi' AND `dest_code` IS NULL;

CREATE TABLE IF NOT EXISTS `incentive_settings` (
  `setting_key`   VARCHAR(50)  NOT NULL,
  `setting_value` LONGTEXT     NOT NULL COMMENT 'JSON',
  `updated_by`    INT UNSIGNED NULL DEFAULT NULL,
  `updated_at`    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`setting_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `incentive_area_settings` (
  `wilayah_id` INT UNSIGNED NOT NULL,
  `scheme`     ENUM('sla','kpi') NOT NULL DEFAULT 'sla',
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`wilayah_id`),
  CONSTRAINT `fk_incentive_area_wilayah` FOREIGN KEY (`wilayah_id`) REFERENCES `master_wilayah` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Tasikmalaya uses the 4-component KPI matrix (sheet BREAKDOWN INSENTIF TSI).
INSERT IGNORE INTO `incentive_area_settings` (`wilayah_id`, `scheme`)
  SELECT `id`, 'kpi' FROM `master_wilayah` WHERE `name_key` = 'tasikmalaya';

CREATE TABLE IF NOT EXISTS `incentive_coordinators` (
  `id`           INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `name`         VARCHAR(200) NOT NULL COMMENT 'as written in DISTRIC COORD, e.g. NIK - Name',
  `sort_order`   INT          NOT NULL DEFAULT 0,
  `tier1_min`    DECIMAL(6,4) NOT NULL DEFAULT 0.9600,
  `tier1_amount` INT UNSIGNED NOT NULL DEFAULT 150000,
  `tier2_min`    DECIMAL(6,4) NOT NULL DEFAULT 0.9500,
  `tier2_amount` INT UNSIGNED NOT NULL DEFAULT 100000,
  `updated_by`   INT UNSIGNED NULL DEFAULT NULL,
  `created_at`   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `incentive_coordinator_hubs` (
  `coordinator_id` INT UNSIGNED NOT NULL,
  `hub_id`         INT UNSIGNED NOT NULL,
  PRIMARY KEY (`coordinator_id`, `hub_id`),
  UNIQUE KEY `uq_incentive_hub_coordinator` (`hub_id`),
  CONSTRAINT `fk_inc_ch_coord` FOREIGN KEY (`coordinator_id`) REFERENCES `incentive_coordinators` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_inc_ch_hub` FOREIGN KEY (`hub_id`) REFERENCES `loader_hub_kota` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `incentive_hub_settings` (
  `hub_id`      INT UNSIGNED NOT NULL,
  `has_asscord` TINYINT(1)   NOT NULL DEFAULT 0 COMMENT 'gerai has an assistant coordinator (INSENTIF ASSCORD)',
  `updated_at`  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`hub_id`),
  CONSTRAINT `fk_inc_hub` FOREIGN KEY (`hub_id`) REFERENCES `loader_hub_kota` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- MUST stay in sync with server/permissionRegistry.js
INSERT IGNORE INTO `permissions` (`permission_key`, `module`, `feature`, `action`, `description`) VALUES
  ('incentive.view', 'incentive', 'Access module', 'view', 'Open Insentif, upload a KPI Subcon file and preview the incentive calculation'),
  ('incentive.export', 'incentive', 'Export incentive workbook', 'export', 'Download the INSENTIF .xlsx (Query result, INSENTIF, BREAKDOWN, MATRICS)'),
  ('incentive.manage_settings', 'incentive', 'Manage incentive settings', 'manage', 'Edit the KPI matrix, area schemes, district coordinators and assistant coordinators');
