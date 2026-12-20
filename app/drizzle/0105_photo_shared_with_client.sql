-- 0105: F-11 (security audit 2026-12-19) — photos get a dedicated
-- client-portal visibility flag, mirroring job_files.shared_with_client.
-- Before this, the portal keyed photo visibility off exclude_from_social
-- (a social-posting flag), so every internal photo was portal-visible by
-- default. Existing rows keep their current portal behavior: the column
-- defaults to 1 (shared), so photos clients can already see stay visible;
-- the app now defaults NEW uploads to not-shared (addPhoto writes 0) and
-- the contractor opts each photo in from the photo card.
ALTER TABLE `photos` ADD COLUMN `shared_with_client` integer DEFAULT 1 NOT NULL;
