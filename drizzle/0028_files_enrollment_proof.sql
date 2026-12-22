ALTER TABLE "server_file_enrollment" ADD COLUMN IF NOT EXISTS "helper_epoch" text;
ALTER TABLE "server_file_enrollment" ADD COLUMN IF NOT EXISTS "workspace_device" text;
ALTER TABLE "server_file_enrollment" ADD COLUMN IF NOT EXISTS "workspace_inode" text;
