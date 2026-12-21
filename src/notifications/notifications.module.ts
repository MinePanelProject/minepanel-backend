import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuditModule } from 'src/audit/audit.module';
import { DbModule } from 'src/db/db.module';
import { NotificationIntakeService } from './notification-intake.service';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';

@Module({
  imports: [DbModule, ConfigModule, AuditModule],
  controllers: [NotificationsController],
  providers: [NotificationsService, NotificationIntakeService],
  exports: [NotificationsService],
})
export class NotificationsModule {}
