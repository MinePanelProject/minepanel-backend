/* eslint-disable anti-slop/no-known-value-widening */
import { Logger } from '@nestjs/common';

export const MINECRAFT_ACCOUNT_LINKING_ENABLED_ENV = 'MINECRAFT_ACCOUNT_LINKING_ENABLED';
export const MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED_ENV =
  'MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED';

export interface MinecraftAccountLinkingConfig {
  enabled: boolean;
  providerEnabled: boolean;
  providerRequested: boolean;
  warnings: string[];
}

export interface MinecraftAccountLinkingBootSnapshot {
  readonly enabled: boolean;
  readonly providerEnabled: boolean;
  readonly providerRequested: boolean;
  readonly warnings: readonly string[];
}

export const MINECRAFT_ACCOUNT_LINKING_BOOT_SNAPSHOT = Symbol(
  'MINECRAFT_ACCOUNT_LINKING_BOOT_SNAPSHOT',
);
export const MINECRAFT_ACCOUNT_LINKING_BOOT_EPOCH = Symbol('MINECRAFT_ACCOUNT_LINKING_BOOT_EPOCH');

export const parseMinecraftAccountLinkingFlag = (
  envName: string,
  raw: string | undefined,
): { value: boolean; warning: string | null } => {
  if (raw === 'true') return { value: true, warning: null };
  if (raw === 'false' || raw === undefined || raw === '') return { value: false, warning: null };
  return {
    value: false,
    warning: `${envName} must be exactly "true" or "false"; minecraft account linking setting is off`,
  };
};

// Gate A ships no Microsoft provider flow or adapter. The provider flag is
// parsed and recorded, but the effective provider intake is always off so the
// B seams fail closed regardless of configuration.
export const readMinecraftAccountLinkingConfig = (configService: {
  get: (key: string) => string | undefined;
}): MinecraftAccountLinkingConfig => {
  const warnings: string[] = [];
  const main = parseMinecraftAccountLinkingFlag(
    MINECRAFT_ACCOUNT_LINKING_ENABLED_ENV,
    configService.get(MINECRAFT_ACCOUNT_LINKING_ENABLED_ENV),
  );
  const provider = parseMinecraftAccountLinkingFlag(
    MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED_ENV,
    configService.get(MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED_ENV),
  );
  if (main.warning !== null) warnings.push(main.warning);
  if (provider.warning !== null) warnings.push(provider.warning);
  if (main.value && provider.value) {
    warnings.push(
      'MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED is true but the Microsoft provider flow is not installed in this build; provider intake remains off',
    );
  }
  return {
    enabled: main.value,
    providerEnabled: false,
    providerRequested: provider.value,
    warnings,
  };
};

export const resolveMinecraftAccountLinkingBootSnapshot = (configService: {
  get: (key: string) => string | undefined;
}): MinecraftAccountLinkingBootSnapshot => {
  const config = readMinecraftAccountLinkingConfig(configService);
  return Object.freeze({
    enabled: config.enabled,
    providerEnabled: config.providerEnabled,
    providerRequested: config.providerRequested,
    warnings: Object.freeze([...config.warnings]),
  });
};

export const warnOnInvalidMinecraftAccountLinkingFlags = (
  configService: { get: (key: string) => string | undefined },
  logger: Pick<Logger, 'warn'> = new Logger('MinecraftAccountLinkingConfig'),
): void => {
  for (const warning of readMinecraftAccountLinkingConfig(configService).warnings) {
    logger.warn(warning);
  }
};
