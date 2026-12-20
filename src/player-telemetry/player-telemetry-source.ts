import type { PlayerTelemetrySourceFailure } from './docker-player-telemetry-source';

export type PlayerTelemetryListResult =
  | Readonly<{ ok: true; count: number; observedAt: Date }>
  | Readonly<{ ok: false; reason: PlayerTelemetrySourceFailure }>;

export type PlayerTelemetryLogOpen =
  | Readonly<{ ok: true; runIdentity: string; lines: AsyncIterable<string> }>
  | Readonly<{ ok: false; reason: PlayerTelemetrySourceFailure }>;

export interface PlayerTelemetrySource {
  inspectRun(
    serverId: string,
    containerId: string,
    signal: AbortSignal,
  ): Promise<
    | Readonly<{ ok: true; runIdentity: string }>
    | Readonly<{ ok: false; reason: PlayerTelemetrySourceFailure }>
  >;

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

export const PLAYER_TELEMETRY_SOURCE = Symbol('PLAYER_TELEMETRY_SOURCE');
