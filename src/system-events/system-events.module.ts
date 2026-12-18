import { Module } from '@nestjs/common';
import { DbModule } from 'src/db/db.module';
import { SystemEventsService } from './system-events.service';

@Module({
  imports: [DbModule],
  providers: [SystemEventsService],
  exports: [SystemEventsService],
})
export class SystemEventsModule {}
