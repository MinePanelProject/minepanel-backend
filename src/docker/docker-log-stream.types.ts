import type { Readable } from 'node:stream';

export type ManagedLogStreamFailureReason = 'target_changed' | 'source_unavailable';

export type ManagedLogStreamHandle = Readonly<{
  stream: Readable;
  destroy: () => void;
}>;

export type ManagedLogStreamOpenResult =
  | Readonly<{ ok: true; handle: ManagedLogStreamHandle }>
  | Readonly<{ ok: false; reason: ManagedLogStreamFailureReason }>;
