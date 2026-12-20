export const PLAYER_TELEMETRY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const PLAYER_TELEMETRY_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
export const PLAYER_TELEMETRY_CLEANUP_BATCH = 500;
export const PLAYER_TELEMETRY_CLEANUP_MAX_BATCHES = 20;
export const PLAYER_TELEMETRY_CLEANUP_LAG_MS = 24 * 60 * 60 * 1000;
export const PLAYER_TELEMETRY_CLEANUP_LEASE_MS = 5 * 60 * 1000;

export const playerTelemetryRetentionCutoff = (now = Date.now()): Date =>
  new Date(now - PLAYER_TELEMETRY_RETENTION_MS);

export const playerTelemetryRetainedFrom = (
  stateRetainedFrom: Date | null | undefined,
  now = Date.now(),
): Date => {
  const cutoff = playerTelemetryRetentionCutoff(now);
  return stateRetainedFrom !== null &&
    stateRetainedFrom !== undefined &&
    stateRetainedFrom.getTime() > cutoff.getTime()
    ? stateRetainedFrom
    : cutoff;
};
