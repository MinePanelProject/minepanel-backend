import { parseEventCode } from 'src/common/event-record';
import { AUDIT_ACTIONS, AUDIT_TARGET_TYPES, SYSTEM_EVENT_TYPES } from './audit-actions';

describe('audit vocabulary', () => {
  it('publishes unique event-code-compatible actions, targets and system event types', () => {
    for (const value of [
      ...Object.values(AUDIT_ACTIONS),
      ...Object.values(AUDIT_TARGET_TYPES),
      ...Object.values(SYSTEM_EVENT_TYPES),
    ]) {
      expect(parseEventCode('code', value)).toBe(value);
    }

    expect(new Set(Object.values(AUDIT_ACTIONS)).size).toBe(Object.values(AUDIT_ACTIONS).length);
    expect(new Set(Object.values(SYSTEM_EVENT_TYPES)).size).toBe(
      Object.values(SYSTEM_EVENT_TYPES).length,
    );
    expect(new Set(Object.values(AUDIT_TARGET_TYPES)).size).toBe(
      Object.values(AUDIT_TARGET_TYPES).length,
    );
  });
});
