import { Module } from '@nestjs/common';
import { AuditModule } from 'src/audit/audit.module';
import { DbModule } from 'src/db/db.module';
import { SystemEventsModule } from 'src/system-events/system-events.module';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';

@Module({
  imports: [DbModule, AuditModule, SystemEventsModule],
  controllers: [AdminController],
  providers: [AdminService],
})
export class AdminModule {}
