ALTER TABLE "scheduler_definitions" DROP CONSTRAINT "scheduler_definitions_server_id_servers_id_fk";
--> statement-breakpoint
ALTER TABLE "scheduler_runs" DROP CONSTRAINT "scheduler_runs_schedule_id_scheduler_definitions_id_fk";
--> statement-breakpoint
ALTER TABLE "scheduler_runs" ADD CONSTRAINT "scheduler_runs_task_check" CHECK ("scheduler_runs"."task_type" = 'SERVER_CHECK' AND "scheduler_runs"."handler_version" = 1);--> statement-breakpoint
ALTER TABLE "scheduler_definitions" ADD CONSTRAINT "scheduler_definitions_time_zone_check" CHECK ("scheduler_definitions"."time_zone" = 'UTC' OR "scheduler_definitions"."time_zone" ~ '^[A-Za-z]+/[A-Za-z_]+$');
