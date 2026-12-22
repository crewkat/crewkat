-- 0110: Bid Board FK repair (Office audit 2026-12-21 §D.5).
--
-- Migration 0053 created bid_board_items.request_id as a foreign key to
-- marketplace_requests(id). Migration 0066 unified marketplace requests
-- into marketplace_listings and DROPPED marketplace_requests — but it
-- never rebuilt bid_board_items, so the table's DDL still references a
-- table that no longer exists. With PRAGMA foreign_keys = ON (which
-- server.mjs sets at boot), EVERY insert into bid_board_items fails
-- with "no such table: main.marketplace_requests" — even inserts with
-- request_id NULL. The drizzle schema has pointed request_id at
-- marketplace_listings all along; this rebuild makes the database
-- match it.
--
-- Rebuild pattern: create the corrected table, copy rows (guarding
-- both listing references against dangling ids, which can exist on
-- databases that were ever written with FK enforcement off), drop the
-- old table, rename, recreate the index.
CREATE TABLE `bid_board_items_new` (
  `id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  `company_id` INTEGER NOT NULL DEFAULT 1,
  `user_id` INTEGER NOT NULL,
  `listing_id` INTEGER REFERENCES `marketplace_listings`(`id`) ON DELETE SET NULL,
  `request_id` INTEGER REFERENCES `marketplace_listings`(`id`) ON DELETE SET NULL,
  `title` TEXT NOT NULL,
  `stage` TEXT NOT NULL DEFAULT 'interested',
  `due_date` TEXT NOT NULL DEFAULT '',
  `remind_at` INTEGER,
  `notes` TEXT NOT NULL DEFAULT '',
  `created_at` INTEGER NOT NULL,
  `updated_at` INTEGER NOT NULL
);
--> statement-breakpoint
INSERT INTO `bid_board_items_new` (`id`, `company_id`, `user_id`, `listing_id`, `request_id`, `title`, `stage`, `due_date`, `remind_at`, `notes`, `created_at`, `updated_at`)
SELECT `id`, `company_id`, `user_id`,
  CASE WHEN `listing_id` IN (SELECT `id` FROM `marketplace_listings`) THEN `listing_id` ELSE NULL END,
  CASE WHEN `request_id` IN (SELECT `id` FROM `marketplace_listings`) THEN `request_id` ELSE NULL END,
  `title`, `stage`, `due_date`, `remind_at`, `notes`, `created_at`, `updated_at`
FROM `bid_board_items`;
--> statement-breakpoint
DROP TABLE `bid_board_items`;
--> statement-breakpoint
ALTER TABLE `bid_board_items_new` RENAME TO `bid_board_items`;
--> statement-breakpoint
CREATE INDEX `bid_board_items_user_idx` ON `bid_board_items` (`user_id`);
