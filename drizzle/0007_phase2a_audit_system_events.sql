CREATE TYPE "public"."actor_type" AS ENUM('USER', 'SYSTEM', 'AGENT');--> statement-breakpoint
CREATE TYPE "public"."audit_outcome" AS ENUM('SUCCESS', 'FAILURE');--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_type" "actor_type" NOT NULL,
	"actor_id" text,
	"action" text NOT NULL,
	"target_type" text NOT NULL,
	"target_id" text,
	"outcome" "audit_outcome" NOT NULL,
	"request_id" text,
	"metadata" jsonb NOT NULL,
	CONSTRAINT "audit_log_seq_unique" UNIQUE("seq")
);
--> statement-breakpoint
CREATE TABLE "system_events" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"type" text NOT NULL,
	"actor_type" "actor_type" NOT NULL,
	"actor_id" text,
	"target_type" text NOT NULL,
	"target_id" text,
	"request_id" text,
	"payload" jsonb NOT NULL,
	CONSTRAINT "system_events_seq_unique" UNIQUE("seq")
);
--> statement-breakpoint
CREATE INDEX "audit_log_occurred_at_seq_idx" ON "audit_log" USING btree ("occurred_at","seq");--> statement-breakpoint
CREATE INDEX "audit_log_actor_idx" ON "audit_log" USING btree ("actor_type","actor_id","occurred_at");--> statement-breakpoint
CREATE INDEX "audit_log_target_idx" ON "audit_log" USING btree ("target_type","target_id","occurred_at");--> statement-breakpoint
CREATE INDEX "audit_log_request_id_idx" ON "audit_log" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "system_events_occurred_at_seq_idx" ON "system_events" USING btree ("occurred_at","seq");--> statement-breakpoint
CREATE INDEX "system_events_type_occurred_at_idx" ON "system_events" USING btree ("type","occurred_at");--> statement-breakpoint
CREATE INDEX "system_events_target_idx" ON "system_events" USING btree ("target_type","target_id","occurred_at");--> statement-breakpoint
CREATE OR REPLACE FUNCTION "minepanel_append_only_guard"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'append-only table % rejects %', TG_TABLE_NAME, TG_OP
    USING ERRCODE = '42501';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "audit_log_append_only_guard"
BEFORE UPDATE OR DELETE ON "audit_log"
FOR EACH ROW EXECUTE FUNCTION "minepanel_append_only_guard"();
--> statement-breakpoint
CREATE TRIGGER "audit_log_no_truncate_guard"
BEFORE TRUNCATE ON "audit_log"
FOR EACH STATEMENT EXECUTE FUNCTION "minepanel_append_only_guard"();
--> statement-breakpoint
CREATE TRIGGER "system_events_append_only_guard"
BEFORE UPDATE OR DELETE ON "system_events"
FOR EACH ROW EXECUTE FUNCTION "minepanel_append_only_guard"();
--> statement-breakpoint
CREATE TRIGGER "system_events_no_truncate_guard"
BEFORE TRUNCATE ON "system_events"
FOR EACH STATEMENT EXECUTE FUNCTION "minepanel_append_only_guard"();