/* eslint-disable anti-slop/no-known-value-widening, anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MINECRAFT_ACCOUNT_LINKING_CALLBACK_URI_ENV,
  MINECRAFT_ACCOUNT_LINKING_CLIENT_ID_ENV,
  MINECRAFT_ACCOUNT_LINKING_CLIENT_SECRET_FILE_ENV,
  MINECRAFT_ACCOUNT_LINKING_ENABLED_ENV,
  MINECRAFT_ACCOUNT_LINKING_LANDING_URI_ENV,
  MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED_ENV,
  parseMinecraftAccountLinkingFlag,
  readMinecraftAccountLinkingConfig,
  resolveMinecraftAccountLinkingBootSnapshot,
} from './minecraft-account-linking.config';

const configFor = (values: Record<string, string | undefined>) => ({
  get: (key: string): string | undefined => values[key],
});

const CLIENT_ID = '11111111-2222-4333-8444-555555555555';
const CALLBACK_URI = 'https://api.panel.example.com/api/me/minecraft-account/callback';
const LANDING_URI = 'https://panel.example.com/account/link/return';
const CLIENT_ORIGIN = 'https://panel.example.com';
const SECRET_SENTINEL = 'item12-client-secret-sentinel-value';

const makeSecretFile = (): { path: string; dir: string } => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'item12-config-'));
  const filePath = path.join(dir, 'client-secret');
  fs.writeFileSync(filePath, `${SECRET_SENTINEL}\n`, { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
  return { path: filePath, dir };
};

const validProviderEnv = (secretPath: string): Record<string, string> => ({
  [MINECRAFT_ACCOUNT_LINKING_ENABLED_ENV]: 'true',
  [MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED_ENV]: 'true',
  [MINECRAFT_ACCOUNT_LINKING_CLIENT_ID_ENV]: CLIENT_ID,
  [MINECRAFT_ACCOUNT_LINKING_CLIENT_SECRET_FILE_ENV]: secretPath,
  [MINECRAFT_ACCOUNT_LINKING_CALLBACK_URI_ENV]: CALLBACK_URI,
  [MINECRAFT_ACCOUNT_LINKING_LANDING_URI_ENV]: LANDING_URI,
  CORS_ORIGIN: CLIENT_ORIGIN,
});

describe('minecraft account linking flags and provider config', () => {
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
      provider: null,
    });
    const snapshot = resolveMinecraftAccountLinkingBootSnapshot(configFor({}));
    expect(snapshot).toEqual({
      enabled: false,
      providerEnabled: false,
      providerRequested: false,
      warnings: [],
      provider: null,
    });
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.warnings)).toBe(true);
  });

  it('accepts provider config only with both flags explicit true and valid provider-local values', () => {
    const secret = makeSecretFile();
    try {
      const snapshot = resolveMinecraftAccountLinkingBootSnapshot(
        configFor(validProviderEnv(secret.path)),
      );
      expect(snapshot.enabled).toBe(true);
      expect(snapshot.providerEnabled).toBe(true);
      expect(snapshot.providerRequested).toBe(true);
      expect(snapshot.warnings).toEqual([]);
      expect(snapshot.provider).toEqual({
        clientId: CLIENT_ID,
        clientSecret: SECRET_SENTINEL,
        callbackUri: CALLBACK_URI,
        landingUri: LANDING_URI,
        scope: 'XboxLive.signin',
        responseMode: 'query',
        codeChallengeMethod: 'S256',
      });
      expect(Object.isFrozen(snapshot.provider)).toBe(true);
    } finally {
      fs.rmSync(secret.dir, { recursive: true, force: true });
    }
  });

  it('keeps provider effective off when either flag is not explicit true', () => {
    const secret = makeSecretFile();
    try {
      const env = validProviderEnv(secret.path);
      for (const invalid of ['TRUE', 'yes', 'true ', undefined]) {
        const providerOff = readMinecraftAccountLinkingConfig(
          configFor({ ...env, [MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED_ENV]: invalid }),
        );
        expect(providerOff.providerEnabled).toBe(false);
        expect(providerOff.provider).toBeNull();
      }
      const masterOff = readMinecraftAccountLinkingConfig(
        configFor({ ...env, [MINECRAFT_ACCOUNT_LINKING_ENABLED_ENV]: 'false' }),
      );
      expect(masterOff.enabled).toBe(false);
      expect(masterOff.providerEnabled).toBe(false);
      expect(masterOff.provider).toBeNull();
      expect(masterOff.warnings).toEqual([]);
    } finally {
      fs.rmSync(secret.dir, { recursive: true, force: true });
    }
  });

  it('fails provider off without leaking secrets when provider config is incomplete or unsafe', () => {
    const secret = makeSecretFile();
    try {
      const base = validProviderEnv(secret.path);
      const cases: Array<[Record<string, string | undefined>, RegExp]> = [
        [{ ...base, [MINECRAFT_ACCOUNT_LINKING_CLIENT_ID_ENV]: 'not-a-guid' }, /CLIENT_ID/u],
        [
          {
            ...base,
            [MINECRAFT_ACCOUNT_LINKING_CALLBACK_URI_ENV]:
              'http://api.panel.example.com/api/me/minecraft-account/callback',
          },
          /CALLBACK_URI/u,
        ],
        [
          {
            ...base,
            [MINECRAFT_ACCOUNT_LINKING_CALLBACK_URI_ENV]:
              'https://api.panel.example.com/api/me/minecraft-account/callback?x=1',
          },
          /CALLBACK_URI/u,
        ],
        [
          {
            ...base,
            [MINECRAFT_ACCOUNT_LINKING_CALLBACK_URI_ENV]:
              'https://api.panel.example.com/api/me/minecraft-account/other',
          },
          /CALLBACK_URI/u,
        ],
        [
          {
            ...base,
            [MINECRAFT_ACCOUNT_LINKING_LANDING_URI_ENV]: 'https://evil.example/account/link/return',
          },
          /LANDING_URI/u,
        ],
        [
          { ...base, [MINECRAFT_ACCOUNT_LINKING_LANDING_URI_ENV]: `${LANDING_URI}?x=1` },
          /LANDING_URI/u,
        ],
        [
          { ...base, [MINECRAFT_ACCOUNT_LINKING_LANDING_URI_ENV]: `${LANDING_URI}#frag` },
          /LANDING_URI/u,
        ],
        [
          {
            ...base,
            [MINECRAFT_ACCOUNT_LINKING_LANDING_URI_ENV]:
              'http://panel.example.com/account/link/return',
          },
          /LANDING_URI/u,
        ],
        [
          { ...base, [MINECRAFT_ACCOUNT_LINKING_CLIENT_SECRET_FILE_ENV]: `${secret.path}-missing` },
          /CLIENT_SECRET_FILE/u,
        ],
        [
          { ...base, [MINECRAFT_ACCOUNT_LINKING_CLIENT_SECRET_FILE_ENV]: secret.dir },
          /CLIENT_SECRET_FILE/u,
        ],
      ];
      for (const [env, warningPattern] of cases) {
        const config = readMinecraftAccountLinkingConfig(configFor(env));
        expect(config.providerEnabled).toBe(false);
        expect(config.provider).toBeNull();
        expect(config.warnings).toHaveLength(1);
        expect(config.warnings[0]).toMatch(warningPattern);
        expect(config.warnings.join(' ')).not.toContain(SECRET_SENTINEL);
        expect(config.warnings.join(' ')).not.toContain(secret.path);
      }

      fs.chmodSync(secret.path, 0o644);
      const broadMode = readMinecraftAccountLinkingConfig(configFor(base));
      expect(broadMode.providerEnabled).toBe(false);
      expect(broadMode.provider).toBeNull();
      expect(broadMode.warnings[0]).toMatch(/0600/u);
      expect(broadMode.warnings.join(' ')).not.toContain(SECRET_SENTINEL);
    } finally {
      fs.rmSync(secret.dir, { recursive: true, force: true });
    }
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
    expect(config.provider).toBeNull();
    expect(config.warnings).toHaveLength(2);
    expect(config.warnings.join(' ')).not.toContain('secret');
  });
});
