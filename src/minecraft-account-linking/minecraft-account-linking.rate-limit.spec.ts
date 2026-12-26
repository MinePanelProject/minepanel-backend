import {
  MINECRAFT_RATE_LANE_CAP,
  MinecraftAccountLinkingRateLimiter,
  normalizeMinecraftSourceKey,
} from './minecraft-account-linking.rate-limit';

describe('minecraft account linking rate limiter and source key', () => {
  it('enforces fixed-window limits per lane and key with retry-after', () => {
    let now = 1_000_000;
    const limiter = new MinecraftAccountLinkingRateLimiter(() => now);
    expect(limiter.consume('read', 'user-1', 2, 60_000)).toEqual({
      allowed: true,
      retryAfterSeconds: 0,
    });
    expect(limiter.consume('read', 'user-1', 2, 60_000).allowed).toBe(true);
    const denied = limiter.consume('read', 'user-1', 2, 60_000);
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterSeconds).toBe(60);
    expect(limiter.consume('read', 'user-2', 2, 60_000).allowed).toBe(true);
    expect(limiter.consume('stepup', 'user-1', 2, 60_000).allowed).toBe(true);
    now += 60_000;
    expect(limiter.consume('read', 'user-1', 2, 60_000).allowed).toBe(true);
  });

  it('caps each lane map at 1024 entries and fails closed without eviction', () => {
    const limiter = new MinecraftAccountLinkingRateLimiter(() => 1_000_000);
    for (let index = 0; index < MINECRAFT_RATE_LANE_CAP; index += 1) {
      expect(limiter.consume('read', `user-${index}`, 20, 60_000).allowed).toBe(true);
    }
    const overflow = limiter.consume('read', 'user-overflow', 20, 60_000);
    expect(overflow.allowed).toBe(false);
    expect(overflow.retryAfterSeconds).toBe(60);
    expect(limiter.consume('read', 'user-0', 20, 60_000).allowed).toBe(true);
  });

  it('groups IPv6 sources by /64 and keeps IPv4 separate', () => {
    expect(normalizeMinecraftSourceKey('203.0.113.9')).toBe('203.0.113.9');
    expect(normalizeMinecraftSourceKey('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(normalizeMinecraftSourceKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe(
      '2001:db8:1:2::/64',
    );
    expect(normalizeMinecraftSourceKey('2001:0db8:0001:0002:ffff::1')).toBe('2001:db8:1:2::/64');
    expect(normalizeMinecraftSourceKey('2001:db8:1:2::1%eth0')).toBe('2001:db8:1:2::/64');
    expect(normalizeMinecraftSourceKey('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64');
    expect(normalizeMinecraftSourceKey('[2001:db8:1:2::1]')).toBe('2001:db8:1:2::/64');
    expect(normalizeMinecraftSourceKey(undefined)).toBe('unknown');
    expect(normalizeMinecraftSourceKey('')).toBe('unknown');
    expect(normalizeMinecraftSourceKey('not-an-ip')).toBe('unknown');
  });
});
