ALTER TABLE "scheduler_runs" DROP CONSTRAINT "scheduler_runs_task_check";--> statement-breakpoint
ALTER TABLE "scheduler_runs" ADD CONSTRAINT "scheduler_runs_task_check" CHECK ("scheduler_runs"."task_type" IN ('SERVER_CHECK','SERVER_BACKUP') AND "scheduler_runs"."handler_version" = 1);--> statement-breakpoint
DROP INDEX "scheduler_runs_one_scheduled_outstanding";--> statement-breakpoint
DROP INDEX "scheduler_runs_one_manual_outstanding";--> statement-breakpoint
DROP INDEX "scheduler_runs_one_running_per_server";--> statement-breakpoint
CREATE UNIQUE INDEX "scheduler_runs_one_scheduled_outstanding" ON "scheduler_runs" USING btree ("schedule_id") WHERE "scheduler_runs"."origin" = 'SCHEDULED' AND "scheduler_runs"."state" IN ('QUEUED','RETRY_WAIT','RUNNING','AWAITING_DOMAIN','AMBIGUOUS');--> statement-breakpoint
CREATE UNIQUE INDEX "scheduler_runs_one_manual_outstanding" ON "scheduler_runs" USING btree ("schedule_id") WHERE "scheduler_runs"."origin" = 'MANUAL' AND "scheduler_runs"."state" IN ('QUEUED','RETRY_WAIT','RUNNING','AWAITING_DOMAIN','AMBIGUOUS');--> statement-breakpoint
CREATE UNIQUE INDEX "scheduler_runs_one_running_per_server" ON "scheduler_runs" USING btree ("server_id") WHERE "scheduler_runs"."state" IN ('RUNNING','AWAITING_DOMAIN','AMBIGUOUS');--> statement-breakpoint
ALTER TABLE "scheduler_runs" DROP CONSTRAINT "scheduler_runs_permit_state_check";--> statement-breakpoint
ALTER TABLE "scheduler_runs" ADD CONSTRAINT "scheduler_runs_permit_state_check" CHECK (("scheduler_runs"."state" = 'AWAITING_DOMAIN' AND "scheduler_runs"."dispatch_permit_at" IS NOT NULL) OR ("scheduler_runs"."state" <> 'AWAITING_DOMAIN' AND ("scheduler_runs"."dispatch_permit_at" IS NULL OR "scheduler_runs"."state" IN ('AMBIGUOUS','SUCCEEDED','FAILED','SKIPPED','CANCELLED'))));
