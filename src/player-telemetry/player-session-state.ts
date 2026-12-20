export type SessionKind = 'join' | 'leave';
export type OpenSession = Readonly<{ startedAt: Date; segmentId: string }>;
export type SessionDecision =
  | Readonly<{ action: 'open' }>
  | Readonly<{ action: 'supersede' }>
  | Readonly<{ action: 'complete'; durationMs: number }>
  | Readonly<{ action: 'left_censored' }>
  | Readonly<{ action: 'right_censor_then_open' }>
  | Readonly<{ action: 'right_censor_then_left_censored' }>
  | Readonly<{ action: 'suppress' }>;

/**
 * Pure session state machine. The writer applies the decision atomically with
 * the input event; this function never invents a start, end or duration.
 */
export const decideSessionEvent = (
  kind: SessionKind,
  open: OpenSession | null,
  segmentId: string,
  observedAt: Date,
): SessionDecision => {
  if (open !== null && open.segmentId !== segmentId) {
    return kind === 'join' ? { action: 'right_censor_then_open' } : { action: 'suppress' };
  }
  if (kind === 'join') {
    return open === null ? { action: 'open' } : { action: 'supersede' };
  }
  if (open === null) return { action: 'left_censored' };
  return {
    action: 'complete',
    durationMs: Math.max(0, observedAt.getTime() - open.startedAt.getTime()),
  };
};
