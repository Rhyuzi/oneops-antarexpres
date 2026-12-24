-- Rollback of 032_volume_analyzer.sql (also removes an earlier draft of it):
-- drops the analyzer tables (aggregates only — no source data is lost) and the
-- volume.* permissions with their grants.
SET NAMES utf8mb4;
DROP TABLE IF EXISTS `volume_presets`;
DROP TABLE IF EXISTS `volume_jobs`;
DROP TABLE IF EXISTS `volume_settings`;
DROP TABLE IF EXISTS `volume_aggregates`;
DROP TABLE IF EXISTS `volume_snapshots`;
DELETE rp FROM `role_permissions` rp
  JOIN `permissions` p ON p.id = rp.permission_id
 WHERE p.`permission_key` LIKE 'volume.%';
DELETE FROM `permissions` WHERE `permission_key` LIKE 'volume.%';
