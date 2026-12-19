import { ConsoleStreamSlotsService } from './stream-slots.service';

describe('ConsoleStreamSlotsService', () => {
  it('enforces one reader per server, one per user, eight globally, with idempotent release', () => {
    const slots = new ConsoleStreamSlotsService();
    const first = slots.reserve('user-1', 'server-1');
    if (!first.ok) throw new Error('expected lease');
    expect(slots.reserve('user-2', 'server-1')).toEqual({ ok: false, code: 'STREAM_BUSY' });
    expect(slots.reserve('user-1', 'server-2')).toEqual({ ok: false, code: 'STREAM_BUSY' });

    const leases = [first.lease];
    for (let index = 2; index <= 8; index += 1) {
      const lease = slots.reserve(`user-${index}`, `server-${index}`);
      if (!lease.ok) throw new Error('expected lease');
      leases.push(lease.lease);
    }
    expect(slots.reserve('user-9', 'server-9')).toEqual({ ok: false, code: 'RATE_LIMITED' });
    first.lease.release();
    first.lease.release();
    expect(slots.activeCount).toBe(7);
    const extra = slots.reserve('user-10', 'server-1');
    if (!extra.ok) throw new Error('expected replacement lease');
    extra.lease.release();
    for (const lease of leases) lease.release();
    expect(slots.activeCount).toBe(0);
  });
});

describe('ConsoleStreamSlotsService cross-server isolation', () => {
  it('does not leak a server slot between servers or users and restores capacity on release', () => {
    const slots = new ConsoleStreamSlotsService();
    const first = slots.reserve('user-a', 'server-a');
    const second = slots.reserve('user-b', 'server-b');
    if (!first.ok || !second.ok) throw new Error('expected leases');
    expect(slots.reserve('user-c', 'server-a')).toEqual({ ok: false, code: 'STREAM_BUSY' });
    expect(slots.reserve('user-a', 'server-b')).toEqual({ ok: false, code: 'STREAM_BUSY' });
    first.lease.release();
    const replacement = slots.reserve('user-c', 'server-a');
    expect(replacement.ok).toBe(true);
    if (replacement.ok) replacement.lease.release();
    second.lease.release();
    expect(slots.activeCount).toBe(0);
  });
});
