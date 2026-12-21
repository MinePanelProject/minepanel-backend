import { type DynamicModule, Logger, Module } from '@nestjs/common';
import { AuditModule } from 'src/audit/audit.module';
import { DbModule } from 'src/db/db.module';
import { DockerModule } from 'src/docker/docker.module';
import { FilesystemModule } from 'src/filesystem/filesystem.module';
import { ServersModule } from 'src/servers/servers.module';
import { SystemEventsModule } from 'src/system-events/system-events.module';
import { parseSchedulerFlag, SCHEDULER_ENABLED_ENV } from './scheduler.config';
import { SchedulerController } from './scheduler.controller';
import { SchedulerPlannerService } from './scheduler.planner.service';
import { SchedulerService } from './scheduler.service';
import { SchedulerBackupService } from './scheduler-backup.service';

@Module({})
export class SchedulerModule {
  static register(enabled?: boolean): DynamicModule {
    const flag = parseSchedulerFlag(process.env[SCHEDULER_ENABLED_ENV]);
    if (flag.invalid) {
      Logger.warn(
        'SERVER_SCHEDULER_ENABLED must be exactly "true" or "false"; scheduler disabled',
        'Scheduler',
      );
    }
    const active = enabled ?? flag.enabled;
    return {
      module: SchedulerModule,
      imports: [
        DbModule,
        DockerModule,
        FilesystemModule,
        ServersModule,
        AuditModule,
        SystemEventsModule,
      ],
      controllers: active ? [SchedulerController] : [],
      providers: [
        SchedulerService,
        SchedulerBackupService,
        ...(active ? [SchedulerPlannerService] : []),
      ],
      exports: [SchedulerService, SchedulerBackupService],
    };
  }
}
