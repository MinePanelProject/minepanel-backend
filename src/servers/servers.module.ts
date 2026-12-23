import { Module } from '@nestjs/common';
import { AuditModule } from 'src/audit/audit.module';
import { DbModule } from 'src/db/db.module';
import { DockerModule } from 'src/docker/docker.module';
import { SystemEventsModule } from 'src/system-events/system-events.module';
import { RconAdmissionService } from './rcon-admission.service';
import { ServerAccessController } from './server-access.controller';
import { ServerAccessService } from './server-access.service';
import { ServersController } from './servers.controller';
import { ServersService } from './servers.service';

@Module({
  imports: [DockerModule, DbModule, AuditModule, SystemEventsModule],
  controllers: [ServersController, ServerAccessController],
  providers: [RconAdmissionService, ServersService, ServerAccessService],
  exports: [RconAdmissionService, ServersService],
})
export class ServersModule {}
