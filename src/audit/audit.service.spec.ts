import { BadRequestException } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { DRIZZLE } from 'src/db/db.module';
import { type AuditLogEntry, auditLog, type EventMetadata } from 'src/db/schema';
import { type AuditEntryInput, AuditService } from './audit.service';

type AuditInsertValues = {
  actorType: string;
  actorId: string | null;
  action: string;
  targetType: string;
  targetId: string | null;
  outcome: string;
  requestId: string | null;
  metadata: EventMetadata;
};

const makeAuditEntry = (overrides: Partial<AuditLogEntry> = {}): AuditLogEntry => ({
  id: 'audit-1',
  seq: 1,
  occurredAt: new Date('2026-12-17T00:00:00.000Z'),
  actorType: 'USER',
  actorId: 'user-1',
  action: 'server.create',
  targetType: 'server',
  targetId: 'server-1',
  outcome: 'SUCCESS',
  requestId: 'req-1',
  metadata: {},
  ...overrides,
});

describe('AuditService', () => {
  let service: AuditService;
  let insert: jest.Mock;
  let values: jest.Mock;
  let returning: jest.Mock;
  let lastValues: AuditInsertValues | undefined;

  beforeEach(async () => {
    lastValues = undefined;
    returning = jest.fn().mockResolvedValue([makeAuditEntry()]);
    values = jest.fn((input: AuditInsertValues) => {
      lastValues = input;
      return { returning };
    });
    insert = jest.fn(() => ({ values }));

    const module: TestingModule = await Test.createTestingModule({
      providers: [AuditService, { provide: DRIZZLE, useValue: { insert } }],
    }).compile();

    service = module.get(AuditService);
  });

  it('appends a validated audit entry and returns the persisted row', async () => {
    const input: AuditEntryInput = {
      actor: { type: 'USER', id: 'user-1' },
      action: 'server.create',
      targetType: 'server',
      targetId: 'server-1',
      requestId: 'req-1',
      metadata: { port: 25565 },
    };

    await expect(service.record(input)).resolves.toEqual(makeAuditEntry());

    expect(insert).toHaveBeenCalledWith(auditLog);
    expect(lastValues).toEqual({
      actorType: 'USER',
      actorId: 'user-1',
      action: 'server.create',
      targetType: 'server',
      targetId: 'server-1',
      outcome: 'SUCCESS',
      requestId: 'req-1',
      metadata: { port: 25565 },
    });
    expect(returning).toHaveBeenCalledTimes(1);
  });

  it('records system failures with null optional fields and empty metadata', async () => {
    returning.mockResolvedValueOnce([
      makeAuditEntry({
        actorType: 'SYSTEM',
        actorId: null,
        action: 'server.reconcile',
        targetType: 'server',
        targetId: null,
        outcome: 'FAILURE',
        requestId: null,
        metadata: {},
      }),
    ]);

    await service.record({
      actor: { type: 'SYSTEM', id: null },
      action: 'server.reconcile',
      targetType: 'server',
      outcome: 'FAILURE',
    });

    expect(lastValues).toEqual({
      actorType: 'SYSTEM',
      actorId: null,
      action: 'server.reconcile',
      targetType: 'server',
      targetId: null,
      outcome: 'FAILURE',
      requestId: null,
      metadata: {},
    });
  });

  it('rejects invalid input before touching the database', async () => {
    const base: AuditEntryInput = {
      actor: { type: 'USER', id: 'user-1' },
      action: 'server.create',
      targetType: 'server',
    };

    await expect(service.record({ ...base, actor: { type: 'USER', id: null } })).rejects.toThrow(
      BadRequestException,
    );
    await expect(service.record({ ...base, action: 'Server.Create' })).rejects.toThrow(
      BadRequestException,
    );
    await expect(service.record({ ...base, targetType: '' })).rejects.toThrow(BadRequestException);
    await expect(service.record({ ...base, targetId: 'bad id' })).rejects.toThrow(
      BadRequestException,
    );
    await expect(service.record({ ...base, requestId: 'bad id' })).rejects.toThrow(
      BadRequestException,
    );

    expect(insert).not.toHaveBeenCalled();
  });

  it('rejects oversized or non-serializable metadata before insert', async () => {
    const base: AuditEntryInput = {
      actor: { type: 'SYSTEM', id: null },
      action: 'server.create',
      targetType: 'server',
    };

    await expect(
      service.record({ ...base, metadata: { blob: 'x'.repeat(16 * 1024) } }),
    ).rejects.toThrow(BadRequestException);

    const circular: EventMetadata = {};
    circular.self = circular;
    await expect(service.record({ ...base, metadata: circular })).rejects.toThrow(
      BadRequestException,
    );

    expect(insert).not.toHaveBeenCalled();
  });
});
