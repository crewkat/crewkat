-- 0104: Google Play lifetime purchase (founding member, one-time product).
--   auth_users.play_lifetime_purchase_token / play_lifetime_order_id —
--   NULL unless premium was granted by a verified Play one-time product
--   purchase (PLAY_LIFETIME_SKU, default crewkat_premium_lifetime).
--   Kept separate from play_purchase_token (the subscription token): a
--   lifetime token is verified through purchases.products.get, never the
--   subscriptions API, and a subscription refresh must never downgrade a
--   verified lifetime owner.
ALTER TABLE `auth_users` ADD COLUMN `play_lifetime_purchase_token` text;
--> statement-breakpoint
ALTER TABLE `auth_users` ADD COLUMN `play_lifetime_order_id` text;
