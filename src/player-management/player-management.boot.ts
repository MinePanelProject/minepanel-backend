import { Logger } from '@nestjs/common';
import { readPlayerManagementConfig } from './player-management.config';

export const warnOnInvalidPlayerManagementFlags = (
  configService: { get: (key: string) => string | undefined },
  logger: Pick<Logger, 'warn'> = new Logger('PlayerManagementConfig'),
): void => {
  for (const warning of readPlayerManagementConfig(configService).warnings) {
    logger.warn(warning);
  }
};
