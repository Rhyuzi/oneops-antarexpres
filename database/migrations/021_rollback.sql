-- Rollback of 021_employee_details.sql — DELETES every submitted employee detail
-- (the KTP / KK files stay in Data Warrior).
SET NAMES utf8mb4;

DROP TABLE IF EXISTS `employee_details`;

DELETE FROM `role_permissions`
 WHERE `permission_id` IN (SELECT `id` FROM (SELECT `id` FROM `permissions` WHERE `permission_key` = 'employee.view_detail') AS x);
DELETE FROM `permissions` WHERE `permission_key` = 'employee.view_detail';
