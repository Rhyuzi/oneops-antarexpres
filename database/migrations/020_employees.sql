-- ============================================================================
-- 020_employees.sql — Data Karyawan (create + bulk upload, Finance format).
-- Requires 001 (users), 007 (permissions), 012 (loader_hub_kota),
-- 014 (master_wilayah) and 019 (master_wilayah.dest_code).
--
-- No wilayah / hub data is duplicated. Finance writes a NAMA CABANG per
-- employee ("TSI  - MANGKUBUMI", "SMI PSR - SUKABUMI PASIR HALANG"); a cabang
-- is a pointer to an EXISTING gerai/HUB (loader_hub_kota) and wilayah
-- (master_wilayah), and departments belong to one cabang:
--
--   employee_branches     NAMA CABANG → hub_id (FK loader_hub_kota)
--                                     + wilayah_id (FK master_wilayah)
--                         The server keeps wilayah = the hub's DEST CODE
--                         wilayah (master_wilayah.dest_code) when it has one.
--   employee_departments  NAMA DEPARTEMEN per cabang (UNIQUE branch + name):
--                         the same department name in two cabang = two rows,
--                         so the choices / validation follow the cabang.
--   employees             NO INDUK KARYAWAN (UNIQUE), NAMA KARYAWAN, cabang,
--                         department, hub, wilayah.
--                         Composite FKs keep the row consistent:
--                           (department_id, branch_id) → the department's own
--                             cabang (a department of another cabang is refused)
--                           (branch_id, hub_id, wilayah_id) → the cabang
--                             (ON UPDATE CASCADE: re-pointing a cabang to
--                             another hub/wilayah updates its employees)
--                         plus plain FKs hub_id → loader_hub_kota and
--                         wilayah_id → master_wilayah.
-- ON DELETE RESTRICT everywhere: a hub / wilayah / cabang / department still
-- in use cannot be deleted.
--
-- Permissions (MUST stay in sync with server/permissionRegistry.js):
--   employee.view           open Data Karyawan, browse employees
--   employee.create         create one employee / bulk upload (.xlsx/.csv)
--   employee.edit           edit an employee (NIK, name, cabang, department)
--   employee.delete         delete an employee
--   employee.manage_master  manage cabang → hub/wilayah and departments
-- super_admin has every permission by code rule.
-- Idempotent (MariaDB 10.3+ / MySQL 8).
-- ============================================================================

SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS `employee_branches` (
  `id`          INT UNSIGNED  NOT NULL AUTO_INCREMENT,
  `name`        VARCHAR(150)  NOT NULL COMMENT 'NAMA CABANG as Finance writes it (spaces collapsed)',
  `name_key`    VARCHAR(150)  NOT NULL COMMENT 'normalized: lowercase letters/digits only',
  `hub_id`      INT UNSIGNED  NOT NULL COMMENT 'FK loader_hub_kota (gerai/HUB)',
  `wilayah_id`  INT UNSIGNED  NOT NULL COMMENT 'FK master_wilayah',
  `created_by`  INT UNSIGNED  NULL DEFAULT NULL,
  `updated_by`  INT UNSIGNED  NULL DEFAULT NULL,
  `created_at`  TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`  TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_employee_branch_name` (`name_key`),
  UNIQUE KEY `uq_employee_branch_ref` (`id`, `hub_id`, `wilayah_id`),
  KEY `idx_employee_branch_hub` (`hub_id`),
  KEY `idx_employee_branch_wilayah` (`wilayah_id`),
  CONSTRAINT `fk_employee_branch_hub` FOREIGN KEY (`hub_id`)
    REFERENCES `loader_hub_kota` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `fk_employee_branch_wilayah` FOREIGN KEY (`wilayah_id`)
    REFERENCES `master_wilayah` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `fk_employee_branch_created_by` FOREIGN KEY (`created_by`)
    REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `fk_employee_branch_updated_by` FOREIGN KEY (`updated_by`)
    REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `employee_departments` (
  `id`          INT UNSIGNED  NOT NULL AUTO_INCREMENT,
  `branch_id`   INT UNSIGNED  NOT NULL COMMENT 'FK employee_branches: departments differ per cabang',
  `name`        VARCHAR(150)  NOT NULL COMMENT 'NAMA DEPARTEMEN as Finance writes it (spaces collapsed)',
  `name_key`    VARCHAR(150)  NOT NULL COMMENT 'normalized: lowercase, single spaces',
  `created_by`  INT UNSIGNED  NULL DEFAULT NULL,
  `created_at`  TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`  TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_employee_department_name` (`branch_id`, `name_key`),
  UNIQUE KEY `uq_employee_department_ref` (`id`, `branch_id`),
  CONSTRAINT `fk_employee_department_branch` FOREIGN KEY (`branch_id`)
    REFERENCES `employee_branches` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `fk_employee_department_created_by` FOREIGN KEY (`created_by`)
    REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `employees` (
  `id`             INT UNSIGNED  NOT NULL AUTO_INCREMENT,
  `nik`            VARCHAR(30)   NOT NULL COMMENT 'NO INDUK KARYAWAN (trimmed, upper case)',
  `name`           VARCHAR(150)  NOT NULL COMMENT 'NAMA KARYAWAN',
  `branch_id`      INT UNSIGNED  NOT NULL,
  `department_id`  INT UNSIGNED  NOT NULL,
  `hub_id`         INT UNSIGNED  NOT NULL COMMENT 'FK loader_hub_kota (= the cabang hub)',
  `wilayah_id`     INT UNSIGNED  NOT NULL COMMENT 'FK master_wilayah (= the cabang wilayah)',
  `source`         VARCHAR(10)   NOT NULL DEFAULT 'manual' COMMENT 'manual | bulk',
  `created_by`     INT UNSIGNED  NULL DEFAULT NULL,
  `updated_by`     INT UNSIGNED  NULL DEFAULT NULL,
  `created_at`     TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`     TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_employee_nik` (`nik`),
  KEY `idx_employee_branch` (`branch_id`, `hub_id`, `wilayah_id`),
  KEY `idx_employee_department` (`department_id`, `branch_id`),
  KEY `idx_employee_hub` (`hub_id`),
  KEY `idx_employee_wilayah` (`wilayah_id`),
  KEY `idx_employee_name` (`name`),
  CONSTRAINT `fk_employee_department` FOREIGN KEY (`department_id`, `branch_id`)
    REFERENCES `employee_departments` (`id`, `branch_id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `fk_employee_branch` FOREIGN KEY (`branch_id`, `hub_id`, `wilayah_id`)
    REFERENCES `employee_branches` (`id`, `hub_id`, `wilayah_id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `fk_employee_hub` FOREIGN KEY (`hub_id`)
    REFERENCES `loader_hub_kota` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `fk_employee_wilayah` FOREIGN KEY (`wilayah_id`)
    REFERENCES `master_wilayah` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `fk_employee_created_by` FOREIGN KEY (`created_by`)
    REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `fk_employee_updated_by` FOREIGN KEY (`updated_by`)
    REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO `permissions` (`permission_key`, `module`, `feature`, `action`, `description`) VALUES
  ('employee.view', 'employee', 'Access module', 'view', 'Open Data Karyawan and browse employees with their cabang, department, hub and wilayah'),
  ('employee.create', 'employee', 'Create & bulk upload employees', 'create', 'Add one employee or bulk upload the Finance employee file (.xlsx/.csv)'),
  ('employee.edit', 'employee', 'Edit employees', 'edit', 'Change an employee''s NIK, name, cabang and department'),
  ('employee.delete', 'employee', 'Delete employees', 'delete', 'Delete employees'),
  ('employee.manage_master', 'employee', 'Manage cabang & departments', 'manage', 'Map NAMA CABANG to an existing hub/wilayah and manage the departments of each cabang');
