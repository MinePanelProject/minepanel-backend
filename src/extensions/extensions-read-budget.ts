/* eslint-disable anti-slop/no-runtime-typeof */
export const EXTENSIONS_READ_USER_LIMIT = 6;
export const EXTENSIONS_READ_HOST_LIMIT = 12;
export const EXTENSIONS_READ_SOURCE_LIMIT = 12;
export const EXTENSIONS_WRITE_USER_LIMIT = 3;
export const EXTENSIONS_RATE_WINDOW_MS = 60_000;
export const EXTENSIONS_MAX_RATE_BUCKETS = 1024;

export interface ExtensionsReadBudgetResult {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
}

interface Bucket {
  readonly windowStartedAt: number;
  count: number;
}

export const normalizeExtensionSourceKey = (ip: string | undefined): string => {
  if (typeof ip !== 'string' || ip.length === 0) return 'unknown-source';
  const trimmed = ip.trim().toLowerCase();
  if (trimmed.length === 0) return 'unknown-source';
  if (trimmed.includes(':')) {
    const withoutZone = trimmed.split('%')[0] ?? trimmed;
    const groups = withoutZone.split(':');
    return `${groups.slice(0, 4).join(':')}::/64`;
  }
  return trimmed;
};

export class ExtensionsReadBudget {
  private readonly buckets = new Map<string, Bucket>();

  constructor(private readonly monotonicNow: () => number = () => Date.now()) {}

  reset(): void {
    this.buckets.clear();
  }

  private chargeOne(key: string, limit: number, now: number): ExtensionsReadBudgetResult {
    const existing = this.buckets.get(key);
    if (existing === undefined || now - existing.windowStartedAt >= EXTENSIONS_RATE_WINDOW_MS) {
      if (existing === undefined && this.buckets.size >= EXTENSIONS_MAX_RATE_BUCKETS) {
        return { allowed: false, retryAfterSeconds: Math.ceil(EXTENSIONS_RATE_WINDOW_MS / 1000) };
      }
      this.buckets.set(key, { windowStartedAt: now, count: 1 });
      return { allowed: true, retryAfterSeconds: 0 };
    }
    if (existing.count >= limit) {
      const retry = Math.max(
        1,
        Math.ceil((existing.windowStartedAt + EXTENSIONS_RATE_WINDOW_MS - now) / 1000),
      );
      return { allowed: false, retryAfterSeconds: retry };
    }
    existing.count += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }

  charge(userId: string, hostKey: string, sourceKey: string): ExtensionsReadBudgetResult {
    const now = this.monotonicNow();
    const user = this.chargeOne(`user:${userId}`, EXTENSIONS_READ_USER_LIMIT, now);
    if (!user.allowed) return user;
    const host = this.chargeOne(`host:${hostKey}`, EXTENSIONS_READ_HOST_LIMIT, now);
    if (!host.allowed) return host;
    return this.chargeOne(`source:${sourceKey}`, EXTENSIONS_READ_SOURCE_LIMIT, now);
  }

  /**
   * Mutation HTTP budget: 3 writes/min per authenticated user plus the shared
   * 12/min/source total bucket (design §5). Replays consume this budget only;
   * no bucket is evicted while live (bounded 1,024 keys).
   */
  chargeWrite(userId: string, hostKey: string, sourceKey: string): ExtensionsReadBudgetResult {
    const now = this.monotonicNow();
    const user = this.chargeOne(`write-user:${userId}`, EXTENSIONS_WRITE_USER_LIMIT, now);
    if (!user.allowed) return user;
    const source = this.chargeOne(`source:${sourceKey}`, EXTENSIONS_READ_SOURCE_LIMIT, now);
    if (!source.allowed) return source;
    return this.chargeOne(`host:${hostKey}`, EXTENSIONS_READ_HOST_LIMIT, now);
  }
}
