-- Rollback of 023_ops_sla_check.sql — DELETES every checking list and the imported resi data.
SET NAMES utf8mb4;

DROP TABLE IF EXISTS `ops_session_items`;
DROP TABLE IF EXISTS `ops_sessions`;
DROP TABLE IF EXISTS `ops_resi`;
DROP TABLE IF EXISTS `ops_imports`;

DELETE FROM `role_permissions`
 WHERE `permission_id` IN (SELECT `id` FROM (SELECT `id` FROM `permissions` WHERE `permission_key` IN ('ops.view', 'ops.check', 'ops.import')) AS x);
DELETE FROM `permissions` WHERE `permission_key` IN ('ops.view', 'ops.check', 'ops.import');
