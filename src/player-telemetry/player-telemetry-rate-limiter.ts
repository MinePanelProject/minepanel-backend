import { Injectable } from '@nestjs/common';
import { PlayerTelemetryRateLimitError } from './player-telemetry.errors';

type Bucket = {
  minuteStart: number;
  minuteCount: number;
  secondStart: number;
  secondCount: number;
};

const MINUTE_MS = 60_000;
const SECOND_MS = 1_000;
const MAX_PER_MINUTE = 60;
const MAX_PER_SECOND = 10;

/** Single-instance pilot limiter; in-memory state is not shared across replicas. */
@Injectable()
export class PlayerTelemetryRateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  consume(userId: string, now = Date.now()): void {
    let bucket = this.buckets.get(userId);
    if (bucket === undefined) {
      bucket = { minuteStart: now, minuteCount: 0, secondStart: now, secondCount: 0 };
      this.buckets.set(userId, bucket);
    }
    if (now - bucket.minuteStart >= MINUTE_MS) {
      bucket.minuteStart = now;
      bucket.minuteCount = 0;
    }
    if (now - bucket.secondStart >= SECOND_MS) {
      bucket.secondStart = now;
      bucket.secondCount = 0;
    }
    if (bucket.minuteCount >= MAX_PER_MINUTE) {
      throw new PlayerTelemetryRateLimitError(
        Math.max(1, Math.ceil((bucket.minuteStart + MINUTE_MS - now) / 1000)),
      );
    }
    if (bucket.secondCount >= MAX_PER_SECOND) {
      throw new PlayerTelemetryRateLimitError(
        Math.max(1, Math.ceil((bucket.secondStart + SECOND_MS - now) / 1000)),
      );
    }
    bucket.minuteCount += 1;
    bucket.secondCount += 1;
  }
}
