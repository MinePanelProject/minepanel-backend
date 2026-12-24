/* eslint-disable anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type */
import {
  PLAYER_READ_BUDGET_DEFAULTS,
  PLAYER_READ_BUDGET_HOST_LIMIT,
  PLAYER_READ_BUDGET_MAX_HOST_BUCKETS,
  PLAYER_READ_BUDGET_MAX_PRINCIPAL_BUCKETS,
  PLAYER_READ_BUDGET_PRINCIPAL_LIMIT,
  PLAYER_READ_BUDGET_WINDOW_MS,
  PlayerReadBudget,
} from './player-read-budget';

const PRINCIPAL = '11111111-1111-4111-8111-111111111111';
const HOST = '203.0.113.10';

const makeBudget = (
  options?: ConstructorParameters<typeof PlayerReadBudget>[0],
): { budget: PlayerReadBudget; setNow: (value: number) => void } => {
  let now = 0;
  const budget = new PlayerReadBudget({ monotonicNow: () => now, ...options });
  return {
    budget,
    setNow: (value: number) => {
      now = value;
    },
  };
};

describe('PlayerReadBudget', () => {
  it('documents the provisional bounded defaults (6/principal, 12/host, 60 s, 1024 buckets)', () => {
    expect(PLAYER_READ_BUDGET_DEFAULTS).toEqual({
      windowMs: 60_000,
      principalLimit: 6,
      hostLimit: 12,
      maxPrincipalBuckets: 1_024,
      maxHostBuckets: 1_024,
    });
    expect(PLAYER_READ_BUDGET_WINDOW_MS).toBe(60_000);
    expect(PLAYER_READ_BUDGET_PRINCIPAL_LIMIT).toBe(6);
    expect(PLAYER_READ_BUDGET_HOST_LIMIT).toBe(12);
    expect(PLAYER_READ_BUDGET_MAX_PRINCIPAL_BUCKETS).toBe(1_024);
    expect(PLAYER_READ_BUDGET_MAX_HOST_BUCKETS).toBe(1_024);
  });

  it('allows 6 principal attempts, denies the 7th with a genuine Retry-After, and refills at 60 s', () => {
    const { budget, setNow } = makeBudget();
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      expect(budget.charge(PRINCIPAL, HOST)).toEqual({ allowed: true });
    }
    expect(budget.charge(PRINCIPAL, HOST)).toEqual({
      allowed: false,
      retryAfterSeconds: 60,
    });

    setNow(59_999);
    expect(budget.charge(PRINCIPAL, HOST)).toEqual({
      allowed: false,
      retryAfterSeconds: 1,
    });

    setNow(60_000);
    expect(budget.charge(PRINCIPAL, HOST)).toEqual({ allowed: true });
    for (let attempt = 2; attempt <= 6; attempt += 1) {
      expect(budget.charge(PRINCIPAL, HOST)).toEqual({ allowed: true });
    }
    expect(budget.charge(PRINCIPAL, HOST)).toEqual({
      allowed: false,
      retryAfterSeconds: 60,
    });
  });

  it('allows 12 host attempts across distinct principals, denies the 13th, and refills at 60 s', () => {
    const { budget, setNow } = makeBudget();
    for (let principalIndex = 0; principalIndex < 12; principalIndex += 1) {
      expect(budget.charge(`principal-${principalIndex}`, HOST)).toEqual({ allowed: true });
    }
    expect(budget.charge('principal-12', HOST)).toEqual({
      allowed: false,
      retryAfterSeconds: 60,
    });

    setNow(30_000);
    expect(budget.charge('principal-12', HOST)).toEqual({
      allowed: false,
      retryAfterSeconds: 30,
    });
    setNow(59_999);
    expect(budget.charge('principal-12', HOST)).toEqual({
      allowed: false,
      retryAfterSeconds: 1,
    });
    setNow(60_000);
    expect(budget.charge('principal-12', HOST)).toEqual({ allowed: true });
  });

  it('keeps principal and host counters independent across hosts and principals', () => {
    const { budget, setNow } = makeBudget();
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      expect(budget.charge('principal-a', 'host-a')).toEqual({ allowed: true });
    }
    expect(budget.charge('principal-a', 'host-b')).toEqual({
      allowed: false,
      retryAfterSeconds: 60,
    });
    // Exhausting principal-a on host-a does not consume or block another
    // principal on host-a until the shared host budget is reached.
    for (let attempt = 7; attempt <= 12; attempt += 1) {
      expect(budget.charge(`principal-b${attempt}`, 'host-a')).toEqual({ allowed: true });
    }
    expect(budget.charge('principal-c', 'host-a')).toEqual({
      allowed: false,
      retryAfterSeconds: 60,
    });
    expect(budget.charge('principal-c', 'host-b')).toEqual({ allowed: true });

    setNow(60_000);
    expect(budget.charge('principal-a', 'host-a')).toEqual({ allowed: true });
  });

  it('does not charge the other dimension when either budget denies', () => {
    const { budget } = makeBudget();
    for (let attempt = 1; attempt <= 12; attempt += 1) {
      expect(budget.charge(`host-filler-${attempt}`, HOST)).toEqual({ allowed: true });
    }
    expect(budget.charge('fresh-principal', HOST)).toEqual({
      allowed: false,
      retryAfterSeconds: 60,
    });
    // The denied request above must not have created a principal bucket.
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      expect(budget.charge('fresh-principal', 'other-host')).toEqual({ allowed: true });
    }
    expect(budget.charge('fresh-principal', 'other-host')).toEqual({
      allowed: false,
      retryAfterSeconds: 60,
    });
  });

  it('prunes principal buckets only after clean expiry and fails closed when the map is full', () => {
    const { budget, setNow } = makeBudget({
      maxPrincipalBuckets: 2,
      maxHostBuckets: 100,
    });
    expect(budget.charge('principal-1', 'host-1')).toEqual({ allowed: true });
    setNow(10_000);
    expect(budget.charge('principal-2', 'host-1')).toEqual({ allowed: true });
    setNow(20_000);
    expect(budget.charge('principal-3', 'host-1')).toEqual({
      allowed: false,
      retryAfterSeconds: 40,
    });
    setNow(59_999);
    expect(budget.charge('principal-3', 'host-1')).toEqual({
      allowed: false,
      retryAfterSeconds: 1,
    });
    // No active eviction or early refill while both buckets are active.
    expect(budget.charge('principal-1', 'host-1')).toEqual({ allowed: true });
    setNow(60_000);
    expect(budget.charge('principal-3', 'host-1')).toEqual({ allowed: true });
    // principal-1 expired and was pruned; principal-2 remains active until 70 s.
    expect(budget.charge('principal-4', 'host-1')).toEqual({
      allowed: false,
      retryAfterSeconds: 10,
    });
  });

  it('bounds the host map with the same clean-expiry fail-closed rule', () => {
    const { budget, setNow } = makeBudget({
      maxHostBuckets: 1,
      maxPrincipalBuckets: 100,
    });
    expect(budget.charge('principal-1', 'host-1')).toEqual({ allowed: true });
    setNow(10_000);
    expect(budget.charge('principal-2', 'host-2')).toEqual({
      allowed: false,
      retryAfterSeconds: 50,
    });
    // Existing host-1 still admits another principal while under its 12 limit.
    expect(budget.charge('principal-2', 'host-1')).toEqual({ allowed: true });
    setNow(60_000);
    expect(budget.charge('principal-2', 'host-2')).toEqual({ allowed: true });
    // host-1 expired and was pruned; host-2 now occupies the only slot.
    expect(budget.charge('principal-3', 'host-1')).toEqual({
      allowed: false,
      retryAfterSeconds: 60,
    });
  });

  it('fails closed when the monotonic clock sample is not finite', () => {
    const budget = new PlayerReadBudget({ monotonicNow: () => Number.NaN });
    expect(budget.charge(PRINCIPAL, HOST)).toEqual({
      allowed: false,
      retryAfterSeconds: 60,
    });
  });
});
