export const SCHEDULER_ENABLED_ENV = 'SERVER_SCHEDULER_ENABLED';
export type SchedulerFlagState = { enabled: boolean; invalid: boolean };
export const parseSchedulerFlag = (value: string | undefined): SchedulerFlagState => {
  if (value === 'true') return { enabled: true, invalid: false };
  if (value === 'false') return { enabled: false, invalid: false };
  if (value === undefined || value === '') return { enabled: false, invalid: false };
  return { enabled: false, invalid: true };
};
