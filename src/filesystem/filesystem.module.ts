import { type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { AuditModule } from 'src/audit/audit.module';
import { AuthModule } from 'src/auth/auth.module';
import { RefreshSessionVerifier } from 'src/auth/refresh-session-verifier';
import { DbModule } from 'src/db/db.module';
import { DockerModule } from 'src/docker/docker.module';
import { ServersModule } from 'src/servers/servers.module';
import { SystemEventsModule } from 'src/system-events/system-events.module';
import { BackupNoStoreMiddleware } from './backup-no-store.middleware';
import { BackupsController } from './backups.controller';
import { BackupsService } from './backups.service';
import { BackupsDownloadService } from './download.service';
import { FileCreateService } from './file-create.service';
import { FileEnrollmentService } from './file-enrollment.service';
import { FileWritesEnabledGuard } from './file-writes-enabled.guard';
import { FilesController } from './files.controller';
import { FilesystemsEnabledGuard } from './filesystems-enabled.guard';
import { HelperClient } from './helper-client';
import { RestoreCreateFlagGuard } from './restore-create-flag.guard';
import { RestoreExecutionService } from './restore-execution.service';
import { RestoresController } from './restores.controller';
import { RestoresService } from './restores.service';

@Module({
  imports: [DockerModule, ServersModule, DbModule, AuditModule, SystemEventsModule, AuthModule],
  controllers: [BackupsController, RestoresController, FilesController],
  providers: [
    BackupsService,
    BackupsDownloadService,
    RestoresService,
    RestoreExecutionService,
    RefreshSessionVerifier,
    HelperClient,
    FilesystemsEnabledGuard,
    RestoreCreateFlagGuard,
    FileWritesEnabledGuard,
    FileCreateService,
    FileEnrollmentService,
    BackupNoStoreMiddleware,
  ],
  exports: [FileEnrollmentService, HelperClient],
})
export class FilesystemModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(BackupNoStoreMiddleware).forRoutes(BackupsController);
  }
}
