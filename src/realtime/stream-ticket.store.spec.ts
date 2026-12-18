import { ConsoleStreamTicketStore } from './stream-ticket.store';

const basePayload = {
  userId: 'user-1',
  roleAtIssue: 'ADMIN' as const,
  serverId: 'server-1',
  containerId: 'container-1',
  originOrNone: null,
  refreshRowId: 'refresh-1',
  accessExp: 10_000,
  refreshExp: 20_000,
  requestId: 'req-1',
};

describe('ConsoleStreamTicketStore', () => {
  it('mints a canonical 43-char base64url ticket, consumes it once, and refuses replay', () => {
    const store = new ConsoleStreamTicketStore();
    store.setClock(() => 1_000);
    const issued = store.mint({ ...basePayload, now: 1_000 });
    expect(issued).not.toBeNull();
    if (issued === null) throw new Error('mint failed');
    expect(issued.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(issued.expiresAt).toBe(10_000);

    const consumed = store.consume(issued.ticket, undefined, 2_000);
    expect(consumed).toMatchObject({ ...basePayload, purpose: 'console_stream', redeemBy: 10_000 });
    expect(store.consume(issued.ticket, undefined, 2_000)).toBeNull();
    expect(store.size).toBe(0);
  });

  it('consumes a ticket on wrong Origin and rejects expired, non-canonical and truncated tickets', () => {
    const store = new ConsoleStreamTicketStore();
    store.setClock(() => 1_000);
    const issued = store.mint({
      ...basePayload,
      originOrNone: 'https://panel.example.com',
      now: 1_000,
    });
    if (issued === null) throw new Error('mint failed');
    expect(store.consume(issued.ticket, 'https://evil.example.com', 2_000)).toBeNull();
    expect(store.consume(issued.ticket, 'https://panel.example.com', 2_000)).toBeNull();

    const expired = store.mint({ ...basePayload, now: 1_000 });
    if (expired === null) throw new Error('mint failed');
    expect(store.consume(expired.ticket, undefined, 10_000)).toBeNull();

    expect(store.consume('short', undefined, 2_000)).toBeNull();
    expect(store.consume(`${issued.ticket}=`, undefined, 2_000)).toBeNull();
    expect(store.consume(`${'a'.repeat(43)}`, undefined, 2_000)).toBeNull();
  });

  it('keeps one pending ticket per principal and caps the global store without evicting other users', () => {
    const store = new ConsoleStreamTicketStore();
    const first = store.mint({ ...basePayload, now: 1_000 }, 2);
    const second = store.mint({ ...basePayload, now: 1_001 }, 2);
    if (first === null || second === null) throw new Error('mint failed');
    expect(store.consume(first.ticket, undefined, 1_002)).toBeNull();
    expect(store.consume(second.ticket, undefined, 1_002)).not.toBeNull();

    const a = store.mint({ ...basePayload, userId: 'a', now: 1_000 }, 2);
    const b = store.mint({ ...basePayload, userId: 'b', now: 1_000 }, 2);
    const c = store.mint({ ...basePayload, userId: 'c', now: 1_000 }, 2);
    if (a === null || b === null) throw new Error('mint failed');
    expect(c).toBeNull();
    expect(store.consume(a.ticket, undefined, 1_001)).not.toBeNull();
    expect(store.consume(b.ticket, undefined, 1_001)).not.toBeNull();
  });

  it('does not mint when the session expires before now and clears lazily on sweep', () => {
    const store = new ConsoleStreamTicketStore();
    expect(
      store.mint({ ...basePayload, accessExp: 1_000, refreshExp: 1_000, now: 1_000 }),
    ).toBeNull();
    const longLived = { ...basePayload, accessExp: 100_000, refreshExp: 200_000 };
    const live = store.mint({ ...longLived, now: 1_000 });
    if (live === null) throw new Error('mint failed');
    expect(store.size).toBe(1);
    expect(store.consume('x'.repeat(43), undefined, 70_000)).toBeNull();
    expect(store.size).toBe(1);
    expect(store.mint({ ...longLived, userId: 'other', now: 70_000 })).not.toBeNull();
    expect(store.size).toBe(1);
  });
});
