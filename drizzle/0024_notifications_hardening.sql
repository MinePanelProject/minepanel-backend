DROP INDEX "system_events_notification_idx";--> statement-breakpoint
ALTER TABLE "system_events" ALTER COLUMN "notification_xid" SET DEFAULT pg_current_xact_id();--> statement-breakpoint
ALTER TABLE "notification_preferences" ADD COLUMN "start_xid" "xid8" DEFAULT pg_current_xact_id() NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_rules" ADD COLUMN "start_xid" "xid8" DEFAULT pg_current_xact_id() NOT NULL;--> statement-breakpoint
CREATE INDEX "system_events_notification_idx" ON "system_events" USING btree ("notification_xid","seq") WHERE "system_events"."notification_xid" IS NOT NULL AND "system_events"."type" IN ('server.status.changed','server.backup.status.changed','server.backup.restore.status.changed','scheduler.run.finished','scheduler.run.changed','user.two_factor.changed','auth.session.revoked','user.role.changed');--> statement-breakpoint
ALTER TABLE "notification_inbox" ADD CONSTRAINT "notification_inbox_coalesce_check" CHECK (("notification_inbox"."coalesce_key" IS NULL) = ("notification_inbox"."coalesce_until" IS NULL));--> statement-breakpoint
ALTER TABLE "notification_inbox" ADD CONSTRAINT "notification_inbox_server_topic_check" CHECK (("notification_inbox"."topic" = 'ACCOUNT_SECURITY' AND "notification_inbox"."server_id" IS NULL) OR ("notification_inbox"."topic" <> 'ACCOUNT_SECURITY' AND "notification_inbox"."server_id" IS NOT NULL));
