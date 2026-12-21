import { isFreshReadinessLine, sameStartTime } from './restore-execution.service';

const started = Date.parse('2026-12-21T14:41:30.720886796Z');

describe('restore readiness matcher', () => {
  it('requires exact nanosecond timestamps', () => {
    expect(sameStartTime('2026-12-21T14:41:30.720886796Z', '2026-12-21T14:41:30.720886796Z')).toBe(
      true,
    );
    expect(sameStartTime('2026-12-21T14:41:30.720886796Z', '2026-12-21T14:41:30.720886Z')).toBe(
      false,
    );
    expect(sameStartTime('2026-12-21T14:41:30.720886796Z', '2026-12-21T14:41:30.720886797Z')).toBe(
      false,
    );
    expect(sameStartTime('2026-12-21T14:41:30Z', '2026-12-21T14:41:31Z')).toBe(false);
  });

  it('accepts equivalent offsets only when the nanosecond value is identical', () => {
    expect(
      sameStartTime('2026-12-21T14:41:30.720886796Z', '2026-12-21T14:41:30.720886796+00:00'),
    ).toBe(true);
  });

  it('accepts a fresh Vanilla Done line with a Docker timestamp', () => {
    expect(
      isFreshReadinessLine(
        '2026-12-21T14:43:12.123456789Z [14:43:12] [Server thread/INFO]: Done (101.531s)! For help, type "help"',
        started,
      ),
    ).toBe(true);
  });

  it('rejects old, malformed and non-Done lines', () => {
    expect(
      isFreshReadinessLine(
        '2026-12-21T14:40:00.000000000Z [14:40:00] [Server thread/INFO]: Done (1.0s)! For help, type "help"',
        started,
      ),
    ).toBe(false);
    expect(isFreshReadinessLine('not a readiness line', started)).toBe(false);
    expect(
      isFreshReadinessLine(
        '2026-12-21T14:43:12.123456789Z [14:43:12] [Server thread/INFO]: Preparing spawn area: 51%',
        started,
      ),
    ).toBe(false);
  });
});
