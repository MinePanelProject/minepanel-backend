CREATE TABLE "minecraft_account_links" (
	"user_id" text PRIMARY KEY NOT NULL,
	"link_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"java_uuid" uuid NOT NULL,
	"java_name" varchar(16) NOT NULL,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"verified_at" timestamp with time zone NOT NULL,
	CONSTRAINT "minecraft_account_links_link_id_unique" UNIQUE("link_id"),
	CONSTRAINT "minecraft_account_links_provider_check" CHECK ("minecraft_account_links"."provider" = 'microsoft_java'),
	CONSTRAINT "minecraft_account_links_java_name_check" CHECK ("minecraft_account_links"."java_name" ~ '^[A-Za-z0-9_]{3,16}$'),
	CONSTRAINT "minecraft_account_links_time_check" CHECK ("minecraft_account_links"."verified_at" >= "minecraft_account_links"."linked_at")
);
--> statement-breakpoint
CREATE TABLE "minecraft_link_attempts" (
	"user_id" text PRIMARY KEY NOT NULL,
	"attempt_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"refresh_row_id" text NOT NULL,
	"boot_epoch" bigint NOT NULL,
	"captured_link_id" uuid,
	"state_digest" text NOT NULL,
	"sealed_verifier" text,
	"state" text NOT NULL,
	"failure_code" text,
	"staged_java_uuid" uuid,
	"staged_java_name" varchar(16),
	"verified_at" timestamp with time zone,
	"receipt_digest" text,
	"access_expires_at" timestamp with time zone NOT NULL,
	"refresh_expires_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "minecraft_link_attempts_attempt_id_unique" UNIQUE("attempt_id"),
	CONSTRAINT "minecraft_link_attempts_state_check" CHECK ("minecraft_link_attempts"."state" IN ('AWAITING_PROVIDER','EXCHANGING','PROVED','FAILED')),
	CONSTRAINT "minecraft_link_attempts_presence_check" CHECK (("minecraft_link_attempts"."state" = 'AWAITING_PROVIDER' AND "minecraft_link_attempts"."sealed_verifier" IS NOT NULL AND "minecraft_link_attempts"."staged_java_uuid" IS NULL AND "minecraft_link_attempts"."staged_java_name" IS NULL AND "minecraft_link_attempts"."verified_at" IS NULL AND "minecraft_link_attempts"."receipt_digest" IS NULL AND "minecraft_link_attempts"."failure_code" IS NULL)
        OR ("minecraft_link_attempts"."state" = 'EXCHANGING' AND "minecraft_link_attempts"."sealed_verifier" IS NULL AND "minecraft_link_attempts"."staged_java_uuid" IS NULL AND "minecraft_link_attempts"."staged_java_name" IS NULL AND "minecraft_link_attempts"."verified_at" IS NULL AND "minecraft_link_attempts"."receipt_digest" IS NULL AND "minecraft_link_attempts"."failure_code" IS NULL)
        OR ("minecraft_link_attempts"."state" = 'PROVED' AND "minecraft_link_attempts"."sealed_verifier" IS NULL AND "minecraft_link_attempts"."staged_java_uuid" IS NOT NULL AND "minecraft_link_attempts"."staged_java_name" IS NOT NULL AND "minecraft_link_attempts"."verified_at" IS NOT NULL AND "minecraft_link_attempts"."receipt_digest" IS NOT NULL AND "minecraft_link_attempts"."failure_code" IS NULL)
        OR ("minecraft_link_attempts"."state" = 'FAILED' AND "minecraft_link_attempts"."sealed_verifier" IS NULL AND "minecraft_link_attempts"."staged_java_uuid" IS NULL AND "minecraft_link_attempts"."staged_java_name" IS NULL AND "minecraft_link_attempts"."verified_at" IS NULL AND "minecraft_link_attempts"."failure_code" IS NOT NULL)),
	CONSTRAINT "minecraft_link_attempts_digest_check" CHECK ("minecraft_link_attempts"."state_digest" ~ '^[0-9a-f]{64}$' AND ("minecraft_link_attempts"."receipt_digest" IS NULL OR "minecraft_link_attempts"."receipt_digest" ~ '^[0-9a-f]{64}$')),
	CONSTRAINT "minecraft_link_attempts_verifier_size_check" CHECK ("minecraft_link_attempts"."sealed_verifier" IS NULL OR char_length("minecraft_link_attempts"."sealed_verifier") <= 4096),
	CONSTRAINT "minecraft_link_attempts_java_name_check" CHECK ("minecraft_link_attempts"."staged_java_name" IS NULL OR "minecraft_link_attempts"."staged_java_name" ~ '^[A-Za-z0-9_]{3,16}$'),
	CONSTRAINT "minecraft_link_attempts_failure_code_check" CHECK ("minecraft_link_attempts"."failure_code" IS NULL OR "minecraft_link_attempts"."failure_code" ~ '^[A-Z][A-Za-z0-9_]{0,63}$'),
	CONSTRAINT "minecraft_link_attempts_expiry_check" CHECK ("minecraft_link_attempts"."expires_at" > "minecraft_link_attempts"."created_at" AND "minecraft_link_attempts"."access_expires_at" > "minecraft_link_attempts"."created_at" AND "minecraft_link_attempts"."refresh_expires_at" > "minecraft_link_attempts"."created_at" AND "minecraft_link_attempts"."expires_at" <= "minecraft_link_attempts"."access_expires_at" AND "minecraft_link_attempts"."expires_at" <= "minecraft_link_attempts"."refresh_expires_at")
);
--> statement-breakpoint
CREATE TABLE "minecraft_link_stepups" (
	"user_id" text PRIMARY KEY NOT NULL,
	"nonce_digest" text NOT NULL,
	"refresh_row_id" text NOT NULL,
	"boot_epoch" bigint NOT NULL,
	"action" text NOT NULL,
	"attempt_id" uuid,
	"link_id" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "minecraft_link_stepups_action_check" CHECK ("minecraft_link_stepups"."action" IN ('confirm','unlink')),
	CONSTRAINT "minecraft_link_stepups_target_check" CHECK (("minecraft_link_stepups"."action" = 'confirm' AND "minecraft_link_stepups"."attempt_id" IS NOT NULL AND "minecraft_link_stepups"."link_id" IS NULL)
        OR ("minecraft_link_stepups"."action" = 'unlink' AND "minecraft_link_stepups"."link_id" IS NOT NULL AND "minecraft_link_stepups"."attempt_id" IS NULL)),
	CONSTRAINT "minecraft_link_stepups_nonce_digest_check" CHECK ("minecraft_link_stepups"."nonce_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "minecraft_link_stepups_expiry_check" CHECK ("minecraft_link_stepups"."expires_at" > "minecraft_link_stepups"."created_at")
);
--> statement-breakpoint
ALTER TABLE "minecraft_account_links" ADD CONSTRAINT "minecraft_account_links_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "minecraft_link_attempts" ADD CONSTRAINT "minecraft_link_attempts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "minecraft_link_attempts" ADD CONSTRAINT "minecraft_link_attempts_refresh_row_id_refresh_tokens_id_fk" FOREIGN KEY ("refresh_row_id") REFERENCES "public"."refresh_tokens"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "minecraft_link_stepups" ADD CONSTRAINT "minecraft_link_stepups_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "minecraft_link_stepups" ADD CONSTRAINT "minecraft_link_stepups_refresh_row_id_refresh_tokens_id_fk" FOREIGN KEY ("refresh_row_id") REFERENCES "public"."refresh_tokens"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "minecraft_link_stepups" ADD CONSTRAINT "minecraft_link_stepups_attempt_id_minecraft_link_attempts_attempt_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."minecraft_link_attempts"("attempt_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "minecraft_link_stepups" ADD CONSTRAINT "minecraft_link_stepups_link_id_minecraft_account_links_link_id_fk" FOREIGN KEY ("link_id") REFERENCES "public"."minecraft_account_links"("link_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "minecraft_account_links_java_uuid_unique" ON "minecraft_account_links" USING btree ("java_uuid");--> statement-breakpoint
CREATE UNIQUE INDEX "minecraft_link_attempts_state_digest_unique" ON "minecraft_link_attempts" USING btree ("state_digest");--> statement-breakpoint
CREATE UNIQUE INDEX "minecraft_link_attempts_receipt_digest_unique" ON "minecraft_link_attempts" USING btree ("receipt_digest");--> statement-breakpoint
CREATE INDEX "minecraft_link_attempts_refresh_row_idx" ON "minecraft_link_attempts" USING btree ("refresh_row_id");--> statement-breakpoint
CREATE INDEX "minecraft_link_attempts_expiry_idx" ON "minecraft_link_attempts" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "minecraft_link_attempts_boot_epoch_idx" ON "minecraft_link_attempts" USING btree ("boot_epoch");--> statement-breakpoint
CREATE UNIQUE INDEX "minecraft_link_stepups_nonce_digest_unique" ON "minecraft_link_stepups" USING btree ("nonce_digest");--> statement-breakpoint
CREATE INDEX "minecraft_link_stepups_refresh_row_idx" ON "minecraft_link_stepups" USING btree ("refresh_row_id");--> statement-breakpoint
CREATE INDEX "minecraft_link_stepups_expiry_idx" ON "minecraft_link_stepups" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "minecraft_link_stepups_boot_epoch_idx" ON "minecraft_link_stepups" USING btree ("boot_epoch");--> statement-breakpoint
CREATE INDEX "users_minecraft_uuid_normalized_idx" ON "users" USING btree (lower(replace(minecraft_uuid, '-', ''))) WHERE minecraft_uuid ~* '^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})$';