-- Keep the UTC wall time serialized by Drizzle under the previous writer's
-- session timezone. Run with the same MySQL default as the old writers.
ALTER TABLE asset_tb MODIFY expires_at DATETIME NULL, ADD COLUMN cleanup_claimed boolean NOT NULL DEFAULT false;
--> statement-breakpoint
CREATE TABLE asset_cleanup_run_tb (
  id int PRIMARY KEY,
  completed_day varchar(10) NOT NULL
);
