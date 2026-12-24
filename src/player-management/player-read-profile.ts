/* eslint-disable anti-slop/no-known-value-widening, anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import crypto from 'node:crypto';

/**
 * Versioned portable read-profile projection (B2 design §2.1).
 *
 * The digest is SHA-256 over a compact UTF-8 JSON array that starts with the
 * v2 schema tag and then exactly the 17 enumerated non-secret fields below.
 * Excluded by contract: UUIDs, host/data/config paths, allocated game ports,
 * display settings/strings, timestamps, dynamic membership and secrets. Those
 * fields remain subject to runtime/enrollment checks, never this digest.
 */
export const PLAYER_READ_PROFILE_SCHEMA_V2 = 'minepanel.player-read-profile.v2' as const;

export const PLAYER_READ_PROFILE_FIELDS_V2 = [
  'provider',
  'gameVersion',
  'platform',
  'onlineMode',
  'whiteList',
  'enforceWhitelist',
  'producerLocale',
  'launcherLocale',
  'enableRcon',
  'rconClientHost',
  'rconClientPort',
  'rconExposure',
  'launchPolicy',
  'extensionsPolicy',
  'namePolicy',
  'whitelistSourcePolicy',
  'overridePolicy',
] as const;

export type PortableProfileFieldV2 = (typeof PLAYER_READ_PROFILE_FIELDS_V2)[number];

export type PortableProfileV2 = Readonly<{
  provider: 'VANILLA';
  gameVersion: '1.21.1';
  platform: 'linux/arm64';
  onlineMode: boolean;
  whiteList: boolean;
  enforceWhitelist: boolean;
  producerLocale: 'en_us';
  launcherLocale: string;
  enableRcon: true;
  rconClientHost: '127.0.0.1';
  rconClientPort: 25575;
  rconExposure: 'unpublished';
  launchPolicy: 'managed-vanilla-v1';
  extensionsPolicy: 'vanilla-only-v1';
  namePolicy: 'raw-name-only-v1';
  whitelistSourcePolicy: 'fixed-local-no-sync-v1';
  overridePolicy: 'image-plus-managed-v1';
}>;

export const PLAYER_READ_DEFAULTABLE_FIELDS_V2 = [
  'onlineMode',
  'whiteList',
  'enforceWhitelist',
] as const;

export type PortableProfileDefaultableFieldV2 = (typeof PLAYER_READ_DEFAULTABLE_FIELDS_V2)[number];

export const PLAYER_READ_VERIFIED_DEFAULTS_V2: Readonly<
  Partial<Record<PortableProfileDefaultableFieldV2, boolean>>
> = Object.freeze({
  // Only a pinned launcher/Vanilla capture may add a verified default here.
});

const LAUNCHER_LOCALE_PATTERN = /^[A-Za-z0-9_.-]{1,32}$/u;
const PROFILE_KEYS_V2 = PLAYER_READ_PROFILE_FIELDS_V2;
const DEFAULTABLE_SET = new Set<string>(PLAYER_READ_DEFAULTABLE_FIELDS_V2);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasExactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => {
  const actual = Object.keys(value);
  if (actual.length !== keys.length) return false;
  return keys.every((key) => Object.hasOwn(value, key));
};

const isValidPortableProfileV2 = (value: unknown): value is PortableProfileV2 => {
  if (!isRecord(value) || !hasExactKeys(value, PROFILE_KEYS_V2)) return false;
  return (
    value.provider === 'VANILLA' &&
    value.gameVersion === '1.21.1' &&
    value.platform === 'linux/arm64' &&
    typeof value.onlineMode === 'boolean' &&
    typeof value.whiteList === 'boolean' &&
    typeof value.enforceWhitelist === 'boolean' &&
    value.producerLocale === 'en_us' &&
    typeof value.launcherLocale === 'string' &&
    LAUNCHER_LOCALE_PATTERN.test(value.launcherLocale) &&
    value.enableRcon === true &&
    value.rconClientHost === '127.0.0.1' &&
    value.rconClientPort === 25575 &&
    value.rconExposure === 'unpublished' &&
    value.launchPolicy === 'managed-vanilla-v1' &&
    value.extensionsPolicy === 'vanilla-only-v1' &&
    value.namePolicy === 'raw-name-only-v1' &&
    value.whitelistSourcePolicy === 'fixed-local-no-sync-v1' &&
    value.overridePolicy === 'image-plus-managed-v1'
  );
};

/**
 * Validates and freezes an exact v2 portable profile. Unknown keys, nulls,
 * optional values, freeform strings and ambiguous labels are rejected.
 */
export const freezePortableProfileV2 = (input: unknown): PortableProfileV2 | null => {
  if (!isValidPortableProfileV2(input)) return null;
  return Object.freeze({
    provider: 'VANILLA',
    gameVersion: '1.21.1',
    platform: 'linux/arm64',
    onlineMode: input.onlineMode,
    whiteList: input.whiteList,
    enforceWhitelist: input.enforceWhitelist,
    producerLocale: 'en_us',
    launcherLocale: input.launcherLocale,
    enableRcon: true,
    rconClientHost: '127.0.0.1',
    rconClientPort: 25575,
    rconExposure: 'unpublished',
    launchPolicy: 'managed-vanilla-v1',
    extensionsPolicy: 'vanilla-only-v1',
    namePolicy: 'raw-name-only-v1',
    whitelistSourcePolicy: 'fixed-local-no-sync-v1',
    overridePolicy: 'image-plus-managed-v1',
  });
};

/**
 * Canonical JSON-array projection of the 17 v2 profile fields.
 * Order is pinned by PLAYER_READ_PROFILE_FIELDS_V2; no normalization or trim.
 */
export const playerReadProfileProjectionV2 = (profile: PortableProfileV2): string =>
  JSON.stringify([
    PLAYER_READ_PROFILE_SCHEMA_V2,
    profile.provider,
    profile.gameVersion,
    profile.platform,
    profile.onlineMode,
    profile.whiteList,
    profile.enforceWhitelist,
    profile.producerLocale,
    profile.launcherLocale,
    profile.enableRcon,
    profile.rconClientHost,
    profile.rconClientPort,
    profile.rconExposure,
    profile.launchPolicy,
    profile.extensionsPolicy,
    profile.namePolicy,
    profile.whitelistSourcePolicy,
    profile.overridePolicy,
  ]);

/** SHA-256 hex of the v2 portable profile projection, or null when invalid. */
export const computePortableProfileDigestV2 = (input: unknown): string | null => {
  const profile = freezePortableProfileV2(input);
  if (profile === null) return null;
  return crypto
    .createHash('sha256')
    .update(playerReadProfileProjectionV2(profile), 'utf8')
    .digest('hex');
};

/**
 * Normalizes only the explicitly defaultable startup fields. An absent field
 * is accepted only when a verified pinned default is supplied by the reviewed
 * caller configuration; unknown/conflicting defaults or any extra key reject.
 * An explicit boolean equal to the verified default hashes identically.
 */
export const normalizePortableProfileV2 = (
  input: unknown,
  verifiedDefaults: Readonly<
    Partial<Record<PortableProfileDefaultableFieldV2, boolean>>
  > = PLAYER_READ_VERIFIED_DEFAULTS_V2,
): PortableProfileV2 | null => {
  if (!isRecord(input)) return null;
  const allowedKeys = new Set<string>(PROFILE_KEYS_V2);
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) return null;
  }
  const normalized: Record<string, unknown> = {};
  for (const key of PROFILE_KEYS_V2) {
    if (Object.hasOwn(input, key) && input[key] !== undefined) {
      if (DEFAULTABLE_SET.has(key) && typeof input[key] !== 'boolean') return null;
      normalized[key] = input[key];
      continue;
    }
    if (!DEFAULTABLE_SET.has(key)) return null;
    const field = key as PortableProfileDefaultableFieldV2;
    const fallback = verifiedDefaults[field];
    if (typeof fallback !== 'boolean') return null;
    normalized[key] = fallback;
  }
  return freezePortableProfileV2(normalized);
};

/**
 * Reviewed immutable baseline emitted by the pinned image
 * `itzg/minecraft-server:2026.8.2@sha256:efa878...b31d2ce4` (Docker 29.9.3,
 * linux/arm64) and flattened into container `Config.Env` behind the managed
 * create keys. The image's own `EULA=`, `TYPE=VANILLA` and `VERSION=LATEST`
 * entries are superseded by the managed-create overrides below.
 */
export const PLAYER_READ_IMAGE_BASELINE_ENV_V2 = Object.freeze({
  GID: '1000',
  JAVA_HOME: '/opt/java/openjdk',
  JAVA_VERSION: 'jdk-25.0.4+7',
  LANG: 'en_US.UTF-8',
  LANGUAGE: 'en_US:en',
  LC_ALL: 'en_US.UTF-8',
  PATH: '/opt/java/openjdk/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  UID: '1000',
});

/**
 * Reviewed managed-create ENV allowlist (design §2.1): pinned immutable image
 * baseline keys plus exact managed-create keys. `DockerService.buildEnv` is
 * the only managed source; keys not in this exact case-sensitive set
 * (including case aliases, duplicates and unreviewed overrides) reject. No
 * value is retained by this projection.
 */
export const PLAYER_READ_ENV_ALLOWLIST_V2 = [
  'EULA',
  'ENABLE_RCON',
  'TYPE',
  'VERSION',
  'MEMORY',
  'MAX_PLAYERS',
  'DIFFICULTY',
  'MODE',
  'ONLINE_MODE',
  'VIEW_DISTANCE',
  'ALLOW_FLIGHT',
  'PVP',
  'MOTD',
  'SEED',
  ...Object.keys(PLAYER_READ_IMAGE_BASELINE_ENV_V2),
] as const;

export const PLAYER_READ_ENV_REQUIRED_V2 = [
  'EULA',
  'ENABLE_RCON',
  'TYPE',
  'VERSION',
  'MEMORY',
  'ONLINE_MODE',
  ...Object.keys(PLAYER_READ_IMAGE_BASELINE_ENV_V2),
] as const;

const ENV_KEYS = new Set<string>(PLAYER_READ_ENV_ALLOWLIST_V2);
const ENV_KEY_PATTERN = /^[A-Z][A-Z0-9_]{0,31}$/u;
const ENV_MEMORY_PATTERN = /^[1-9][0-9]{0,4}M$/u;
const ENV_MAX_PLAYERS_PATTERN = /^[1-9][0-9]{0,2}$/u;
const ENV_VIEW_DISTANCE_PATTERN = /^(?:[1-9]|[12][0-9]|3[0-2])$/u;
const ENV_BOOL_PATTERN = /^(?:TRUE|FALSE)$/u;
const ENV_DIFFICULTIES = new Set(['peaceful', 'easy', 'normal', 'hard']);
const ENV_GAMEMODES = new Set(['survival', 'creative', 'adventure', 'spectator']);

const validSafeText = (value: string): boolean =>
  value.length <= 256 &&
  !value.includes('\r') &&
  !value.includes('\n') &&
  !value.includes('\u0000');

const validEnvValue = (key: string, value: string): boolean => {
  if (Object.hasOwn(PLAYER_READ_IMAGE_BASELINE_ENV_V2, key)) {
    return (
      PLAYER_READ_IMAGE_BASELINE_ENV_V2[key as keyof typeof PLAYER_READ_IMAGE_BASELINE_ENV_V2] ===
      value
    );
  }
  switch (key) {
    case 'EULA':
      return value === 'TRUE';
    case 'ENABLE_RCON':
      return value === 'TRUE';
    case 'TYPE':
      return value === 'VANILLA';
    case 'VERSION':
      return value === '1.21.1';
    case 'MEMORY':
      return ENV_MEMORY_PATTERN.test(value);
    case 'ONLINE_MODE':
    case 'ALLOW_FLIGHT':
    case 'PVP':
      return ENV_BOOL_PATTERN.test(value);
    case 'MAX_PLAYERS': {
      if (!ENV_MAX_PLAYERS_PATTERN.test(value)) return false;
      const maxPlayers = Number(value);
      return Number.isSafeInteger(maxPlayers) && maxPlayers >= 1 && maxPlayers <= 128;
    }
    case 'DIFFICULTY':
      return ENV_DIFFICULTIES.has(value);
    case 'MODE':
      return ENV_GAMEMODES.has(value);
    case 'VIEW_DISTANCE':
      return ENV_VIEW_DISTANCE_PATTERN.test(value);
    case 'MOTD':
    case 'SEED':
      return validSafeText(value);
    default:
      return false;
  }
};

export type PortableEnvProjectionV2 = Readonly<{
  keys: readonly string[];
}>;

/**
 * Strict managed-create env allowlist check. Rejects malformed entries,
 * duplicate keys, case aliases, unexpected/unreviewed keys and values outside
 * the pinned image/Vanilla rules. Returns only the sorted key list: raw env
 * values never enter the portable profile or durable evidence.
 */
export const projectPortableEnvV2 = (entries: unknown): PortableEnvProjectionV2 | null => {
  if (!Array.isArray(entries)) return null;
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'string') return null;
    const separator = entry.indexOf('=');
    if (separator <= 0) return null;
    const key = entry.slice(0, separator);
    const value = entry.slice(separator + 1);
    if (!ENV_KEY_PATTERN.test(key) || !ENV_KEYS.has(key)) return null;
    if (seen.has(key)) return null;
    if (!validEnvValue(key, value)) return null;
    seen.add(key);
    keys.push(key);
  }
  for (const required of PLAYER_READ_ENV_REQUIRED_V2) {
    if (!seen.has(required)) return null;
  }
  keys.sort();
  return Object.freeze({ keys: Object.freeze(keys) });
};
