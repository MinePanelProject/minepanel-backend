CREATE UNIQUE INDEX "scheduler_runs_scheduled_backup_unique" ON "scheduler_runs" USING btree ("scheduled_backup_id");
