-- Rollback of 028_leader_hub_scope.sql: drops the per-account scan scope and
-- the leader hub role (its users keep their other roles; a user with only
-- leader hub is left without a role).
SET NAMES utf8mb4;
DROP TABLE IF EXISTS `user_scan_scope`;
DELETE FROM `roles` WHERE `name` = 'leader_hub';
