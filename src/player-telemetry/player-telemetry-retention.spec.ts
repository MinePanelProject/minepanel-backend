import {
  PLAYER_TELEMETRY_RETENTION_MS,
  playerTelemetryRetainedFrom,
  playerTelemetryRetentionCutoff,
} from './player-telemetry-retention';

describe('player telemetry retention horizon', () => {
  const now = 1_797_900_000_000;
  it('computes the strict 30-day cutoff', () => {
    expect(playerTelemetryRetentionCutoff(now).toISOString()).toBe(
      new Date(now - PLAYER_TELEMETRY_RETENTION_MS).toISOString(),
    );
  });

  it('keeps the later of cleanup state and the wall-clock cutoff', () => {
    const cutoff = playerTelemetryRetentionCutoff(now);
    expect(playerTelemetryRetainedFrom(null, now).toISOString()).toBe(cutoff.toISOString());
    expect(playerTelemetryRetainedFrom(new Date(cutoff.getTime() + 1000), now).toISOString()).toBe(
      new Date(cutoff.getTime() + 1000).toISOString(),
    );
    expect(playerTelemetryRetainedFrom(new Date(cutoff.getTime() - 1000), now).toISOString()).toBe(
      cutoff.toISOString(),
    );
  });
});
