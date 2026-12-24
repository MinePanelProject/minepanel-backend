/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import type { ServerTargetTuple } from 'src/servers/target-identity';
import { createSealedEnrollmentRegistryForTests } from '../../test/support/enrollment-registry-fixture';
import {
  makeEnrollmentBoundProof,
  makeSealedEnrollmentInput,
  makeSealedRegistryFor,
} from '../../test/support/player-read-enrollment-fixture';
import type { StartupEnvelopeKeyProvider } from './evidence/startup-envelope-key';
import { DockerPlayerReadProofSource } from './player-read-proof-source';

const SERVER_ID = '22222222-2222-4222-8222-222222222222';
const CONTAINER_ID = 'a'.repeat(64);
const KEY = Buffer.alloc(32, 7);

const expectedTarget: ServerTargetTuple = Object.freeze({
  id: SERVER_ID,
  containerId: CONTAINER_ID,
  status: 'RUNNING',
  provider: 'VANILLA',
  version: '1.21.1',
  port: 25565,
  maxPlayers: 20,
  difficulty: 'normal',
  gamemode: 'survival',
  pvp: true,
  memoryLimitMb: 1024,
  motd: 'hello',
  levelSeed: null,
  onlineMode: true,
  viewDistance: 10,
  allowFlight: false,
  worldPath: null,
});

const signal = new AbortController().signal;

const staticKeyProvider = (
  key: Uint8Array | null = KEY,
): StartupEnvelopeKeyProvider & {
  bootstrap: jest.Mock;
  dispose: jest.Mock;
} => ({
  bootstrap: jest.fn(async () => undefined),
  currentKey: jest.fn(() => (key === null ? null : Buffer.from(key))),
  dispose: jest.fn(),
});

describe('DockerPlayerReadProofSource (production adapter)', () => {
  it('fails closed as unsupported before any Docker inspect on the normal empty build', async () => {
    const inspectRuntimeTarget = jest.fn();
    const inspectPlayerReadRuntime = jest.fn();
    const source = new DockerPlayerReadProofSource({
      inspectRuntimeTarget,
      inspectPlayerReadRuntime,
    } as unknown as ConstructorParameters<typeof DockerPlayerReadProofSource>[0]);
    const result = await source.inspect(expectedTarget, 'roster.list', signal);
    expect(result).toEqual({ ok: false, reason: 'unsupported' });
    expect(inspectRuntimeTarget).not.toHaveBeenCalled();
    expect(inspectPlayerReadRuntime).not.toHaveBeenCalled();
  });

  it('propagates target_changed, unsupported, enrollment_mismatch and unavailable from the runtime seam', async () => {
    const startedAt = '2026-01-01T00:00:00.000000000Z';
    const imageId = `sha256:${'a'.repeat(64)}`;
    const input = makeSealedEnrollmentInput({
      serverId: SERVER_ID,
      containerId: CONTAINER_ID,
      startedAt,
      imageId,
      runtimeConfigDigest: 'b'.repeat(64),
    });
    const { registry } = makeSealedRegistryFor(input);
    for (const reason of [
      'target_changed',
      'unsupported',
      'unavailable',
      'enrollment_mismatch',
    ] as const) {
      const inspectPlayerReadRuntime = jest.fn().mockResolvedValue({ ok: false, reason });
      const source = new DockerPlayerReadProofSource(
        {
          inspectRuntimeTarget: jest.fn(),
          inspectPlayerReadRuntime,
        } as unknown as ConstructorParameters<typeof DockerPlayerReadProofSource>[0],
        registry,
        staticKeyProvider(),
      );
      await expect(source.inspect(expectedTarget, 'whitelist.list', signal)).resolves.toEqual({
        ok: false,
        reason,
      });
      expect(inspectPlayerReadRuntime).toHaveBeenCalledTimes(1);
    }
    const throwing = new DockerPlayerReadProofSource(
      {
        inspectRuntimeTarget: jest.fn(),
        inspectPlayerReadRuntime: jest.fn().mockRejectedValue(new Error('daemon')),
      } as unknown as ConstructorParameters<typeof DockerPlayerReadProofSource>[0],
      registry,
      staticKeyProvider(),
    );
    await expect(throwing.inspect(expectedTarget, 'roster.list', signal)).resolves.toEqual({
      ok: false,
      reason: 'unavailable',
    });
  });

  it('requires the bootstrapped key before inspecting Docker', async () => {
    const startedAt = '2026-01-01T00:00:00.000000000Z';
    const imageId = `sha256:${'a'.repeat(64)}`;
    const input = makeSealedEnrollmentInput({
      serverId: SERVER_ID,
      containerId: CONTAINER_ID,
      startedAt,
      imageId,
      runtimeConfigDigest: 'b'.repeat(64),
    });
    const { registry } = makeSealedRegistryFor(input);
    const inspectPlayerReadRuntime = jest.fn();
    const source = new DockerPlayerReadProofSource(
      {
        inspectRuntimeTarget: jest.fn(),
        inspectPlayerReadRuntime,
      } as unknown as ConstructorParameters<typeof DockerPlayerReadProofSource>[0],
      registry,
      staticKeyProvider(null),
    );
    await expect(source.inspect(expectedTarget, 'roster.list', signal)).resolves.toEqual({
      ok: false,
      reason: 'unsupported',
    });
    expect(inspectPlayerReadRuntime).not.toHaveBeenCalled();
  });

  it('projects a bound v2 proof only from one matching sealed enrollment and exact runtime tuple', async () => {
    const startedAt = '2026-01-01T00:00:00.000000000Z';
    const imageId = `sha256:${'a'.repeat(64)}`;
    const runtimeDigest = 'b'.repeat(64);
    const input = makeSealedEnrollmentInput({
      serverId: SERVER_ID,
      containerId: CONTAINER_ID,
      startedAt,
      imageId,
      runtimeConfigDigest: runtimeDigest,
    });
    const { registry, handle } = makeSealedRegistryFor(input);
    const tuple = makeEnrollmentBoundProof({
      input,
      handle,
      kind: 'roster.list',
      bindSource: `/mc-data/${SERVER_ID}`,
    }).runtime;
    const inspectPlayerReadRuntime = jest.fn().mockResolvedValue({ ok: true, tuple });
    const source = new DockerPlayerReadProofSource(
      {
        inspectRuntimeTarget: jest.fn(),
        inspectPlayerReadRuntime,
      } as unknown as ConstructorParameters<typeof DockerPlayerReadProofSource>[0],
      registry,
      staticKeyProvider(),
    );
    const result = await source.inspect(expectedTarget, 'roster.list', signal);
    expect(result.ok).toBe(true);
    expect(inspectPlayerReadRuntime).toHaveBeenCalledWith(
      {
        serverId: SERVER_ID,
        containerId: CONTAINER_ID,
        runContext: {
          enrollmentId: input.enrollmentId,
          enrollmentRevision: input.enrollmentRevision,
          serverId: SERVER_ID,
          containerId: CONTAINER_ID,
          startedAt,
          imageId,
        },
        startupEnvelopeDigest: input.startupEnvelopeDigest,
        hmacKey: expect.any(Uint8Array),
      },
      signal,
    );
    const call = inspectPlayerReadRuntime.mock.calls[0]?.[0];
    expect(call?.hmacKey).toHaveLength(32);
    if (result.ok) {
      expect(result.proof).toMatchObject({
        serverId: SERVER_ID,
        containerId: CONTAINER_ID,
        kind: 'roster.list',
        runIdentity: startedAt,
        evidenceRevision: 'fixture-revision-1',
        profileRevision: input.profileRevision,
        startupEnvelopeDigest: input.startupEnvelopeDigest,
        enrollmentHandle: handle,
        enrollmentId: input.enrollmentId,
        enrollmentRevision: input.enrollmentRevision,
        enrollmentExpiresAtEpochMs: input.expiresAtEpochMs,
        profile: {
          provider: 'VANILLA',
          version: '1.21.1',
          proof: {
            artifactIdentity: imageId,
            runtimeIdentity: input.artifactRuntimeIdentity,
            configDigest: input.profileConfigDigest,
            mode: 'ONLINE',
            evidenceVersion: 2,
            profileSchema: 'minepanel.player-read-profile.v2',
          },
        },
      });
      expect(JSON.stringify(result)).not.toContain(KEY.toString('hex'));
    }
    const drifted = await new DockerPlayerReadProofSource(
      {
        inspectRuntimeTarget: jest.fn(),
        inspectPlayerReadRuntime: jest.fn().mockResolvedValue({
          ok: true,
          tuple: { ...tuple, imageId: `sha256:${'f'.repeat(64)}` },
        }),
      } as unknown as ConstructorParameters<typeof DockerPlayerReadProofSource>[0],
      registry,
      staticKeyProvider(),
    ).inspect(expectedTarget, 'roster.list', signal);
    expect(drifted).toEqual({ ok: false, reason: 'target_changed' });

    const ambiguousInput = makeSealedEnrollmentInput({
      serverId: SERVER_ID,
      containerId: CONTAINER_ID,
      startedAt: '2026-02-02T00:00:00.000000000Z',
      imageId,
      runtimeConfigDigest: runtimeDigest,
      enrollmentId: 'fixture-enrollment-2',
      enrollmentRevision: 'enrollment-rev-2',
    });
    const ambiguousRegistry = createSealedEnrollmentRegistryForTests([input, ambiguousInput]);
    expect(
      await new DockerPlayerReadProofSource(
        {
          inspectRuntimeTarget: jest.fn(),
          inspectPlayerReadRuntime: jest.fn(),
        } as unknown as ConstructorParameters<typeof DockerPlayerReadProofSource>[0],
        ambiguousRegistry,
        staticKeyProvider(),
      ).inspect(expectedTarget, 'roster.list', signal),
    ).toEqual({ ok: false, reason: 'unsupported' });
  });

  it('bootstraps the key only for a nonempty sealed registry and disposes it', async () => {
    const emptyProvider = staticKeyProvider();
    const emptySource = new DockerPlayerReadProofSource(
      { inspectRuntimeTarget: jest.fn() } as unknown as ConstructorParameters<
        typeof DockerPlayerReadProofSource
      >[0],
      createSealedEnrollmentRegistryForTests([]),
      emptyProvider,
    );
    await emptySource.bootstrapStartupKey();
    expect(emptyProvider.bootstrap).toHaveBeenCalledWith(false);
    emptySource.onModuleDestroy();
    expect(emptyProvider.dispose).toHaveBeenCalledTimes(1);

    const input = makeSealedEnrollmentInput({
      serverId: SERVER_ID,
      containerId: CONTAINER_ID,
      startedAt: '2026-01-01T00:00:00.000000000Z',
      imageId: `sha256:${'a'.repeat(64)}`,
    });
    const { registry } = makeSealedRegistryFor(input);
    const sealedProvider = staticKeyProvider();
    const sealedSource = new DockerPlayerReadProofSource(
      { inspectRuntimeTarget: jest.fn() } as unknown as ConstructorParameters<
        typeof DockerPlayerReadProofSource
      >[0],
      registry,
      sealedProvider,
    );
    await sealedSource.bootstrapStartupKey();
    expect(sealedProvider.bootstrap).toHaveBeenCalledWith(true);
  });
});
