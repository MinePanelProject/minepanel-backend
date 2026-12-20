import {
  type DynamicModule,
  Logger,
  type MiddlewareConsumer,
  Module,
  type NestModule,
  RequestMethod,
} from '@nestjs/common';
import { DbModule } from 'src/db/db.module';
import { ServersModule } from 'src/servers/servers.module';
import { PLAYER_TELEMETRY_ENABLED_ENV, parsePlayerTelemetryFlag } from './player-telemetry.config';
import { PlayerTelemetryController } from './player-telemetry.controller';
import { PlayerTelemetryHeadersMiddleware } from './player-telemetry.disabled.middleware';
import { PlayerTelemetryService } from './player-telemetry.service';
import { PlayerTelemetryRateLimiter } from './player-telemetry-rate-limiter';

@Module({})
export class PlayerTelemetryModule implements NestModule {
  static register(enabled?: boolean): DynamicModule {
    const flag = parsePlayerTelemetryFlag(process.env[PLAYER_TELEMETRY_ENABLED_ENV]);
    if (flag.invalid) {
      Logger.warn(
        'SERVER_PLAYER_TELEMETRY_ENABLED is invalid; player telemetry is off',
        'PlayerTelemetry',
      );
    }
    const active = enabled ?? flag.enabled;
    return {
      module: PlayerTelemetryModule,
      imports: [DbModule, ServersModule],
      controllers: active ? [PlayerTelemetryController] : [],
      providers: [
        PlayerTelemetryService,
        PlayerTelemetryRateLimiter,
        PlayerTelemetryHeadersMiddleware,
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
