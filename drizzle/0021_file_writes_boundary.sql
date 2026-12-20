CREATE TABLE "server_file_enrollment" (
	"id" text PRIMARY KEY NOT NULL,
	"server_id" text NOT NULL,
	"workspace_identity" text NOT NULL,
	"profile" text DEFAULT 'files-v1' NOT NULL,
	"state" text DEFAULT 'ACTIVE' NOT NULL,
	"epoch" integer DEFAULT 1 NOT NULL,
	"enrolled_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp with time zone,
	CONSTRAINT "server_file_enrollment_server_id_unique" UNIQUE("server_id"),
	CONSTRAINT "server_file_enrollment_singleton_check" CHECK ("server_file_enrollment"."id" = 'singleton' AND "server_file_enrollment"."epoch" >= 1 AND "server_file_enrollment"."state" IN ('ACTIVE','RETIRED')),
	CONSTRAINT "server_file_enrollment_workspace_check" CHECK ("server_file_enrollment"."workspace_identity" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' AND "server_file_enrollment"."profile" = 'files-v1')
);
--> statement-breakpoint
CREATE TABLE "server_file_operations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"server_id" text NOT NULL,
	"actor_id" text NOT NULL,
	"request_id" text,
	"idempotency_key" uuid NOT NULL,
	"name" varchar(67) NOT NULL,
	"kind" text NOT NULL,
	"expected_etag" text,
	"expected_absent" boolean DEFAULT false NOT NULL,
	"captured_server_id" text NOT NULL,
	"captured_container_id" text,
	"captured_workspace" text NOT NULL,
	"captured_proof" text,
	"epoch" integer NOT NULL,
	"stage_digest" text,
	"stage_count" bigint,
	"state" text DEFAULT 'ADMITTED' NOT NULL,
	"reason" text,
	"generation" bigint DEFAULT 0 NOT NULL,
	"deadline_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "server_file_operations_kind_check" CHECK ("server_file_operations"."kind" IN ('CREATE','REPLACE','DELETE')),
	CONSTRAINT "server_file_operations_state_check" CHECK ("server_file_operations"."state" IN ('ADMITTED','STAGED','PUBLISH_INTENT','RUNNING','SUCCEEDED','FAILED','SKIPPED','CANCELLED','AMBIGUOUS')),
	CONSTRAINT "server_file_operations_name_check" CHECK ("server_file_operations"."name" ~ '^[a-z0-9][a-z0-9_-]{0,62}.(txt|json)$'),
	CONSTRAINT "server_file_operations_epoch_check" CHECK ("server_file_operations"."epoch" >= 1 AND "server_file_operations"."generation" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "server_file_operations_idempotency_unique" ON "server_file_operations" USING btree ("server_id","actor_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "server_file_operations_one_active" ON "server_file_operations" USING btree ("server_id") WHERE "server_file_operations"."state" IN ('ADMITTED','STAGED','PUBLISH_INTENT','RUNNING','AMBIGUOUS');--> statement-breakpoint
CREATE INDEX "server_file_operations_history_idx" ON "server_file_operations" USING btree ("server_id","created_at","id");--> statement-breakpoint
CREATE INDEX "server_file_operations_expiry_idx" ON "server_file_operations" USING btree ("finished_at");