export type PlayerTelemetryFlagState = { enabled: boolean; invalid: boolean };

export const parsePlayerTelemetryFlag = (value: string | undefined): PlayerTelemetryFlagState => {
  if (value === 'true') return { enabled: true, invalid: false };
  if (value === 'false') return { enabled: false, invalid: false };
  if (value === undefined || value === '') return { enabled: false, invalid: false };
  return { enabled: false, invalid: true };
};

export const PLAYER_TELEMETRY_ENABLED_ENV = 'SERVER_PLAYER_TELEMETRY_ENABLED';
export const PLAYER_TELEMETRY_ONLINE_STATES = [
  'fresh',
  'stale',
  'starting',
  'unavailable',
  'unsupported',
  'notRunning',
  'capacityLimited',
] as const;
export type PlayerOnlineState = (typeof PLAYER_TELEMETRY_ONLINE_STATES)[number];
export const PLAYER_TELEMETRY_EVENTS_STATES = [
  'observing',
  'starting',
  'unavailable',
  'unsupported',
  'notRunning',
  'capacityLimited',
] as const;
export type PlayerEventsState = (typeof PLAYER_TELEMETRY_EVENTS_STATES)[number];
export type PlayerEventKind = 'join' | 'leave';
