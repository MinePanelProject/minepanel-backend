import { type DynamicModule, Module } from '@nestjs/common';
import { AuditModule } from 'src/audit/audit.module';
import { AuthModule } from 'src/auth/auth.module';
import { RefreshSessionVerifier } from 'src/auth/refresh-session-verifier';
import { DbModule } from 'src/db/db.module';
import { SystemEventsModule } from 'src/system-events/system-events.module';
import {
  OFFLINE_PLAYER_LINKING_BOOT_EPOCH,
  OFFLINE_PLAYER_LINKING_BOOT_SNAPSHOT,
  type OfflinePlayerLinkingBootSnapshot,
  resolveOfflinePlayerLinkingBootSnapshot,
} from './offline-player-linking.config';
import { OfflinePlayerLinkingController } from './offline-player-linking.controller';
import { createOfflinePlayerBootEpoch } from './offline-player-linking.crypto';
import { OfflinePlayerLinkingMaintenance } from './offline-player-linking.maintenance';
import { OfflinePlayerRateLimiter } from './offline-player-linking.rate-limit';
import { OfflinePlayerLinkingService } from './offline-player-linking.service';
import { OfflineStepUpVerifier } from './offline-player-linking.step-up';

@Module({})
export class OfflinePlayerLinkingModule {
  static register(boot?: OfflinePlayerLinkingBootSnapshot): DynamicModule {
    const snapshot =
      boot ??
      resolveOfflinePlayerLinkingBootSnapshot({
        get: (key) => process.env[key],
      });
    return {
      module: OfflinePlayerLinkingModule,
      imports: [DbModule, AuthModule, AuditModule, SystemEventsModule],
      controllers: snapshot.enabled ? [OfflinePlayerLinkingController] : [],
      providers: [
        { provide: OFFLINE_PLAYER_LINKING_BOOT_SNAPSHOT, useValue: snapshot },
        {
          provide: OFFLINE_PLAYER_LINKING_BOOT_EPOCH,
          useFactory: (): bigint => createOfflinePlayerBootEpoch(),
        },
        {
          provide: OfflinePlayerRateLimiter,
          useFactory: (): OfflinePlayerRateLimiter => new OfflinePlayerRateLimiter(),
        },
        RefreshSessionVerifier,
        OfflineStepUpVerifier,
        OfflinePlayerLinkingService,
        OfflinePlayerLinkingMaintenance,
      ],
      exports: [OFFLINE_PLAYER_LINKING_BOOT_SNAPSHOT],
    };
  }
}
