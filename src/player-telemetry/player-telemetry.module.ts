import {
  type DynamicModule,
  Logger,
  type MiddlewareConsumer,
  Module,
  type NestModule,
  RequestMethod,
} from '@nestjs/common';
import { DbModule } from 'src/db/db.module';
import { DockerModule } from 'src/docker/docker.module';
import { ServersModule } from 'src/servers/servers.module';
import { DockerPlayerTelemetrySource } from './docker-player-telemetry-source';
import { PlayerCollectorLeaseService } from './player-collector-lease.service';
import { PLAYER_TELEMETRY_ENABLED_ENV, parsePlayerTelemetryFlag } from './player-telemetry.config';
import { PlayerTelemetryController } from './player-telemetry.controller';
import { PlayerTelemetryHeadersMiddleware } from './player-telemetry.disabled.middleware';
import { PlayerTelemetryService } from './player-telemetry.service';
import { PlayerTelemetryCleanupService } from './player-telemetry-cleanup.service';
import { PlayerTelemetryCollectorService } from './player-telemetry-collector.service';
import { PlayerTelemetryRateLimiter } from './player-telemetry-rate-limiter';
import { PLAYER_TELEMETRY_SOURCE } from './player-telemetry-source';
import { PlayerTelemetryWriter } from './player-telemetry-writer';

@Module({})
export class PlayerTelemetryModule implements NestModule {
  static register(enabled?: boolean, collector = enabled): DynamicModule {
    const flag = parsePlayerTelemetryFlag(process.env[PLAYER_TELEMETRY_ENABLED_ENV]);
    if (flag.invalid) {
      Logger.warn(
        'SERVER_PLAYER_TELEMETRY_ENABLED is invalid; player telemetry is off',
        'PlayerTelemetry',
      );
    }
    const active = enabled ?? flag.enabled;
    const withCollector = collector ?? active;
    return {
      module: PlayerTelemetryModule,
      imports: [DbModule, ServersModule, DockerModule],
      controllers: active ? [PlayerTelemetryController] : [],
      providers: [
        PlayerTelemetryService,
        PlayerTelemetryRateLimiter,
        PlayerTelemetryHeadersMiddleware,
        PlayerTelemetryCleanupService,
        ...(active && withCollector
          ? [
              PlayerCollectorLeaseService,
              PlayerTelemetryWriter,
              DockerPlayerTelemetrySource,
              {
                provide: PLAYER_TELEMETRY_SOURCE,
                useExisting: DockerPlayerTelemetrySource,
              },
              PlayerTelemetryCollectorService,
            ]
          : []),
      ],
      exports: [PlayerTelemetryService],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply(PlayerTelemetryHeadersMiddleware)
      .forRoutes({ path: '*', method: RequestMethod.ALL });
  }
}
