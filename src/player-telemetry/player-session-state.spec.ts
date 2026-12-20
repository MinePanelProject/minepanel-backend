import { decideSessionEvent } from './player-session-state';

describe('player session state machine', () => {
  const t0 = new Date('2026-12-20T10:00:00.000Z');
  const t1 = new Date('2026-12-20T10:05:00.000Z');
  const segment = 'segment-a';
  const open = { startedAt: t0, segmentId: segment };

  it('opens on a join without an open session', () => {
    expect(decideSessionEvent('join', null, segment, t0)).toEqual({ action: 'open' });
  });

  it('completes a matching leave with observed duration', () => {
    expect(decideSessionEvent('leave', open, segment, t1)).toEqual({
      action: 'complete',
      durationMs: 300_000,
    });
  });

  it('supersedes a repeated join in the same segment', () => {
    expect(decideSessionEvent('join', open, segment, t1)).toEqual({ action: 'supersede' });
  });

  it('left-censors an unmatched leave without inventing a start', () => {
    expect(decideSessionEvent('leave', null, segment, t1)).toEqual({
      action: 'left_censored',
    });
  });

  it('right-censors a session from another segment before opening', () => {
    expect(decideSessionEvent('join', open, 'segment-b', t1)).toEqual({
      action: 'right_censor_then_open',
    });
    expect(decideSessionEvent('leave', open, 'segment-b', t1)).toEqual({
      action: 'right_censor_then_left_censored',
    });
  });
});
