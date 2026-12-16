-- 0103: Terms of Service versioned acceptance (Danny 2026-12-16).
--   auth_users.terms_version / terms_accepted_at — NULL for every
--   existing account (they accepted the pre-versioning terms, effective
--   September 26, 2026) so the client shows them the one-time "terms
--   updated" notice; new signups are stamped with the current version
--   (1.1, effective December 16, 2026) at creation, and the
--   acceptTermsOfService action records acceptance for existing users.
ALTER TABLE `auth_users` ADD COLUMN `terms_accepted_at` integer;
--> statement-breakpoint
ALTER TABLE `auth_users` ADD COLUMN `terms_version` text;
