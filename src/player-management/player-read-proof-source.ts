import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { DockerService, type PlayerReadRuntimeInspectResult } from 'src/docker/docker.service';
import { PlayerProvider } from 'src/player-management/player-management';
import { PLAYER_READ_PROFILE_SCHEMA_V2 } from 'src/player-management/player-read-profile';
import type { ServerTargetTuple } from 'src/servers/target-identity';
import {
  findSealedEnrollmentHandlesForTarget,
  isSealedEnrollmentRegistryEmpty,
  readSealedEnrollment,
  SEALED_ENROLLMENT_REGISTRY,
  type SealedEnrollmentRegistry,
} from './evidence/sealed-enrollment';
import type { StartupEnvelopeRunContextV1 } from './evidence/startup-envelope';
import {
  type StartupEnvelopeKeyProvider,
  StdinStartupEnvelopeKeyProvider,
} from './evidence/startup-envelope-key';
import type {
  PlayerReadKind,
  PlayerReadProofResult,
  PlayerReadProofSource,
} from './player-read.types';

export type PlayerReadProofDockerSeam = Pick<DockerService, 'inspectPlayerReadRuntime'>;

/**
 * Production proof adapter at the executable boundary (B2 design §2).
 *
 * The sealed build registry is the only enrollment authority: with the normal
 * empty build every inspection fails closed as unsupported before any Docker
 * inspect or exec. When a reviewed sealed build embedded one exact enrollment
 * for this run/artifact, the adapter recomputes the live runtime tuple and the
 * player-only startup-envelope HMAC/SHA-256 commitment from the same Docker
 * inspect in memory and requires equality with the sealed record. The one-shot
 * per-run key is supplied only at bootstrap for a nonempty build; it is never
 * read from env/DB/runtime config and never returned, stored or logged.
 */
@Injectable()
export class DockerPlayerReadProofSource
  implements PlayerReadProofSource, OnApplicationBootstrap, OnModuleDestroy
{
  private readonly registry: SealedEnrollmentRegistry;
  private readonly keyProvider: StartupEnvelopeKeyProvider;

  constructor(
    @Inject(DockerService) private readonly docker: PlayerReadProofDockerSeam,
    registry: SealedEnrollmentRegistry = SEALED_ENROLLMENT_REGISTRY,
    keyProvider?: StartupEnvelopeKeyProvider,
  ) {
    this.registry = registry;
    this.keyProvider = keyProvider ?? new StdinStartupEnvelopeKeyProvider();
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.bootstrapStartupKey();
  }

  /**
   * Loads the one-shot bootstrap key only when a sealed enrollment exists.
   * The normal empty build never touches the bootstrap input.
   */
  async bootstrapStartupKey(): Promise<void> {
    await this.keyProvider.bootstrap(!isSealedEnrollmentRegistryEmpty(this.registry));
  }

  onModuleDestroy(): void {
    this.keyProvider.dispose();
  }

  async inspect(
    expectedTarget: ServerTargetTuple,
    kind: PlayerReadKind,
    signal: AbortSignal,
  ): Promise<PlayerReadProofResult> {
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
    const hmacKey = this.keyProvider.currentKey();
    if (hmacKey === null) return { ok: false, reason: 'unsupported' };
    const runContext: StartupEnvelopeRunContextV1 = Object.freeze({
      enrollmentId: record.enrollmentId,
      enrollmentRevision: record.enrollmentRevision,
      serverId: record.serverId,
      containerId: record.containerId,
      startedAt: record.startedAt,
      imageId: record.imageId,
    });
    let inspected: PlayerReadRuntimeInspectResult;
    try {
      inspected = await this.docker.inspectPlayerReadRuntime(
        {
          serverId: expectedTarget.id,
          containerId: expectedTarget.containerId,
          runContext,
          startupEnvelopeDigest: record.startupEnvelopeDigest,
          hmacKey,
        },
        signal,
      );
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
    if (!inspected.ok) {
      return {
        ok: false,
        reason:
          inspected.reason === 'target_changed' ||
          inspected.reason === 'unsupported' ||
          inspected.reason === 'enrollment_mismatch'
            ? inspected.reason
            : 'unavailable',
      };
    }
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
