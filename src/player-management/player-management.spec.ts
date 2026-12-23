/* eslint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type, anti-slop/no-known-value-widening */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { modPermissionEnum } from 'src/db/schema';
import {
  advertisedCapabilities,
  CapabilityLevel,
  FIXTURE_PENDING_OPERATIONS,
  isOperationSupported,
  mayExecuteOperation,
  OPERATION_METADATA,
  type PlayerOperation,
  PlayerProvider,
  PlayerReplyError,
  parsePlayerReply,
  resolveCapability,
  serializePlayerOperation,
  validatePlayerName,
} from './player-management';
import { parsePlayerManagementFlag, readPlayerManagementConfig } from './player-management.config';

interface FixtureCase {
  operation: PlayerOperation;
  stdout: string;
  result: unknown;
  provisional?: boolean;
}

const fixture = JSON.parse(
  readFileSync(resolve(__dirname, 'fixtures/player-management-v1.json'), 'utf8'),
) as {
  version: number;
  producerProof: string;
  replyWrapperSuffix: string;
  cases: FixtureCase[];
};

const bytes = (text: string): Uint8Array => Buffer.from(text, 'utf8');

describe('player name', () => {
  it('validates strict ASCII names and preserves submitted spelling', () => {
    expect(validatePlayerName('Alice_1')).toBe('Alice_1');
    for (const bad of [
      '',
      'a'.repeat(17),
      'Alice Bob',
      'Alice\n',
      'Alice;op',
      '/Alice',
      'Álice',
      'Alice\u0000',
    ]) {
      expect(() => validatePlayerName(bad)).toThrow(PlayerReplyError);
    }
  });
});

describe('operation model and exhaustive serializer', () => {
  it('serializes every operation to exact shared native commands', () => {
    const cases: [PlayerOperation, string][] = [
      [{ kind: 'roster.list' }, 'list'],
      [{ kind: 'whitelist.list' }, 'whitelist list'],
      [{ kind: 'whitelist.enable' }, 'whitelist on'],
      [{ kind: 'whitelist.disable' }, 'whitelist off'],
      [{ kind: 'whitelist.add', name: 'Alice' }, 'whitelist add Alice'],
      [{ kind: 'whitelist.remove', name: 'Alice' }, 'whitelist remove Alice'],
      [{ kind: 'op', name: 'Alice' }, 'op Alice'],
      [{ kind: 'deop', name: 'Alice' }, 'deop Alice'],
      [{ kind: 'ban', name: 'Alice' }, 'ban Alice MinePanel'],
      [{ kind: 'pardon', name: 'Alice' }, 'pardon Alice'],
      [{ kind: 'kick', name: 'Alice' }, 'kick Alice'],
    ];
    for (const [operation, command] of cases) {
      expect(serializePlayerOperation(operation)).toBe(command);
    }
    expect(OPERATION_METADATA.kick.persistence).toBe('TRANSIENT');
    expect(OPERATION_METADATA['whitelist.add'].persistence).toBe('PERSISTENT');
    expect(OPERATION_METADATA['roster.list'].operationClass).toBe('READ');
    expect(FIXTURE_PENDING_OPERATIONS).toEqual(['whitelist.enable', 'whitelist.disable', 'kick']);
    expect(() => serializePlayerOperation({ kind: 'kick', name: 'bad name' })).toThrow(
      PlayerReplyError,
    );
  });
});

describe('strict response grammar/parser fixture', () => {
  it('parses every fixture case and wrapper terminator', () => {
    expect(fixture.version).toBe(1);
    expect(fixture.producerProof).toContain('fixture-pending');
    for (const item of fixture.cases) {
      expect(parsePlayerReply(item.operation, bytes(item.stdout))).toEqual(item.result);
      expect(
        parsePlayerReply(item.operation, bytes(`${item.stdout}${fixture.replyWrapperSuffix}`)),
      ).toEqual(item.result);
    }
  });

  it('rejects malformed, truncated, extra-line, wrong-name, duplicate, count and language outputs', () => {
    const roster: PlayerOperation = { kind: 'roster.list' };
    const add: PlayerOperation = { kind: 'whitelist.add', name: 'Alice' };
    const malformed: [PlayerOperation, string][] = [
      [roster, 'There are 1 of a max of 20 players online: Alice\ninvalid'],
      [roster, 'There are 2 of a max of 20 players online: Alice'],
      [roster, 'There are 01 of a max of 20 players online: Alice'],
      [roster, 'There are 2 of a max of 20 players online: Alice, alice'],
      [roster, 'There are 1 of a max of 21 players online: Alice, Bob'],
      [roster, 'There are 1 of a max of 0 players online: Alice'],
      [roster, 'Il y a 1 joueur'],
      [{ kind: 'whitelist.list' }, 'There are 2 whitelisted player(s): Alice'],
      [{ kind: 'whitelist.list' }, 'There are 1 whitelisted players: Alice'],
      [add, 'Added Bob to the whitelist'],
      [add, 'Added Alice to the whitelist extra'],
      [add, 'player is already whitelisted'],
      [{ kind: 'whitelist.enable' }, 'Whitelist is now turned on extra'],
      [{ kind: 'kick', name: 'Alice' }, 'Kicked Bob'],
    ];
    for (const [operation, stdout] of malformed) {
      expect(() => parsePlayerReply(operation, bytes(stdout))).toThrow(PlayerReplyError);
    }
  });

  it('rejects invalid UTF-8, oversized stdout/raw and non-complete payloads', () => {
    expect(() => parsePlayerReply({ kind: 'roster.list' }, Uint8Array.from([0xff, 0xfe]))).toThrow(
      PlayerReplyError,
    );
    expect(() =>
      parsePlayerReply({ kind: 'whitelist.add', name: 'Alice' }, bytes('x'.repeat(4097))),
    ).toThrow(PlayerReplyError);
    expect(() =>
      parsePlayerReply({ kind: 'whitelist.add', name: 'Alice' }, bytes('x'.repeat(65537))),
    ).toThrow(PlayerReplyError);
    expect(() => parsePlayerReply({ kind: 'roster.list' }, bytes(''))).toThrow(PlayerReplyError);
  });
});

describe('provider capability model', () => {
  const vanilla = { provider: PlayerProvider.VANILLA, version: '1.21.1' };
  it('marks only pilot read capabilities verified for Vanilla 1.21.1 and fails closed', () => {
    expect(resolveCapability(vanilla, 'roster.list')).toBe(CapabilityLevel.PILOT_VERIFIED);
    expect(resolveCapability(vanilla, 'whitelist.list')).toBe(CapabilityLevel.PILOT_VERIFIED);
    expect(resolveCapability(vanilla, 'whitelist.add')).toBe(CapabilityLevel.UNSUPPORTED);
    expect(resolveCapability({ ...vanilla, modifiedOrOverridden: true }, 'roster.list')).toBe(
      CapabilityLevel.UNSUPPORTED,
    );
    for (const provider of [
      PlayerProvider.PAPER,
      PlayerProvider.PURPUR,
      PlayerProvider.FABRIC,
      PlayerProvider.FORGE,
      PlayerProvider.UNKNOWN,
      'OTHER',
    ]) {
      expect(resolveCapability({ provider, version: '1.21.1' }, 'roster.list')).toBe(
        CapabilityLevel.UNSUPPORTED,
      );
      expect(advertisedCapabilities(provider as PlayerProvider)).toEqual([]);
    }
    expect(advertisedCapabilities(PlayerProvider.VANILLA)).toEqual([
      'roster.list',
      'whitelist.list',
    ]);
    expect(isOperationSupported(vanilla, { kind: 'ban', name: 'Alice' })).toBe(false);
    expect(mayExecuteOperation(vanilla, { kind: 'roster.list' })).toBe(true);
    expect(mayExecuteOperation(vanilla, { kind: 'whitelist.add', name: 'Alice' })).toBe(false);
    expect(mayExecuteOperation(vanilla, { kind: 'kick', name: 'Alice' })).toBe(false);
  });
});

describe('boot-only flags', () => {
  it('resolves exact boot flags with warnings and writes dependent on main', () => {
    const read = (values: Record<string, string | undefined>) =>
      readPlayerManagementConfig(new ConfigService(values));
    expect(read({})).toEqual({ enabled: false, writesEnabled: false, warnings: [] });
    expect(
      read({
        SERVER_PLAYER_MANAGEMENT_ENABLED: 'false',
        SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED: 'true',
      }),
    ).toEqual({
      enabled: false,
      writesEnabled: false,
      warnings: [],
    });
    expect(
      read({
        SERVER_PLAYER_MANAGEMENT_ENABLED: 'true',
        SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED: 'false',
      }),
    ).toEqual({
      enabled: true,
      writesEnabled: false,
      warnings: [],
    });
    expect(
      read({
        SERVER_PLAYER_MANAGEMENT_ENABLED: 'true',
        SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED: 'true',
      }),
    ).toEqual({
      enabled: true,
      writesEnabled: true,
      warnings: [],
    });
    const invalid = read({
      SERVER_PLAYER_MANAGEMENT_ENABLED: 'yes',
      SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED: 'TRUE',
    });
    expect(invalid.enabled).toBe(false);
    expect(invalid.writesEnabled).toBe(false);
    expect(invalid.warnings).toHaveLength(2);
    expect(parsePlayerManagementFlag('X', 'TRUE').warning).toContain('X is invalid');
  });

  it('exposes the four new mod permissions without adding implicit grants', () => {
    const permissions = modPermissionEnum.enumValues;
    for (const permission of [
      'SERVER_PLAYER_ROSTER_READ',
      'SERVER_PLAYER_BAN',
      'SERVER_PLAYER_PARDON',
      'SERVER_PLAYER_KICK',
    ]) {
      expect(permissions).toContain(permission);
      expect(permission).not.toBe('WHITELIST_MANAGEMENT');
    }
  });
});
