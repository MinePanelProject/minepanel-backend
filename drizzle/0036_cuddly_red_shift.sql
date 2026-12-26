CREATE TABLE "offline_player_link_intents" (
	"user_id" text PRIMARY KEY NOT NULL,
	"intent_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"refresh_row_id" text NOT NULL,
	"server_id" text NOT NULL,
	"boot_epoch" bigint NOT NULL,
	"action" text NOT NULL,
	"expected_link_id" uuid,
	"name" varchar(16),
	"offline_uuid" uuid,
	"step_up_kind" text NOT NULL,
	"nonce_digest" text,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "offline_player_link_intents_intent_id_unique" UNIQUE("intent_id"),
	CONSTRAINT "offline_player_link_intents_action_check" CHECK ("offline_player_link_intents"."action" IN ('link','rename','unlink')),
	CONSTRAINT "offline_player_link_intents_step_up_kind_check" CHECK ("offline_player_link_intents"."step_up_kind" IN ('password','google')),
	CONSTRAINT "offline_player_link_intents_shape_check" CHECK ((("offline_player_link_intents"."action" = 'link' AND "offline_player_link_intents"."expected_link_id" IS NULL AND "offline_player_link_intents"."name" IS NOT NULL AND "offline_player_link_intents"."offline_uuid" IS NOT NULL)
        OR ("offline_player_link_intents"."action" = 'rename' AND "offline_player_link_intents"."expected_link_id" IS NOT NULL AND "offline_player_link_intents"."name" IS NOT NULL AND "offline_player_link_intents"."offline_uuid" IS NOT NULL)
        OR ("offline_player_link_intents"."action" = 'unlink' AND "offline_player_link_intents"."expected_link_id" IS NOT NULL AND "offline_player_link_intents"."name" IS NULL AND "offline_player_link_intents"."offline_uuid" IS NULL))),
	CONSTRAINT "offline_player_link_intents_name_check" CHECK ("offline_player_link_intents"."name" IS NULL OR "offline_player_link_intents"."name" ~ '^[A-Za-z0-9_]{3,16}$'),
	CONSTRAINT "offline_player_link_intents_uuid_check" CHECK ("offline_player_link_intents"."offline_uuid" IS NULL OR "offline_player_link_intents"."offline_uuid"::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-3[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
	CONSTRAINT "offline_player_link_intents_nonce_digest_check" CHECK ("offline_player_link_intents"."nonce_digest" IS NULL OR "offline_player_link_intents"."nonce_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "offline_player_link_intents_nonce_shape_check" CHECK (("offline_player_link_intents"."step_up_kind" = 'google') = ("offline_player_link_intents"."nonce_digest" IS NOT NULL)),
	CONSTRAINT "offline_player_link_intents_expiry_check" CHECK ("offline_player_link_intents"."expires_at" > "offline_player_link_intents"."created_at")
);
--> statement-breakpoint
CREATE TABLE "offline_player_links" (
	"link_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"server_id" text NOT NULL,
	"kind" text DEFAULT 'offline_self_asserted' NOT NULL,
	"name" varchar(16) NOT NULL,
	"ascii_fold_name" text GENERATED ALWAYS AS (translate("name", 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') COLLATE "C") STORED NOT NULL,
	"offline_uuid" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "offline_player_links_server_user_unique" UNIQUE("server_id","user_id"),
	CONSTRAINT "offline_player_links_server_uuid_unique" UNIQUE("server_id","offline_uuid"),
	CONSTRAINT "offline_player_links_server_folded_name_unique" UNIQUE("server_id","ascii_fold_name"),
	CONSTRAINT "offline_player_links_kind_check" CHECK ("offline_player_links"."kind" = 'offline_self_asserted'),
	CONSTRAINT "offline_player_links_name_check" CHECK ("offline_player_links"."name" ~ '^[A-Za-z0-9_]{3,16}$'),
	CONSTRAINT "offline_player_links_uuid_check" CHECK ("offline_player_links"."offline_uuid"::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-3[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
);
--> statement-breakpoint
ALTER TABLE "offline_player_link_intents" ADD CONSTRAINT "offline_player_link_intents_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offline_player_link_intents" ADD CONSTRAINT "offline_player_link_intents_refresh_row_id_refresh_tokens_id_fk" FOREIGN KEY ("refresh_row_id") REFERENCES "public"."refresh_tokens"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offline_player_link_intents" ADD CONSTRAINT "offline_player_link_intents_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offline_player_links" ADD CONSTRAINT "offline_player_links_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offline_player_links" ADD CONSTRAINT "offline_player_links_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "offline_player_link_intents_expiry_idx" ON "offline_player_link_intents" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "offline_player_link_intents_boot_epoch_idx" ON "offline_player_link_intents" USING btree ("boot_epoch");--> statement-breakpoint
CREATE INDEX "offline_player_link_intents_server_idx" ON "offline_player_link_intents" USING btree ("server_id");--> statement-breakpoint
CREATE INDEX "offline_player_link_intents_refresh_row_idx" ON "offline_player_link_intents" USING btree ("refresh_row_id");--> statement-breakpoint
CREATE INDEX "offline_player_links_user_idx" ON "offline_player_links" USING btree ("user_id","link_id");--> statement-breakpoint
CREATE INDEX "offline_player_links_server_idx" ON "offline_player_links" USING btree ("server_id");