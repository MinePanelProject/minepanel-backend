import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { formatHelperDeadline } from './backup-deadline';
import { backupStatusSchema } from './backup-protocol';

type Fixture = {
  request: { deadlineAt: string; minecraftVersion: string };
  tombstone: unknown;
};

// SAFETY: the committed protocol fixture is the reviewed JSON contract consumed by the Rust helper.
const fixture = JSON.parse(
  readFileSync(resolve(process.cwd(), 'fs-helper/tests/fixtures/protocol-v1.json'), 'utf8'),
) as Fixture;

describe('shared helper protocol fixture', () => {
  it('matches the backend second-precision deadline serializer', () => {
    expect(formatHelperDeadline(new Date('2026-12-19T10:00:00.000Z'))).toBe(
      fixture.request.deadlineAt,
    );
    expect(fixture.request.deadlineAt).toHaveLength(20);
  });

  it('accepts the tombstone body through the backend UUID-v4 status schema', () => {
    const parsed = backupStatusSchema.parse(fixture.tombstone);
    expect(parsed.state).toBe('FAILED');
    expect(parsed.error).toBe('CANCELLED');
    expect(parsed.serverId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
  });
});
