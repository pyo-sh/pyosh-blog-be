-- Fail atomically on duplicate canonical keys or unsupported legacy storage mappings.
ALTER TABLE `asset_tb`
  ADD `retention_status` enum('permanent','reserved','temporary','deleting','deleted') NOT NULL DEFAULT 'permanent',
  ADD `expires_at` timestamp NULL,
  ADD `upload_admin_id` int,
  ADD `attachment_id` varchar(36),
  ADD `upload_digest` varchar(64),
  ADD UNIQUE INDEX `asset_storage_key_idx` (`storage_key`),
  ADD UNIQUE INDEX `asset_attachment_idx` (`upload_admin_id`, `attachment_id`),
  ADD INDEX `asset_retention_idx` (`retention_status`, `expires_at`, `created_at`),
  ADD CONSTRAINT `asset_local_storage_check` CHECK (`storage_provider` = 'local' AND LENGTH(`storage_key`) > 0 AND LOCATE(CHAR(92), `storage_key`) = 0
    AND LEFT(`storage_key`, 1) <> '/' AND RIGHT(`storage_key`, 1) <> '/'
    AND LOCATE('//', `storage_key`) = 0
    AND LOCATE('/./', CONCAT('/', `storage_key`, '/')) = 0
    AND LOCATE('..', `storage_key`) = 0);
