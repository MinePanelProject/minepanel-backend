import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  type EventActor,
  parseEventActor,
  parseEventCode,
  parseEventMetadata,
  parseOptionalIdentifier,
  parseOptionalRequestId,
  SYSTEM_ACTOR,
} from 'src/common/event-record';
import { currentRequestId } from 'src/common/request-context';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { type EventMetadata, type SystemEventRow, systemEvents } from 'src/db/schema';

export interface SystemEventInput {
  type: string;
  targetType: string;
  targetId?: string | null;
  actor?: EventActor;
  requestId?: string | null;
  payload?: EventMetadata;
}

export type SystemEventsExecutor = Pick<DrizzleDB, 'insert'>;

export type SystemEventListener = (event: SystemEventRow) => void | PromiseLike<void>;

const isPromiseLike = (result: void | PromiseLike<void>): result is PromiseLike<void> =>
  result !== undefined && typeof result === 'object' && typeof result.then === 'function';

const parseListenerErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : 'unknown error';

@Injectable()
export class SystemEventsService {
  private readonly logger = new Logger(SystemEventsService.name);
  private readonly listeners = new Set<SystemEventListener>();

  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  subscribe(listener: SystemEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async emit(input: SystemEventInput, executor?: SystemEventsExecutor): Promise<SystemEventRow> {
    const actor = parseEventActor(input.actor ?? SYSTEM_ACTOR);
    const requestId = input.requestId === undefined ? currentRequestId() : input.requestId;
    const values = {
      type: parseEventCode('type', input.type),
      actorType: actor.type,
      actorId: actor.id,
      targetType: parseEventCode('targetType', input.targetType),
      targetId: parseOptionalIdentifier('targetId', input.targetId),
      requestId: parseOptionalRequestId(requestId),
      payload: parseEventMetadata(input.payload),
    };

    const db = executor ?? this.db;
    const [event] = await db.insert(systemEvents).values(values).returning();
    this.dispatch(event);
    return event;
  }

  // The persisted row is the source of truth; in-process listeners are a
  // best-effort notification hook for consumers inside the same application.
  private dispatch(event: SystemEventRow): void {
    for (const listener of this.listeners) {
      try {
        const result = listener(event);
        if (isPromiseLike(result)) {
          void Promise.resolve(result).catch((error) => {
            this.logListenerFailure(event, parseListenerErrorMessage(error));
          });
        }
      } catch (error) {
        this.logListenerFailure(event, parseListenerErrorMessage(error));
      }
    }
  }

  private logListenerFailure(event: SystemEventRow, reason: string): void {
    this.logger.error(`System event listener failed for ${event.type}: ${reason}`);
  }
}
