export interface ConsoleFlagState {
  enabled: boolean;
  invalid: boolean;
}

export const parseConsoleFlag = (value: string | undefined): ConsoleFlagState => {
  if (value === 'true') return { enabled: true, invalid: false };
  if (value === 'false') return { enabled: false, invalid: false };
  if (value === undefined || value === '') return { enabled: false, invalid: false };
  return { enabled: false, invalid: true };
};
