-- 0107: F-41 + F-21 (security audit 2026-12-19).
--
-- F-41: settings had NO unique index on company_id — two concurrent
-- first saves could create duplicate settings rows for one company,
-- after which the many .limit(1) readers (portal company block, Pay
-- Now, Connect lookup) read nondeterministically. Dedupe first: the
-- readers take .limit(1) with no ORDER BY, which in practice returns
-- the lowest-id row for a company, so that is the row kept; every
-- other row for the company is deleted. Then the unique index makes
-- duplicates impossible and first-save becomes an upsert.
DELETE FROM `settings` WHERE `id` NOT IN (SELECT MIN(`id`) FROM `settings` GROUP BY `company_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `settings_company_id_unique` ON `settings` (`company_id`);
--> statement-breakpoint
-- F-21: email joins the send-cap system — per-user email cap override
-- column on send_caps (send_usage.channel is plain text, no CHECK, so
-- the "email" channel needs no DDL there).
ALTER TABLE `send_caps` ADD COLUMN `max_email_per_day` integer NOT NULL DEFAULT 2000;
--> statement-breakpoint
-- F-21: one "email me a signed copy" send per address per document
-- link — the record table behind the restriction in
-- emailDocumentLinkSignedCopy.
CREATE TABLE `doc_link_email_sends` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `link_id` integer NOT NULL REFERENCES `document_links`(`id`) ON DELETE cascade,
  `email` text NOT NULL,
  `sent_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `doc_link_email_sends_link_email_unique` ON `doc_link_email_sends` (`link_id`, `email`);
