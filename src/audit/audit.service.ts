import { Inject, Injectable } from '@nestjs/common';
import {
  type EventActor,
  parseAuditOutcome,
  parseEventActor,
  parseEventCode,
  parseEventMetadata,
  parseOptionalIdentifier,
  parseOptionalRequestId,
} from 'src/common/event-record';
import { currentRequestId } from 'src/common/request-context';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { type AuditLogEntry, type AuditOutcome, auditLog, type EventMetadata } from 'src/db/schema';

export interface AuditEntryInput {
  actor: EventActor;
  action: string;
  targetType: string;
  targetId?: string | null;
  outcome?: AuditOutcome;
  requestId?: string | null;
  metadata?: EventMetadata;
}

type AuditInsertExecutor = Pick<DrizzleDB, 'insert'>;

@Injectable()
export class AuditService {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  // Append-only by contract: this service exposes no update or delete path,
  // and the audit_log table rejects UPDATE/DELETE/TRUNCATE at the database.
  // Pass the active Drizzle transaction as executor to make the audit entry
  // atomic with the mutation in the same transaction.
  async record(input: AuditEntryInput, executor?: AuditInsertExecutor): Promise<AuditLogEntry> {
    const actor = parseEventActor(input.actor);
    const requestId = input.requestId === undefined ? currentRequestId() : input.requestId;
    const values = {
      actorType: actor.type,
      actorId: actor.id,
      action: parseEventCode('action', input.action),
      targetType: parseEventCode('targetType', input.targetType),
      targetId: parseOptionalIdentifier('targetId', input.targetId),
      outcome: parseAuditOutcome(input.outcome ?? 'SUCCESS'),
      requestId: parseOptionalRequestId(requestId),
      metadata: parseEventMetadata(input.metadata),
    };

    const db = executor ?? this.db;
    const [entry] = await db.insert(auditLog).values(values).returning();
    return entry;
  }
}
