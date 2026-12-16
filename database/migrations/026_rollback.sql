-- Rollback of 026_pdf_converter.sql
SET NAMES utf8mb4;

DELETE FROM `role_permissions`
 WHERE `permission_id` IN (SELECT `id` FROM (SELECT `id` FROM `permissions` WHERE `permission_key` = 'pdf_converter.view') AS x);
DELETE FROM `permissions` WHERE `permission_key` = 'pdf_converter.view';
