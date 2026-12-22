ALTER TABLE "scheduler_definitions" DROP CONSTRAINT "scheduler_definitions_time_zone_check";
--> statement-breakpoint
ALTER TABLE "scheduler_definitions" ADD CONSTRAINT "scheduler_definitions_time_zone_check" CHECK ("scheduler_definitions"."time_zone" = 'UTC' OR "scheduler_definitions"."time_zone" ~ '^[A-Za-z]+(/[A-Za-z0-9_+-]+)+$');
