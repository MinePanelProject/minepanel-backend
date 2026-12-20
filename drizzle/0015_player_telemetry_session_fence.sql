ALTER TABLE "player_collection_state" ADD COLUMN "collector_session_id" text;--> statement-breakpoint
ALTER TABLE "player_observation_segments" ADD COLUMN "collector_session_id" text;--> statement-breakpoint
ALTER TABLE "player_observation_segments" ADD COLUMN "container_id" text;