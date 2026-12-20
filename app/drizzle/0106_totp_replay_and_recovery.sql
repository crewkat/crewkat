-- 0106: F-39 (security audit 2026-12-19) — TOTP replay protection and
-- recovery codes. last_used_step records the highest TOTP time-step a
-- login has consumed (a code at or below it is a replay); recovery
-- codes are stored only as SHA-256 hashes (JSON array), shown once in
-- plaintext at enrollment.
ALTER TABLE `admin_totp_secrets` ADD COLUMN `last_used_step` integer;
--> statement-breakpoint
ALTER TABLE `admin_totp_secrets` ADD COLUMN `recovery_code_hashes` text;
