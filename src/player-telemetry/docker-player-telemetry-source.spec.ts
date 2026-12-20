import { APPROVED_MINECRAFT_IMAGE } from 'src/docker/docker.service';
import {
  DockerPlayerTelemetrySource,
  decodePlayerLogLines,
  type PlayerTelemetryDockerSeam,
} from './docker-player-telemetry-source';

const frame = (payload: Buffer): Buffer => {
  const header = Buffer.alloc(8);
  header[0] = 1;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
};

const streamOf = async function* (chunks: Buffer[]): AsyncGenerator<Buffer> {
  for (const chunk of chunks) yield chunk;
};

describe('decodePlayerLogLines', () => {
  it('accepts more than 64 KiB of short complete lines in one frame', async () => {
    const lines = Array.from({ length: 4_000 }, (_, index) => `[12:00:00] line ${index}`);
    const payload = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
    expect(payload.length).toBeGreaterThan(64 * 1024);
    const decoded: string[] = [];
    for await (const line of decodePlayerLogLines(streamOf([frame(payload)]))) decoded.push(line);
    expect(decoded).toEqual(lines);
  });

  it('rejects an unterminated line above 1 KiB', async () => {
    const long = Buffer.from('x'.repeat(1_025), 'utf8');
    await expect(async () => {
      for await (const _line of decodePlayerLogLines(streamOf([frame(long)]))) {
        // no lines are yielded
      }
    }).rejects.toThrow('player log line overflow');
  });
});

describe('DockerPlayerTelemetrySource profile fence', () => {
  const sourceFor = (image: string, status = 'running') => {
    const docker = {
      inspectContainer: async (id: string) => ({
        id,
        name: 'test',
        image,
        status,
        running: true,
        restartCount: 0,
        startedAt: '2026-12-20T00:00:00Z',
        finishedAt: '',
        exitCode: 0,
        oomKilled: false,
      }),
      samplePlayerList: async () => ({ ok: false, reason: 'unavailable' as const }),
      openManagedLogStream: async () => ({ ok: false, reason: 'source_unavailable' as const }),
    } satisfies PlayerTelemetryDockerSeam;
    return new DockerPlayerTelemetrySource(docker);
  };

  it('accepts only the approved pinned image and rejects paused targets', async () => {
    await expect(
      sourceFor(APPROVED_MINECRAFT_IMAGE).inspectRun('s', 'c', new AbortController().signal),
    ).resolves.toEqual({ ok: true, runIdentity: '2026-12-20T00:00:00Z' });
    await expect(
      sourceFor('other-image').inspectRun('s', 'c', new AbortController().signal),
    ).resolves.toEqual({ ok: false, reason: 'unsupported' });
    await expect(
      sourceFor(APPROVED_MINECRAFT_IMAGE, 'paused').inspectRun(
        's',
        'c',
        new AbortController().signal,
      ),
    ).resolves.toEqual({ ok: false, reason: 'target_changed' });
  });
});
