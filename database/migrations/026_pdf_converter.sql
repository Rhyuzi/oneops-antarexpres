-- ============================================================================
-- 026_pdf_converter.sql — module "ZIP PDF → JPG". Requires 007 (permissions).
--
-- One permission, no tables (files are temporary, jobs live in memory). Not
-- granted to any role here: a Super Admin grants it in Access Management
-- (super_admin always has it). Idempotent.
-- MUST stay in sync with server/permissionRegistry.js.
-- ============================================================================

SET NAMES utf8mb4;

INSERT IGNORE INTO `permissions` (`permission_key`, `module`, `feature`, `action`, `description`) VALUES
  ('pdf_converter.view', 'pdf_converter', 'Access module', 'view', 'Open ZIP PDF → JPG, convert the PDF files of a ZIP to JPG and download the result');
