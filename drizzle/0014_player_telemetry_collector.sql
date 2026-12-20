CREATE TABLE "player_collector_lease" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"boot_id" text NOT NULL,
	"generation" bigint NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"heartbeat_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "player_collector_lease_singleton_check" CHECK ("player_collector_lease"."id" = 'singleton' AND "player_collector_lease"."generation" >= 0 AND "player_collector_lease"."expires_at" > "player_collector_lease"."heartbeat_at")
);
--> statement-breakpoint
ALTER TABLE "player_collection_state" ADD COLUMN "current_run_identity" text;--> statement-breakpoint
ALTER TABLE "player_observation_segments" ADD COLUMN "run_identity" text;--> statement-breakpoint
CREATE INDEX "player_collector_lease_expires_at_idx" ON "player_collector_lease" USING btree ("expires_at");