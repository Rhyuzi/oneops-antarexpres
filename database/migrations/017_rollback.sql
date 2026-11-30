-- ============================================================================
-- 017_rollback.sql — ROLLBACK of 017_storage_delete_approval.sql
-- The approval queue, notifications and every "approval required" setting are
-- lost. Pending requests are dropped without deleting anything.
-- ============================================================================

SET NAMES utf8mb4;

DROP TABLE IF EXISTS `storage_notifications`;
DROP TABLE IF EXISTS `storage_delete_requests`;
ALTER TABLE `storage_files` DROP COLUMN IF EXISTS `delete_approval`;
ALTER TABLE `storage_folders` DROP COLUMN IF EXISTS `delete_approval`;
