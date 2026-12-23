/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import type { ServerTargetTuple } from 'src/servers/target-identity';
import {
  makeEnrollmentBoundProof,
  makeSealedEnrollmentInput,
  makeSealedRegistryFor,
} from '../../test/support/player-read-enrollment-fixture';
import { createSealedEnrollmentRegistry } from './evidence/sealed-enrollment';
import { DockerPlayerReadProofSource } from './player-read-proof-source';

const SERVER_ID = '22222222-2222-4222-8222-222222222222';
const CONTAINER_ID = 'a'.repeat(64);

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

describe('DockerPlayerReadProofSource (production adapter)', () => {
  it('fails closed as unsupported once the runtime tuple is valid, without creating any exec', async () => {
    const inspectRuntimeTarget = jest.fn().mockResolvedValue({
      ok: true,
      tuple: {
        containerId: CONTAINER_ID,
        managedLabel: 'true',
        serverLabel: SERVER_ID,
        running: true,
        paused: false,
        restarting: false,
        imageId: `sha256:${'a'.repeat(64)}`,
        effectiveConfigDigest: 'b'.repeat(64),
        dataMountKind: 'bind',
        dataMountDestination: '/data',
        dataMountSource: `/mc-data/${SERVER_ID}`,
        dataMountMode: 'rw',
        startedAt: '2026-01-01T00:00:00.000000000Z',
      },
    });
    const source = new DockerPlayerReadProofSource({ inspectRuntimeTarget });
    const result = await source.inspect(expectedTarget, 'roster.list', signal);
    expect(result).toEqual({ ok: false, reason: 'unsupported' });
    expect(inspectRuntimeTarget).toHaveBeenCalledWith(SERVER_ID, CONTAINER_ID, signal);
  });

  it('propagates target_changed, unsupported and unavailable from the runtime seam', async () => {
    for (const reason of ['target_changed', 'unsupported', 'unavailable'] as const) {
      const source = new DockerPlayerReadProofSource({
        inspectRuntimeTarget: jest.fn().mockResolvedValue({ ok: false, reason }),
      });
      await expect(source.inspect(expectedTarget, 'whitelist.list', signal)).resolves.toEqual({
        ok: false,
        reason,
      });
    }
    const throwing = new DockerPlayerReadProofSource({
      inspectRuntimeTarget: jest.fn().mockRejectedValue(new Error('daemon')),
    });
    await expect(throwing.inspect(expectedTarget, 'roster.list', signal)).resolves.toEqual({
      ok: false,
      reason: 'unavailable',
    });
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
    const inspectRuntimeTarget = jest.fn().mockResolvedValue({ ok: true, tuple });
    const source = new DockerPlayerReadProofSource({ inspectRuntimeTarget }, registry);
    const result = await source.inspect(expectedTarget, 'roster.list', signal);
    expect(result.ok).toBe(true);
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
    }
    const drifted = await new DockerPlayerReadProofSource(
      {
        inspectRuntimeTarget: jest.fn().mockResolvedValue({
          ok: true,
          tuple: { ...tuple, imageId: `sha256:${'f'.repeat(64)}` },
        }),
      },
      registry,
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
    const ambiguousRegistry = createSealedEnrollmentRegistry([input, ambiguousInput]);
    expect(
      await new DockerPlayerReadProofSource(
        { inspectRuntimeTarget: jest.fn().mockResolvedValue({ ok: true, tuple }) },
        ambiguousRegistry,
      ).inspect(expectedTarget, 'roster.list', signal),
    ).toEqual({ ok: false, reason: 'unsupported' });
  });
});
