import { Module } from '@nestjs/common';
import { AuditModule } from 'src/audit/audit.module';
import { DbModule } from 'src/db/db.module';
import { SystemEventsModule } from 'src/system-events/system-events.module';
import { SetupController } from './setup.controller';
import { SetupService } from './setup.service';

@Module({
  imports: [DbModule, AuditModule, SystemEventsModule],
  providers: [SetupService],
  controllers: [SetupController],
})
export class SetupModule {}
