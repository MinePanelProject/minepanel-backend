import { parsePlayerTelemetryFlag } from './player-telemetry.config';

describe('parsePlayerTelemetryFlag', () => {
  it('accepts only exact true/false and defaults off', () => {
    expect(parsePlayerTelemetryFlag('true')).toEqual({ enabled: true, invalid: false });
    expect(parsePlayerTelemetryFlag('false')).toEqual({ enabled: false, invalid: false });
    expect(parsePlayerTelemetryFlag(undefined)).toEqual({ enabled: false, invalid: false });
    expect(parsePlayerTelemetryFlag('')).toEqual({ enabled: false, invalid: false });
  });

  it('fails closed on invalid values', () => {
    for (const value of ['TRUE', '1', 'yes', ' true ']) {
      expect(parsePlayerTelemetryFlag(value)).toEqual({ enabled: false, invalid: true });
    }
  });
});
