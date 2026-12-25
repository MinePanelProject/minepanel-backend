import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuditModule } from 'src/audit/audit.module';
import { DbModule } from 'src/db/db.module';
import { sendWebhook } from './https-transport';
import {
  NOTIFICATIONS_SMTP_SEND,
  NOTIFICATIONS_WEBHOOK_SEND,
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
    { provide: NOTIFICATIONS_WEBHOOK_SEND, useValue: sendWebhook },
  ],
  exports: [NotificationsService, NotificationDeliveryService],
})
export class NotificationsModule {}
