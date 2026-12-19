CREATE TYPE "public"."restore_phase" AS ENUM('ADMITTED', 'EXTRACTING', 'STAGED', 'EXCHANGE_INTENT', 'SWAPPED', 'START_INTENT', 'VERIFYING', 'BOOT_PROVED', 'SUCCEEDED', 'FAILED', 'AMBIGUOUS', 'NEEDS_ROLLBACK', 'ROLLED_BACK');--> statement-breakpoint
CREATE TYPE "public"."restore_status" AS ENUM('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'AMBIGUOUS', 'NEEDS_ROLLBACK', 'ROLLED_BACK');--> statement-breakpoint
CREATE TABLE "server_restores" (
	"id" uuid PRIMARY KEY NOT NULL,
	"server_id" text NOT NULL,
	"backup_id" uuid NOT NULL,
	"actor_id" text NOT NULL,
	"request_id" text,
	"idempotency_key" uuid NOT NULL,
	"backup_manifest_sha256" text NOT NULL,
	"backup_archive_sha256" text NOT NULL,
	"backup_archive_bytes" bigint NOT NULL,
	"captured_container_id" text,
	"captured_target_generation" text,
	"stage_slot_id" uuid NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"phase" "restore_phase" NOT NULL,
	"status" "restore_status" NOT NULL,
	"deadline_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"intent_id" uuid,
	"result_id" uuid,
	"error_code" text,
	CONSTRAINT "server_restores_attempts_nonnegative_check" CHECK ("server_restores"."attempts" >= 0),
	CONSTRAINT "server_restores_counters_nonnegative_check" CHECK ("server_restores"."backup_archive_bytes" >= 0 AND ("server_restores"."error_code" IS NULL OR length("server_restores"."error_code") <= 64))
);
--> statement-breakpoint
ALTER TABLE "server_restores" ADD CONSTRAINT "server_restores_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_restores" ADD CONSTRAINT "server_restores_backup_id_server_backups_id_fk" FOREIGN KEY ("backup_id") REFERENCES "public"."server_backups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "server_restores_idempotency_idx" ON "server_restores" USING btree ("server_id","actor_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "server_restores_server_status_idx" ON "server_restores" USING btree ("server_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "server_restores_host_slot_idx" ON "server_restores" USING btree ((true)) WHERE "server_restores"."status" IN ('PENDING', 'RUNNING', 'AMBIGUOUS', 'NEEDS_ROLLBACK');--> statement-breakpoint
COMMENT ON INDEX "server_restores_host_slot_idx" IS 'One active restore row per table only; cross-table backup/restore admission is enforced by both application admissions under lockLifecycle(7332).';--> statement-breakpoint
COMMENT ON TABLE "server_restores" IS 'Restore operations; the partial singleton is per table, not across server_backups and server_restores.';--> statement-breakpoint
