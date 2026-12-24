/* eslint-disable anti-slop/no-runtime-typeof */
export const PLAYER_READ_CANONICAL_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export const isCanonicalPlayerReadUuid = (value: unknown): value is string =>
  typeof value === 'string' && PLAYER_READ_CANONICAL_UUID_PATTERN.test(value);
