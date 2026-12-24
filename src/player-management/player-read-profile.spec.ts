/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */

import {
  makePortableProfileV2,
  makeSealedEnrollmentInput,
} from '../../test/support/player-read-enrollment-fixture';
import {
  computePortableProfileDigestV2,
  freezePortableProfileV2,
  normalizePortableProfileV2,
  PLAYER_READ_ENV_ALLOWLIST_V2,
  PLAYER_READ_ENV_REQUIRED_V2,
  PLAYER_READ_IMAGE_BASELINE_ENV_V2,
  PLAYER_READ_PROFILE_FIELDS_V2,
  PLAYER_READ_PROFILE_SCHEMA_V2,
  type PortableProfileV2,
  playerReadProfileProjectionV2,
  projectPortableEnvV2,
} from './player-read-profile';

const GOLDEN_PROJECTION =
  '["minepanel.player-read-profile.v2","VANILLA","1.21.1","linux/arm64",true,false,false,"en_us","en_US.UTF-8",true,"127.0.0.1",25575,"unpublished","managed-vanilla-v1","vanilla-only-v1","raw-name-only-v1","fixed-local-no-sync-v1","image-plus-managed-v1"]';
const GOLDEN_DIGEST = '81d59e40864ac3e8252e32ba536638e5bb26d9f8283bc5da3d5ac129a9cd19c2';

const baselineEnv = Object.entries(PLAYER_READ_IMAGE_BASELINE_ENV_V2).map(
  ([key, value]) => `${key}=${value}`,
);

const validEnv = [
  'EULA=TRUE',
  'ENABLE_RCON=TRUE',
  'TYPE=VANILLA',
  'VERSION=1.21.1',
  'MEMORY=1024M',
  'ONLINE_MODE=TRUE',
  'MAX_PLAYERS=20',
  'DIFFICULTY=normal',
  'MODE=survival',
  'VIEW_DISTANCE=10',
  'ALLOW_FLIGHT=FALSE',
  'PVP=TRUE',
  'MOTD=Welcome to the server',
  'SEED=123456789',
  ...baselineEnv,
];

describe('portable read-profile v2 digest projection', () => {
  it('pins the ordered canonical JSON array, schema tag and SHA-256 golden vector', () => {
    const profile = makePortableProfileV2();
    expect(PLAYER_READ_PROFILE_SCHEMA_V2).toBe('minepanel.player-read-profile.v2');
    expect(PLAYER_READ_PROFILE_FIELDS_V2).toEqual([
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
    ]);
    expect(playerReadProfileProjectionV2(profile)).toBe(GOLDEN_PROJECTION);
    expect(computePortableProfileDigestV2(profile)).toBe(GOLDEN_DIGEST);
    expect(Object.isFrozen(freezePortableProfileV2(profile))).toBe(true);
  });

  it('drifts or rejects one changed value for every included field', () => {
    const alternatives: Record<(typeof PLAYER_READ_PROFILE_FIELDS_V2)[number], unknown[]> = {
      provider: ['PAPER'],
      gameVersion: ['1.21.2'],
      platform: ['linux/amd64'],
      onlineMode: [false],
      whiteList: [true],
      enforceWhitelist: [true],
      producerLocale: ['en_gb'],
      launcherLocale: ['C'],
      enableRcon: [false],
      rconClientHost: ['localhost'],
      rconClientPort: [25576],
      rconExposure: ['published'],
      launchPolicy: ['managed-vanilla-v2'],
      extensionsPolicy: ['vanilla-plus-v1'],
      namePolicy: ['decorated-names'],
      whitelistSourcePolicy: ['sync-v1'],
      overridePolicy: ['managed-only-v1'],
    };
    for (const field of PLAYER_READ_PROFILE_FIELDS_V2) {
      for (const alternative of alternatives[field]) {
        const drifted = { ...makePortableProfileV2(), [field]: alternative };
        const digest = computePortableProfileDigestV2(drifted);
        expect(digest === null || digest !== GOLDEN_DIGEST).toBe(true);
      }
    }
    for (const bad of [
      { ...makePortableProfileV2(), extra: 'field' },
      { ...makePortableProfileV2(), onlineMode: 'true' },
      { ...makePortableProfileV2(), launcherLocale: '' },
      { ...makePortableProfileV2(), rconClientPort: 25575.5 },
      { ...makePortableProfileV2(), producerLocale: null },
      null,
    ]) {
      expect(computePortableProfileDigestV2(bad)).toBeNull();
    }
  });

  it('normalizes only verified defaults and hashes explicit equivalent values identically', () => {
    const full = makePortableProfileV2();
    const absent = {
      provider: full.provider,
      gameVersion: full.gameVersion,
      platform: full.platform,
      onlineMode: full.onlineMode,
      producerLocale: full.producerLocale,
      launcherLocale: full.launcherLocale,
      enableRcon: full.enableRcon,
      rconClientHost: full.rconClientHost,
      rconClientPort: full.rconClientPort,
      rconExposure: full.rconExposure,
      launchPolicy: full.launchPolicy,
      extensionsPolicy: full.extensionsPolicy,
      namePolicy: full.namePolicy,
      whitelistSourcePolicy: full.whitelistSourcePolicy,
      overridePolicy: full.overridePolicy,
    };
    const defaults = { whiteList: false, enforceWhitelist: false } as const;
    const normalized = normalizePortableProfileV2(absent, defaults);
    expect(normalized).toEqual(full);
    expect(computePortableProfileDigestV2(normalized)).toBe(GOLDEN_DIGEST);
    expect(normalizePortableProfileV2(absent)).toBeNull();
    expect(
      computePortableProfileDigestV2(
        normalizePortableProfileV2({ ...absent, whiteList: true }, defaults),
      ),
    ).not.toBe(GOLDEN_DIGEST);
    expect(
      normalizePortableProfileV2(absent, { whiteList: 'false' } as unknown as typeof defaults),
    ).toBeNull();
    expect(normalizePortableProfileV2({ ...absent, extra: true }, defaults)).toBeNull();
  });

  it('keeps excluded identities, paths, ports, display, timestamps and secrets out of the projection', () => {
    const profile: PortableProfileV2 = makePortableProfileV2();
    const projection = playerReadProfileProjectionV2(profile);
    for (const excluded of [
      '11111111-1111-4111-8111-111111111111',
      '/mc-data/secret-path',
      '25565',
      'welcome-message',
      '2026-01-01T00:00:00.000000000Z',
      'rcon-secret-value',
    ]) {
      expect(projection).not.toContain(excluded);
    }
    const left = makeSealedEnrollmentInput({
      serverId: '11111111-1111-4111-8111-111111111111',
      containerId: 'a'.repeat(64),
      startedAt: '2026-01-01T00:00:00.000000000Z',
      imageId: `sha256:${'a'.repeat(64)}`,
      runtimeConfigDigest: 'b'.repeat(64),
      startupEnvelopeDigest: 'c'.repeat(64),
    });
    const right = makeSealedEnrollmentInput({
      serverId: '22222222-2222-4222-8222-222222222222',
      containerId: 'd'.repeat(64),
      startedAt: '2026-02-02T00:00:00.000000000Z',
      imageId: `sha256:${'e'.repeat(64)}`,
      runtimeConfigDigest: 'f'.repeat(64),
      startupEnvelopeDigest: '1'.repeat(64),
    });
    expect(computePortableProfileDigestV2(left.portableProfile)).toBe(
      computePortableProfileDigestV2(right.portableProfile),
    );
    expect(JSON.stringify(left.portableProfile)).not.toContain(left.serverId);
    expect(JSON.stringify(left.portableProfile)).not.toContain(left.containerId);
  });
});

describe('managed-create ENV allowlist v2', () => {
  it('accepts only the reviewed pinned-image baseline plus exact managed key/value rules, returning keys without values', () => {
    expect(PLAYER_READ_ENV_ALLOWLIST_V2).toContain('ONLINE_MODE');
    expect(PLAYER_READ_ENV_ALLOWLIST_V2).toEqual(
      expect.arrayContaining(Object.keys(PLAYER_READ_IMAGE_BASELINE_ENV_V2)),
    );
    expect(PLAYER_READ_ENV_REQUIRED_V2).toEqual([
      'EULA',
      'ENABLE_RCON',
      'TYPE',
      'VERSION',
      'MEMORY',
      'ONLINE_MODE',
      ...Object.keys(PLAYER_READ_IMAGE_BASELINE_ENV_V2),
    ]);
    const projection = projectPortableEnvV2(validEnv);
    expect(projection).not.toBeNull();
    expect(projection?.keys).toEqual([...PLAYER_READ_ENV_ALLOWLIST_V2].sort());
    expect(JSON.stringify(projection)).not.toContain('Welcome');
    expect(JSON.stringify(projection)).not.toContain('123456789');
    for (const badEnv of [
      [...validEnv, 'EULA=TRUE'],
      [...validEnv, 'eula=TRUE'],
      [...validEnv, 'RCON_PASSWORD=secret'],
      [...validEnv, 'OVERRIDE_WHITELIST=TRUE'],
      [...validEnv, 'type=VANILLA'],
      validEnv.filter((entry) => !entry.startsWith('ONLINE_MODE=')),
      validEnv.map((entry) => (entry.startsWith('ONLINE_MODE=') ? 'ONLINE_MODE=true' : entry)),
      validEnv.map((entry) => (entry.startsWith('TYPE=') ? 'TYPE=PAPER' : entry)),
      validEnv.map((entry) => (entry.startsWith('MEMORY=') ? 'MEMORY=0M' : entry)),
      validEnv.map((entry) => (entry.startsWith('MAX_PLAYERS=') ? 'MAX_PLAYERS=129' : entry)),
      validEnv.map((entry) => (entry.startsWith('EULA=') ? 'EULA=YES' : entry)),
      ...Object.entries(PLAYER_READ_IMAGE_BASELINE_ENV_V2).flatMap(([key, value]) => [
        validEnv.filter((entry) => !entry.startsWith(`${key}=`)),
        validEnv.map((entry) => (entry.startsWith(`${key}=`) ? `${key}=${value}-drifted` : entry)),
        [...validEnv, `${key}=${value}`],
        validEnv.map((entry) =>
          entry.startsWith(`${key}=`) ? `${key.toLowerCase()}=${value}` : entry,
        ),
      ]),
      ['EULA=TRUE'],
      [null],
    ]) {
      expect(projectPortableEnvV2(badEnv)).toBeNull();
    }
  });
});
