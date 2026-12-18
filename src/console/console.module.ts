import { type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { AuditModule } from 'src/audit/audit.module';
import { DbModule } from 'src/db/db.module';
import { DockerModule } from 'src/docker/docker.module';
import { ServersModule } from 'src/servers/servers.module';
import { SystemEventsModule } from 'src/system-events/system-events.module';
import { ConsoleAdmissionService } from './console-admission.service';
import { ConsoleBrokerService } from './console-broker.service';
import { ConsoleEnabledGuard } from './console-enabled.guard';
import { ConsoleNoStoreMiddleware } from './console-no-store.middleware';
import { ServerConsoleController } from './server-console.controller';

@Module({
  imports: [DockerModule, ServersModule, DbModule, AuditModule, SystemEventsModule],
  controllers: [ServerConsoleController],
  providers: [
    ConsoleBrokerService,
    ConsoleAdmissionService,
    ConsoleEnabledGuard,
    ConsoleNoStoreMiddleware,
  ],
})
export class ConsoleModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(ConsoleNoStoreMiddleware).forRoutes(ServerConsoleController);
  }
}
