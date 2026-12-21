import { BadRequestException, Logger } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { currentRequestId, runWithRequestId } from 'src/common/request-context';
import { DRIZZLE } from 'src/db/db.module';
import { type EventMetadata, type SystemEventRow, systemEvents } from 'src/db/schema';
import { type SystemEventInput, SystemEventsService } from './system-events.service';

type SystemEventInsertValues = {
  type: string;
  actorType: string;
  actorId: string | null;
  targetType: string;
  targetId: string | null;
  requestId: string | null;
  payload: EventMetadata;
  notificationXid: string | null;
};

const makeEvent = (overrides: Partial<SystemEventRow> = {}): SystemEventRow => ({
  id: 'event-1',
  seq: 1,
  occurredAt: new Date('2026-12-17T00:00:00.000Z'),
  type: 'server.status.changed',
  actorType: 'SYSTEM',
  actorId: null,
  targetType: 'server',
  targetId: 'server-1',
  requestId: null,
  notificationXid: null,
  payload: {},
  ...overrides,
});

describe('SystemEventsService', () => {
  let service: SystemEventsService;
  let insert: jest.Mock;
  let values: jest.Mock;
  let returning: jest.Mock;
  let lastValues: SystemEventInsertValues | undefined;

  beforeEach(async () => {
    lastValues = undefined;
    returning = jest.fn().mockResolvedValue([makeEvent()]);
    values = jest.fn((input: SystemEventInsertValues) => {
      lastValues = input;
      return { returning };
    });
    insert = jest.fn(() => ({ values }));

    const module: TestingModule = await Test.createTestingModule({
      providers: [SystemEventsService, { provide: DRIZZLE, useValue: { insert } }],
    }).compile();

    service = module.get(SystemEventsService);
  });

  it('persists and returns a system event with the system actor by default', async () => {
    const input: SystemEventInput = {
      type: 'server.status.changed',
      targetType: 'server',
      targetId: 'server-1',
    };

    await expect(service.emit(input)).resolves.toEqual(makeEvent());

    expect(insert).toHaveBeenCalledWith(systemEvents);
    expect(lastValues).toEqual({
      type: 'server.status.changed',
      actorType: 'SYSTEM',
      actorId: null,
      targetType: 'server',
      targetId: 'server-1',
      requestId: null,
      payload: {},
    });
  });

  it('preserves explicit user actor attribution and request id', async () => {
    returning.mockResolvedValueOnce([
      makeEvent({
        actorType: 'USER',
        actorId: 'user-1',
        requestId: 'req-9',
        payload: { from: 'STOPPED', to: 'RUNNING' },
      }),
    ]);

    await service.emit({
      type: 'server.status.changed',
      targetType: 'server',
      targetId: 'server-1',
      actor: { type: 'USER', id: 'user-1' },
      requestId: 'req-9',
      payload: { from: 'STOPPED', to: 'RUNNING' },
    });

    expect(lastValues).toMatchObject({
      actorType: 'USER',
      actorId: 'user-1',
      requestId: 'req-9',
      payload: { from: 'STOPPED', to: 'RUNNING' },
    });
  });

  it('delivers persisted events to subscribers until they unsubscribe', async () => {
    const event = makeEvent();
    returning.mockResolvedValueOnce([event]);
    const first = jest.fn();
    const second = jest.fn();
    const unsubscribe = service.subscribe(first);
    service.subscribe(second);

    await service.emit({
      type: 'server.status.changed',
      targetType: 'server',
      targetId: 'server-1',
    });

    expect(first).toHaveBeenCalledWith(event);
    expect(second).toHaveBeenCalledWith(event);

    unsubscribe();
    await service.emit({
      type: 'server.status.changed',
      targetType: 'server',
      targetId: 'server-1',
    });

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);
  });

  it('isolates failing subscribers and keeps the persisted event', async () => {
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const failing = jest.fn(() => {
      throw new Error('consumer crashed');
    });
    const healthy = jest.fn();
    service.subscribe(failing);
    service.subscribe(healthy);

    const event = makeEvent();
    returning.mockResolvedValueOnce([event]);

    await expect(
      service.emit({ type: 'server.status.changed', targetType: 'server', targetId: 'server-1' }),
    ).resolves.toEqual(event);

    expect(healthy).toHaveBeenCalledWith(event);
    expect(errorSpy).toHaveBeenCalledWith(
      'System event listener failed for server.status.changed: consumer crashed',
    );
    errorSpy.mockRestore();
  });

  it('isolates rejected async subscribers without unhandled rejections', async () => {
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const asyncFailing = jest.fn(async () => {
      throw new Error('async consumer crashed');
    });
    const asyncHealthy = jest.fn(async () => undefined);
    service.subscribe(asyncFailing);
    service.subscribe(asyncHealthy);

    const event = makeEvent();
    returning.mockResolvedValueOnce([event]);

    await expect(
      service.emit({ type: 'server.status.changed', targetType: 'server', targetId: 'server-1' }),
    ).resolves.toEqual(event);

    await new Promise((resolve) => setImmediate(resolve));

    expect(asyncHealthy).toHaveBeenCalledWith(event);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      'System event listener failed for server.status.changed: async consumer crashed',
    );
    errorSpy.mockRestore();
  });

  it('uses the request context id when the caller does not pass requestId', async () => {
    await runWithRequestId('ctx-event-1', async () => {
      expect(currentRequestId()).toBe('ctx-event-1');
      await service.emit({
        type: 'server.status.changed',
        targetType: 'server',
        targetId: 'server-1',
        payload: { from: 'STOPPED', to: 'STARTING' },
      });
    });

    expect(lastValues?.requestId).toBe('ctx-event-1');

    await service.emit({ type: 'server.status.changed', targetType: 'server' });
    expect(lastValues?.requestId).toBeNull();
  });

  it('lets an explicit null requestId override the active context', async () => {
    await runWithRequestId('ctx-event-2', async () => {
      await service.emit({
        type: 'server.status.changed',
        targetType: 'server',
        requestId: null,
      });
    });

    expect(lastValues?.requestId).toBeNull();
  });

  it('inserts through the supplied transaction executor and still dispatches the persisted row', async () => {
    const event = makeEvent({ id: 'event-tx', requestId: 'req-tx' });
    const txReturning = jest.fn().mockResolvedValue([event]);
    const txValues = jest.fn(() => ({ returning: txReturning }));
    const txInsert = jest.fn(() => ({ values: txValues }));
    const subscriber = jest.fn();
    service.subscribe(subscriber);

    await expect(
      service.emit(
        {
          type: 'server.status.changed',
          targetType: 'server',
          targetId: 'server-1',
          requestId: 'req-tx',
          payload: { from: 'STOPPED', to: 'STARTING' },
        },
        // SAFETY: Drizzle's transaction executor exposes insert/values/returning; this test double
        // supplies the exact chain consumed by SystemEventsService.emit.
        { insert: txInsert } as never,
      ),
    ).resolves.toEqual(event);

    expect(txInsert).toHaveBeenCalledWith(systemEvents);
    expect(insert).not.toHaveBeenCalled();
    expect(subscriber).toHaveBeenCalledWith(event);
  });

  it('rejects invalid event input before touching the database', async () => {
    const base: SystemEventInput = {
      type: 'server.status.changed',
      targetType: 'server',
    };

    await expect(service.emit({ ...base, type: 'Server.Status' })).rejects.toThrow(
      BadRequestException,
    );
    await expect(service.emit({ ...base, targetType: '' })).rejects.toThrow(BadRequestException);
    await expect(service.emit({ ...base, actor: { type: 'USER', id: null } })).rejects.toThrow(
      BadRequestException,
    );
    await expect(service.emit({ ...base, requestId: 'bad id' })).rejects.toThrow(
      BadRequestException,
    );

    expect(insert).not.toHaveBeenCalled();
  });
});
