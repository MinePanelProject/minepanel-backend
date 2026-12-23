import type {
  PlayerTelemetrySourceFailure,
  TelemetrySampleCompletion,
  TelemetrySampleContext,
} from './docker-player-telemetry-source';

export type { TelemetrySampleCompletion } from './docker-player-telemetry-source';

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
    context: TelemetrySampleContext,
  ): Promise<PlayerTelemetryListResult>;
  openLog(
    serverId: string,
    containerId: string,
    signal: AbortSignal,
  ): Promise<PlayerTelemetryLogOpen>;
}

export const PLAYER_TELEMETRY_SOURCE = Symbol('PLAYER_TELEMETRY_SOURCE');
