-- 0108: toggleInvoicePaid exact restore (Office audit 2026-12-21 §D.4).
--
-- Marking an invoice paid writes a "__paid_toggle__" auto-payment for the
-- open balance; un-marking deletes it and restores the invoice status.
-- Until now the pre-toggle status was recorded nowhere, so un-marking had
-- to derive the status from the remaining payments — and a genuine draft
-- that was marked paid came back as "sent". The toggle row now carries
-- the status the invoice had immediately before the toggle.
ALTER TABLE `payments` ADD COLUMN `prior_status` text;
