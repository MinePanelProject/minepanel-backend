import { aggregateStatistics } from './player-statistics';

describe('player statistics aggregation', () => {
  it('counts observed joins/leaves, distinct joining names, complete and partial sessions', () => {
    expect(
      aggregateStatistics(
        [
          { kind: 'join', normalizedName: 'alice' },
          { kind: 'join', normalizedName: 'alice' },
          { kind: 'join', normalizedName: 'bob' },
          { kind: 'leave', normalizedName: 'alice' },
        ],
        [
          { quality: 'complete', durationMs: 120_000 },
          { quality: 'partial', durationMs: null },
          { quality: 'partial', durationMs: null },
        ],
      ),
    ).toEqual({
      joins: 3,
      leaves: 1,
      distinctJoiningNames: 2,
      completeSessions: 1,
      partialSessions: 2,
      completeDurationMs: 120_000,
    });
  });

  it('never adds duration for partial sessions and handles empty input', () => {
    expect(aggregateStatistics([], [])).toEqual({
      joins: 0,
      leaves: 0,
      distinctJoiningNames: 0,
      completeSessions: 0,
      partialSessions: 0,
      completeDurationMs: 0,
    });
  });
});
