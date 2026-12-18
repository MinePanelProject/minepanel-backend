import { Module } from '@nestjs/common';
import { AuditModule } from 'src/audit/audit.module';
import { DbModule } from 'src/db/db.module';
import { SystemEventsModule } from 'src/system-events/system-events.module';
import { UsersService } from './users.service';

@Module({
  imports: [DbModule, AuditModule, SystemEventsModule],
  providers: [UsersService],
  exports: [UsersService],
})
export class UsersModule {}
