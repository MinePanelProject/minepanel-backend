import { type DynamicModule, Module } from '@nestjs/common';
import { AuditModule } from 'src/audit/audit.module';
import { DbModule } from 'src/db/db.module';
import { DockerModule } from 'src/docker/docker.module';
import { FilesystemModule } from 'src/filesystem/filesystem.module';
import { ServersModule } from 'src/servers/servers.module';
import { SystemEventsModule } from 'src/system-events/system-events.module';
import { parseSchedulerFlag, SCHEDULER_ENABLED_ENV } from './scheduler.config';
import { SchedulerBackupService } from './scheduler-backup.service';

@Module({})
export class SchedulerBackupModule {
  static register(): DynamicModule {
    const schedulerOn = parseSchedulerFlag(process.env[SCHEDULER_ENABLED_ENV]).enabled;
    const backupFlag = process.env.SERVER_SCHEDULER_BACKUP_ENABLED === 'true';
    const filesystemOn = process.env.SERVER_FILESYSTEM_ENABLED === 'true';
    if (!schedulerOn || !backupFlag || !filesystemOn) {
      return { module: SchedulerBackupModule, global: true, providers: [] };
    }
    return {
      module: SchedulerBackupModule,
      global: true,
      imports: [
        DbModule,
        DockerModule,
        FilesystemModule,
        ServersModule,
        AuditModule,
        SystemEventsModule,
      ],
      providers: [SchedulerBackupService],
      exports: [SchedulerBackupService],
    };
  }
}
