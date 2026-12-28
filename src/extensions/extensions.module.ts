import { type DynamicModule, Module } from '@nestjs/common';
import { AuditModule } from 'src/audit/audit.module';
import { AuthModule } from 'src/auth/auth.module';
import { RefreshSessionVerifier } from 'src/auth/refresh-session-verifier';
import { DbModule } from 'src/db/db.module';
import { DockerModule } from 'src/docker/docker.module';
import { ServersModule } from 'src/servers/servers.module';
import { SystemEventsModule } from 'src/system-events/system-events.module';
import { EXTENSIONS_BOOT_SNAPSHOT, type ExtensionsBootSnapshot } from './extensions.config';
import { ExtensionsController } from './extensions.controller';
import { ExtensionsService } from './extensions.service';
import { ExtensionsCustodyService } from './extensions-custody.service';
import { ExtensionsD8Service } from './extensions-d8.service';
import { ExtensionsDrainState } from './extensions-drain';
import { ExtensionsEffectService } from './extensions-effect.service';
import { ExtensionsFenceService } from './extensions-fence.service';
import { ExtensionsInspectorService } from './extensions-inspector.service';
import { ExtensionsOperationsController } from './extensions-operations.controller';
import { ExtensionsOperationsService } from './extensions-operations.service';
import { ExtensionsPrestartService } from './extensions-prestart.service';
import { ExtensionsReadBudget } from './extensions-read-budget';
import { ExtensionsStorageProbeService } from './extensions-storage-probe.service';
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
      imports: [DbModule, AuditModule, SystemEventsModule, ServersModule, AuthModule, DockerModule],
      controllers,
      providers: [
        { provide: EXTENSIONS_BOOT_SNAPSHOT, useValue: boot },
        ExtensionsService,
        ExtensionsFenceService,
        ExtensionsReadBudget,
        ExtensionsDrainState,
        ExtensionsOperationsService,
        ExtensionsWorkerService,
        ExtensionsEffectService,
        ExtensionsInspectorService,
        ExtensionsCustodyService,
        ExtensionsD8Service,
        ExtensionsPrestartService,
        ExtensionsStorageProbeService,
        RefreshSessionVerifier,
      ],
      exports: [
        EXTENSIONS_BOOT_SNAPSHOT,
        ExtensionsService,
        ExtensionsFenceService,
        ExtensionsDrainState,
        ExtensionsWorkerService,
        ExtensionsEffectService,
        ExtensionsInspectorService,
        ExtensionsCustodyService,
        ExtensionsD8Service,
        ExtensionsPrestartService,
        ExtensionsStorageProbeService,
      ],
    };
  }
}
