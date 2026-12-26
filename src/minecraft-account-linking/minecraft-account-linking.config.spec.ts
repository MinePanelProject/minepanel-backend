import {
  MINECRAFT_ACCOUNT_LINKING_ENABLED_ENV,
  MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED_ENV,
  parseMinecraftAccountLinkingFlag,
  readMinecraftAccountLinkingConfig,
  resolveMinecraftAccountLinkingBootSnapshot,
} from './minecraft-account-linking.config';

const configFor = (values: Record<string, string | undefined>) => ({
  get: (key: string): string | undefined => values[key],
});

describe('minecraft account linking flags', () => {
  it('parses only exact true and false values and defaults off', () => {
    expect(parseMinecraftAccountLinkingFlag('FLAG', 'true')).toEqual({
      value: true,
      warning: null,
    });
    expect(parseMinecraftAccountLinkingFlag('FLAG', 'false')).toEqual({
      value: false,
      warning: null,
    });
    expect(parseMinecraftAccountLinkingFlag('FLAG', undefined)).toEqual({
      value: false,
      warning: null,
    });
    expect(parseMinecraftAccountLinkingFlag('FLAG', '')).toEqual({ value: false, warning: null });
    for (const invalid of ['TRUE', 'false ', ' true', '1', '0', 'yes', 'null', '{}']) {
      const parsed = parseMinecraftAccountLinkingFlag('FLAG', invalid);
      expect(parsed.value).toBe(false);
      expect(parsed.warning).toBe(
        'FLAG must be exactly "true" or "false"; minecraft account linking setting is off',
      );
    }
  });

  it('defaults master and provider off with no warnings', () => {
    const config = readMinecraftAccountLinkingConfig(configFor({}));
    expect(config).toEqual({
      enabled: false,
      providerEnabled: false,
      providerRequested: false,
      warnings: [],
    });
    const snapshot = resolveMinecraftAccountLinkingBootSnapshot(configFor({}));
    expect(snapshot).toEqual({
      enabled: false,
      providerEnabled: false,
      providerRequested: false,
      warnings: [],
    });
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.warnings)).toBe(true);
  });

  it('enables local self-service only with exact master true and keeps provider fail-closed', () => {
    const config = readMinecraftAccountLinkingConfig(
      configFor({
        [MINECRAFT_ACCOUNT_LINKING_ENABLED_ENV]: 'true',
        [MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED_ENV]: 'true',
      }),
    );
    expect(config.enabled).toBe(true);
    expect(config.providerRequested).toBe(true);
    expect(config.providerEnabled).toBe(false);
    expect(config.warnings).toEqual([
      'MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED is true but the Microsoft provider flow is not installed in this build; provider intake remains off',
    ]);
  });

  it('keeps provider effective off with master true and provider false', () => {
    const config = readMinecraftAccountLinkingConfig(
      configFor({ [MINECRAFT_ACCOUNT_LINKING_ENABLED_ENV]: 'true' }),
    );
    expect(config.enabled).toBe(true);
    expect(config.providerEnabled).toBe(false);
    expect(config.warnings).toEqual([]);
  });

  it('reports invalid flag warnings without echoing other configuration', () => {
    const config = readMinecraftAccountLinkingConfig(
      configFor({
        [MINECRAFT_ACCOUNT_LINKING_ENABLED_ENV]: 'maybe',
        [MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED_ENV]: 'TRUE',
      }),
    );
    expect(config.enabled).toBe(false);
    expect(config.providerEnabled).toBe(false);
    expect(config.warnings).toHaveLength(2);
    expect(config.warnings.join(' ')).not.toContain('secret');
  });
});
