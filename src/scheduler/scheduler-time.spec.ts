import {
  firstNominalAfter,
  jitterMs,
  latestNominalAtOrBefore,
  missedOccurrenceCount,
  nextNominalAfter,
} from './scheduler-time';

describe('scheduler fixed interval time', () => {
  const anchor = new Date('2026-12-20T09:00:00.000Z');
  it('starts strictly after acceptance without backfill', () => {
    expect(firstNominalAfter(anchor, 60, new Date('2026-12-20T09:00:00.000Z')).toISOString()).toBe(
      '2026-12-20T10:00:00.000Z',
    );
    expect(firstNominalAfter(anchor, 60, new Date('2026-12-20T09:30:00.000Z')).toISOString()).toBe(
      '2026-12-20T10:00:00.000Z',
    );
    expect(firstNominalAfter(anchor, 90, new Date('2026-12-20T10:01:00.000Z')).toISOString()).toBe(
      '2026-12-20T10:30:00.000Z',
    );
  });

  it('computes latest elapsed occurrence and missed counts arithmetically', () => {
    const latest = latestNominalAtOrBefore(anchor, 60, new Date('2026-12-20T13:20:00.000Z'));
    expect(latest?.toISOString()).toBe('2026-12-20T13:00:00.000Z');
    if (latest === null) throw new Error('latest missing');
    expect(missedOccurrenceCount(anchor, 60, new Date('2026-12-20T10:00:00.000Z'), latest)).toBe(4);
    expect(nextNominalAfter(latest, 60).toISOString()).toBe('2026-12-20T14:00:00.000Z');
  });

  it('returns no occurrence before the anchor and deterministic jitter under 10 s', () => {
    expect(latestNominalAtOrBefore(anchor, 60, new Date('2026-12-20T08:59:00.000Z'))).toBeNull();
    const first = jitterMs('schedule-a', anchor);
    expect(first).toBe(jitterMs('schedule-a', anchor));
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThanOrEqual(10_000);
  });
});
