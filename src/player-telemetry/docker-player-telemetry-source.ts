import { Inject, Injectable } from '@nestjs/common';
import {
  ConsoleBusyError,
  ConsoleCapacityError,
  ConsoleRateLimitError,
  ConsoleStateUnavailableError,
} from 'src/console/console.errors';
import { APPROVED_MINECRAFT_IMAGE, DockerService } from 'src/docker/docker.service';
import { DockerLogFrameDecoder } from 'src/realtime/stream-output';
import { RconAdmissionService, type RconReservation } from 'src/servers/rcon-admission.service';

export type PlayerTelemetrySourceFailure =
  | 'target_changed'
  | 'source_unavailable'
  | 'unavailable'
  | 'timeout'
  | 'malformed'
  | 'unsupported'
  | 'admission_busy';

export type PlayerTelemetryListResult =
  | Readonly<{ ok: true; count: number; observedAt: Date }>
  | Readonly<{ ok: false; reason: PlayerTelemetrySourceFailure }>;

export type PlayerTelemetryLogOpen =
  | Readonly<{ ok: true; runIdentity: string; lines: AsyncIterable<string> }>
  | Readonly<{ ok: false; reason: PlayerTelemetrySourceFailure }>;

export interface PlayerTelemetrySource {
  sampleList(
    serverId: string,
    containerId: string,
    signal: AbortSignal,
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

export type PlayerTelemetryDockerSeam = Pick<
  DockerService,
  'inspectContainer' | 'samplePlayerList' | 'openManagedLogStream'
>;

@Injectable()
export class DockerPlayerTelemetrySource implements PlayerTelemetrySource {
  constructor(
    @Inject(DockerService) private readonly docker: PlayerTelemetryDockerSeam,
    @Inject(RconAdmissionService) private readonly admission: RconAdmissionService,
  ) {}

  async sampleList(
    serverId: string,
    containerId: string,
    signal: AbortSignal,
  ): Promise<PlayerTelemetryListResult> {
    let reservation: RconReservation;
    try {
      reservation = this.admission.reserveSlot(serverId, 'telemetry');
    } catch (error) {
      if (
        error instanceof ConsoleBusyError ||
        error instanceof ConsoleCapacityError ||
        error instanceof ConsoleRateLimitError ||
        error instanceof ConsoleStateUnavailableError
      ) {
        return { ok: false, reason: 'admission_busy' };
      }
      throw error;
    }
    const linked = linkAbortSignals(signal, reservation.signal);
    let handedOff = false;
    try {
      this.admission.handoff(reservation);
      handedOff = true;
      const sampled = await this.docker.samplePlayerList(
        serverId,
        containerId,
        linked.signal,
        reservation,
      );
      this.admission.finish(reservation, sampled.receipt);
      if (sampled.ok) {
        return { ok: true, count: sampled.count, observedAt: sampled.observedAt };
      }
      return { ok: false, reason: sampled.reason };
    } catch (error) {
      if (!handedOff) {
        this.admission.cancelUnused(reservation);
      } else {
        this.admission.finish(reservation);
      }
      throw error;
    } finally {
      linked.dispose();
    }
  }

  async inspectRun(
    _serverId: string,
    containerId: string,
    _signal: AbortSignal,
  ): Promise<
    | Readonly<{ ok: true; runIdentity: string }>
    | Readonly<{ ok: false; reason: PlayerTelemetrySourceFailure }>
  > {
    try {
      const info = await this.docker.inspectContainer(containerId);
      if (!info.running || info.id !== containerId) {
        return { ok: false, reason: 'target_changed' };
      }
      if (info.status === 'paused') return { ok: false, reason: 'target_changed' };
      if (info.image !== APPROVED_MINECRAFT_IMAGE) return { ok: false, reason: 'unsupported' };
      return { ok: true, runIdentity: info.startedAt };
    } catch {
      return { ok: false, reason: 'source_unavailable' };
    }
  }

  async openLog(
    serverId: string,
    containerId: string,
    signal: AbortSignal,
  ): Promise<PlayerTelemetryLogOpen> {
    let runIdentity: string;
    try {
      const info = await this.docker.inspectContainer(containerId);
      if (!info.running || info.id !== containerId || info.status === 'paused') {
        return { ok: false, reason: 'target_changed' };
      }
      if (info.image !== APPROVED_MINECRAFT_IMAGE) return { ok: false, reason: 'unsupported' };
      runIdentity = info.startedAt;
    } catch {
      return { ok: false, reason: 'source_unavailable' };
    }
    const opened = await this.docker.openManagedLogStream(
      { serverId, localContainerId: containerId },
      signal,
    );
    if (!opened.ok) return { ok: false, reason: opened.reason };
    // SAFETY: Dockerode log handles expose Readable; the bounded multiplex
    // decoder above validates every frame before any line is emitted.
    const lines = decodePlayerLogLines(opened.handle.stream as AsyncIterable<Buffer>);
    return { ok: true, runIdentity, lines };
  }
}
