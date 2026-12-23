/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion */
import type { Server } from 'src/db/schema';
import {
  buildServerTargetTuple,
  SERVER_TARGET_TUPLE_FIELDS,
  sameServerTargetTuple,
  validateServerTargetTuple,
} from './target-identity';

const UUID = '3f1c2a9e-7b04-4c11-9a2d-5e6f708192a3';
const CONTAINER_ID = 'a'.repeat(64);

const makeRow = (overrides: Partial<Server> = {}): Server => ({
  id: UUID,
  name: 'Survival',
  provider: 'PAPER',
  version: '1.21.1',
  port: 25565,
  containerId: CONTAINER_ID,
  status: 'RUNNING',
  maxPlayers: 20,
  difficulty: 'NORMAL',
  gamemode: 'SURVIVAL',
  pvp: true,
  memoryLimitMb: 2048,
  motd: null,
  levelSeed: null,
  onlineMode: true,
  viewDistance: 10,
  allowFlight: false,
  worldPath: '/data/world',
  rconPassword: 'secret',
  ownerId: 'owner-1',
  accessType: 'OPEN',
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  ...overrides,
});

describe('server target identity tuple', () => {
  it('keeps the fixed ordered field set and excludes display/ownership/timestamp/secret fields', () => {
    const tuple = buildServerTargetTuple(makeRow());
    if (tuple === null) throw new Error('expected tuple');
    expect(SERVER_TARGET_TUPLE_FIELDS).toEqual([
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
    ]);
    expect(Object.keys(tuple)).toEqual([...SERVER_TARGET_TUPLE_FIELDS]);
    expect(Object.isFrozen(tuple)).toBe(true);
    expect(tuple).not.toHaveProperty('name');
    expect(tuple).not.toHaveProperty('ownerId');
    expect(tuple).not.toHaveProperty('accessType');
    expect(tuple).not.toHaveProperty('createdAt');
    expect(tuple).not.toHaveProperty('updatedAt');
    expect(tuple).not.toHaveProperty('rconPassword');
  });

  it('requires canonical lower-case server UUID, full lower-case Docker hex id and RUNNING status', () => {
    expect(buildServerTargetTuple(makeRow({ id: UUID.toUpperCase() }))).toBeNull();
    expect(buildServerTargetTuple(makeRow({ id: 'server-1' }))).toBeNull();
    expect(buildServerTargetTuple(makeRow({ containerId: 'container-1' }))).toBeNull();
    expect(buildServerTargetTuple(makeRow({ containerId: 'A'.repeat(64) }))).toBeNull();
    expect(buildServerTargetTuple(makeRow({ containerId: CONTAINER_ID.slice(0, 12) }))).toBeNull();
    expect(buildServerTargetTuple(makeRow({ containerId: null }))).toBeNull();
    expect(buildServerTargetTuple(makeRow({ status: 'STOPPED' }))).toBeNull();
    expect(buildServerTargetTuple(makeRow({ status: 'STARTING' }))).toBeNull();
  });

  it('compares fields exactly: null distinct from empty string, no trimming or numeric coercion', () => {
    const base = buildServerTargetTuple(makeRow());
    const nullable = buildServerTargetTuple(
      makeRow({ motd: null, levelSeed: null, worldPath: null }),
    );
    if (base === null || nullable === null) throw new Error('expected tuples');
    expect(base.motd).toBeNull();
    expect(nullable.motd).toBeNull();
    expect(sameServerTargetTuple(base, nullable)).toBe(false);

    const emptyStrings = buildServerTargetTuple(
      makeRow({ motd: '', levelSeed: '', worldPath: '' }),
    );
    if (emptyStrings === null) throw new Error('expected tuple');
    expect(emptyStrings.motd).toBe('');
    expect(sameServerTargetTuple(nullable, emptyStrings)).toBe(false);

    const padded = buildServerTargetTuple(makeRow({ motd: ' pseudo' }));
    const plain = buildServerTargetTuple(makeRow({ motd: 'pseudo' }));
    if (padded === null || plain === null) throw new Error('expected tuples');
    expect(sameServerTargetTuple(padded, plain)).toBe(false);

    expect(buildServerTargetTuple(makeRow({ port: '25565' as unknown as number }))).toBeNull();
    expect(buildServerTargetTuple(makeRow({ pvp: 'true' as unknown as boolean }))).toBeNull();
    expect(buildServerTargetTuple(makeRow({ motd: 0 as unknown as string }))).toBeNull();
  });

  it('validates external expected tuples strictly and rejects extra or missing fields', () => {
    const tuple = buildServerTargetTuple(makeRow());
    if (tuple === null) throw new Error('expected tuple');
    const validated = validateServerTargetTuple(tuple);
    expect(validated).toEqual(tuple);
    expect(Object.isFrozen(validated)).toBe(true);

    expect(validateServerTargetTuple({ ...tuple, name: 'display' })).toBeNull();
    const { worldPath: _omitted, ...missing } = tuple;
    expect(validateServerTargetTuple(missing)).toBeNull();
    expect(validateServerTargetTuple({ ...tuple, status: 'STOPPED' })).toBeNull();
    expect(validateServerTargetTuple({ ...tuple, port: 25565.5 })).toBeNull();
    expect(validateServerTargetTuple(null)).toBeNull();
    expect(validateServerTargetTuple('tuple')).toBeNull();
  });

  it('exact equality passes for identical rebuilt tuples including empty-string and null values', () => {
    const left = buildServerTargetTuple(
      makeRow({ motd: '', levelSeed: null, worldPath: '/data/world', provider: 'VANILLA' }),
    );
    const right = buildServerTargetTuple(
      makeRow({ motd: '', levelSeed: null, worldPath: '/data/world', provider: 'VANILLA' }),
    );
    if (left === null || right === null) throw new Error('expected tuples');
    expect(sameServerTargetTuple(left, right)).toBe(true);
    expect(sameServerTargetTuple(left, { ...right, version: '1.21.2' })).toBe(false);
    expect(sameServerTargetTuple(left, { ...right, allowFlight: true })).toBe(false);
  });
});
