/* eslint-disable anti-slop/no-known-value-widening */
import { Logger } from '@nestjs/common';

export const OFFLINE_PLAYER_LINKING_ENABLED_ENV = 'MINECRAFT_OFFLINE_PLAYER_LINKING_ENABLED';
export const OFFLINE_PLAYER_LINKING_CLAIMS_ENABLED_ENV =
  'MINECRAFT_OFFLINE_PLAYER_LINKING_CLAIMS_ENABLED';
export const OFFLINE_PLAYER_LINKING_SERVER_IDS_ENV = 'MINECRAFT_OFFLINE_PLAYER_LINKING_SERVER_IDS';

export const OFFLINE_PLAYER_LINKING_BOOT_SNAPSHOT = Symbol('OFFLINE_PLAYER_LINKING_BOOT_SNAPSHOT');
export const OFFLINE_PLAYER_LINKING_BOOT_EPOCH = Symbol('OFFLINE_PLAYER_LINKING_BOOT_EPOCH');

export const OFFLINE_PLAYER_LINKING_MAX_SERVER_IDS = 32;
export const OFFLINE_PLAYER_LINKING_MAX_LINKS = 32;
export const OFFLINE_PLAYER_LINKING_MAX_INTENTS = 128;

const CANONICAL_SERVER_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export interface OfflinePlayerLinkingBootSnapshot {
  readonly enabled: boolean;
  readonly claimsEnabled: boolean;
  readonly claimsRequested: boolean;
  readonly serverIds: readonly string[];
  readonly warnings: readonly string[];
}

export const parseOfflinePlayerLinkingFlag = (
  envName: string,
  raw: string | undefined,
): { value: boolean; warning: string | null } => {
  if (raw === 'true') return { value: true, warning: null };
  if (raw === 'false' || raw === undefined || raw === '') return { value: false, warning: null };
  return {
    value: false,
    warning: `${envName} must be exactly "true" or "false"; offline player linking setting is off`,
  };
};

export const parseOfflinePlayerLinkingServerIds = (
  raw: string | undefined,
): { valid: boolean; value: string[]; warning: string | null } => {
  if (raw === undefined || raw === '') return { valid: true, value: [], warning: null };
  const tokens = raw.split(',');
  if (tokens.length > OFFLINE_PLAYER_LINKING_MAX_SERVER_IDS) {
    return {
      valid: false,
      value: [],
      warning: `${OFFLINE_PLAYER_LINKING_SERVER_IDS_ENV} must list at most ${OFFLINE_PLAYER_LINKING_MAX_SERVER_IDS} canonical server IDs; claim intake disabled`,
    };
  }
  const seen = new Set<string>();
  const value: string[] = [];
  for (const token of tokens) {
    if (!CANONICAL_SERVER_ID_PATTERN.test(token) || seen.has(token)) {
      return {
        valid: false,
        value: [],
        warning: `${OFFLINE_PLAYER_LINKING_SERVER_IDS_ENV} must be a comma-delimited list of unique canonical lowercase server IDs; claim intake disabled`,
      };
    }
    seen.add(token);
    value.push(token);
  }
  return { valid: true, value, warning: null };
};

export const resolveOfflinePlayerLinkingBootSnapshot = (configService: {
  get: (key: string) => string | undefined;
}): OfflinePlayerLinkingBootSnapshot => {
  const warnings: string[] = [];
  const master = parseOfflinePlayerLinkingFlag(
    OFFLINE_PLAYER_LINKING_ENABLED_ENV,
    configService.get(OFFLINE_PLAYER_LINKING_ENABLED_ENV),
  );
  const claims = parseOfflinePlayerLinkingFlag(
    OFFLINE_PLAYER_LINKING_CLAIMS_ENABLED_ENV,
    configService.get(OFFLINE_PLAYER_LINKING_CLAIMS_ENABLED_ENV),
  );
  if (master.warning !== null) warnings.push(master.warning);
  if (claims.warning !== null) warnings.push(claims.warning);
  if (claims.value && !master.value) {
    warnings.push(
      `${OFFLINE_PLAYER_LINKING_CLAIMS_ENABLED_ENV} requires ${OFFLINE_PLAYER_LINKING_ENABLED_ENV}=true; claim intake disabled`,
    );
  }
  const serverIds = parseOfflinePlayerLinkingServerIds(
    configService.get(OFFLINE_PLAYER_LINKING_SERVER_IDS_ENV),
  );
  if (serverIds.warning !== null) warnings.push(serverIds.warning);
  if (master.value && claims.value && serverIds.valid && serverIds.value.length === 0) {
    warnings.push(
      `${OFFLINE_PLAYER_LINKING_CLAIMS_ENABLED_ENV} is enabled with no ${OFFLINE_PLAYER_LINKING_SERVER_IDS_ENV} entries; claim intake is closed`,
    );
  }
  const serverIdsUsable = serverIds.valid && serverIds.value.length > 0;
  return Object.freeze({
    enabled: master.value,
    claimsRequested: claims.value,
    claimsEnabled: master.value && claims.value && serverIdsUsable,
    serverIds: Object.freeze([...serverIds.value]),
    warnings: Object.freeze([...warnings]),
  });
};

export const warnOnInvalidOfflinePlayerLinkingFlags = (
  configService: { get: (key: string) => string | undefined },
  logger: Pick<Logger, 'warn'> = new Logger('OfflinePlayerLinkingConfig'),
): void => {
  for (const warning of resolveOfflinePlayerLinkingBootSnapshot(configService).warnings) {
    logger.warn(warning);
  }
};
