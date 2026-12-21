CREATE TABLE "notification_control" (
	"id" text PRIMARY KEY NOT NULL,
	"epoch" integer DEFAULT 1 NOT NULL,
	"activation_xid" "xid8",
	"source_xid" "xid8",
	"source_seq" bigint DEFAULT 0 NOT NULL,
	"leader_owner" text,
	"leader_generation" bigint DEFAULT 0 NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"last_poll_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_control_singleton_check" CHECK ("notification_control"."id" = 'singleton' AND "notification_control"."epoch" >= 1 AND "notification_control"."leader_generation" >= 0 AND "notification_control"."source_seq" >= 0)
);
--> statement-breakpoint
CREATE TABLE "notification_dedupe" (
	"dedupe_key" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notification_inbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"server_id" text,
	"source_event_id" uuid NOT NULL,
	"topic" text NOT NULL,
	"kind" text NOT NULL,
	"outcome" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"read_at" timestamp with time zone,
	"coalesce_key" text,
	"coalesce_until" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "notification_inbox_topic_check" CHECK ("notification_inbox"."topic" IN ('SERVER_LIFECYCLE','BACKUP_RESTORE','SCHEDULER_OUTCOMES','ACCOUNT_SECURITY')),
	CONSTRAINT "notification_inbox_expiry_check" CHECK ("notification_inbox"."expires_at" > "notification_inbox"."created_at")
);
--> statement-breakpoint
CREATE TABLE "notification_preferences" (
	"user_id" text PRIMARY KEY NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"in_app_enabled" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_preferences_version_check" CHECK ("notification_preferences"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "notification_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"topic" text NOT NULL,
	"scope_key" text NOT NULL,
	"server_id" text,
	"in_app" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_rules_topic_check" CHECK ("notification_rules"."topic" IN ('SERVER_LIFECYCLE','BACKUP_RESTORE','SCHEDULER_OUTCOMES','ACCOUNT_SECURITY')),
	CONSTRAINT "notification_rules_scope_check" CHECK (("notification_rules"."topic" = 'ACCOUNT_SECURITY' AND "notification_rules"."server_id" IS NULL AND "notification_rules"."scope_key" = 'self') OR ("notification_rules"."topic" <> 'ACCOUNT_SECURITY' AND "notification_rules"."server_id" IS NOT NULL AND "notification_rules"."scope_key" = 'server:' || "notification_rules"."server_id"))
);
--> statement-breakpoint
ALTER TABLE "system_events" ADD COLUMN "notification_xid" "xid8";--> statement-breakpoint
ALTER TABLE "system_events" ALTER COLUMN "notification_xid" SET DEFAULT pg_current_xact_id();--> statement-breakpoint
INSERT INTO "notification_control" ("id") VALUES ('singleton') ON CONFLICT ("id") DO NOTHING;--> statement-breakpoint
ALTER TABLE "notification_inbox" ADD CONSTRAINT "notification_inbox_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_inbox" ADD CONSTRAINT "notification_inbox_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_rules" ADD CONSTRAINT "notification_rules_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_rules" ADD CONSTRAINT "notification_rules_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notification_dedupe_expiry_idx" ON "notification_dedupe" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "notification_inbox_user_source_unique" ON "notification_inbox" USING btree ("user_id","source_event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "notification_inbox_user_coalesce_unique" ON "notification_inbox" USING btree ("user_id","coalesce_key") WHERE "notification_inbox"."coalesce_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "notification_inbox_page_idx" ON "notification_inbox" USING btree ("user_id","created_at","id");--> statement-breakpoint
CREATE INDEX "notification_inbox_expiry_idx" ON "notification_inbox" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "notification_rules_user_topic_scope_unique" ON "notification_rules" USING btree ("user_id","topic","scope_key");--> statement-breakpoint
CREATE INDEX "notification_rules_fanout_idx" ON "notification_rules" USING btree ("topic","server_id","user_id");--> statement-breakpoint
CREATE INDEX "system_events_notification_idx" ON "system_events" USING btree ("notification_xid","seq") WHERE "system_events"."notification_xid" IS NOT NULL;