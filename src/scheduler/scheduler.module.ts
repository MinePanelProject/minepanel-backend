import { type DynamicModule, Logger, Module } from '@nestjs/common';
import { AuditModule } from 'src/audit/audit.module';
import { DbModule } from 'src/db/db.module';
import { ServersModule } from 'src/servers/servers.module';
import { SystemEventsModule } from 'src/system-events/system-events.module';
import { parseSchedulerFlag, SCHEDULER_ENABLED_ENV } from './scheduler.config';
import { SchedulerController } from './scheduler.controller';
import {
  SCHEDULER_PLANNER_OPTIONS,
  type SchedulerPlannerOptions,
  SchedulerPlannerService,
} from './scheduler.planner.service';
import { SchedulerService } from './scheduler.service';

@Module({})
export class SchedulerModule {
  static register(enabled?: boolean, options?: SchedulerPlannerOptions): DynamicModule {
    const flag = parseSchedulerFlag(process.env[SCHEDULER_ENABLED_ENV]);
    if (flag.invalid) {
      Logger.warn(
        'SERVER_SCHEDULER_ENABLED must be exactly "true" or "false"; scheduler disabled',
        'Scheduler',
      );
    }
    const active = enabled ?? flag.enabled;
    // production default: the planner starts its 2s auto-tick loop on bootstrap
    const autoStart = options?.autoStart !== false;
    return {
      module: SchedulerModule,
      imports: [DbModule, ServersModule, AuditModule, SystemEventsModule],
      controllers: active ? [SchedulerController] : [],
      providers: [
        SchedulerService,
        ...(active
          ? [
              { provide: SCHEDULER_PLANNER_OPTIONS, useValue: { autoStart } },
              SchedulerPlannerService,
            ]
          : []),
      ],
      exports: [SchedulerService],
    };
  }
}
