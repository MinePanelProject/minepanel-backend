import type { ConfigService } from '@nestjs/config';

export const NOTIFICATIONS_ENABLED_ENV = 'SERVER_NOTIFICATIONS_ENABLED';

export interface NotificationsConfig {
  enabled: boolean;
  invalidFlag: boolean;
}

export const parseNotificationsFlag = (value: string | undefined) => {
  if (value === 'true') return { enabled: true, invalid: false };
  if (value === 'false' || value === undefined) return { enabled: false, invalid: false };
  return { enabled: false, invalid: true };
};

export const readNotificationsConfig = (configService: ConfigService): NotificationsConfig => {
  const flag = parseNotificationsFlag(configService.get<string>(NOTIFICATIONS_ENABLED_ENV));
  return { enabled: flag.enabled, invalidFlag: flag.invalid };
};
