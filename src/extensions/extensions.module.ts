import { type DynamicModule, Module } from '@nestjs/common';
import { DbModule } from 'src/db/db.module';
import { EXTENSIONS_BOOT_SNAPSHOT, type ExtensionsBootSnapshot } from './extensions.config';
import { ExtensionsController } from './extensions.controller';
import { ExtensionsService } from './extensions.service';
import { ExtensionsFenceService } from './extensions-fence.service';
import { ExtensionsReadBudget } from './extensions-read-budget';

@Module({})
export class ExtensionsModule {
  static register(boot: ExtensionsBootSnapshot): DynamicModule {
    return {
      module: ExtensionsModule,
      global: true,
      imports: [DbModule],
      controllers: boot.enabled ? [ExtensionsController] : [],
      providers: [
        { provide: EXTENSIONS_BOOT_SNAPSHOT, useValue: boot },
        ExtensionsService,
        ExtensionsFenceService,
        ExtensionsReadBudget,
      ],
      exports: [EXTENSIONS_BOOT_SNAPSHOT, ExtensionsService, ExtensionsFenceService],
    };
  }
}
