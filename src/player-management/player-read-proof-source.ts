import { Inject, Injectable } from '@nestjs/common';
import { DockerService, type RuntimeTargetInspectResult } from 'src/docker/docker.service';
import { PlayerProvider } from 'src/player-management/player-management';
import { PLAYER_READ_PROFILE_SCHEMA_V2 } from 'src/player-management/player-read-profile';
import type { ServerTargetTuple } from 'src/servers/target-identity';
import {
  findSealedEnrollmentHandlesForTarget,
  readSealedEnrollment,
  SEALED_ENROLLMENT_REGISTRY,
  type SealedEnrollmentRegistry,
} from './evidence/sealed-enrollment';
import type {
  PlayerReadKind,
  PlayerReadProofResult,
  PlayerReadProofSource,
} from './player-read.types';

export type PlayerReadProofDockerSeam = Pick<DockerService, 'inspectRuntimeTarget'>;

/**
 * Production proof adapter at the executable boundary (B2 design §2).
 *
 * It validates the immutable runtime target identity through the existing
 * Docker seam and, only when the reviewed sealed build embedded one exact
 * enrollment for this run/artifact, projects the bound proof from that sealed
 * record. The normal build ships an empty sealed registry, so every
 * inspection still fails closed as unsupported with zero exec. The adapter
 * never reads host paths, env values, files or credentials and never creates
 * or starts an exec.
 */
@Injectable()
export class DockerPlayerReadProofSource implements PlayerReadProofSource {
  private readonly registry: SealedEnrollmentRegistry;

  constructor(
    @Inject(DockerService) private readonly docker: PlayerReadProofDockerSeam,
    registry: SealedEnrollmentRegistry = SEALED_ENROLLMENT_REGISTRY,
  ) {
    this.registry = registry;
  }

  async inspect(
    expectedTarget: ServerTargetTuple,
    kind: PlayerReadKind,
    signal: AbortSignal,
  ): Promise<PlayerReadProofResult> {
    let inspected: RuntimeTargetInspectResult;
    try {
      inspected = await this.docker.inspectRuntimeTarget(
        expectedTarget.id,
        expectedTarget.containerId,
        signal,
      );
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
    if (!inspected.ok) return { ok: false, reason: inspected.reason };
    const candidates = findSealedEnrollmentHandlesForTarget(this.registry, {
      serverId: expectedTarget.id,
      containerId: expectedTarget.containerId,
      kind,
      provider: expectedTarget.provider,
      gameVersion: expectedTarget.version,
      onlineMode: expectedTarget.onlineMode,
    });
    if (candidates.length !== 1) return { ok: false, reason: 'unsupported' };
    const handle = candidates[0];
    if (handle === undefined) return { ok: false, reason: 'unsupported' };
    const record = readSealedEnrollment(this.registry, handle);
    if (record === null) return { ok: false, reason: 'unsupported' };
    const operation = record.operations.find((entry) => entry.operation === kind);
    if (operation === undefined) return { ok: false, reason: 'unsupported' };
    const tuple = inspected.tuple;
    if (
      tuple.containerId !== record.containerId ||
      tuple.serverLabel !== record.serverId ||
      tuple.imageId !== record.imageId ||
      tuple.startedAt !== record.startedAt ||
      tuple.effectiveConfigDigest !== record.runtimeConfigDigest
    ) {
      return { ok: false, reason: 'target_changed' };
    }
    return {
      ok: true,
      proof: Object.freeze({
        serverId: record.serverId,
        containerId: record.containerId,
        kind,
        runIdentity: record.startedAt,
        runtime: tuple,
        provider: PlayerProvider.VANILLA,
        version: record.gameVersion,
        profile: Object.freeze({
          provider: PlayerProvider.VANILLA,
          version: record.gameVersion,
          proof: Object.freeze({
            artifactIdentity: record.imageId,
            runtimeIdentity: record.artifactRuntimeIdentity,
            configDigest: record.profileConfigDigest,
            mode: record.onlineMode ? ('ONLINE' as const) : ('OFFLINE' as const),
            provenance: 'MANAGED_CONTAINER' as const,
            modifiedOrOverridden: false,
            evidenceVersion: 2 as const,
            profileSchema: PLAYER_READ_PROFILE_SCHEMA_V2,
          }),
        }),
        evidenceRevision: operation.evidenceRevision,
        profileRevision: record.profileRevision,
        startupEnvelopeDigest: record.startupEnvelopeDigest,
        enrollmentHandle: handle,
        enrollmentId: record.enrollmentId,
        enrollmentRevision: record.enrollmentRevision,
        enrollmentExpiresAtEpochMs: record.expiresAtEpochMs,
      }),
    };
  }
}
