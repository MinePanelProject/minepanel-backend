const MINUTE_MS = 60_000;
export const SCHEDULER_INTERVAL_MIN_MINUTES = 60;
export const SCHEDULER_INTERVAL_MAX_MINUTES = 10_080;
export const SCHEDULER_LATE_WINDOW_MS = 5 * MINUTE_MS;
export const SCHEDULER_START_BUDGET_MS = 5 * MINUTE_MS;

export const intervalMs = (minutes: number): number => minutes * MINUTE_MS;

export const firstNominalAfter = (anchor: Date, minutes: number, after: Date): Date => {
  const step = intervalMs(minutes);
  const elapsed = after.getTime() - anchor.getTime();
  const n = elapsed < 0 ? 0 : Math.floor(elapsed / step) + 1;
  return new Date(anchor.getTime() + n * step);
};

export const latestNominalAtOrBefore = (anchor: Date, minutes: number, at: Date): Date | null => {
  if (at.getTime() < anchor.getTime()) return null;
  const step = intervalMs(minutes);
  const n = Math.floor((at.getTime() - anchor.getTime()) / step);
  return new Date(anchor.getTime() + n * step);
};

export const nextNominalAfter = (nominal: Date, minutes: number): Date =>
  new Date(nominal.getTime() + intervalMs(minutes));

export const jitterMs = (seed: string, nominalAt: Date): number => {
  let hash = 2166136261;
  const input = `${seed}:${nominalAt.toISOString()}`;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % 10_001;
};

export const missedOccurrenceCount = (
  anchor: Date,
  minutes: number,
  first: Date,
  last: Date,
): number => {
  if (last.getTime() < first.getTime()) return 0;
  return Math.floor((last.getTime() - first.getTime()) / intervalMs(minutes)) + 1;
};

export const isSupportedInterval = (minutes: number): boolean =>
  Number.isInteger(minutes) &&
  minutes >= SCHEDULER_INTERVAL_MIN_MINUTES &&
  minutes <= SCHEDULER_INTERVAL_MAX_MINUTES;

export const isSupportedTimeZone = (timeZone: string): boolean => {
  if (timeZone === 'UTC') return true;
  if (!/^[A-Za-z]+(\/[A-Za-z0-9_+-]+)+$/u.test(timeZone)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date());
    return true;
  } catch {
    return false;
  }
};
