-- Migration 0031 replaces scheduler_definitions_time_zone_check with a broader IANA timezone CHECK.
-- DROP/ADD CONSTRAINT briefly takes ACCESS EXCLUSIVE on scheduler_definitions. Apply in low traffic
-- or behind the scheduler enable gate. No data rewrite; existing grants and roles are unaffected.
ALTER TABLE "scheduler_definitions" DROP CONSTRAINT "scheduler_definitions_time_zone_check";
--> statement-breakpoint
ALTER TABLE "scheduler_definitions" ADD CONSTRAINT "scheduler_definitions_time_zone_check" CHECK ("scheduler_definitions"."time_zone" = 'UTC' OR "scheduler_definitions"."time_zone" ~ '^[A-Za-z]+(/[A-Za-z0-9_+-]+)+$');
