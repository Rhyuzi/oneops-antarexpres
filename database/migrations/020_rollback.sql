-- Rollback of 020_employees.sql — DELETES every employee, department and cabang mapping.
SET NAMES utf8mb4;

DROP TABLE IF EXISTS `employees`;
DROP TABLE IF EXISTS `employee_departments`;
DROP TABLE IF EXISTS `employee_branches`;

DELETE FROM `role_permissions`
 WHERE `permission_id` IN (SELECT `id` FROM (SELECT `id` FROM `permissions` WHERE `permission_key` IN ('employee.view', 'employee.create', 'employee.edit', 'employee.delete', 'employee.manage_master')) AS x);
DELETE FROM `permissions` WHERE `permission_key` IN ('employee.view', 'employee.create', 'employee.edit', 'employee.delete', 'employee.manage_master');
