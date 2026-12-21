CREATE TABLE `post_asset_tb` (
  `post_id` int NOT NULL,
  `asset_id` int NOT NULL,
  CONSTRAINT `post_asset_tb_post_id_asset_id_pk` PRIMARY KEY (`post_id`, `asset_id`),
  CONSTRAINT `post_asset_tb_post_id_post_tb_id_fk` FOREIGN KEY (`post_id`) REFERENCES `post_tb` (`id`) ON DELETE CASCADE,
  CONSTRAINT `post_asset_tb_asset_id_asset_tb_id_fk` FOREIGN KEY (`asset_id`) REFERENCES `asset_tb` (`id`) ON DELETE CASCADE,
  INDEX `post_asset_asset_idx` (`asset_id`)
);
