-- Rollback of 022_employee_payment_hold.sql — DELETES the payment hold history.
SET NAMES utf8mb4;

DROP TABLE IF EXISTS `employee_payment_holds`;

DELETE FROM `role_permissions`
 WHERE `permission_id` IN (SELECT `id` FROM (SELECT `id` FROM `permissions` WHERE `permission_key` IN ('employee.payment_hold', 'employee.payment_recap')) AS x);
DELETE FROM `permissions` WHERE `permission_key` IN ('employee.payment_hold', 'employee.payment_recap');
