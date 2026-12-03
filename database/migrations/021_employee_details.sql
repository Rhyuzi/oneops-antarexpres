-- ============================================================================
-- 021_employee_details.sql — Self-service detail karyawan (public form, no login).
-- Requires 001 (users), 002/003 (storage_folders / storage_files = Data Warrior),
-- 007 (permissions) and 020 (employees).
--
-- employee_details   one row per employee who submitted the public form
--   alamat, kecamatan, kabupaten, email, nomor_wa (normalized 628…),
--   status_perkawinan (belum_kawin | kawin | cerai_hidup | cerai_mati),
--   jumlah_tanggungan, bank (BCA | BRI) + no_rekening (BCA 10 digits, BRI 15),
--   folder_id    → storage_folders: Data Warrior "Archive/data karyawan/<Nama Karyawan>"
--                  (EMPLOYEE_DOCUMENT_FOLDER; rows saved before the rename point at
--                  "Archive/KTP/<Nama Karyawan>" and keep working through this id)
--   ktp_file_id  → storage_files: foto KTP in that folder
--   kk_file_id   → storage_files: foto KK in that folder
--   submitted_at / submit_count: the form locks after a submit;
--   reopened_at / reopened_by:   an admin (employee.edit) reopened it so the
--                                employee can submit again.
-- Status in the master list: no row = belum isi, row + reopened_at NULL =
-- sudah isi, reopened_at set = dibuka ulang (waiting for a new submit).
-- Deleting an employee deletes its detail row; the KTP/KK files stay in the
-- Data Warrior archive (deleting them there sets the file ids to NULL).
--
-- Permission (MUST stay in sync with server/permissionRegistry.js):
--   employee.view_detail  see the submitted details (address, bank account…) and open KTP/KK
-- The fill-status badge itself only needs employee.view.
-- Idempotent (MariaDB 10.3+ / MySQL 8).
-- ============================================================================

SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS `employee_details` (
  `employee_id`        INT UNSIGNED      NOT NULL,
  `alamat`             VARCHAR(500)      NOT NULL,
  `kecamatan`          VARCHAR(100)      NOT NULL,
  `kabupaten`          VARCHAR(100)      NOT NULL,
  `email`              VARCHAR(150)      NOT NULL,
  `nomor_wa`           VARCHAR(20)       NOT NULL COMMENT 'normalized 628…',
  `status_perkawinan`  VARCHAR(20)       NOT NULL COMMENT 'belum_kawin | kawin | cerai_hidup | cerai_mati',
  `jumlah_tanggungan`  TINYINT UNSIGNED  NOT NULL DEFAULT 0,
  `bank`               VARCHAR(10)       NOT NULL COMMENT 'BCA | BRI',
  `no_rekening`        VARCHAR(20)       NOT NULL,
  `folder_id`          INT UNSIGNED      NULL DEFAULT NULL COMMENT 'Data Warrior folder <EMPLOYEE_DOCUMENT_FOLDER>/<Nama Karyawan>',
  `ktp_file_id`        INT UNSIGNED      NULL DEFAULT NULL,
  `kk_file_id`         INT UNSIGNED      NULL DEFAULT NULL,
  `submitted_at`       DATETIME          NOT NULL,
  `submit_count`       INT UNSIGNED      NOT NULL DEFAULT 1,
  `reopened_at`        DATETIME          NULL DEFAULT NULL,
  `reopened_by`        INT UNSIGNED      NULL DEFAULT NULL,
  `created_at`         TIMESTAMP         NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`         TIMESTAMP         NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`employee_id`),
  KEY `idx_employee_detail_folder` (`folder_id`),
  CONSTRAINT `chk_employee_detail_bank` CHECK (`bank` IN ('BCA', 'BRI')),
  CONSTRAINT `fk_employee_detail_employee` FOREIGN KEY (`employee_id`)
    REFERENCES `employees` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `fk_employee_detail_folder` FOREIGN KEY (`folder_id`)
    REFERENCES `storage_folders` (`id`) ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `fk_employee_detail_ktp` FOREIGN KEY (`ktp_file_id`)
    REFERENCES `storage_files` (`id`) ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `fk_employee_detail_kk` FOREIGN KEY (`kk_file_id`)
    REFERENCES `storage_files` (`id`) ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `fk_employee_detail_reopened_by` FOREIGN KEY (`reopened_by`)
    REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO `permissions` (`permission_key`, `module`, `feature`, `action`, `description`) VALUES
  ('employee.view_detail', 'employee', 'View employee details & KTP/KK', 'view', 'See the details employees submitted (address, contact, bank account) and open their KTP / KK photos');
