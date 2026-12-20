CREATE TABLE "scheduler_control" (
	"id" text PRIMARY KEY NOT NULL,
	"planner_owner_id" text,
	"planner_epoch" bigint DEFAULT 0 NOT NULL,
	"planner_lease_expires_at" timestamp with time zone,
	"fairness_cursor" text,
	"last_planner_at" timestamp with time zone,
	"last_maintenance_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scheduler_control_singleton_check" CHECK ("scheduler_control"."id" = 'singleton' AND "scheduler_control"."planner_epoch" >= 0)
);
--> statement-breakpoint
CREATE TABLE "scheduler_definitions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"server_id" text NOT NULL,
	"task_type" text NOT NULL,
	"handler_version" integer DEFAULT 1 NOT NULL,
	"input" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"state" text DEFAULT 'ACTIVE' NOT NULL,
	"created_by" text NOT NULL,
	"authority_user_id" text NOT NULL,
	"cadence_kind" text DEFAULT 'INTERVAL' NOT NULL,
	"interval_minutes" integer NOT NULL,
	"time_zone" text DEFAULT 'UTC' NOT NULL,
	"anchor_at" timestamp with time zone NOT NULL,
	"next_nominal_at" timestamp with time zone,
	"high_water_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scheduler_definitions_task_check" CHECK ("scheduler_definitions"."task_type" = 'SERVER_CHECK' AND "scheduler_definitions"."handler_version" = 1),
	CONSTRAINT "scheduler_definitions_state_check" CHECK ("scheduler_definitions"."state" IN ('ACTIVE','PAUSED','SUSPENDED','DELETED')),
	CONSTRAINT "scheduler_definitions_cadence_check" CHECK ("scheduler_definitions"."cadence_kind" = 'INTERVAL' AND "scheduler_definitions"."interval_minutes" BETWEEN 60 AND 10080),
	CONSTRAINT "scheduler_definitions_revision_check" CHECK ("scheduler_definitions"."revision" >= 1)
);
--> statement-breakpoint
CREATE TABLE "scheduler_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_id" text NOT NULL,
	"server_id" text NOT NULL,
	"operation" text NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"input_hash" text NOT NULL,
	"target_id" uuid,
	"result_status" integer,
	"result_body" jsonb,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scheduler_requests_operation_check" CHECK ("scheduler_requests"."operation" IN ('CREATE','RUN_NOW'))
);
--> statement-breakpoint
CREATE TABLE "scheduler_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"schedule_id" uuid NOT NULL,
	"server_id" text NOT NULL,
	"origin" text NOT NULL,
	"definition_revision" integer NOT NULL,
	"task_type" text NOT NULL,
	"handler_version" integer NOT NULL,
	"input_snapshot" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"authority_user_id" text NOT NULL,
	"request_id" uuid,
	"nominal_at" timestamp with time zone NOT NULL,
	"ready_at" timestamp with time zone NOT NULL,
	"start_by" timestamp with time zone NOT NULL,
	"state" text DEFAULT 'QUEUED' NOT NULL,
	"reason" text,
	"result_code" text,
	"result" jsonb,
	"attempts" integer DEFAULT 0 NOT NULL,
	"worker_id" uuid,
	"generation" bigint DEFAULT 0 NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"deadline_at" timestamp with time zone,
	"first_nominal_at" timestamp with time zone,
	"last_nominal_at" timestamp with time zone,
	"missed_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "scheduler_runs_origin_check" CHECK ("scheduler_runs"."origin" IN ('SCHEDULED','MANUAL','MISSED_RANGE')),
	CONSTRAINT "scheduler_runs_state_check" CHECK ("scheduler_runs"."state" IN ('QUEUED','RUNNING','RETRY_WAIT','SUCCEEDED','FAILED','SKIPPED','CANCELLED','AMBIGUOUS','EXPIRED')),
	CONSTRAINT "scheduler_runs_attempts_check" CHECK ("scheduler_runs"."attempts" >= 0 AND "scheduler_runs"."attempts" <= 3 AND "scheduler_runs"."generation" >= 0)
);
--> statement-breakpoint
ALTER TABLE "scheduler_definitions" ADD CONSTRAINT "scheduler_definitions_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduler_runs" ADD CONSTRAINT "scheduler_runs_schedule_id_scheduler_definitions_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."scheduler_definitions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "scheduler_definitions_due_idx" ON "scheduler_definitions" USING btree ("state","next_nominal_at");--> statement-breakpoint
CREATE INDEX "scheduler_definitions_server_idx" ON "scheduler_definitions" USING btree ("server_id","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "scheduler_requests_key_unique" ON "scheduler_requests" USING btree ("actor_id","server_id","operation","idempotency_key");--> statement-breakpoint
CREATE INDEX "scheduler_requests_expiry_idx" ON "scheduler_requests" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "scheduler_runs_scheduled_occurrence_unique" ON "scheduler_runs" USING btree ("schedule_id","nominal_at") WHERE "scheduler_runs"."origin" = 'SCHEDULED';--> statement-breakpoint
CREATE UNIQUE INDEX "scheduler_runs_missed_range_unique" ON "scheduler_runs" USING btree ("schedule_id","first_nominal_at") WHERE "scheduler_runs"."origin" = 'MISSED_RANGE';--> statement-breakpoint
CREATE UNIQUE INDEX "scheduler_runs_one_scheduled_outstanding" ON "scheduler_runs" USING btree ("schedule_id") WHERE "scheduler_runs"."origin" = 'SCHEDULED' AND "scheduler_runs"."state" IN ('QUEUED','RETRY_WAIT','RUNNING');--> statement-breakpoint
CREATE UNIQUE INDEX "scheduler_runs_one_manual_outstanding" ON "scheduler_runs" USING btree ("schedule_id") WHERE "scheduler_runs"."origin" = 'MANUAL' AND "scheduler_runs"."state" IN ('QUEUED','RETRY_WAIT','RUNNING');--> statement-breakpoint
CREATE UNIQUE INDEX "scheduler_runs_one_running_per_server" ON "scheduler_runs" USING btree ("server_id") WHERE "scheduler_runs"."state" = 'RUNNING';--> statement-breakpoint
CREATE INDEX "scheduler_runs_ready_idx" ON "scheduler_runs" USING btree ("ready_at","nominal_at","id");--> statement-breakpoint
CREATE INDEX "scheduler_runs_lease_idx" ON "scheduler_runs" USING btree ("lease_expires_at");--> statement-breakpoint
CREATE INDEX "scheduler_runs_history_idx" ON "scheduler_runs" USING btree ("schedule_id","created_at","id");--> statement-breakpoint
CREATE INDEX "scheduler_runs_finished_idx" ON "scheduler_runs" USING btree ("finished_at");
INSERT INTO "scheduler_control" ("id") VALUES ('singleton') ON CONFLICT ("id") DO NOTHING;
