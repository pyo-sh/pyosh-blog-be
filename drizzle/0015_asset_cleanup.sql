ALTER TABLE asset_tb ADD COLUMN cleanup_claimed boolean NOT NULL DEFAULT false;
--> statement-breakpoint
CREATE TABLE asset_cleanup_run_tb (
  id int PRIMARY KEY,
  completed_day varchar(10) NOT NULL
);
