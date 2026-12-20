CREATE TABLE "player_telemetry_cleanup" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"generation" bigint NOT NULL,
	"lease_expires_at" timestamp with time zone NOT NULL,
	"last_started_at" timestamp with time zone,
	"last_finished_at" timestamp with time zone,
	"oldest_expired_at" timestamp with time zone,
	"last_deleted_events" integer DEFAULT 0 NOT NULL,
	"last_deleted_segments" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "player_telemetry_cleanup_singleton_check" CHECK ("player_telemetry_cleanup"."id" = 'singleton' AND "player_telemetry_cleanup"."generation" >= 0 AND "player_telemetry_cleanup"."last_deleted_events" >= 0 AND "player_telemetry_cleanup"."last_deleted_segments" >= 0)
);
--> statement-breakpoint
ALTER TABLE "player_collection_state" ADD COLUMN "retained_from" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "player_events_observed_at_id_idx" ON "player_events" USING btree ("observed_at","id");--> statement-breakpoint
CREATE INDEX "player_observation_segments_ended_at_id_idx" ON "player_observation_segments" USING btree ("ended_at","id");