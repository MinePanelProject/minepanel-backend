CREATE TYPE "public"."backup_status" AS ENUM('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'AMBIGUOUS');--> statement-breakpoint
CREATE TABLE "server_backups" (
	"id" uuid PRIMARY KEY NOT NULL,
	"server_id" text NOT NULL,
	"actor_id" text NOT NULL,
	"request_id" text,
	"idempotency_key" uuid NOT NULL,
	"container_id_at_claim" text,
	"minecraft_version_at_claim" text NOT NULL,
	"archive_budget_bytes" bigint NOT NULL,
	"status" "backup_status" NOT NULL,
	"deadline_at" timestamp with time zone NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"archive_bytes" bigint,
	"source_bytes" bigint,
	"largest_file_bytes" bigint,
	"entry_count" integer,
	"archive_sha256" text,
	"manifest_key" text,
	"manifest_sha256" text,
	"error_code" text
);
--> statement-breakpoint
ALTER TABLE "server_backups" ADD CONSTRAINT "server_backups_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "server_backups_idempotency_idx" ON "server_backups" USING btree ("server_id","actor_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "server_backups_server_created_idx" ON "server_backups" USING btree ("server_id","created_at","id");--> statement-breakpoint
CREATE INDEX "server_backups_status_idx" ON "server_backups" USING btree ("status");
--> statement-breakpoint
CREATE UNIQUE INDEX "server_backups_host_slot_idx" ON "server_backups" ((true)) WHERE "status" IN ('PENDING','RUNNING','AMBIGUOUS');--> statement-breakpoint
ALTER TABLE "server_backups" ADD CONSTRAINT "server_backups_budget_nonnegative_check" CHECK ("archive_budget_bytes" >= 0);--> statement-breakpoint
ALTER TABLE "server_backups" ADD CONSTRAINT "server_backups_counters_nonnegative_check" CHECK (("archive_bytes" IS NULL OR "archive_bytes" >= 0) AND ("source_bytes" IS NULL OR "source_bytes" >= 0) AND ("largest_file_bytes" IS NULL OR "largest_file_bytes" >= 0) AND ("entry_count" IS NULL OR "entry_count" >= 0));