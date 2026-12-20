export type StatisticsEventRow = Readonly<{ kind: 'join' | 'leave'; normalizedName: string }>;
export type StatisticsSessionRow = Readonly<{ quality: string; durationMs: number | null }>;

export type StatisticsAggregate = Readonly<{
  joins: number;
  leaves: number;
  distinctJoiningNames: number;
  completeSessions: number;
  partialSessions: number;
  completeDurationMs: number;
}>;

export const aggregateStatistics = (
  events: readonly StatisticsEventRow[],
  sessions: readonly StatisticsSessionRow[],
): StatisticsAggregate => {
  const joining = new Set<string>();
  let joins = 0;
  let leaves = 0;
  for (const event of events) {
    if (event.kind === 'join') {
      joins += 1;
      joining.add(event.normalizedName);
    } else {
      leaves += 1;
    }
  }
  let completeSessions = 0;
  let partialSessions = 0;
  let completeDurationMs = 0;
  for (const session of sessions) {
    if (session.quality === 'complete') {
      completeSessions += 1;
      completeDurationMs += session.durationMs ?? 0;
    } else {
      partialSessions += 1;
    }
  }
  return {
    joins,
    leaves,
    distinctJoiningNames: joining.size,
    completeSessions,
    partialSessions,
    completeDurationMs,
  };
};
