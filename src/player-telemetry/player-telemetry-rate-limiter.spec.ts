import { PlayerTelemetryRateLimitError } from './player-telemetry.errors';
import { PlayerTelemetryRateLimiter } from './player-telemetry-rate-limiter';

describe('PlayerTelemetryRateLimiter', () => {
  it('enforces the 10/s burst and the 60/min bucket', () => {
    const limiter = new PlayerTelemetryRateLimiter();
    const start = 1_797_775_200_000;
    for (let index = 0; index < 10; index += 1) limiter.consume('user-1', start);
    expect(() => limiter.consume('user-1', start)).toThrow(PlayerTelemetryRateLimitError);

    for (let index = 0; index < 50; index += 1) {
      limiter.consume('user-1', start + 1_000 + index * 1_000);
    }
    expect(() => limiter.consume('user-1', start + 52_000)).toThrow(PlayerTelemetryRateLimitError);
    expect(() => limiter.consume('user-1', start + 61_000)).not.toThrow();
  });

  it('isolates principals', () => {
    const limiter = new PlayerTelemetryRateLimiter();
    const start = 1_797_775_200_000;
    for (let index = 0; index < 10; index += 1) limiter.consume('user-1', start);
    expect(() => limiter.consume('user-2', start)).not.toThrow();
  });
});
