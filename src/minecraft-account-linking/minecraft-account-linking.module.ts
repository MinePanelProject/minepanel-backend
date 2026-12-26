import { type DynamicModule, Module } from '@nestjs/common';
import { AuditModule } from 'src/audit/audit.module';
import { AuthModule } from 'src/auth/auth.module';
import { RefreshSessionVerifier } from 'src/auth/refresh-session-verifier';
import { DbModule } from 'src/db/db.module';
import { SystemEventsModule } from 'src/system-events/system-events.module';
import {
  MINECRAFT_ACCOUNT_LINKING_BOOT_EPOCH,
  MINECRAFT_ACCOUNT_LINKING_BOOT_SNAPSHOT,
  type MinecraftAccountLinkingBootSnapshot,
  resolveMinecraftAccountLinkingBootSnapshot,
} from './minecraft-account-linking.config';
import { MinecraftAccountLinkingController } from './minecraft-account-linking.controller';
import {
  createMinecraftBootEpoch,
  MinecraftAttemptSealer,
} from './minecraft-account-linking.crypto';
import { MinecraftAccountLinkingMaintenance } from './minecraft-account-linking.maintenance';
import { MinecraftProviderSlotLimiter } from './minecraft-account-linking.provider';
import {
  MINECRAFT_ACCOUNT_LINKING_PROVIDER_SEND,
  sendMinecraftProviderRequest,
} from './minecraft-account-linking.provider-transport';
import { MinecraftAccountLinkingRateLimiter } from './minecraft-account-linking.rate-limit';
import { MinecraftAccountLinkingService } from './minecraft-account-linking.service';
import { MinecraftStepUpVerifier } from './minecraft-account-linking.step-up';

@Module({})
export class MinecraftAccountLinkingModule {
  static register(boot?: MinecraftAccountLinkingBootSnapshot): DynamicModule {
    const snapshot =
      boot ??
      resolveMinecraftAccountLinkingBootSnapshot({
        get: (key) => process.env[key],
      });
    return {
      module: MinecraftAccountLinkingModule,
      imports: [DbModule, AuthModule, AuditModule, SystemEventsModule],
      controllers: snapshot.enabled ? [MinecraftAccountLinkingController] : [],
      providers: [
        { provide: MINECRAFT_ACCOUNT_LINKING_BOOT_SNAPSHOT, useValue: snapshot },
        {
          provide: MINECRAFT_ACCOUNT_LINKING_BOOT_EPOCH,
          useFactory: (): bigint => createMinecraftBootEpoch(),
        },
        {
          provide: MinecraftAttemptSealer,
          useFactory: (): MinecraftAttemptSealer => new MinecraftAttemptSealer(),
        },
        {
          provide: MinecraftProviderSlotLimiter,
          useFactory: (): MinecraftProviderSlotLimiter => new MinecraftProviderSlotLimiter(),
        },
        {
          provide: MINECRAFT_ACCOUNT_LINKING_PROVIDER_SEND,
          useValue: sendMinecraftProviderRequest,
        },
        {
          provide: MinecraftAccountLinkingRateLimiter,
          useFactory: (): MinecraftAccountLinkingRateLimiter =>
            new MinecraftAccountLinkingRateLimiter(),
        },
        RefreshSessionVerifier,
        MinecraftStepUpVerifier,
        MinecraftAccountLinkingService,
        MinecraftAccountLinkingMaintenance,
      ],
      exports: [MINECRAFT_ACCOUNT_LINKING_BOOT_SNAPSHOT],
    };
  }
}
