import { BadRequestException } from '@nestjs/common';
import { REQUEST_ID_PATTERN } from 'src/common/request-id.middleware';
import type { ActorType, AuditOutcome, EventMetadata, JsonValue } from 'src/db/schema';

export const EVENT_CODE_PATTERN = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/u;
export const EVENT_CODE_MAX_LENGTH = 128;
export const EVENT_IDENTIFIER_MAX_LENGTH = 128;
export const EVENT_METADATA_MAX_BYTES = 16 * 1024;

export interface EventActor {
  type: ActorType;
  id: string | null;
}

export const SYSTEM_ACTOR: EventActor = Object.freeze({ type: 'SYSTEM', id: null });

const hasControlCharacter = (value: string): boolean => {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

const boundedTrimmedIdentifier = (value: string): boolean =>
  value.length > 0 &&
  value.length <= EVENT_IDENTIFIER_MAX_LENGTH &&
  value === value.trim() &&
  !/\s/u.test(value) &&
  !hasControlCharacter(value);

export function parseEventCode(field: string, value: string): string {
  if (
    value.length === 0 ||
    value.length > EVENT_CODE_MAX_LENGTH ||
    !EVENT_CODE_PATTERN.test(value)
  ) {
    throw new BadRequestException(
      `${field} must be a lowercase machine code of at most ${EVENT_CODE_MAX_LENGTH} characters`,
    );
  }
  return value;
}

export function parseEventActor(actor: EventActor): EventActor {
  if (actor.type !== 'USER' && actor.type !== 'SYSTEM' && actor.type !== 'AGENT') {
    throw new BadRequestException('actor type must be USER, SYSTEM, or AGENT');
  }
  if (actor.id === null) {
    if (actor.type === 'SYSTEM') return { type: 'SYSTEM', id: null };
    throw new BadRequestException(`${actor.type} actor requires an id`);
  }
  if (!boundedTrimmedIdentifier(actor.id)) {
    throw new BadRequestException(
      `actor id must be a trimmed identifier of at most ${EVENT_IDENTIFIER_MAX_LENGTH} characters`,
    );
  }
  return { type: actor.type, id: actor.id };
}

export function parseOptionalIdentifier(
  field: string,
  value: string | null | undefined,
): string | null {
  if (value === null || value === undefined) return null;
  if (!boundedTrimmedIdentifier(value)) {
    throw new BadRequestException(
      `${field} must be a trimmed identifier of at most ${EVENT_IDENTIFIER_MAX_LENGTH} characters`,
    );
  }
  return value;
}

export function parseOptionalRequestId(requestId: string | null | undefined): string | null {
  if (requestId === null || requestId === undefined) return null;
  if (!REQUEST_ID_PATTERN.test(requestId)) {
    throw new BadRequestException('requestId must match the accepted request-id format');
  }
  return requestId;
}

export function parseAuditOutcome(outcome: AuditOutcome): AuditOutcome {
  if (outcome !== 'SUCCESS' && outcome !== 'FAILURE') {
    throw new BadRequestException('outcome must be SUCCESS or FAILURE');
  }
  return outcome;
}

const isMetadataObject = (value: JsonValue): value is EventMetadata =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

// Parses the runtime value into a fresh JSON-only snapshot: rejects values JSON
// cannot carry (circular refs, BigInt, functions, symbols, undefined), non-finite
// numbers (which JSON.stringify would silently turn into null), U+0000 and
// non-plain objects (Date/class instances with custom prototypes or toJSON).
function parseJsonValue(value: unknown, seen: Set<object> = new Set<object>()): JsonValue {
  if (value === null) return null;
  if (typeof value === 'string') {
    if (value.includes('\u0000')) {
      throw new BadRequestException('metadata strings must not contain U+0000');
    }
    return value;
  }
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new BadRequestException('metadata numbers must be finite');
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw new BadRequestException('metadata must not contain circular references');
    }
    seen.add(value);
    const items: JsonValue[] = [];
    for (const entry of value) items.push(parseJsonValue(entry, seen));
    seen.delete(value);
    return items;
  }
  if (typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new BadRequestException('metadata must contain only plain JSON objects');
    }
    if (seen.has(value)) {
      throw new BadRequestException('metadata must not contain circular references');
    }
    seen.add(value);
    const snapshot: EventMetadata = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key.includes('\u0000')) {
        throw new BadRequestException('metadata keys must not contain U+0000');
      }
      Object.defineProperty(snapshot, key, {
        value: parseJsonValue(entry, seen),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    seen.delete(value);
    return snapshot;
  }
  throw new BadRequestException('metadata contains a value that is not JSON-serializable');
}

export function parseEventMetadata(metadata: EventMetadata | undefined): EventMetadata {
  if (metadata === undefined) return {};
  const parsed = parseJsonValue(metadata);
  if (!isMetadataObject(parsed)) {
    throw new BadRequestException('metadata must be a JSON object');
  }
  const serialized = JSON.stringify(parsed);
  if (Buffer.byteLength(serialized, 'utf8') > EVENT_METADATA_MAX_BYTES) {
    throw new BadRequestException(
      `metadata exceeds ${EVENT_METADATA_MAX_BYTES} bytes when serialized`,
    );
  }
  return parsed;
}
