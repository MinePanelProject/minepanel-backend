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
