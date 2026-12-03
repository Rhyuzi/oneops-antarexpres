-- ============================================================================
-- 022_employee_payment_hold.sql — Hold Pembayaran karyawan (bermasalah / fraud).
-- Requires 001 (users), 007 (permissions) and 020 (employees).
--
-- employee_payment_holds   history of payment holds per employee
--   category      fraud | operational | finance | other
--   reason        why the payments are held (required)
--   held_by / held_at          who placed the hold, when
--   released_by / released_at / release_note   who lifted it, when, why
--   active_employee_id (generated) = employee_id while the hold is active,
--   NULL once released → UNIQUE: at most ONE active hold per employee.
--
-- While an employee has an active hold EVERY payment is held: the payment
-- recap (Finance export) never lists the employee under "Siap Dibayar", and
-- server/employees/paymentHold.js assertPayable() refuses them for any payment
-- flow. Only a user with employee.payment_hold can place / release a hold.
-- An employee with an active hold cannot be deleted (release it first).
--
-- Permissions (MUST stay in sync with server/permissionRegistry.js):
--   employee.payment_hold    place and release payment holds
--   employee.payment_recap   payment recap (bank accounts, payable / held) + export
-- The HOLD badge itself only needs employee.view.
-- Idempotent (MariaDB 10.3+ / MySQL 8).
-- ============================================================================

SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS `employee_payment_holds` (
  `id`                  INT UNSIGNED  NOT NULL AUTO_INCREMENT,
  `employee_id`         INT UNSIGNED  NOT NULL,
  `category`            VARCHAR(20)   NOT NULL COMMENT 'fraud | operational | finance | other',
  `reason`              VARCHAR(1000) NOT NULL,
  `held_by`             INT UNSIGNED  NULL DEFAULT NULL,
  `held_at`             DATETIME      NOT NULL,
  `released_by`         INT UNSIGNED  NULL DEFAULT NULL,
  `released_at`         DATETIME      NULL DEFAULT NULL,
  `release_note`        VARCHAR(1000) NULL DEFAULT NULL,
  `active_employee_id`  INT UNSIGNED  AS (IF(`released_at` IS NULL, `employee_id`, NULL)) PERSISTENT,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_employee_payment_hold_active` (`active_employee_id`),
  KEY `idx_employee_payment_hold_employee` (`employee_id`, `held_at`),
  CONSTRAINT `chk_employee_payment_hold_category` CHECK (`category` IN ('fraud', 'operational', 'finance', 'other')),
  CONSTRAINT `fk_employee_payment_hold_employee` FOREIGN KEY (`employee_id`)
    REFERENCES `employees` (`id`) ON DELETE CASCADE ON UPDATE RESTRICT, -- RESTRICT: MariaDB forbids generated columns over a CASCADE column
  CONSTRAINT `fk_employee_payment_hold_held_by` FOREIGN KEY (`held_by`)
    REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `fk_employee_payment_hold_released_by` FOREIGN KEY (`released_by`)
    REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO `permissions` (`permission_key`, `module`, `feature`, `action`, `description`) VALUES
  ('employee.payment_hold', 'employee', 'Hold employee payments', 'manage', 'Place or release a payment hold (fraud / problem); held employees are blocked from every payment'),
  ('employee.payment_recap', 'employee', 'Payment recap', 'export', 'See and download the payment recap: payable employees with bank accounts, held and incomplete ones');
