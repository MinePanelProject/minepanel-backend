import { Inject, Injectable } from '@nestjs/common';
import { ConsoleStartGateError } from 'src/console/console.errors';
import type { Server } from 'src/db/schema';
import { DockerService } from 'src/docker/docker.service';
import { DockerLogFrameDecoder } from 'src/realtime/stream-output';
import type { FenceTx } from 'src/servers/lifecycle-fence';
import {
  RconAdmissionService,
  type RconReservation,
  RconStartConfirmationError,
  RconStartDeniedError,
  RconTargetBusyError,
} from 'src/servers/rcon-admission.service';
import {
  buildServerTargetTuple,
  type ServerTargetTuple,
  sameServerTargetTuple,
} from 'src/servers/target-identity';
import { type CollectorLease, PlayerCollectorLeaseService } from './player-collector-lease.service';

export type PlayerTelemetrySourceFailure =
  | 'target_changed'
  | 'source_unavailable'
  | 'unavailable'
  | 'timeout'
  | 'malformed'
  | 'unsupported'
  | 'admission_busy';

/**
 * Settlement handle for a telemetry sample admission (design §2). The source
 * keeps the reservation held after `sampleList` returns; the collector settles
 * it only after the sample writer transaction settles: `settle(true)` once the
 * writer outcome is known, `settle(false)` when the writer outcome is ambiguous
 * so capacity stays held under the existing unknown-outcome hold rules.
 */
export interface TelemetrySampleCompletion {
  readonly settle: (settled: boolean) => void;
}

export type PlayerTelemetryListResult =
  | Readonly<{
      ok: true;
      count: number;
      observedAt: Date;
      completion?: TelemetrySampleCompletion;
    }>
  | Readonly<{
      ok: false;
      reason: PlayerTelemetrySourceFailure;
      completion?: TelemetrySampleCompletion;
    }>;

export type PlayerTelemetryLogOpen =
  | Readonly<{ ok: true; runIdentity: string; lines: AsyncIterable<string> }>
  | Readonly<{ ok: false; reason: PlayerTelemetrySourceFailure }>;

/** Collector-side proof required to admit a telemetry sample on the reservation lane. */
export interface TelemetrySampleContext {
  readonly expectedTarget: ServerTargetTuple;
  readonly expectedRunIdentity: string;
  readonly lease: CollectorLease;
}

export interface PlayerTelemetrySource {
  sampleList(
    serverId: string,
    containerId: string,
    signal: AbortSignal,
    context: TelemetrySampleContext,
  ): Promise<PlayerTelemetryListResult>;
  openLog(
    serverId: string,
    containerId: string,
    signal: AbortSignal,
  ): Promise<PlayerTelemetryLogOpen>;
}

const MAX_FRAME_BYTES = 128 * 1024;
const MAX_LINE_BYTES = 1024;
export const decodePlayerLogLines = async function* (
  stream: AsyncIterable<Buffer>,
): AsyncGenerator<string> {
  const frames = new DockerLogFrameDecoder(MAX_FRAME_BYTES);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  const emit = (text: string): string[] => {
    pending += text;
    const lines: string[] = [];
    let index = pending.indexOf('\n');
    while (index >= 0) {
      const line = pending.slice(0, index).replace(/\r$/u, '');
      if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
        throw new Error('player log line overflow');
      }
      lines.push(line);
      pending = pending.slice(index + 1);
      index = pending.indexOf('\n');
    }
    if (Buffer.byteLength(pending, 'utf8') > MAX_LINE_BYTES) {
      throw new Error('player log line overflow');
    }
    return lines;
  };
  const chunks: string[] = [];
  let onPayload: ((channel: 'stdout' | 'stderr', data: Buffer) => void) | null = null;
  for await (const chunk of stream) {
    if (chunk.length > MAX_FRAME_BYTES) throw new Error('player log frame overflow');
    onPayload = (channel, data) => {
      if (channel !== 'stdout') throw new Error('player log stderr');
      chunks.push(decoder.decode(data, { stream: true }));
    };
    frames.push(chunk, onPayload, () => undefined);
    if (chunks.length > 0) {
      const text = chunks.join('');
      chunks.length = 0;
      for (const line of emit(text)) yield line;
    }
  }
  frames.finish();
  const tail = `${chunks.join('')}${decoder.decode()}`;
  if (tail.length > 0) {
    for (const line of emit(tail)) yield line;
  }
  if (pending.length > 0) {
    if (Buffer.byteLength(pending, 'utf8') > MAX_LINE_BYTES)
      throw new Error('player log line overflow');
    yield pending;
  }
};

interface LinkedAbortSignal {
  readonly signal: AbortSignal;
  readonly dispose: () => void;
}

const linkAbortSignals = (primary: AbortSignal, secondary: AbortSignal): LinkedAbortSignal => {
  const controller = new AbortController();
  const listeners: Array<{ source: AbortSignal; listener: () => void }> = [];
  const link = (source: AbortSignal): void => {
    if (source.aborted) {
      if (!controller.signal.aborted) controller.abort(source.reason);
      return;
    }
    const listener = (): void => {
      if (!controller.signal.aborted) controller.abort(source.reason);
    };
    source.addEventListener('abort', listener, { once: true });
    listeners.push({ source, listener });
  };
  link(primary);
  link(secondary);
  return {
    signal: controller.signal,
    dispose: () => {
      for (const { source, listener } of listeners) {
        source.removeEventListener('abort', listener);
      }
      listeners.length = 0;
    },
  };
};

/** Internal typed denial raised inside the ordered reservation/confirmation transaction. */
class TelemetryAdmissionError extends Error {
  constructor(readonly reason: 'target_changed' | 'admission_busy') {
    super(`telemetry admission denied: ${reason}`);
    this.name = 'TelemetryAdmissionError';
  }
}

export type PlayerTelemetryDockerSeam = Pick<
  DockerService,
  'inspectRuntimeTarget' | 'samplePlayerList' | 'openManagedLogStream'
>;

@Injectable()
export class DockerPlayerTelemetrySource implements PlayerTelemetrySource {
  constructor(
    @Inject(DockerService) private readonly docker: PlayerTelemetryDockerSeam,
    @Inject(RconAdmissionService) private readonly admission: RconAdmissionService,
    @Inject(PlayerCollectorLeaseService)
    private readonly leases: Pick<PlayerCollectorLeaseService, 'isCurrent'>,
  ) {}

  async sampleList(
    serverId: string,
    containerId: string,
    signal: AbortSignal,
    context: TelemetrySampleContext,
  ): Promise<PlayerTelemetryListResult> {
    let reservation: RconReservation;
    try {
      const outcome = await this.admission.reserve(
        {
          lane: 'telemetry',
          serverId,
          expectedTarget: context.expectedTarget,
          signal,
        },
        (tx, locked) => this.checkTelemetryPolicy(tx, locked, containerId, context),
      );
      if (!outcome.granted) {
        return {
          ok: false,
          reason: outcome.reason === 'target_unavailable' ? 'target_changed' : 'admission_busy',
        };
      }
      reservation = outcome.reservation;
    } catch (error) {
      if (error instanceof TelemetryAdmissionError) return { ok: false, reason: error.reason };
      if (error instanceof RconTargetBusyError) return { ok: false, reason: 'admission_busy' };
      throw error;
    }

    const linked = linkAbortSignals(signal, reservation.signal);
    let handedOff = false;
    try {
      const beforeStart = async (): Promise<void> => {
        await this.admission.confirmBeforeStart(reservation, (tx, locked) =>
          this.checkTelemetryPolicy(tx, locked, containerId, context),
        );
        this.admission.handoff(reservation);
        handedOff = true;
      };
      const assertStartAllowed = (): void => {
        try {
          this.admission.assertStartAllowed(reservation, null);
        } catch (error) {
          if (error instanceof RconStartDeniedError) {
            throw new ConsoleStartGateError(error.reason);
          }
          throw new ConsoleStartGateError('unavailable');
        }
      };
      const sampled = await this.docker.samplePlayerList(serverId, containerId, linked.signal, {
        ticket: reservation,
        beforeStart,
        assertStartAllowed,
        expectedRunIdentity: context.expectedRunIdentity,
      });
      // Design §2: keep the telemetry reservation held through the collector's
      // sample writer CAS/commit. Capacity is settled only by the returned
      // completion handle once the writer transaction outcome is known.
      let completed = false;
      const completion: TelemetrySampleCompletion = Object.freeze({
        settle: (settled: boolean): void => {
          if (completed) return;
          completed = true;
          if (settled) {
            this.admission.finish(reservation, sampled.receipt);
            return;
          }
          // Ambiguous writer outcome: no release before settlement; the
          // receipt cannot free capacity, so apply the unknown-outcome hold.
          this.admission.finish(reservation);
        },
      });
      if (sampled.ok) {
        return {
          ok: true,
          count: sampled.count,
          observedAt: sampled.observedAt,
          completion,
        };
      }
      return { ok: false, reason: sampled.reason, completion };
    } catch (error) {
      if (!handedOff) {
        this.admission.cancelUnused(reservation);
      } else {
        this.admission.finish(reservation);
      }
      if (error instanceof TelemetryAdmissionError) return { ok: false, reason: error.reason };
      if (error instanceof RconTargetBusyError) return { ok: false, reason: 'admission_busy' };
      if (error instanceof RconStartConfirmationError) {
        return {
          ok: false,
          reason: error.reason === 'target_missing' ? 'target_changed' : 'unavailable',
        };
      }
      throw error;
    } finally {
      linked.dispose();
    }
  }

  async inspectRun(
    serverId: string,
    containerId: string,
    signal: AbortSignal,
  ): Promise<
    | Readonly<{ ok: true; runIdentity: string }>
    | Readonly<{ ok: false; reason: PlayerTelemetrySourceFailure }>
  > {
    try {
      const inspected = await this.docker.inspectRuntimeTarget(serverId, containerId, signal);
      if (!inspected.ok) {
        return {
          ok: false,
          reason: inspected.reason === 'unavailable' ? 'source_unavailable' : inspected.reason,
        };
      }
      return { ok: true, runIdentity: inspected.tuple.startedAt };
    } catch {
      return { ok: false, reason: 'source_unavailable' };
    }
  }

  async openLog(
    serverId: string,
    containerId: string,
    signal: AbortSignal,
  ): Promise<PlayerTelemetryLogOpen> {
    const opened = await this.docker.openManagedLogStream(
      { serverId, localContainerId: containerId },
      signal,
    );
    if (!opened.ok) return { ok: false, reason: opened.reason };
    // SAFETY: Dockerode log handles expose Readable; the bounded multiplex
    // decoder above validates every frame before any line is emitted.
    const lines = decodePlayerLogLines(opened.handle.stream as AsyncIterable<Buffer>);
    return { ok: true, runIdentity: opened.runIdentity, lines };
  }

  /**
   * DB-only ordered policy recheck on the same transaction/server row lock:
   * exact target tuple, container identity and current collector lease.
   */
  private async checkTelemetryPolicy(
    tx: FenceTx,
    locked: Server,
    containerId: string,
    context: TelemetrySampleContext,
  ): Promise<void> {
    const actual = buildServerTargetTuple(locked);
    if (
      actual === null ||
      !sameServerTargetTuple(actual, context.expectedTarget) ||
      locked.containerId !== containerId
    ) {
      throw new TelemetryAdmissionError('target_changed');
    }
    let current = false;
    try {
      current = await this.leases.isCurrent(context.lease, tx);
    } catch {
      throw new TelemetryAdmissionError('admission_busy');
    }
    if (!current) throw new TelemetryAdmissionError('admission_busy');
  }
}
