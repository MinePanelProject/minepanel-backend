import { mapSystemEvent, type SourceEventInput } from './notification-taxonomy';

const event = (overrides: Partial<SourceEventInput> = {}): SourceEventInput => ({
  id: '00000000-0000-4000-8000-000000000001',
  seq: 1,
  occurredAt: new Date('2026-12-21T12:00:00.000Z'),
  type: 'server.status.changed',
  targetType: 'server',
  targetId: '00000000-0000-4000-8000-000000000002',
  payload: { from: 'STARTING', to: 'RUNNING' },
  ...overrides,
});

describe('notification taxonomy', () => {
  it('maps only terminal lifecycle transitions', () => {
    expect(mapSystemEvent(event())?.outcome).toBe('RUNNING');
    expect(mapSystemEvent(event({ payload: { from: 'RUNNING', to: 'RUNNING' } }))).toBeNull();
    expect(mapSystemEvent(event({ payload: { from: 'STOPPED', to: 'STARTING' } }))).toBeNull();
  });

  it('requires scheduler terminal discriminator and target', () => {
    expect(
      mapSystemEvent(
        event({
          type: 'scheduler.run.finished',
          targetType: 'scheduler_run',
          payload: { to: 'SUCCEEDED' },
        }),
      )?.outcome,
    ).toBe('SUCCEEDED');
    expect(
      mapSystemEvent(
        event({ type: 'scheduler.run.finished', targetType: 'scheduler_run', payload: {} }),
      ),
    ).toBeNull();
  });

  it('maps self-only account security without copying payload', () => {
    const mapped = mapSystemEvent(
      event({
        type: 'auth.session.revoked',
        targetType: 'user',
        payload: { reason: 'admin_password_reset' },
      }),
    );
    expect(mapped?.topic).toBe('ACCOUNT_SECURITY');
    expect(mapped?.userId).toBe('00000000-0000-4000-8000-000000000002');
    expect(mapped?.serverId).toBeNull();
    expect(JSON.stringify(mapped)).not.toContain('admin_password_reset');
  });

  it('rejects unknown event types and malformed targets', () => {
    expect(mapSystemEvent(event({ type: 'user.login' }))).toBeNull();
    expect(
      mapSystemEvent(event({ type: 'server.status.changed', targetId: 'not-a-uuid' })),
    ).toBeNull();
  });
});
