/* eslint-disable anti-slop/no-known-value-widening, anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
import { performance } from 'node:perf_hooks';

export const PLAYER_READ_BUDGET_WINDOW_MS = 60_000;
export const PLAYER_READ_BUDGET_PRINCIPAL_LIMIT = 6;
export const PLAYER_READ_BUDGET_HOST_LIMIT = 12;
export const PLAYER_READ_BUDGET_MAX_PRINCIPAL_BUCKETS = 1_024;
export const PLAYER_READ_BUDGET_MAX_HOST_BUCKETS = 1_024;

export const PLAYER_READ_BUDGET_DEFAULTS = Object.freeze({
  windowMs: PLAYER_READ_BUDGET_WINDOW_MS,
  principalLimit: PLAYER_READ_BUDGET_PRINCIPAL_LIMIT,
  hostLimit: PLAYER_READ_BUDGET_HOST_LIMIT,
  maxPrincipalBuckets: PLAYER_READ_BUDGET_MAX_PRINCIPAL_BUCKETS,
  maxHostBuckets: PLAYER_READ_BUDGET_MAX_HOST_BUCKETS,
});

export interface PlayerReadBudgetOptions {
  readonly windowMs?: number;
  readonly principalLimit?: number;
  readonly hostLimit?: number;
  readonly maxPrincipalBuckets?: number;
  readonly maxHostBuckets?: number;
  readonly monotonicNow?: () => number;
}

export type PlayerReadBudgetDecision =
  | Readonly<{ allowed: true }>
  | Readonly<{ allowed: false; retryAfterSeconds: number }>;

export class PlayerReadBudgetExceededError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super('Player read rate budget exceeded');
    this.name = 'PlayerReadBudgetExceededError';
  }
}

interface BudgetBucket {
  readonly windowStartedAt: number;
  count: number;
}

const positiveFinite = (value: number | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;

const positiveInteger = (value: number | undefined, fallback: number): number =>
  Math.max(1, Math.floor(positiveFinite(value, fallback)));

/**
 * Shared monotone-window HTTP budget for both Player Management GET handlers.
 *
 * The two dimensions are independent counters in bounded maps (principal and
 * client host/IP); a request is charged only when both admit it. Fixed 60 s
 * windows are anchored at the bucket's first charged attempt. Expired buckets
 * are pruned only after their window has cleanly elapsed; a full map fails
 * closed until the earliest existing bucket expiry rather than evicting an
 * active bucket or refilling early. Only safe counts are retained in memory.
 */
export class PlayerReadBudget {
  private readonly windowMs: number;
  private readonly principalLimit: number;
  private readonly hostLimit: number;
  private readonly maxPrincipalBuckets: number;
  private readonly maxHostBuckets: number;
  private readonly monotonicNow: () => number;
  private readonly principalBuckets = new Map<string, BudgetBucket>();
  private readonly hostBuckets = new Map<string, BudgetBucket>();

  constructor(options?: PlayerReadBudgetOptions) {
    this.windowMs = positiveFinite(options?.windowMs, PLAYER_READ_BUDGET_DEFAULTS.windowMs);
    this.principalLimit = positiveInteger(
      options?.principalLimit,
      PLAYER_READ_BUDGET_DEFAULTS.principalLimit,
    );
    this.hostLimit = positiveInteger(options?.hostLimit, PLAYER_READ_BUDGET_DEFAULTS.hostLimit);
    this.maxPrincipalBuckets = positiveInteger(
      options?.maxPrincipalBuckets,
      PLAYER_READ_BUDGET_DEFAULTS.maxPrincipalBuckets,
    );
    this.maxHostBuckets = positiveInteger(
      options?.maxHostBuckets,
      PLAYER_READ_BUDGET_DEFAULTS.maxHostBuckets,
    );
    this.monotonicNow = options?.monotonicNow ?? (() => performance.now());
  }

  charge(principalId: string, hostKey: string): PlayerReadBudgetDecision {
    const now = this.monotonicNow();
    if (!Number.isFinite(now)) return this.failClosed(this.windowSeconds());
    this.pruneExpired(this.principalBuckets, now);
    this.pruneExpired(this.hostBuckets, now);

    const principalBucket = this.principalBuckets.get(principalId);
    const hostBucket = this.hostBuckets.get(hostKey);
    let retryAfterSeconds = 0;

    if (principalBucket === undefined) {
      if (this.principalBuckets.size >= this.maxPrincipalBuckets) {
        retryAfterSeconds = Math.max(
          retryAfterSeconds,
          this.secondsUntilNextCleanWindow(this.principalBuckets, now),
        );
      }
    } else if (principalBucket.count >= this.principalLimit) {
      retryAfterSeconds = Math.max(
        retryAfterSeconds,
        this.secondsUntilBucketReset(principalBucket, now),
      );
    }

    if (hostBucket === undefined) {
      if (this.hostBuckets.size >= this.maxHostBuckets) {
        retryAfterSeconds = Math.max(
          retryAfterSeconds,
          this.secondsUntilNextCleanWindow(this.hostBuckets, now),
        );
      }
    } else if (hostBucket.count >= this.hostLimit) {
      retryAfterSeconds = Math.max(
        retryAfterSeconds,
        this.secondsUntilBucketReset(hostBucket, now),
      );
    }

    if (retryAfterSeconds > 0) return this.failClosed(retryAfterSeconds);

    if (principalBucket === undefined) {
      this.principalBuckets.set(principalId, { windowStartedAt: now, count: 1 });
    } else {
      principalBucket.count += 1;
    }
    if (hostBucket === undefined) {
      this.hostBuckets.set(hostKey, { windowStartedAt: now, count: 1 });
    } else {
      hostBucket.count += 1;
    }
    return Object.freeze({ allowed: true });
  }

  private pruneExpired(buckets: Map<string, BudgetBucket>, now: number): void {
    for (const [key, bucket] of buckets) {
      if (now - bucket.windowStartedAt >= this.windowMs) buckets.delete(key);
    }
  }

  private secondsUntilBucketReset(bucket: BudgetBucket, now: number): number {
    return Math.max(1, Math.ceil((bucket.windowStartedAt + this.windowMs - now) / 1_000));
  }

  private secondsUntilNextCleanWindow(buckets: Map<string, BudgetBucket>, now: number): number {
    let earliestReset = Number.POSITIVE_INFINITY;
    for (const bucket of buckets.values()) {
      const resetAt = bucket.windowStartedAt + this.windowMs;
      if (resetAt < earliestReset) earliestReset = resetAt;
    }
    if (!Number.isFinite(earliestReset)) return this.windowSeconds();
    return Math.max(1, Math.ceil((earliestReset - now) / 1_000));
  }

  private windowSeconds(): number {
    return Math.max(1, Math.ceil(this.windowMs / 1_000));
  }

  private failClosed(retryAfterSeconds: number): PlayerReadBudgetDecision {
    return Object.freeze({
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil(retryAfterSeconds)),
    });
  }
}
