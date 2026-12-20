import { type DynamicModule, Logger, Module } from '@nestjs/common';
import { AuditModule } from 'src/audit/audit.module';
import { DbModule } from 'src/db/db.module';
import { ServersModule } from 'src/servers/servers.module';
import { SystemEventsModule } from 'src/system-events/system-events.module';
import { parseSchedulerFlag, SCHEDULER_ENABLED_ENV } from './scheduler.config';
import { SchedulerController } from './scheduler.controller';
import { SchedulerPlannerService } from './scheduler.planner.service';
import { SchedulerService } from './scheduler.service';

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
      imports: [DbModule, ServersModule, AuditModule, SystemEventsModule],
      controllers: active ? [SchedulerController] : [],
      providers: [SchedulerService, ...(active ? [SchedulerPlannerService] : [])],
      exports: [SchedulerService],
    };
  }
}
