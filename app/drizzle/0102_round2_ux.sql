-- 0102: Round 2 UX (Danny 2026-12-16, from the demo-account seeding pass).
--   documents.status — 'signed' for every document created through the
--     sign-and-save flow (all existing rows), 'draft' for a contract /
--     change order saved from the new Save draft action before any
--     signature exists. Signing a draft flips it to 'signed'.
--   settings.services — the company's dedicated Services line, edited
--     alongside the rest of the company profile (previously services
--     only existed as free text inside the profile description).
ALTER TABLE `documents` ADD COLUMN `status` text NOT NULL DEFAULT 'signed';
--> statement-breakpoint
ALTER TABLE `settings` ADD COLUMN `services` text NOT NULL DEFAULT '';
