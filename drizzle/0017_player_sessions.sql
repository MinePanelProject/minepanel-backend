CREATE TABLE "player_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"server_id" text NOT NULL,
	"name_key" text NOT NULL,
	"player_name" text NOT NULL,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"quality" text NOT NULL,
	"closure_code" text,
	"start_segment_id" text,
	"end_segment_id" text,
	"start_seq" bigint,
	"end_seq" bigint,
	"duration_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "player_sessions_quality_check" CHECK (("player_sessions"."ended_at" is null AND "player_sessions"."quality" = 'open' AND "player_sessions"."closure_code" IS NULL) OR ("player_sessions"."ended_at" IS NOT NULL AND "player_sessions"."quality" IN ('complete','partial') AND "player_sessions"."closure_code" IN ('complete','left_censored','right_censored','superseded','capacity'))),
	CONSTRAINT "player_sessions_duration_check" CHECK (("player_sessions"."quality" = 'complete' AND "player_sessions"."duration_ms" IS NOT NULL AND "player_sessions"."duration_ms" >= 0) OR ("player_sessions"."quality" <> 'complete' AND "player_sessions"."duration_ms" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "player_collection_state" ADD COLUMN "stats_coverage_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "player_sessions" ADD CONSTRAINT "player_sessions_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "player_sessions_open_server_name_unique" ON "player_sessions" USING btree ("server_id","name_key") WHERE "player_sessions"."ended_at" is null;--> statement-breakpoint
CREATE INDEX "player_sessions_server_ended_at_idx" ON "player_sessions" USING btree ("server_id","ended_at");--> statement-breakpoint
CREATE INDEX "player_sessions_server_name_ended_at_idx" ON "player_sessions" USING btree ("server_id","name_key","ended_at");