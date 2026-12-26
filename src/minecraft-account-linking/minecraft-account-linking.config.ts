/* eslint-disable anti-slop/no-known-value-widening */
import fs from 'node:fs';
import net from 'node:net';
import { Logger } from '@nestjs/common';
import { getCanonicalCorsOrigin } from 'src/common/cors-origin';

export const MINECRAFT_ACCOUNT_LINKING_ENABLED_ENV = 'MINECRAFT_ACCOUNT_LINKING_ENABLED';
export const MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED_ENV =
  'MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED';
export const MINECRAFT_ACCOUNT_LINKING_CLIENT_ID_ENV =
  'MINECRAFT_ACCOUNT_LINKING_MICROSOFT_CLIENT_ID';
export const MINECRAFT_ACCOUNT_LINKING_CLIENT_SECRET_FILE_ENV =
  'MINECRAFT_ACCOUNT_LINKING_MICROSOFT_CLIENT_SECRET_FILE';
export const MINECRAFT_ACCOUNT_LINKING_CALLBACK_URI_ENV = 'MINECRAFT_ACCOUNT_LINKING_CALLBACK_URI';
export const MINECRAFT_ACCOUNT_LINKING_LANDING_URI_ENV = 'MINECRAFT_ACCOUNT_LINKING_LANDING_URI';

export const MINECRAFT_CALLBACK_PATH = '/api/me/minecraft-account/callback';
export const MINECRAFT_PROVIDER_SCOPE = 'XboxLive.signin';
export const MINECRAFT_PROVIDER_RESPONSE_MODE = 'query';
export const MINECRAFT_PROVIDER_CODE_CHALLENGE_METHOD = 'S256';

export interface MinecraftAccountLinkingProviderConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly callbackUri: string;
  readonly landingUri: string;
  readonly scope: typeof MINECRAFT_PROVIDER_SCOPE;
  readonly responseMode: typeof MINECRAFT_PROVIDER_RESPONSE_MODE;
  readonly codeChallengeMethod: typeof MINECRAFT_PROVIDER_CODE_CHALLENGE_METHOD;
}

export interface MinecraftAccountLinkingConfig {
  enabled: boolean;
  providerEnabled: boolean;
  providerRequested: boolean;
  warnings: string[];
  provider: MinecraftAccountLinkingProviderConfig | null;
}

export interface MinecraftAccountLinkingBootSnapshot {
  readonly enabled: boolean;
  readonly providerEnabled: boolean;
  readonly providerRequested: boolean;
  readonly warnings: readonly string[];
  readonly provider: MinecraftAccountLinkingProviderConfig | null;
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

const HOSTNAME_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const CLIENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const SECRET_MAX_BYTES = 1024;
const LANDING_PATH = /^(?:\/(?:[A-Za-z0-9._~-]+))+\/?$/u;

const isCanonicalHttpsHostname = (hostname: string): boolean => {
  if (hostname.length === 0 || hostname.length > 253) return false;
  if (hostname !== hostname.toLowerCase()) return false;
  if (net.isIP(hostname) !== 0) return false;
  const labels = hostname.split('.');
  if (labels.length < 2) return false;
  if (!labels.every((label) => HOSTNAME_LABEL.test(label))) return false;
  return !/^[0-9]+$/u.test(labels.at(-1) ?? '');
};

const parseHttpsUri = (raw: string | undefined): { url: URL; raw: string } | { error: string } => {
  if (raw === undefined) return { error: 'missing' };
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return { error: 'malformed' };
  if (trimmed !== raw) return { error: 'malformed' };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { error: 'malformed' };
  }
  if (parsed.protocol !== 'https:') return { error: 'not_https' };
  if (parsed.username !== '' || parsed.password !== '') return { error: 'credentials' };
  if (parsed.search !== '' || parsed.hash !== '') return { error: 'query_or_fragment' };
  if (parsed.port !== '' && parsed.port !== '443') return { error: 'port' };
  if (!isCanonicalHttpsHostname(parsed.hostname)) return { error: 'host' };
  return { url: parsed, raw: trimmed };
};

const readClientSecretFile = (filePath: string | undefined): string | null => {
  if (filePath === undefined) return null;
  const trimmed = filePath.trim();
  if (trimmed.length === 0 || trimmed !== filePath) return null;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(trimmed);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  if ((stat.mode & 0o077) !== 0) return null;
  const uid = process.getuid?.() ?? null;
  if (uid !== null && stat.uid !== uid) return null;
  if (stat.size <= 0 || stat.size > SECRET_MAX_BYTES) return null;
  let content: string;
  try {
    content = fs.readFileSync(trimmed, 'utf8');
  } catch {
    return null;
  }
  if (content.endsWith('\r\n')) content = content.slice(0, -2);
  else if (content.endsWith('\n')) content = content.slice(0, -1);
  if (content.length === 0 || Buffer.byteLength(content, 'utf8') > SECRET_MAX_BYTES) return null;
  for (const character of content) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f || /\s/u.test(character)) return null;
  }
  return content;
};

const readProviderConfig = (
  configService: { get: (key: string) => string | undefined },
  warnings: string[],
): MinecraftAccountLinkingProviderConfig | null => {
  const rawClientId = configService.get(MINECRAFT_ACCOUNT_LINKING_CLIENT_ID_ENV);
  const clientId = rawClientId !== undefined ? rawClientId.trim() : '';
  if (rawClientId === undefined || clientId !== rawClientId || !CLIENT_ID_PATTERN.test(clientId)) {
    warnings.push(
      `${MINECRAFT_ACCOUNT_LINKING_CLIENT_ID_ENV} must be a confidential application client GUID; provider intake disabled`,
    );
    return null;
  }

  const clientSecret = readClientSecretFile(
    configService.get(MINECRAFT_ACCOUNT_LINKING_CLIENT_SECRET_FILE_ENV),
  );
  if (clientSecret === null) {
    warnings.push(
      `${MINECRAFT_ACCOUNT_LINKING_CLIENT_SECRET_FILE_ENV} must be a regular file owned by the backend user with owner-only permissions (0600) and a bounded single-line secret; provider intake disabled`,
    );
    return null;
  }

  const callback = parseHttpsUri(configService.get(MINECRAFT_ACCOUNT_LINKING_CALLBACK_URI_ENV));
  if ('error' in callback || callback.url.pathname !== MINECRAFT_CALLBACK_PATH) {
    warnings.push(
      `${MINECRAFT_ACCOUNT_LINKING_CALLBACK_URI_ENV} must be the exact HTTPS callback URI for ${MINECRAFT_CALLBACK_PATH}; provider intake disabled`,
    );
    return null;
  }
  const callbackUri = `${callback.url.origin}${callback.url.pathname}`;

  const landing = parseHttpsUri(configService.get(MINECRAFT_ACCOUNT_LINKING_LANDING_URI_ENV));
  if ('error' in landing) {
    warnings.push(
      `${MINECRAFT_ACCOUNT_LINKING_LANDING_URI_ENV} must be an exact HTTPS landing URI with no query or fragment; provider intake disabled`,
    );
    return null;
  }
  let canonicalOrigin: string;
  try {
    canonicalOrigin = getCanonicalCorsOrigin({
      get: (key, fallback) => configService.get(key) ?? fallback,
    });
  } catch {
    warnings.push(
      `${MINECRAFT_ACCOUNT_LINKING_LANDING_URI_ENV} requires a valid trusted client origin; provider intake disabled`,
    );
    return null;
  }
  if (landing.url.origin !== canonicalOrigin || !LANDING_PATH.test(landing.url.pathname)) {
    warnings.push(
      `${MINECRAFT_ACCOUNT_LINKING_LANDING_URI_ENV} must be on the configured trusted client origin with a bounded path; provider intake disabled`,
    );
    return null;
  }
  if (landing.url.pathname.split('/').some((segment) => segment === '.' || segment === '..')) {
    warnings.push(
      `${MINECRAFT_ACCOUNT_LINKING_LANDING_URI_ENV} must not contain dot segments; provider intake disabled`,
    );
    return null;
  }

  return Object.freeze({
    clientId,
    clientSecret,
    callbackUri,
    landingUri: landing.raw,
    scope: MINECRAFT_PROVIDER_SCOPE,
    responseMode: MINECRAFT_PROVIDER_RESPONSE_MODE,
    codeChallengeMethod: MINECRAFT_PROVIDER_CODE_CHALLENGE_METHOD,
  });
};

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

  let providerConfig: MinecraftAccountLinkingProviderConfig | null = null;
  if (main.value && provider.value) {
    providerConfig = readProviderConfig(configService, warnings);
  }

  return {
    enabled: main.value,
    providerEnabled: main.value && provider.value && providerConfig !== null,
    providerRequested: provider.value,
    warnings,
    provider: providerConfig,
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
    provider: config.provider,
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
