import { Inject, Injectable } from '@nestjs/common';
import { DockerService, type RuntimeTargetInspectResult } from 'src/docker/docker.service';
import type { ServerTargetTuple } from 'src/servers/target-identity';
import type {
  PlayerReadKind,
  PlayerReadProofResult,
  PlayerReadProofSource,
} from './player-read.types';

export type PlayerReadProofDockerSeam = Pick<DockerService, 'inspectRuntimeTarget'>;

/**
 * Production proof adapter at the executable boundary (B1 design §4).
 *
 * It validates the immutable runtime target identity through the existing
 * Docker seam and never receives host paths, reads files, computes config
 * hashes or creates/starts an exec. B1 has no trusted producer/effective-config
 * attestation source, so the effective provider/game version, mode and
 * approved artifact identity cannot be proven and every inspection fails
 * closed as unsupported.
 */
@Injectable()
export class DockerPlayerReadProofSource implements PlayerReadProofSource {
  constructor(@Inject(DockerService) private readonly docker: PlayerReadProofDockerSeam) {}

  async inspect(
    expectedTarget: ServerTargetTuple,
    _kind: PlayerReadKind,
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
    return { ok: false, reason: 'unsupported' };
  }
}
