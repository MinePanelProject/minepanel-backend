/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-chained-type-assertions */
import type { Server } from 'src/db/schema';

/**
 * Exact, migration-free managed-server target identity (B1 design §2.1).
 * Conservative snapshot of actual provisioned inputs plus worldPath; display
 * fields, ownership/timestamps and rconPassword are deliberately excluded.
 */
export const SERVER_TARGET_TUPLE_FIELDS = [
  'id',
  'containerId',
  'status',
  'provider',
  'version',
  'port',
  'maxPlayers',
  'difficulty',
  'gamemode',
  'pvp',
  'memoryLimitMb',
  'motd',
  'levelSeed',
  'onlineMode',
  'viewDistance',
  'allowFlight',
  'worldPath',
] as const;

export type ServerTargetSource = Pick<Server, (typeof SERVER_TARGET_TUPLE_FIELDS)[number]>;

export type ServerTargetTuple = Readonly<{
  id: string;
  containerId: string;
  status: 'RUNNING';
  provider: string;
  version: string;
  port: number;
  maxPlayers: number;
  difficulty: string;
  gamemode: string;
  pvp: boolean;
  memoryLimitMb: number;
  motd: string | null;
  levelSeed: string | null;
  onlineMode: boolean;
  viewDistance: number;
  allowFlight: boolean;
  worldPath: string | null;
}>;

const CANONICAL_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const CANONICAL_DOCKER_ID_PATTERN = /^[0-9a-f]{64}$/u;

const isCanonicalUuid = (value: unknown): value is string =>
  typeof value === 'string' && CANONICAL_UUID_PATTERN.test(value);

const isCanonicalDockerId = (value: unknown): value is string =>
  typeof value === 'string' && CANONICAL_DOCKER_ID_PATTERN.test(value);

const isSafeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value);

const isExactString = (value: unknown): value is string => typeof value === 'string';

const isNullableExactString = (value: unknown): value is string | null =>
  value === null || typeof value === 'string';

/** Builds the frozen tuple from a validated record; null when not a valid RUNNING target. */
const tupleFromRecord = (row: Record<string, unknown>): ServerTargetTuple | null => {
  const id = row.id;
  const containerId = row.containerId;
  const status = row.status;
  const provider = row.provider;
  const version = row.version;
  const port = row.port;
  const maxPlayers = row.maxPlayers;
  const difficulty = row.difficulty;
  const gamemode = row.gamemode;
  const pvp = row.pvp;
  const memoryLimitMb = row.memoryLimitMb;
  const motd = row.motd;
  const levelSeed = row.levelSeed;
  const onlineMode = row.onlineMode;
  const viewDistance = row.viewDistance;
  const allowFlight = row.allowFlight;
  const worldPath = row.worldPath;

  if (!isCanonicalUuid(id)) return null;
  if (!isCanonicalDockerId(containerId)) return null;
  if (status !== 'RUNNING') return null;
  if (!isExactString(provider) || !isExactString(version)) return null;
  if (!isSafeInteger(port) || !isSafeInteger(maxPlayers)) return null;
  if (!isSafeInteger(memoryLimitMb) || !isSafeInteger(viewDistance)) return null;
  if (!isExactString(difficulty) || !isExactString(gamemode)) return null;
  if (typeof pvp !== 'boolean' || typeof onlineMode !== 'boolean') return null;
  if (typeof allowFlight !== 'boolean') return null;
  if (!isNullableExactString(motd)) return null;
  if (!isNullableExactString(levelSeed)) return null;
  if (!isNullableExactString(worldPath)) return null;

  return Object.freeze({
    id,
    containerId,
    status: 'RUNNING' as const,
    provider,
    version,
    port,
    maxPlayers,
    difficulty,
    gamemode,
    pvp,
    memoryLimitMb,
    motd,
    levelSeed,
    onlineMode,
    viewDistance,
    allowFlight,
    worldPath,
  });
};

/** Parses a raw server-row projection; extra non-tuple columns are ignored. */
export const buildServerTargetTupleFromFields = (input: unknown): ServerTargetTuple | null => {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const row = input as Record<string, unknown>;
  for (const field of SERVER_TARGET_TUPLE_FIELDS) {
    if (!Object.hasOwn(row, field)) return null;
  }
  return tupleFromRecord(row);
};

/** Builds the frozen tuple from a server row; null when the row is not a valid RUNNING target. */
export const buildServerTargetTuple = (row: ServerTargetSource): ServerTargetTuple | null =>
  tupleFromRecord(row as unknown as Record<string, unknown>);

/**
 * Validates an externally captured expected tuple: exact key set, canonical
 * lower-case UUID and full Docker hex ID, exact scalar kinds, null distinct
 * from empty string. Returns a frozen copy or null when invalid.
 */
export const validateServerTargetTuple = (input: unknown): ServerTargetTuple | null => {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== SERVER_TARGET_TUPLE_FIELDS.length) return null;
  for (const field of SERVER_TARGET_TUPLE_FIELDS) {
    if (!Object.hasOwn(record, field)) return null;
  }

  if (!isCanonicalUuid(record.id)) return null;
  if (!isCanonicalDockerId(record.containerId)) return null;
  if (record.status !== 'RUNNING') return null;
  if (!isExactString(record.provider) || !isExactString(record.version)) return null;
  if (!isSafeInteger(record.port) || !isSafeInteger(record.maxPlayers)) return null;
  if (!isSafeInteger(record.memoryLimitMb) || !isSafeInteger(record.viewDistance)) return null;
  if (!isExactString(record.difficulty) || !isExactString(record.gamemode)) return null;
  if (typeof record.pvp !== 'boolean' || typeof record.onlineMode !== 'boolean') return null;
  if (typeof record.allowFlight !== 'boolean') return null;
  if (!isNullableExactString(record.motd)) return null;
  if (!isNullableExactString(record.levelSeed)) return null;
  if (!isNullableExactString(record.worldPath)) return null;

  return Object.freeze({
    id: record.id,
    containerId: record.containerId,
    status: 'RUNNING',
    provider: record.provider,
    version: record.version,
    port: record.port,
    maxPlayers: record.maxPlayers,
    difficulty: record.difficulty,
    gamemode: record.gamemode,
    pvp: record.pvp,
    memoryLimitMb: record.memoryLimitMb,
    motd: record.motd,
    levelSeed: record.levelSeed,
    onlineMode: record.onlineMode,
    viewDistance: record.viewDistance,
    allowFlight: record.allowFlight,
    worldPath: record.worldPath,
  });
};

/** Exact field-by-field comparison in fixed tuple order; no coercion or normalization. */
export const sameServerTargetTuple = (
  left: ServerTargetTuple,
  right: ServerTargetTuple,
): boolean => {
  for (const field of SERVER_TARGET_TUPLE_FIELDS) {
    if (left[field] !== right[field]) return false;
  }
  return true;
};
