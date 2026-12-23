import type { Readable } from 'node:stream';

export type ManagedLogStreamFailureReason = 'target_changed' | 'source_unavailable' | 'unsupported';

export type ManagedLogStreamHandle = Readonly<{
  stream: Readable;
  destroy: () => void;
}>;

export type ManagedLogStreamOpenResult =
  | Readonly<{ ok: true; handle: ManagedLogStreamHandle; runIdentity: string }>
  | Readonly<{ ok: false; reason: ManagedLogStreamFailureReason }>;
