ALTER TABLE "scheduler_definitions" DROP CONSTRAINT "scheduler_definitions_task_check";--> statement-breakpoint
ALTER TABLE "scheduler_runs" DROP CONSTRAINT "scheduler_runs_state_check";--> statement-breakpoint
DROP INDEX "scheduler_runs_one_scheduled_outstanding";--> statement-breakpoint
DROP INDEX "scheduler_runs_one_manual_outstanding";--> statement-breakpoint
DROP INDEX "scheduler_runs_one_running_per_server";--> statement-breakpoint
ALTER TABLE "scheduler_runs" ADD COLUMN "scheduled_backup_id" uuid;--> statement-breakpoint
ALTER TABLE "scheduler_runs" ADD COLUMN "dispatch_permit_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "scheduler_runs" ADD COLUMN "domain_deadline_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "scheduler_runs" ADD COLUMN "backup_admitted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "scheduler_runs" ADD CONSTRAINT "scheduler_runs_scheduled_backup_id_server_backups_id_fk" FOREIGN KEY ("scheduled_backup_id") REFERENCES "public"."server_backups"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "scheduler_definitions_one_backup" ON "scheduler_definitions" USING btree ("task_type") WHERE "scheduler_definitions"."task_type" = 'SERVER_BACKUP' AND "scheduler_definitions"."state" <> 'DELETED';--> statement-breakpoint
CREATE INDEX "scheduler_runs_backup_admission_idx" ON "scheduler_runs" USING btree ("server_id","backup_admitted_at") WHERE "scheduler_runs"."task_type" = 'SERVER_BACKUP' AND "scheduler_runs"."backup_admitted_at" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "scheduler_runs_one_scheduled_outstanding" ON "scheduler_runs" USING btree ("schedule_id") WHERE "scheduler_runs"."origin" = 'SCHEDULED' AND "scheduler_runs"."state" IN ('QUEUED','RETRY_WAIT','RUNNING','AWAITING_DOMAIN');--> statement-breakpoint
CREATE UNIQUE INDEX "scheduler_runs_one_manual_outstanding" ON "scheduler_runs" USING btree ("schedule_id") WHERE "scheduler_runs"."origin" = 'MANUAL' AND "scheduler_runs"."state" IN ('QUEUED','RETRY_WAIT','RUNNING','AWAITING_DOMAIN');--> statement-breakpoint
CREATE UNIQUE INDEX "scheduler_runs_one_running_per_server" ON "scheduler_runs" USING btree ("server_id") WHERE "scheduler_runs"."state" IN ('RUNNING','AWAITING_DOMAIN');--> statement-breakpoint
ALTER TABLE "scheduler_definitions" ADD CONSTRAINT "scheduler_definitions_task_check" CHECK ((("scheduler_definitions"."task_type" = 'SERVER_CHECK' AND "scheduler_definitions"."interval_minutes" BETWEEN 60 AND 10080) OR ("scheduler_definitions"."task_type" = 'SERVER_BACKUP' AND "scheduler_definitions"."interval_minutes" BETWEEN 1440 AND 10080)) AND "scheduler_definitions"."handler_version" = 1);--> statement-breakpoint
ALTER TABLE "scheduler_runs" ADD CONSTRAINT "scheduler_runs_permit_state_check" CHECK (("scheduler_runs"."state" = 'AWAITING_DOMAIN' AND "scheduler_runs"."dispatch_permit_at" IS NOT NULL) OR ("scheduler_runs"."state" <> 'AWAITING_DOMAIN' AND ("scheduler_runs"."dispatch_permit_at" IS NULL OR "scheduler_runs"."state" IN ('AMBIGUOUS','SUCCEEDED','FAILED','SKIPPED','CANCELLED'))));--> statement-breakpoint
ALTER TABLE "scheduler_runs" ADD CONSTRAINT "scheduler_runs_backup_link_check" CHECK ("scheduler_runs"."state" <> 'AWAITING_DOMAIN' OR "scheduler_runs"."scheduled_backup_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "scheduler_runs" ADD CONSTRAINT "scheduler_runs_state_check" CHECK ("scheduler_runs"."state" IN ('QUEUED','RUNNING','AWAITING_DOMAIN','RETRY_WAIT','SUCCEEDED','FAILED','SKIPPED','CANCELLED','AMBIGUOUS','EXPIRED'));
