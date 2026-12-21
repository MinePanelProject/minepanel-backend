import { Inject, Injectable } from '@nestjs/common';
import { APPROVED_MINECRAFT_IMAGE, DockerService } from 'src/docker/docker.service';
import { DockerLogFrameDecoder } from 'src/realtime/stream-output';

export type PlayerTelemetrySourceFailure =
  | 'target_changed'
  | 'source_unavailable'
  | 'unavailable'
  | 'timeout'
  | 'malformed'
  | 'unsupported';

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

export type PlayerTelemetryDockerSeam = Pick<
  DockerService,
  'inspectContainer' | 'samplePlayerList' | 'openManagedLogStream'
>;

@Injectable()
export class DockerPlayerTelemetrySource implements PlayerTelemetrySource {
  constructor(@Inject(DockerService) private readonly docker: PlayerTelemetryDockerSeam) {}

  async sampleList(
    serverId: string,
    containerId: string,
    signal: AbortSignal,
  ): Promise<PlayerTelemetryListResult> {
    return this.docker.samplePlayerList(serverId, containerId, signal);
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
