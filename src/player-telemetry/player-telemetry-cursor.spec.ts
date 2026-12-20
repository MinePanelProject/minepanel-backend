import { PlayerTelemetryValidationError } from './player-telemetry.errors';
import {
  decodePlayerTelemetryCursor,
  encodePlayerTelemetryCursor,
  type PlayerTelemetryCursor,
} from './player-telemetry-cursor';

const key = '0'.repeat(64);
const now = 1_797_775_200_000;
const payload: PlayerTelemetryCursor = {
  v: 1,
  serverId: '11111111-1111-4111-8111-111111111111',
  kind: 'join',
  from: '2026-12-20T00:00:00.000Z',
  to: '2026-12-21T00:00:00.000Z',
  limit: 25,
  ceiling: 12,
  afterObservedAt: '2026-12-20T12:00:00.000Z',
  afterSeq: 7,
  issuedAt: now,
};

describe('player telemetry cursor', () => {
  it('round-trips a signed cursor', () => {
    expect(
      decodePlayerTelemetryCursor(encodePlayerTelemetryCursor(payload, key), key, now),
    ).toEqual(payload);
  });

  it('rejects tampering, wrong keys and expiry', () => {
    const encoded = encodePlayerTelemetryCursor(payload, key);
    expect(() => decodePlayerTelemetryCursor(`${encoded}x`, key, now)).toThrow(
      PlayerTelemetryValidationError,
    );
    expect(() =>
      decodePlayerTelemetryCursor(encodePlayerTelemetryCursor(payload, '1'.repeat(64)), key, now),
    ).toThrow(PlayerTelemetryValidationError);
    expect(() =>
      decodePlayerTelemetryCursor(
        encodePlayerTelemetryCursor({ ...payload, issuedAt: now - 11 * 60 * 1000 }, key),
        key,
        now,
      ),
    ).toThrow(PlayerTelemetryValidationError);
  });

  it('rejects malformed and oversized cursors', () => {
    expect(() => decodePlayerTelemetryCursor('', key, now)).toThrow(PlayerTelemetryValidationError);
    expect(() => decodePlayerTelemetryCursor('a'.repeat(2049), key, now)).toThrow(
      PlayerTelemetryValidationError,
    );
  });
});
