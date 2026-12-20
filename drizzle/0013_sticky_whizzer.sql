ALTER TYPE "public"."mod_permission" ADD VALUE IF NOT EXISTS 'SERVER_PLAYER_TELEMETRY_READ';--> statement-breakpoint
CREATE TYPE "public"."player_event_kind" AS ENUM('join', 'leave');--> statement-breakpoint
CREATE TYPE "public"."player_events_state" AS ENUM('observing', 'starting', 'unavailable', 'unsupported', 'notRunning', 'capacityLimited');--> statement-breakpoint
CREATE TYPE "public"."player_online_state" AS ENUM('fresh', 'stale', 'starting', 'unavailable', 'unsupported', 'notRunning', 'capacityLimited');--> statement-breakpoint
CREATE TABLE "player_collection_state" (
	"server_id" text PRIMARY KEY NOT NULL,
	"generation" integer DEFAULT 0 NOT NULL,
	"online_state" "player_online_state" DEFAULT 'starting' NOT NULL,
	"online_count" integer,
	"online_observed_at" timestamp with time zone,
	"events_state" "player_events_state" DEFAULT 'starting' NOT NULL,
	"events_coverage_since" timestamp with time zone,
	"events_last_verified_at" timestamp with time zone,
	"current_segment_id" uuid,
	"last_event_sequence" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "player_collection_state_counts_check" CHECK ("player_collection_state"."generation" >= 0 AND "player_collection_state"."last_event_sequence" >= 0 AND ("player_collection_state"."online_count" IS NULL OR "player_collection_state"."online_count" >= 0))
);
--> statement-breakpoint
CREATE TABLE "player_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"server_id" text NOT NULL,
	"seq" bigint NOT NULL,
	"segment_id" uuid NOT NULL,
	"input_ordinal" integer NOT NULL,
	"kind" "player_event_kind" NOT NULL,
	"player_name" varchar(16) NOT NULL,
	"normalized_name" varchar(16) NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "player_events_server_seq_unique" UNIQUE("server_id","seq"),
	CONSTRAINT "player_events_server_segment_ordinal_unique" UNIQUE("server_id","segment_id","input_ordinal"),
	CONSTRAINT "player_events_seq_nonnegative_check" CHECK ("player_events"."seq" >= 0 AND "player_events"."input_ordinal" >= 0),
	CONSTRAINT "player_events_name_check" CHECK ("player_events"."player_name" ~ '^[A-Za-z0-9_]{1,16}$' AND "player_events"."normalized_name" = lower("player_events"."player_name"))
);
--> statement-breakpoint
CREATE TABLE "player_observation_segments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"server_id" text NOT NULL,
	"sequence" bigint NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"end_reason" text,
	"parser_profile" text NOT NULL,
	"last_verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "player_observation_segments_server_sequence_unique" UNIQUE("server_id","sequence"),
	CONSTRAINT "player_observation_segments_sequence_nonnegative_check" CHECK ("player_observation_segments"."sequence" >= 0),
	CONSTRAINT "player_observation_segments_end_check" CHECK ((("player_observation_segments"."ended_at" IS NULL AND "player_observation_segments"."end_reason" IS NULL) OR ("player_observation_segments"."ended_at" IS NOT NULL AND "player_observation_segments"."end_reason" IS NOT NULL)) AND ("player_observation_segments"."ended_at" IS NULL OR "player_observation_segments"."ended_at" >= "player_observation_segments"."started_at"))
);
--> statement-breakpoint
ALTER TABLE "player_collection_state" ADD CONSTRAINT "player_collection_state_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "player_events" ADD CONSTRAINT "player_events_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "player_observation_segments" ADD CONSTRAINT "player_observation_segments_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "player_collection_state_updated_at_idx" ON "player_collection_state" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "player_events_server_observed_at_idx" ON "player_events" USING btree ("server_id","observed_at","seq");--> statement-breakpoint
CREATE INDEX "player_events_server_kind_observed_at_idx" ON "player_events" USING btree ("server_id","kind","observed_at","seq");--> statement-breakpoint
CREATE INDEX "player_events_observed_at_idx" ON "player_events" USING btree ("observed_at");--> statement-breakpoint
CREATE INDEX "player_observation_segments_server_started_at_idx" ON "player_observation_segments" USING btree ("server_id","started_at","id");--> statement-breakpoint
CREATE INDEX "player_observation_segments_ended_at_idx" ON "player_observation_segments" USING btree ("ended_at");