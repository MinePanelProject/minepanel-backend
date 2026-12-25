ALTER TABLE "notification_control" ADD COLUMN "webhook_activation_xid" "xid8";--> statement-breakpoint
ALTER TABLE "notification_control" ADD COLUMN "webhook_activation_revision" text;--> statement-breakpoint
ALTER TABLE "notification_preferences" ADD COLUMN "webhook_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_preferences" ADD COLUMN "webhook_start_xid" "xid8" DEFAULT pg_current_xact_id() NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_rules" ADD COLUMN "webhook" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_rules" ADD COLUMN "webhook_start_xid" "xid8" DEFAULT pg_current_xact_id() NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_rules" ADD CONSTRAINT "notification_rules_webhook_in_app_check" CHECK (NOT "notification_rules"."webhook" OR "notification_rules"."in_app");--> statement-breakpoint
ALTER TABLE "notification_deliveries" DROP CONSTRAINT "notification_deliveries_state_check";--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_state_check" CHECK ("notification_deliveries"."channel" IN ('email','webhook')
        AND "notification_deliveries"."target_kind" IN ('NOTIFICATION','VERIFICATION')
        AND ("notification_deliveries"."channel" <> 'webhook' OR "notification_deliveries"."target_kind" = 'NOTIFICATION')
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
        AND ("notification_deliveries"."finished_at" IS NULL OR "notification_deliveries"."state" IN ('DELIVERED','FAILED','SUPPRESSED','EXPIRED','UNKNOWN')));
