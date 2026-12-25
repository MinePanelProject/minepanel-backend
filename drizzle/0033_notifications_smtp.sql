CREATE TABLE "notification_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"channel" text NOT NULL,
	"target_kind" text NOT NULL,
	"inbox_id" uuid,
	"challenge_id" uuid,
	"config_revision" text NOT NULL,
	"preference_version" integer NOT NULL,
	"contact_revision" integer NOT NULL,
	"state" text NOT NULL,
	"safe_reason" text,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"claim_generation" bigint DEFAULT 0 NOT NULL,
	"owner" text,
	"lease_expires_at" timestamp with time zone,
	"ready_at" timestamp with time zone DEFAULT now() NOT NULL,
	"intent_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_deliveries_state_check" CHECK ("notification_deliveries"."channel" = 'email'
        AND "notification_deliveries"."target_kind" IN ('NOTIFICATION','VERIFICATION')
        AND "notification_deliveries"."state" IN ('QUEUED','RETRY_WAIT','CLAIMED','INTENT','DELIVERED','FAILED','SUPPRESSED','EXPIRED','UNKNOWN')
        AND "notification_deliveries"."preference_version" >= 1
        AND "notification_deliveries"."contact_revision" >= 1
        AND "notification_deliveries"."attempt_count" >= 0 AND "notification_deliveries"."attempt_count" <= 3
        AND "notification_deliveries"."claim_generation" >= 0
        AND "notification_deliveries"."expires_at" > "notification_deliveries"."created_at"
        AND (("notification_deliveries"."target_kind" = 'NOTIFICATION' AND "notification_deliveries"."challenge_id" IS NULL) OR ("notification_deliveries"."target_kind" = 'VERIFICATION' AND "notification_deliveries"."inbox_id" IS NULL))
        AND (("notification_deliveries"."state" IN ('CLAIMED','INTENT')) = ("notification_deliveries"."owner" IS NOT NULL))
        AND (("notification_deliveries"."state" IN ('CLAIMED','INTENT')) = ("notification_deliveries"."lease_expires_at" IS NOT NULL))
        AND ("notification_deliveries"."state" <> 'INTENT' OR "notification_deliveries"."intent_at" IS NOT NULL)
        AND ("notification_deliveries"."finished_at" IS NULL OR "notification_deliveries"."state" IN ('DELIVERED','FAILED','SUPPRESSED','EXPIRED','UNKNOWN')))
);
--> statement-breakpoint
CREATE TABLE "notification_email_challenges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"email_revision" integer NOT NULL,
	"code_digest" text,
	"digest_committed_at" timestamp with time zone,
	"failures" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_email_challenges_state_check" CHECK ("notification_email_challenges"."email_revision" >= 1 AND "notification_email_challenges"."failures" >= 0 AND "notification_email_challenges"."failures" <= 5 AND "notification_email_challenges"."expires_at" > "notification_email_challenges"."created_at" AND (("notification_email_challenges"."code_digest" IS NULL) = ("notification_email_challenges"."digest_committed_at" IS NULL)) AND ("notification_email_challenges"."code_digest" IS NULL OR "notification_email_challenges"."code_digest" ~ '^[0-9a-f]{64}$'))
);
--> statement-breakpoint
CREATE TABLE "notification_email_contacts" (
	"user_id" text PRIMARY KEY NOT NULL,
	"email_revision" integer NOT NULL,
	"verified_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_email_contacts_revision_check" CHECK ("notification_email_contacts"."email_revision" >= 1 AND "notification_email_contacts"."expires_at" > "notification_email_contacts"."verified_at")
);
--> statement-breakpoint
CREATE TABLE "notification_rate_buckets" (
	"bucket_key" text PRIMARY KEY NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_rate_buckets_count_check" CHECK ("notification_rate_buckets"."count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "notification_control" ADD COLUMN "email_activation_xid" "xid8";--> statement-breakpoint
ALTER TABLE "notification_control" ADD COLUMN "email_activation_revision" text;--> statement-breakpoint
ALTER TABLE "notification_control" ADD COLUMN "delivery_owner" text;--> statement-breakpoint
ALTER TABLE "notification_control" ADD COLUMN "delivery_generation" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_control" ADD COLUMN "delivery_lease_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notification_control" ADD COLUMN "delivery_starts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_preferences" ADD COLUMN "email_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_preferences" ADD COLUMN "email_start_xid" "xid8" DEFAULT pg_current_xact_id() NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_rules" ADD COLUMN "email" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_rules" ADD COLUMN "email_start_xid" "xid8" DEFAULT pg_current_xact_id() NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "email_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_inbox_id_notification_inbox_id_fk" FOREIGN KEY ("inbox_id") REFERENCES "public"."notification_inbox"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_challenge_id_notification_email_challenges_id_fk" FOREIGN KEY ("challenge_id") REFERENCES "public"."notification_email_challenges"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_email_challenges" ADD CONSTRAINT "notification_email_challenges_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_email_contacts" ADD CONSTRAINT "notification_email_contacts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "notification_deliveries_inbox_channel_unique" ON "notification_deliveries" USING btree ("inbox_id","channel") WHERE "notification_deliveries"."inbox_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "notification_deliveries_challenge_channel_unique" ON "notification_deliveries" USING btree ("challenge_id","channel") WHERE "notification_deliveries"."challenge_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "notification_deliveries_ready_idx" ON "notification_deliveries" USING btree ("ready_at","id") WHERE "notification_deliveries"."state" IN ('QUEUED','RETRY_WAIT');--> statement-breakpoint
CREATE INDEX "notification_deliveries_lease_idx" ON "notification_deliveries" USING btree ("lease_expires_at") WHERE "notification_deliveries"."state" IN ('CLAIMED','INTENT');--> statement-breakpoint
CREATE INDEX "notification_deliveries_expiry_idx" ON "notification_deliveries" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "notification_email_challenges_live_unique" ON "notification_email_challenges" USING btree ("user_id") WHERE "notification_email_challenges"."closed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "notification_email_challenges_expiry_idx" ON "notification_email_challenges" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "notification_email_contacts_expiry_idx" ON "notification_email_contacts" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "notification_rate_buckets_expiry_idx" ON "notification_rate_buckets" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "notification_control" ADD CONSTRAINT "notification_control_delivery_check" CHECK ("notification_control"."delivery_generation" >= 0 AND "notification_control"."delivery_starts" >= 0);--> statement-breakpoint
ALTER TABLE "notification_rules" ADD CONSTRAINT "notification_rules_email_in_app_check" CHECK (NOT "notification_rules"."email" OR "notification_rules"."in_app");--> statement-breakpoint
CREATE OR REPLACE FUNCTION "public"."minepanel_users_email_revision_bump"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."email" IS DISTINCT FROM OLD."email" THEN
    NEW."email_revision" := OLD."email_revision" + 1;
  ELSE
    NEW."email_revision" := OLD."email_revision";
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
DROP TRIGGER IF EXISTS "users_email_revision_bump" ON "public"."users";--> statement-breakpoint
CREATE TRIGGER "users_email_revision_bump" BEFORE UPDATE ON "public"."users" FOR EACH ROW EXECUTE FUNCTION "public"."minepanel_users_email_revision_bump"();