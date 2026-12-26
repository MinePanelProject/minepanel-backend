import {
  normalizeOfflineSourceKey,
  OFFLINE_RATE_LANE_CAP,
  OfflinePlayerRateLimiter,
} from './offline-player-linking.rate-limit';

describe('offline player linking rate limiter', () => {
  it('enforces the limit and reports a true Retry-After', () => {
    let now = 1_000_000;
    const limiter = new OfflinePlayerRateLimiter(() => now);
    for (let index = 0; index < 5; index += 1) {
      expect(limiter.consume('post:user', 'u1', 5, 60_000).allowed).toBe(true);
    }
    const denied = limiter.consume('post:user', 'u1', 5, 60_000);
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterSeconds).toBe(60);
    now += 30_000;
    expect(limiter.consume('post:user', 'u1', 5, 60_000).retryAfterSeconds).toBe(30);
    now += 30_000;
    expect(limiter.consume('post:user', 'u1', 5, 60_000).allowed).toBe(true);
  });

  it('isolates lanes and keys', () => {
    const limiter = new OfflinePlayerRateLimiter(() => 1_000_000);
    for (let index = 0; index < 10; index += 1) {
      expect(limiter.consume('post:source', '198.51.100.1', 10, 60_000).allowed).toBe(true);
    }
    expect(limiter.consume('post:source', '198.51.100.1', 10, 60_000).allowed).toBe(false);
    expect(limiter.consume('post:source', '198.51.100.2', 10, 60_000).allowed).toBe(true);
    expect(limiter.consume('post:user', '198.51.100.1', 10, 60_000).allowed).toBe(true);
  });

  it('fails closed on bounded lane saturation without active eviction', () => {
    const limiter = new OfflinePlayerRateLimiter(() => 1_000_000);
    for (let index = 0; index < OFFLINE_RATE_LANE_CAP; index += 1) {
      expect(limiter.consume('post:user', `user-${index}`, 5, 60_000).allowed).toBe(true);
    }
    const saturated = limiter.consume('post:user', 'extra-user', 5, 60_000);
    expect(saturated.allowed).toBe(false);
    expect(saturated.retryAfterSeconds).toBe(60);
    // Existing keys keep their own budget; saturation is not an active eviction.
    expect(limiter.consume('post:user', 'user-0', 5, 60_000).allowed).toBe(true);
  });

  it('normalizes trusted source keys with IPv6 grouped by /64', () => {
    expect(normalizeOfflineSourceKey('198.51.100.7')).toBe('198.51.100.7');
    expect(normalizeOfflineSourceKey('::ffff:198.51.100.7')).toBe('198.51.100.7');
    expect(normalizeOfflineSourceKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64');
    expect(normalizeOfflineSourceKey('2001:db8:1:2:1:2:3:4')).toBe('2001:db8:1:2::/64');
    expect(normalizeOfflineSourceKey('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64');
    expect(normalizeOfflineSourceKey('[2001:db8::1]:443')).toBe('unknown');
    expect(normalizeOfflineSourceKey(undefined)).toBe('unknown');
    expect(normalizeOfflineSourceKey('')).toBe('unknown');
  });
});
