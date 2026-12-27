import { type DynamicModule, Module } from '@nestjs/common';
import { AuditModule } from 'src/audit/audit.module';
import { AuthModule } from 'src/auth/auth.module';
import { RefreshSessionVerifier } from 'src/auth/refresh-session-verifier';
import { DbModule } from 'src/db/db.module';
import { ServersModule } from 'src/servers/servers.module';
import { SystemEventsModule } from 'src/system-events/system-events.module';
import { EXTENSIONS_BOOT_SNAPSHOT, type ExtensionsBootSnapshot } from './extensions.config';
import { ExtensionsController } from './extensions.controller';
import { ExtensionsService } from './extensions.service';
import { ExtensionsDrainState } from './extensions-drain';
import { ExtensionsFenceService } from './extensions-fence.service';
import { ExtensionsOperationsController } from './extensions-operations.controller';
import { ExtensionsOperationsService } from './extensions-operations.service';
import { ExtensionsReadBudget } from './extensions-read-budget';
import { ExtensionsWorkerService } from './extensions-worker.service';

@Module({})
export class ExtensionsModule {
  static register(boot: ExtensionsBootSnapshot): DynamicModule {
    const controllers =
      boot.enabled === false
        ? []
        : boot.writesEnabled
          ? [ExtensionsController, ExtensionsOperationsController]
          : [ExtensionsController];
    return {
      module: ExtensionsModule,
      global: true,
      imports: [DbModule, AuditModule, SystemEventsModule, ServersModule, AuthModule],
      controllers,
      providers: [
        { provide: EXTENSIONS_BOOT_SNAPSHOT, useValue: boot },
        ExtensionsService,
        ExtensionsFenceService,
        ExtensionsReadBudget,
        ExtensionsDrainState,
        ExtensionsOperationsService,
        ExtensionsWorkerService,
        RefreshSessionVerifier,
      ],
      exports: [
        EXTENSIONS_BOOT_SNAPSHOT,
        ExtensionsService,
        ExtensionsFenceService,
        ExtensionsDrainState,
        ExtensionsWorkerService,
      ],
    };
  }
}
