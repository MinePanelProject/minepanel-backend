import crypto from 'node:crypto';

export const OFFLINE_PLAYER_NAME_PATTERN = /^[A-Za-z0-9_]{3,16}$/u;
export const CANONICAL_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export const isOfflinePlayerName = (value: unknown): value is string =>
  typeof value === 'string' && OFFLINE_PLAYER_NAME_PATTERN.test(value);

export const isCanonicalId = (value: unknown): value is string =>
  typeof value === 'string' && CANONICAL_ID_PATTERN.test(value);

/**
 * Java's conventional offline identifier:
 * `UUID.nameUUIDFromBytes(UTF-8("OfflinePlayer:" + exactName))` (MD5, UUID v3,
 * RFC 4122 variant). Deterministic compatibility identifier only: it proves no
 * account ownership.
 */
export const offlinePlayerUuid = (name: string): string => {
  const digest = crypto.createHash('md5').update(`OfflinePlayer:${name}`, 'utf8').digest();
  const bytes = Buffer.from(digest);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x30;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
};

/** Reservation guard key only: ASCII A-Z folded to a-z for validated ASCII names. */
export const asciiFoldOfflineName = (name: string): string =>
  name.replace(/[A-Z]/gu, (character) => character.toLowerCase());
