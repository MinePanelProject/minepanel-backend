import { BadRequestException } from '@nestjs/common';
import type { EventMetadata } from 'src/db/schema';
import {
  EVENT_CODE_MAX_LENGTH,
  EVENT_METADATA_MAX_BYTES,
  parseAuditOutcome,
  parseEventActor,
  parseEventCode,
  parseEventMetadata,
  parseOptionalIdentifier,
  parseOptionalRequestId,
  SYSTEM_ACTOR,
} from './event-record';

describe('event-record validation', () => {
  it('accepts lowercase machine codes with separators', () => {
    expect(parseEventCode('action', 'server.create')).toBe('server.create');
    expect(parseEventCode('action', 'server_lifecycle')).toBe('server_lifecycle');
    expect(parseEventCode('action', 'backup-restore')).toBe('backup-restore');
    expect(parseEventCode('action', 'auth')).toBe('auth');
  });

  it('rejects invalid, untrimmed, and oversized machine codes', () => {
    expect(() => parseEventCode('action', '')).toThrow(BadRequestException);
    expect(() => parseEventCode('action', 'Server.create')).toThrow(BadRequestException);
    expect(() => parseEventCode('action', 'server..create')).toThrow(BadRequestException);
    expect(() => parseEventCode('action', ' server.create')).toThrow(BadRequestException);
    expect(() => parseEventCode('action', 'a'.repeat(EVENT_CODE_MAX_LENGTH + 1))).toThrow(
      BadRequestException,
    );
  });

  it('normalizes system actors and requires ids for user and agent actors', () => {
    expect(parseEventActor(SYSTEM_ACTOR)).toEqual({ type: 'SYSTEM', id: null });
    expect(parseEventActor({ type: 'USER', id: 'user-1' })).toEqual({ type: 'USER', id: 'user-1' });
    expect(parseEventActor({ type: 'AGENT', id: 'mcp-client-1' })).toEqual({
      type: 'AGENT',
      id: 'mcp-client-1',
    });
    expect(() => parseEventActor({ type: 'USER', id: null })).toThrow(BadRequestException);
    expect(() => parseEventActor({ type: 'AGENT', id: null })).toThrow(BadRequestException);
    expect(() => parseEventActor({ type: 'AGENT', id: 'agent 1' })).toThrow(BadRequestException);
  });

  it('validates optional identifiers and request ids', () => {
    expect(parseOptionalIdentifier('targetId', undefined)).toBeNull();
    expect(parseOptionalIdentifier('targetId', null)).toBeNull();
    expect(parseOptionalIdentifier('targetId', 'server-1')).toBe('server-1');
    expect(() => parseOptionalIdentifier('targetId', ' server-1')).toThrow(BadRequestException);
    expect(() => parseOptionalIdentifier('targetId', 'a'.repeat(200))).toThrow(BadRequestException);

    expect(parseOptionalRequestId(undefined)).toBeNull();
    expect(parseOptionalRequestId('req-1234.abc:1')).toBe('req-1234.abc:1');
    expect(() => parseOptionalRequestId('bad request id')).toThrow(BadRequestException);
  });

  it('validates audit outcomes', () => {
    expect(parseAuditOutcome('SUCCESS')).toBe('SUCCESS');
    expect(parseAuditOutcome('FAILURE')).toBe('FAILURE');
    // SAFETY: test-only invalid runtime value; the cast feeds the guard under test.
    expect(() => parseAuditOutcome('PENDING' as 'SUCCESS' | 'FAILURE')).toThrow(
      BadRequestException,
    );
  });

  it('bounds serialized metadata size and rejects non-serializable values', () => {
    expect(parseEventMetadata(undefined)).toEqual({});
    expect(parseEventMetadata({ count: 2, enabled: true })).toEqual({ count: 2, enabled: true });

    const oversized: EventMetadata = { blob: 'x'.repeat(EVENT_METADATA_MAX_BYTES) };
    expect(() => parseEventMetadata(oversized)).toThrow(BadRequestException);

    const circular: EventMetadata = {};
    circular.self = circular;
    expect(() => parseEventMetadata(circular)).toThrow(BadRequestException);
  });

  it('rejects U+0000, non-finite numbers, and non-object runtime metadata', () => {
    const runtimeMetadata = (json: string): EventMetadata => {
      // SAFETY: JSON.parse returns any; this test helper feeds deliberately invalid runtime shapes.
      return JSON.parse(json) as EventMetadata;
    };

    expect(() => parseEventMetadata({ note: 'bad\u0000value' })).toThrow(BadRequestException);
    expect(() => parseEventMetadata({ 'bad\u0000key': 1 })).toThrow(BadRequestException);
    expect(() => parseEventMetadata({ count: Number.NaN })).toThrow(BadRequestException);
    expect(() => parseEventMetadata({ count: Number.POSITIVE_INFINITY })).toThrow(
      BadRequestException,
    );
    expect(() => parseEventMetadata({ nested: [1, Number.NEGATIVE_INFINITY] })).toThrow(
      BadRequestException,
    );

    expect(() => parseEventMetadata(runtimeMetadata('[]'))).toThrow(BadRequestException);
    expect(() => parseEventMetadata(runtimeMetadata('null'))).toThrow(BadRequestException);
    expect(() => parseEventMetadata(runtimeMetadata('42'))).toThrow(BadRequestException);
    expect(() => parseEventMetadata(runtimeMetadata('"text"'))).toThrow(BadRequestException);
  });

  it('returns a normalized snapshot independent of later caller mutation', () => {
    const nested: EventMetadata = { count: 1 };
    let getterValue = 'first';
    const original: EventMetadata = {
      nested,
      tags: ['a'],
      get captured() {
        return getterValue;
      },
    };

    const snapshot = parseEventMetadata(original);

    nested.count = 2;
    original.tags = ['b'];
    getterValue = 'second';

    expect(snapshot).toEqual({ nested: { count: 1 }, tags: ['a'], captured: 'first' });
    expect(snapshot).not.toBe(original);
    expect(snapshot.nested).not.toBe(nested);
  });
});
