CREATE TABLE "server_extension_enrollments" (
	"server_id" text PRIMARY KEY NOT NULL,
	"enrollment_id" uuid NOT NULL,
	"profile" text NOT NULL,
	"binding_generation" text NOT NULL,
	"recovery_hold" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "server_extension_enrollments_enrollment_id_unique" UNIQUE("enrollment_id"),
	CONSTRAINT "server_extension_enrollments_server_id_check" CHECK ("server_extension_enrollments"."server_id" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
	CONSTRAINT "server_extension_enrollments_enrollment_id_check" CHECK ("server_extension_enrollments"."enrollment_id"::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
	CONSTRAINT "server_extension_enrollments_profile_check" CHECK ("server_extension_enrollments"."profile" IN ('paper','fabric')),
	CONSTRAINT "server_extension_enrollments_binding_generation_check" CHECK ("server_extension_enrollments"."binding_generation" ~ '^[A-Za-z0-9._:-]{1,64}$')
);
--> statement-breakpoint
CREATE TABLE "server_extension_operations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"server_id" text NOT NULL,
	"enrollment_id" uuid NOT NULL,
	"actor_id" text NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"action" text NOT NULL,
	"package_id" uuid,
	"release_id" uuid,
	"backup_id" uuid,
	"state" text NOT NULL,
	"reason" text,
	"request_id" text,
	"catalog_revision" text,
	"target_container_id" text,
	"worker_slot_key" text,
	"incarnation" text,
	"deadline_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "server_extension_operations_idempotency_unique" UNIQUE("actor_id","server_id","idempotency_key"),
	CONSTRAINT "server_extension_operations_server_id_check" CHECK ("server_extension_operations"."server_id" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
	CONSTRAINT "server_extension_operations_enrollment_id_check" CHECK ("server_extension_operations"."enrollment_id"::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
	CONSTRAINT "server_extension_operations_action_check" CHECK ("server_extension_operations"."action" IN ('install','update','enable','disable','remove','rollback')),
	CONSTRAINT "server_extension_operations_state_check" CHECK ("server_extension_operations"."state" IN ('ADMITTED','STAGED','PUBLISH_INTENT','RUNNING','SUCCEEDED','FAILED','AMBIGUOUS','RESOLVED')),
	CONSTRAINT "server_extension_operations_package_id_check" CHECK ("server_extension_operations"."package_id" IS NULL OR "server_extension_operations"."package_id"::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
	CONSTRAINT "server_extension_operations_release_id_check" CHECK ("server_extension_operations"."release_id" IS NULL OR "server_extension_operations"."release_id"::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
	CONSTRAINT "server_extension_operations_backup_id_check" CHECK ("server_extension_operations"."backup_id" IS NULL OR "server_extension_operations"."backup_id"::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
	CONSTRAINT "server_extension_operations_reason_check" CHECK ("server_extension_operations"."reason" IS NULL OR "server_extension_operations"."reason" ~ '^[A-Z][A-Z0-9_]{0,63}$'),
	CONSTRAINT "server_extension_operations_catalog_revision_check" CHECK ("server_extension_operations"."catalog_revision" IS NULL OR "server_extension_operations"."catalog_revision" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "server_extension_operations_target_container_check" CHECK ("server_extension_operations"."target_container_id" IS NULL OR "server_extension_operations"."target_container_id" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "server_extension_operations_incarnation_check" CHECK ("server_extension_operations"."incarnation" IS NULL OR "server_extension_operations"."incarnation" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "server_extension_operations_finished_check" CHECK ("server_extension_operations"."finished_at" IS NULL OR "server_extension_operations"."finished_at" >= "server_extension_operations"."created_at")
);
--> statement-breakpoint
CREATE TABLE "server_extension_sets" (
	"server_id" text PRIMARY KEY NOT NULL,
	"revision" text NOT NULL,
	"last_finalized_at" timestamp with time zone,
	"verified_boot_generation" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "server_extension_sets_revision_check" CHECK ("server_extension_sets"."revision" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "server_extension_sets_verified_boot_generation_check" CHECK ("server_extension_sets"."verified_boot_generation" IS NULL OR "server_extension_sets"."verified_boot_generation" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "server_extensions" (
	"server_id" text NOT NULL,
	"package_id" uuid NOT NULL,
	"release_id" uuid NOT NULL,
	"digest" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"state" text NOT NULL,
	"live_leaf" varchar(64) NOT NULL,
	"predecessor_release_id" uuid,
	"predecessor_enabled" boolean,
	"predecessor_backup_id" uuid,
	"predecessor_receipt_sha256" text,
	"protected_until_boot" boolean DEFAULT false NOT NULL,
	"last_operation_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "server_extensions_server_id_package_id_pk" PRIMARY KEY("server_id","package_id"),
	CONSTRAINT "server_extensions_live_leaf_unique" UNIQUE("server_id","live_leaf"),
	CONSTRAINT "server_extensions_package_id_check" CHECK ("server_extensions"."package_id"::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
	CONSTRAINT "server_extensions_release_id_check" CHECK ("server_extensions"."release_id"::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
	CONSTRAINT "server_extensions_digest_check" CHECK ("server_extensions"."digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "server_extensions_size_check" CHECK ("server_extensions"."size_bytes" >= 0 AND "server_extensions"."size_bytes" <= 33554432),
	CONSTRAINT "server_extensions_state_check" CHECK ("server_extensions"."state" IN ('enabled','disabled','removed')),
	CONSTRAINT "server_extensions_live_leaf_check" CHECK ("server_extensions"."live_leaf" = 'mp-' || "server_extensions"."package_id"::text || '.jar'),
	CONSTRAINT "server_extensions_predecessor_check" CHECK (("server_extensions"."predecessor_release_id" IS NULL AND "server_extensions"."predecessor_enabled" IS NULL AND "server_extensions"."predecessor_backup_id" IS NULL AND "server_extensions"."predecessor_receipt_sha256" IS NULL)
        OR ("server_extensions"."predecessor_release_id" IS NOT NULL AND "server_extensions"."predecessor_enabled" IS NOT NULL AND ("server_extensions"."predecessor_backup_id" IS NULL) = ("server_extensions"."predecessor_receipt_sha256" IS NULL))),
	CONSTRAINT "server_extensions_predecessor_receipt_check" CHECK ("server_extensions"."predecessor_receipt_sha256" IS NULL OR "server_extensions"."predecessor_receipt_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "server_extensions_removed_checkpoint_check" CHECK ("server_extensions"."state" <> 'removed' OR "server_extensions"."predecessor_release_id" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "server_extension_enrollments" ADD CONSTRAINT "server_extension_enrollments_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_extension_sets" ADD CONSTRAINT "server_extension_sets_server_id_server_extension_enrollments_server_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."server_extension_enrollments"("server_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_extensions" ADD CONSTRAINT "server_extensions_server_id_server_extension_sets_server_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."server_extension_sets"("server_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "server_extension_operations_active_target_unique" ON "server_extension_operations" USING btree ("server_id") WHERE "server_extension_operations"."state" IN ('ADMITTED','STAGED','PUBLISH_INTENT','RUNNING','AMBIGUOUS');--> statement-breakpoint
CREATE UNIQUE INDEX "server_extension_operations_worker_slot_unique" ON "server_extension_operations" USING btree ("worker_slot_key") WHERE "server_extension_operations"."worker_slot_key" IS NOT NULL AND "server_extension_operations"."state" IN ('ADMITTED','STAGED','PUBLISH_INTENT','RUNNING','AMBIGUOUS');--> statement-breakpoint
CREATE INDEX "server_extension_operations_server_actor_created_idx" ON "server_extension_operations" USING btree ("server_id","actor_id","created_at","id");--> statement-breakpoint
CREATE INDEX "server_extension_operations_created_idx" ON "server_extension_operations" USING btree ("created_at","id");--> statement-breakpoint
CREATE INDEX "server_extension_operations_state_idx" ON "server_extension_operations" USING btree ("state");