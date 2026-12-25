import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuditModule } from 'src/audit/audit.module';
import { DbModule } from 'src/db/db.module';
import {
  NOTIFICATIONS_SMTP_SEND,
  NotificationDeliveryService,
} from './notification-delivery.service';
import { NotificationIntakeService } from './notification-intake.service';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
import { sendSmtp } from './smtp-transport';

@Module({
  imports: [DbModule, ConfigModule, AuditModule],
  controllers: [NotificationsController],
  providers: [
    NotificationsService,
    NotificationIntakeService,
    NotificationDeliveryService,
    { provide: NOTIFICATIONS_SMTP_SEND, useValue: sendSmtp },
  ],
  exports: [NotificationsService, NotificationDeliveryService],
})
export class NotificationsModule {}
