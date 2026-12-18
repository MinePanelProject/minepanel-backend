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

@Injectable()
export class AuditService {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  // Append-only by contract: this service exposes no update or delete path,
  // and the audit_log table rejects UPDATE/DELETE/TRUNCATE at the database.
  async record(input: AuditEntryInput): Promise<AuditLogEntry> {
    const actor = parseEventActor(input.actor);
    const values = {
      actorType: actor.type,
      actorId: actor.id,
      action: parseEventCode('action', input.action),
      targetType: parseEventCode('targetType', input.targetType),
      targetId: parseOptionalIdentifier('targetId', input.targetId),
      outcome: parseAuditOutcome(input.outcome ?? 'SUCCESS'),
      requestId: parseOptionalRequestId(input.requestId),
      metadata: parseEventMetadata(input.metadata),
    };

    const [entry] = await this.db.insert(auditLog).values(values).returning();
    return entry;
  }
}
