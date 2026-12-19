import { formatHelperDeadline } from './backup-deadline';

describe('formatHelperDeadline', () => {
  it('emits the helper v1 seconds-precision UTC form and rounds up', () => {
    expect(formatHelperDeadline(new Date('2026-12-19T10:00:00.000Z'))).toBe('2026-12-19T10:00:00Z');
    expect(formatHelperDeadline(new Date('2026-12-19T10:00:00.001Z'))).toBe('2026-12-19T10:00:01Z');
    expect(formatHelperDeadline(new Date('2026-12-19T09:59:59.999Z'))).toBe('2026-12-19T10:00:00Z');
  });
});
