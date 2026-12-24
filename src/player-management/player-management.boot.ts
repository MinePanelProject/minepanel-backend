import { Logger } from '@nestjs/common';
import {
  PLAYER_MANAGEMENT_WRITES_ENABLED_ENV,
  readPlayerManagementConfig,
} from './player-management.config';

export const PLAYER_MANAGEMENT_BOOT_SNAPSHOT = Symbol('PLAYER_MANAGEMENT_BOOT_SNAPSHOT');

export interface PlayerManagementBootSnapshot {
  readonly enabled: boolean;
  readonly writesRequested: boolean;
  readonly warnings: readonly string[];
}

export const resolvePlayerManagementBootSnapshot = (configService: {
  get: (key: string) => string | undefined;
}): PlayerManagementBootSnapshot => {
  const config = readPlayerManagementConfig(configService);
  return Object.freeze({
    enabled: config.enabled,
    writesRequested: configService.get(PLAYER_MANAGEMENT_WRITES_ENABLED_ENV) === 'true',
    warnings: Object.freeze([...config.warnings]),
  });
};

export const PLAYER_MANAGEMENT_WRITES_UNSUPPORTED_WARNING =
  'SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED is true but no Player Management writes are installed in B2.2; writes remain disabled';

export const warnOnUnsupportedPlayerManagementWrites = (
  snapshot: PlayerManagementBootSnapshot,
  logger: Pick<Logger, 'warn'> = new Logger('PlayerManagementConfig'),
): void => {
  if (snapshot.writesRequested) logger.warn(PLAYER_MANAGEMENT_WRITES_UNSUPPORTED_WARNING);
};

export const warnOnInvalidPlayerManagementFlags = (
  configService: { get: (key: string) => string | undefined },
  logger: Pick<Logger, 'warn'> = new Logger('PlayerManagementConfig'),
): void => {
  for (const warning of readPlayerManagementConfig(configService).warnings) {
    logger.warn(warning);
  }
};
