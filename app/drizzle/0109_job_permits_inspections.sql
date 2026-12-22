-- 0109: Permit & inspection tracker (Office build round 2026-12-21,
-- audit feature #10). Jobs had no permit/jurisdiction/inspection fields
-- at all; these two tables hang off the job (inspections also hang off
-- their permit) and are served by listJobPermits / saveJobPermit /
-- deleteJobPermit / saveJobInspection / deleteJobInspection.
CREATE TABLE `job_permits` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `company_id` integer NOT NULL DEFAULT 1,
  `job_id` integer NOT NULL REFERENCES `jobs`(`id`) ON DELETE CASCADE,
  `permit_number` text NOT NULL DEFAULT '',
  `jurisdiction` text NOT NULL DEFAULT '',
  `kind` text NOT NULL DEFAULT '',
  `status` text NOT NULL DEFAULT 'applied',
  `applied_date` text NOT NULL DEFAULT '',
  `issued_date` text NOT NULL DEFAULT '',
  `expiry_date` text NOT NULL DEFAULT '',
  `notes` text NOT NULL DEFAULT '',
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `job_permits_job_idx` ON `job_permits` (`job_id`);
--> statement-breakpoint
CREATE TABLE `job_inspections` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `company_id` integer NOT NULL DEFAULT 1,
  `permit_id` integer NOT NULL REFERENCES `job_permits`(`id`) ON DELETE CASCADE,
  `job_id` integer NOT NULL REFERENCES `jobs`(`id`) ON DELETE CASCADE,
  `name` text NOT NULL DEFAULT '',
  `status` text NOT NULL DEFAULT 'scheduled',
  `scheduled_date` text NOT NULL DEFAULT '',
  `completed_date` text NOT NULL DEFAULT '',
  `notes` text NOT NULL DEFAULT '',
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `job_inspections_permit_idx` ON `job_inspections` (`permit_id`);
--> statement-breakpoint
CREATE INDEX `job_inspections_job_idx` ON `job_inspections` (`job_id`);
