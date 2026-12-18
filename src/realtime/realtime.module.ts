import { type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuditModule } from 'src/audit/audit.module';
import { AuthModule } from 'src/auth/auth.module';
import { RefreshSessionVerifier } from 'src/auth/refresh-session-verifier';
import { ConsoleNoStoreMiddleware } from 'src/console/console-no-store.middleware';
import { DbModule } from 'src/db/db.module';
import { DockerModule } from 'src/docker/docker.module';
import { GatewayModule } from 'src/gateway/gateway.module';
import { ServersModule } from 'src/servers/servers.module';
import { ConsoleStreamGateway } from './console-stream.gateway';
import { CONSOLE_STREAM_TIMINGS, DEFAULT_CONSOLE_STREAM_TIMINGS } from './realtime.constants';
import { RealtimeController } from './realtime.controller';
import { ConsoleStreamEnabledGuard } from './stream-enabled.guard';
import { ConsoleStreamService } from './stream-gateway.service';
import { ConsoleStreamSlotsService } from './stream-slots.service';
import { ConsoleStreamTicketService } from './stream-ticket.service';
import { ConsoleStreamTicketStore } from './stream-ticket.store';

@Module({
  imports: [
    ConfigModule,
    DbModule,
    AuditModule,
    AuthModule,
    DockerModule,
    ServersModule,
    GatewayModule,
  ],
  controllers: [RealtimeController],
  providers: [
    { provide: CONSOLE_STREAM_TIMINGS, useValue: DEFAULT_CONSOLE_STREAM_TIMINGS },
    ConsoleStreamTicketStore,
    RefreshSessionVerifier,
    ConsoleStreamSlotsService,
    ConsoleStreamTicketService,
    ConsoleStreamService,
    ConsoleStreamGateway,
    ConsoleStreamEnabledGuard,
    ConsoleNoStoreMiddleware,
  ],
})
export class RealtimeModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(ConsoleNoStoreMiddleware).forRoutes(RealtimeController);
  }
}
