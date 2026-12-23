/* eslint-disable anti-slop/no-known-value-widening, anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
export const PLAYER_MANAGEMENT_ENABLED_ENV = 'SERVER_PLAYER_MANAGEMENT_ENABLED';
export const PLAYER_MANAGEMENT_WRITES_ENABLED_ENV = 'SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED';

export interface PlayerManagementConfig {
  enabled: boolean;
  writesEnabled: boolean;
  warnings: string[];
}

export const parsePlayerManagementFlag = (
  envName: string,
  raw: string | undefined,
): { value: boolean; warning: string | null } => {
  if (raw === 'true') return { value: true, warning: null };
  if (raw === 'false' || raw === undefined || raw === '') return { value: false, warning: null };
  return { value: false, warning: `${envName} is invalid; player management setting is off` };
};

export const readPlayerManagementConfig = (configService: {
  get: (key: string) => string | undefined;
}): PlayerManagementConfig => {
  const warnings: string[] = [];
  const main = parsePlayerManagementFlag(
    PLAYER_MANAGEMENT_ENABLED_ENV,
    configService.get(PLAYER_MANAGEMENT_ENABLED_ENV),
  );
  const writes = parsePlayerManagementFlag(
    PLAYER_MANAGEMENT_WRITES_ENABLED_ENV,
    configService.get(PLAYER_MANAGEMENT_WRITES_ENABLED_ENV),
  );
  if (main.warning !== null) warnings.push(main.warning);
  if (writes.warning !== null) warnings.push(writes.warning);
  return {
    enabled: main.value,
    writesEnabled: main.value && writes.value,
    warnings,
  };
};
