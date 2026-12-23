/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */

import {
  makeRuntimeContainerInspect,
  RUNTIME_TEST_IMAGE_ID,
  RUNTIME_TEST_STARTED_AT_CANONICAL,
  type RuntimeInspectOptions,
} from '../../../test/support/runtime-inspect-fixture';
import {
  computeStartupEnvelopeDigestV1,
  PLAYER_READ_STARTUP_ENVELOPE_SCHEMA_V1,
  projectStartupEnvelopeV1,
  type StartupEnvelopeDockerV1,
  type StartupEnvelopeRunContextV1,
} from './startup-envelope';

const SERVER_ID = '11111111-1111-4111-8111-111111111111';
const RUN_CONTEXT: StartupEnvelopeRunContextV1 = Object.freeze({
  enrollmentId: 'fixture-enrollment-1',
  enrollmentRevision: 'enrollment-rev-1',
  serverId: SERVER_ID,
  containerId: 'a'.repeat(64),
  startedAt: '2026-01-01T00:00:00.000000000Z',
  imageId: `sha256:${'a'.repeat(64)}`,
});

const validEnv = [
  'EULA=TRUE',
  'ENABLE_RCON=TRUE',
  'TYPE=VANILLA',
  'VERSION=1.21.1',
  'MEMORY=1024M',
  'ONLINE_MODE=TRUE',
  'MOTD=Welcome secret-looking-value',
  'SEED=987654321',
];

const ENVELOPE: StartupEnvelopeDockerV1 = Object.freeze({
  entrypoint: ['/entrypoint.sh'] as readonly string[],
  cmd: null,
  workingDir: '',
  user: '',
  tty: false,
  openStdin: false,
  labels: {
    'minepanel.managed': 'true',
    'minepanel.server-id': SERVER_ID,
  },
  binds: [`/mc-data/${SERVER_ID}:/data`],
  mounts: [
    {
      type: 'bind' as const,
      source: `/mc-data/${SERVER_ID}`,
      destination: '/data',
      mode: 'rw',
      rw: true,
    },
  ],
  networkMode: 'minepanel_network',
  portBindings: [['25565/tcp', [['', '25565']]]] as const,
  memory: 1024 * 1024 * 1024,
  nanoCpus: 2_000_000_000,
  pidsLimit: 512,
  privileged: false,
  capAdd: [],
  capDrop: [],
  securityOpt: [],
  restartPolicyName: 'unless-stopped',
  logType: 'json-file',
  env: validEnv,
});

const KEY_LENGTH = 32;
const validKey = (fill = 7): Buffer => Buffer.alloc(KEY_LENGTH, fill);

const compute = (overrides?: {
  runContext?: Partial<StartupEnvelopeRunContextV1>;
  envelope?: Partial<StartupEnvelopeDockerV1>;
  hmacKey?: unknown;
}): string | null =>
  computeStartupEnvelopeDigestV1({
    runContext: { ...RUN_CONTEXT, ...overrides?.runContext },
    envelope: { ...ENVELOPE, ...overrides?.envelope },
    hmacKey: overrides?.hmacKey === undefined ? validKey() : overrides.hmacKey,
  });

describe('startup envelope commitment v1', () => {
  it('computes a deterministic digest over the fixed projection without exposing raw env', () => {
    const digest = compute();
    expect(digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(compute()).toBe(digest);
    expect(compute({ envelope: { env: [...validEnv].reverse() } })).toBe(digest);
    expect(digest).not.toContain('Welcome');
    expect(digest).not.toContain('987654321');
    expect(compute({ hmacKey: validKey(9) })).not.toBe(digest);
    expect(PLAYER_READ_STARTUP_ENVELOPE_SCHEMA_V1).toBe('minepanel.player-read-startup.v1');
  });

  it('commits to every env value only via keyed HMAC and detects secret changes', () => {
    const digest = compute();
    expect(
      compute({
        envelope: {
          env: validEnv.map((entry) => (entry.startsWith('MOTD=') ? 'MOTD=another-value' : entry)),
        },
      }),
    ).not.toBe(digest);
    expect(
      compute({
        envelope: {
          env: validEnv.map((entry) => (entry.startsWith('SEED=') ? 'SEED=111111111' : entry)),
        },
      }),
    ).not.toBe(digest);
    expect(
      compute({
        envelope: {
          env: validEnv.map((entry) => (entry.startsWith('EULA=') ? 'EULA=FALSE' : entry)),
        },
      }),
    ).toBeNull();
  });

  it('rejects missing/wrong keys and invalid secret-bearing or override fields', () => {
    for (const hmacKey of [
      undefined,
      null,
      Buffer.alloc(KEY_LENGTH - 1, 7),
      Buffer.alloc(KEY_LENGTH + 1, 7),
      '7'.repeat(KEY_LENGTH),
    ]) {
      expect(
        computeStartupEnvelopeDigestV1({
          runContext: RUN_CONTEXT,
          envelope: ENVELOPE,
          hmacKey,
        }),
      ).toBeNull();
    }
    expect(
      computeStartupEnvelopeDigestV1({
        runContext: { ...RUN_CONTEXT, enrollmentId: 'changed' },
        envelope: ENVELOPE,
        hmacKey: validKey(),
      }),
    ).not.toBe(compute());
    for (const badEnvelope of [
      { ...ENVELOPE, env: [...validEnv, 'RCON_PASSWORD=secret'] },
      { ...ENVELOPE, env: [...validEnv, 'OVERRIDE_WHITELIST=TRUE'] },
      { ...ENVELOPE, env: validEnv.filter((entry) => !entry.startsWith('ONLINE_MODE=')) },
      { ...ENVELOPE, labels: { ...ENVELOPE.labels, extra: 'true' } },
      { ...ENVELOPE, labels: { ...ENVELOPE.labels, 'minepanel.server-id': 'other' } },
      { ...ENVELOPE, tty: true },
      { ...ENVELOPE, openStdin: true },
      { ...ENVELOPE, privileged: true },
      { ...ENVELOPE, extra: 'override' },
      { ...ENVELOPE, mounts: [...ENVELOPE.mounts, ...ENVELOPE.mounts] },
      { ...ENVELOPE, restartPolicyName: '' },
    ]) {
      expect(
        computeStartupEnvelopeDigestV1({
          runContext: RUN_CONTEXT,
          envelope: badEnvelope as unknown as StartupEnvelopeDockerV1,
          hmacKey: validKey(),
        }),
      ).toBeNull();
    }
    expect(
      computeStartupEnvelopeDigestV1({
        runContext: { ...RUN_CONTEXT, startedAt: '2026-01-01T00:00:00.000Z' },
        envelope: ENVELOPE,
        hmacKey: validKey(),
      }),
    ).toBeNull();
  });
});

const liveEnv = [
  'EULA=TRUE',
  'ENABLE_RCON=TRUE',
  'TYPE=VANILLA',
  'VERSION=1.21.1',
  'MEMORY=1024M',
  'ONLINE_MODE=TRUE',
  'MOTD=Welcome secret-looking-value',
  'SEED=987654321',
];

const liveInspect = (overrides: Partial<RuntimeInspectOptions> = {}) =>
  makeRuntimeContainerInspect({
    serverId: SERVER_ID,
    containerId: 'a'.repeat(64),
    imageId: RUNTIME_TEST_IMAGE_ID,
    startedAt: '2026-01-01T00:00:00.000Z',
    env: liveEnv,
    ...overrides,
  });

describe('startup envelope projection from live Docker inspect', () => {
  const liveRunContext: StartupEnvelopeRunContextV1 = Object.freeze({
    enrollmentId: 'fixture-enrollment-1',
    enrollmentRevision: 'enrollment-rev-1',
    serverId: SERVER_ID,
    containerId: 'a'.repeat(64),
    startedAt: RUNTIME_TEST_STARTED_AT_CANONICAL,
    imageId: RUNTIME_TEST_IMAGE_ID,
  });

  it('projects the fixed envelope fields and is deterministic over env order', () => {
    const raw = liveInspect({});
    const projected = projectStartupEnvelopeV1(raw);
    expect(projected).not.toBeNull();
    if (projected === null) return;
    expect(projected).toMatchObject({
      entrypoint: ['/entrypoint.sh'],
      cmd: null,
      workingDir: '',
      user: '',
      tty: false,
      openStdin: false,
      labels: {
        'minepanel.managed': 'true',
        'minepanel.server-id': SERVER_ID,
      },
      binds: [`/mc-data/${SERVER_ID}:/data`],
      networkMode: 'minepanel_network',
      portBindings: [['25565/tcp', [['', '25565']]]],
      memory: 1024 * 1024 * 1024,
      nanoCpus: 2_000_000_000,
      pidsLimit: 512,
      privileged: false,
      capAdd: [],
      capDrop: [],
      securityOpt: [],
      restartPolicyName: 'unless-stopped',
      logType: 'json-file',
    });
    const reversed = liveInspect({ env: [...liveEnv].reverse() });
    const reversedProjected = projectStartupEnvelopeV1(reversed);
    expect(reversedProjected).not.toBeNull();
    if (reversedProjected === null) return;
    expect(
      computeStartupEnvelopeDigestV1({
        runContext: liveRunContext,
        envelope: projected,
        hmacKey: validKey(),
      }),
    ).toBe(
      computeStartupEnvelopeDigestV1({
        runContext: liveRunContext,
        envelope: reversedProjected,
        hmacKey: validKey(),
      }),
    );
  });

  it('commits to every live field/secret/run change and rejects unexpected env, labels and shapes', () => {
    const base = projectStartupEnvelopeV1(liveInspect({}));
    expect(base).not.toBeNull();
    if (base === null) return;
    const baseDigest = computeStartupEnvelopeDigestV1({
      runContext: liveRunContext,
      envelope: base,
      hmacKey: validKey(),
    });
    expect(baseDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(
      computeStartupEnvelopeDigestV1({
        runContext: liveRunContext,
        envelope: base,
        hmacKey: validKey(9),
      }),
    ).not.toBe(baseDigest);
    expect(
      computeStartupEnvelopeDigestV1({
        runContext: { ...liveRunContext, startedAt: '2026-02-02T00:00:00.000000000Z' },
        envelope: base,
        hmacKey: validKey(),
      }),
    ).not.toBe(baseDigest);

    const changedSecret = projectStartupEnvelopeV1(
      liveInspect({
        env: liveEnv.map((entry) => (entry.startsWith('MOTD=') ? 'MOTD=other' : entry)),
      }),
    );
    expect(changedSecret).not.toBeNull();
    if (changedSecret !== null) {
      expect(
        computeStartupEnvelopeDigestV1({
          runContext: liveRunContext,
          envelope: changedSecret,
          hmacKey: validKey(),
        }),
      ).not.toBe(baseDigest);
    }
    const changedField = projectStartupEnvelopeV1(
      liveInspect({ entrypoint: ['/other-entrypoint.sh'] }),
    );
    expect(changedField).not.toBeNull();
    if (changedField !== null) {
      expect(
        computeStartupEnvelopeDigestV1({
          runContext: liveRunContext,
          envelope: changedField,
          hmacKey: validKey(),
        }),
      ).not.toBe(baseDigest);
    }

    expect(
      projectStartupEnvelopeV1(liveInspect({ env: [...liveEnv, 'RCON_PASSWORD=secret'] })),
    ).toBeNull();
    expect(projectStartupEnvelopeV1(liveInspect({ env: [...liveEnv, 'EULA=FALSE'] }))).toBeNull();
    expect(
      projectStartupEnvelopeV1(
        liveInspect({ env: liveEnv.filter((e) => !e.startsWith('ONLINE_MODE=')) }),
      ),
    ).toBeNull();
    expect(
      projectStartupEnvelopeV1(liveInspect({ extraLabels: { 'unexpected.label': 'credential' } })),
    ).toBeNull();
    expect(projectStartupEnvelopeV1(liveInspect({ privileged: true }))).not.toBeNull();
    expect(projectStartupEnvelopeV1(null)).toBeNull();
    expect(projectStartupEnvelopeV1({})).toBeNull();
  });
});
