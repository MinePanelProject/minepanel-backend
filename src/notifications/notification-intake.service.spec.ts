import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { getTableName, type SQL } from 'drizzle-orm';
import { DRIZZLE } from 'src/db/db.module';
import type { EventMetadata, Role } from 'src/db/schema';
import * as schema from 'src/db/schema';
import { NotificationDeliveryService } from './notification-delivery.service';
import { NotificationIntakeService } from './notification-intake.service';

type TableRef = Parameters<typeof getTableName>[0];
type Control = Partial<typeof schema.notificationControl.$inferSelect>;
type EventRow = Record<'id' | 'xid' | 'occurred_at' | 'type' | 'target_type', string> & {
  seq: number;
  target_id: string | null;
  payload: EventMetadata;
};
type ExecuteRow = { floor: string; now: string } | EventRow;
type Rule = { userId: string; role: Role };
type Server = Pick<typeof schema.servers.$inferSelect, 'id' | 'status' | 'accessType'>;
type Access = Pick<typeof schema.serverAccess.$inferSelect, 'userId'>;
type Run = Pick<typeof schema.schedulerRuns.$inferSelect, 'serverId' | 'state'>;
type User = Pick<typeof schema.users.$inferSelect, 'id'>;
type FixtureRow = Control | Rule | Server | Access | Run | User;
type InboxInsert = typeof schema.notificationInbox.$inferInsert;
type DedupeInsert = typeof schema.notificationDedupe.$inferInsert;
type ReturningRow = { key: string } | { id: string };
type SelectChain = Promise<FixtureRow[]> &
  Record<'innerJoin' | 'where' | 'limit' | 'for', (arg: string) => SelectChain>;
type DeliveryArgs = Parameters<NotificationDeliveryService['enqueueForInbox']>;
type HarnessOptions = { config?: Readonly<Record<string, string>>; control?: Control };
const SERVER_ID = '00000000-0000-4000-8000-0000000000a1';
const ADMIN_ID = '00000000-0000-4000-8000-0000000000b1';
const NOW = '2026-12-28T12:00:00.000Z';
const OCCURRED_AT = '2026-12-28T11:59:00.000Z';
const PAST = '2026-12-28T11:00:00.000Z';
const EMAIL_CONFIG = {
  SERVER_NOTIFICATIONS_ENABLED: 'true',
  SERVER_NOTIFICATIONS_SMTP_ENABLED: 'true',
  NOTIFICATIONS_SMTP_HOST: 'relay.example.com',
  NOTIFICATIONS_SMTP_PORT: '465',
  NOTIFICATIONS_SMTP_FROM: 'panel@example.com',
  NOTIFICATIONS_SMTP_ALLOWED_IPS: '8.8.8.0/24',
  NOTIFICATIONS_SMTP_CONFIG_REVISION: 'rev-1',
  NOTIFICATIONS_PUBLIC_URL: 'https://panel.example.com',
} satisfies Record<string, string>;
const controlRow = (overrides: Control = {}): Control => ({
  sourceSeq: 0,
  leaderOwner: null,
  leaderGeneration: 1,
  leaseExpiresAt: null,
  ...overrides,
});
const ev = (seq: number, overrides: Partial<EventRow> = {}): EventRow => ({
  id: `event-${seq}`,
  seq,
  xid: String(100 + seq),
  occurred_at: OCCURRED_AT,
  type: 'server.status.changed',
  target_type: 'server',
  target_id: SERVER_ID,
  payload: { from: 'STOPPED', to: 'RUNNING' },
  ...overrides,
});
const ruleRows = (count: number, offset = 0): Rule[] =>
  Array.from({ length: count }, (_, i): Rule => ({ userId: `user-${i + offset}`, role: 'ADMIN' }));

const makeHarness = async (options: HarnessOptions = {}) => {
  const config: Readonly<Record<string, string>> = options.config ?? {};
  const control = options.control ?? controlRow();
  const batches = new Map<string, FixtureRow[][]>();
  const dedupeTaken = new Set<string>();
  const inboxTaken = new Set<string>();
  const inboxInserts: InboxInsert[] = [];
  const dedupeInserts: DedupeInsert[] = [];
  const updates: Control[] = [];
  const enqueued: DeliveryArgs[1][] = [];
  let responses: ExecuteRow[][] = [];
  const queue = (table: TableRef, rows: FixtureRow[]): void => {
    batches.set(getTableName(table), [...(batches.get(getTableName(table)) ?? []), rows]);
  };
  const take = (table: TableRef): FixtureRow[] =>
    (batches.get(getTableName(table)) ?? []).shift() ?? [];
  const select = () => ({
    from: (table: TableRef): SelectChain => {
      const chain: SelectChain = Object.assign(Promise.resolve(take(table)), {
        innerJoin: () => chain,
        where: () => chain,
        limit: () => chain,
        for: () => chain,
      });
      return chain;
    },
  });
  const recordInsert = (values: InboxInsert | DedupeInsert): ReturningRow[] => {
    if ('dedupeKey' in values) {
      if (dedupeTaken.has(values.dedupeKey)) return [];
      dedupeTaken.add(values.dedupeKey);
      dedupeInserts.push(values);
      return [{ key: values.dedupeKey }];
    }
    const inboxKey = `${values.userId}:${values.coalesceKey ?? ''}`;
    if (inboxTaken.has(inboxKey)) return [];
    inboxTaken.add(inboxKey);
    inboxInserts.push(values);
    return [{ id: `inbox-${inboxInserts.length}` }];
  };
  const insert = () => ({
    values: (values: InboxInsert | DedupeInsert) => ({
      onConflictDoNothing: () => ({ returning: async () => recordInsert(values) }),
    }),
  });
  const update = () => ({
    set: (values: Control) => ({ where: async () => void updates.push(values) }),
  });
  const execute = async (_statement: SQL): Promise<ExecuteRow[]> => responses.shift() ?? [];
  const tx = { select, insert, update, execute };
  const db = { transaction: async <T>(cb: (inner: typeof tx) => Promise<T>) => cb(tx) };
  const delivery = {
    enqueueForInbox: async (_inner: DeliveryArgs[0], input: DeliveryArgs[1]): Promise<void> => {
      enqueued.push(input);
    },
  };
  const moduleRef = await Test.createTestingModule({
    providers: [
      NotificationIntakeService,
      { provide: DRIZZLE, useValue: db },
      { provide: ConfigService, useValue: { get: (key: string) => config[key] } },
      { provide: NotificationDeliveryService, useValue: delivery },
    ],
  }).compile();
  const service = moduleRef.get(NotificationIntakeService);
  const run = async (batch: EventRow[] = []): Promise<boolean> => {
    queue(schema.notificationControl, [control]);
    responses = [[{ floor: '200', now: NOW }], batch];
    return service.runOnce();
  };
  const openServer = (rows: Rule[]): void => {
    queue(schema.notificationRules, rows);
    queue(schema.servers, [{ id: SERVER_ID, status: 'RUNNING', accessType: 'OPEN' }]);
    queue(schema.serverAccess, []);
  };
  return { run, queue, openServer, inboxInserts, dedupeInserts, updates, enqueued };
};

describe('NotificationIntakeService intake', () => {
  it('gates on the lease, skips empty and unmapped batches, and advances the cursor', async () => {
    const held = await makeHarness({
      control: controlRow({ leaderOwner: 'other-leader', leaseExpiresAt: new Date(NOW) }),
    });
    await expect(held.run([ev(1)])).resolves.toBe(false);
    expect(held.updates.length + held.inboxInserts.length + held.dedupeInserts.length).toBe(0);
    const empty = await makeHarness();
    await expect(empty.run()).resolves.toBe(false);
    expect([empty.updates.length, empty.inboxInserts.length]).toEqual([1, 0]);
    const unmapped = await makeHarness();
    await expect(unmapped.run([ev(1, { type: 'user.login' })])).resolves.toBe(true);
    expect(unmapped.inboxInserts.length + unmapped.enqueued.length).toBe(0);
    expect(unmapped.updates[1]?.sourceSeq).toBe(1);
    expect(JSON.stringify(unmapped.updates[1]?.sourceXid)).toContain('101');
    const takeover = await makeHarness({
      control: controlRow({ leaderOwner: 'other-leader', leaseExpiresAt: new Date(PAST) }),
    });
    takeover.openServer([{ userId: ADMIN_ID, role: 'ADMIN' }]);
    await expect(takeover.run([ev(1)])).resolves.toBe(true);
    expect(takeover.updates[0]).toMatchObject({ leaderGeneration: 2 });
    expect(takeover.updates[0]?.leaderOwner).not.toBe('other-leader');
    expect(takeover.updates[1]).toMatchObject({ sourceSeq: 1, lastPollAt: expect.any(Date) });
    expect(takeover.inboxInserts).toHaveLength(1);
  });
  it('stops before the row that would exceed the 64 recipient-pair budget', async () => {
    const h = await makeHarness();
    h.openServer(ruleRows(32, 0));
    h.openServer(ruleRows(32, 40));
    h.openServer(ruleRows(1, 90));
    await expect(h.run([ev(1), ev(2), ev(3)])).resolves.toBe(true);
    expect(h.inboxInserts).toHaveLength(64);
    expect(h.updates[1]?.sourceSeq).toBe(2);
  });
  it('skips scheduler outcomes whose run is missing or in another state', async () => {
    const h = await makeHarness();
    h.queue(schema.schedulerRuns, []);
    h.queue(schema.schedulerRuns, [{ serverId: SERVER_ID, state: 'FAILED' }]);
    h.queue(schema.schedulerRuns, [{ serverId: SERVER_ID, state: 'SUCCEEDED' }]);
    h.openServer([{ userId: ADMIN_ID, role: 'ADMIN' }]);
    const scheduler = (seq: number) =>
      ev(seq, {
        type: 'scheduler.run.finished',
        target_type: 'scheduler_run',
        target_id: '00000000-0000-4000-8000-0000000000c1',
        payload: { to: 'SUCCEEDED' },
      });
    await expect(h.run([scheduler(1), scheduler(2), scheduler(3)])).resolves.toBe(true);
    expect(h.inboxInserts).toHaveLength(1);
    expect(h.inboxInserts[0]).toMatchObject({ topic: 'SCHEDULER_OUTCOMES', serverId: SERVER_ID });
    expect(h.updates[1]?.sourceSeq).toBe(3);
  });
  it('limits account security to eligible self users and filters server recipients', async () => {
    const security = await makeHarness();
    security.queue(schema.users, []);
    security.queue(schema.users, [{ id: ADMIN_ID }]);
    const revoked = (seq: number) =>
      ev(seq, {
        type: 'auth.session.revoked',
        target_type: 'user',
        target_id: ADMIN_ID,
        payload: { scope: 'admin_password_reset' },
      });
    await expect(security.run([revoked(1), revoked(2)])).resolves.toBe(true);
    const securityInbox = security.inboxInserts;
    expect(securityInbox).toHaveLength(1);
    expect(securityInbox[0]).toMatchObject({ userId: ADMIN_ID, topic: 'ACCOUNT_SECURITY' });
    expect(securityInbox[0]?.serverId).toBeNull();
    const server = await makeHarness();
    const member: Rule[] = [{ userId: ADMIN_ID, role: 'USER' }];
    server.queue(schema.notificationRules, member);
    server.queue(schema.servers, [{ id: SERVER_ID, status: 'CREATING', accessType: 'OPEN' }]);
    await server.run([ev(1)]);
    server.queue(schema.notificationRules, member);
    server.queue(schema.servers, [{ id: SERVER_ID, status: 'RUNNING', accessType: 'PRIVATE' }]);
    server.queue(schema.serverAccess, []);
    await server.run([ev(2)]);
    expect(server.inboxInserts).toHaveLength(0);
    server.queue(schema.notificationRules, member);
    server.queue(schema.servers, [{ id: SERVER_ID, status: 'RUNNING', accessType: 'PRIVATE' }]);
    server.queue(schema.serverAccess, [{ userId: ADMIN_ID }]);
    await server.run([ev(3)]);
    expect(server.inboxInserts).toHaveLength(1);
  });
  it('dedupes repeated events, coalesces same-bucket rows and gates channel delivery', async () => {
    const h = await makeHarness({ config: EMAIL_CONFIG });
    for (let i = 0; i < 3; i += 1) h.openServer([{ userId: ADMIN_ID, role: 'ADMIN' }]);
    await h.run([ev(1)]);
    await h.run([ev(1)]);
    await h.run([ev(2, { occurred_at: '2026-12-28T11:58:00.000Z' })]);
    const inbox = h.inboxInserts;
    const occurred = new Date(OCCURRED_AT).getTime();
    expect(inbox).toHaveLength(1);
    expect(h.dedupeInserts).toHaveLength(2);
    expect(inbox[0]?.coalesceKey).toBe(
      `lifecycle:${SERVER_ID}:RUNNING:${Math.floor(occurred / 300_000)}`,
    );
    expect(inbox[0]?.expiresAt).toEqual(new Date(occurred + 2_592_000_000));
    expect(h.enqueued).toHaveLength(1);
    expect(h.enqueued[0]?.eventXid).toBe('101');
    expect(h.enqueued[0]).toMatchObject({ topic: 'SERVER_LIFECYCLE', serverId: SERVER_ID });
    expect(h.updates[0]?.emailActivationRevision).toBe('rev-1');
    expect(h.updates[0]?.emailActivationXid).toBeDefined();
  });
});
