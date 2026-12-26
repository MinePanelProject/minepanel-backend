/* eslint-disable anti-slop/no-runtime-typeof */
import net from 'node:net';

export const MINECRAFT_RATE_LANE_CAP = 1024;

export const MINECRAFT_RATE_LIMITS = {
  readUser: { limit: 20, ttlMs: 60_000 },
  startUser: { limit: 3, ttlMs: 60_000 },
  startPanel: { limit: 20, ttlMs: 60_000 },
  callbackSource: { limit: 12, ttlMs: 60_000 },
  callbackPanel: { limit: 60, ttlMs: 60_000 },
  stepUpUser: { limit: 5, ttlMs: 60_000 },
  stepUpSource: { limit: 10, ttlMs: 60_000 },
} as const;

export interface MinecraftRateDecision {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
}

interface CounterEntry {
  count: number;
  resetAt: number;
}

export class MinecraftAccountLinkingRateLimiter {
  private readonly lanes = new Map<string, Map<string, CounterEntry>>();

  constructor(private readonly now: () => number = Date.now) {}

  consume(lane: string, key: string, limit: number, ttlMs: number): MinecraftRateDecision {
    let buckets = this.lanes.get(lane);
    if (buckets === undefined) {
      buckets = new Map<string, CounterEntry>();
      this.lanes.set(lane, buckets);
    }
    const current = this.now();
    const existing = buckets.get(key);
    if (existing !== undefined) {
      if (existing.resetAt > current) {
        if (existing.count >= limit) {
          return {
            allowed: false,
            retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - current) / 1000)),
          };
        }
        existing.count += 1;
        return { allowed: true, retryAfterSeconds: 0 };
      }
      buckets.delete(key);
    }
    if (buckets.size >= MINECRAFT_RATE_LANE_CAP) {
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(ttlMs / 1000)) };
    }
    buckets.set(key, { count: 1, resetAt: current + ttlMs });
    return { allowed: true, retryAfterSeconds: 0 };
  }
}

const parseIpv6Hextets = (value: string): string[] | null => {
  if (value.length === 0) return null;
  const doubleColonParts = value.split('::');
  if (doubleColonParts.length > 2) return null;
  const expand = (part: string): string[] | null => {
    if (part.length === 0) return [];
    const tokens = part.split(':');
    const result: string[] = [];
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (token === undefined) return null;
      if (net.isIPv4(token)) {
        if (index !== tokens.length - 1) return null;
        const octets = token.split('.').map((piece) => Number.parseInt(piece, 10));
        if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet))) return null;
        result.push((((octets[0] ?? 0) << 8) | (octets[1] ?? 0)).toString(16));
        result.push((((octets[2] ?? 0) << 8) | (octets[3] ?? 0)).toString(16));
        continue;
      }
      if (!/^[0-9a-fA-F]{1,4}$/u.test(token)) return null;
      result.push(Number.parseInt(token, 16).toString(16));
    }
    return result;
  };
  const head = expand(doubleColonParts[0] ?? '');
  if (head === null) return null;
  if (doubleColonParts.length === 1) return head.length === 8 ? head : null;
  const tail = expand(doubleColonParts[1] ?? '');
  if (tail === null) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...Array.from({ length: missing }, () => '0'), ...tail];
};

export const normalizeMinecraftSourceKey = (raw: string | undefined): string => {
  if (typeof raw !== 'string' || raw.length === 0) return 'unknown';
  let value = raw.trim().toLowerCase();
  if (value.length === 0) return 'unknown';
  const zoneIndex = value.indexOf('%');
  if (zoneIndex !== -1) value = value.slice(0, zoneIndex);
  if (value.startsWith('::ffff:')) value = value.slice('::ffff:'.length);
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  if (net.isIPv4(value)) return value;
  const hextets = parseIpv6Hextets(value);
  if (hextets !== null) {
    const prefix = hextets.slice(0, 4).join(':');
    return `${prefix}::/64`;
  }
  return 'unknown';
};
