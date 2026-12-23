/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import {
  PLAYER_READ_MAX_ENVELOPE_BYTES,
  PLAYER_READ_RAW_LIMIT_BYTES,
  PLAYER_READ_STDOUT_LIMIT_BYTES,
  parsePlayerReadSnapshot,
  playerReadCommandLine,
  resolvePlayerReadOperation,
} from './player-read.types';

const bytes = (text: string): Buffer => Buffer.from(text, 'utf8');

describe('closed player read operation', () => {
  it('accepts only the two exact read kinds', () => {
    expect(resolvePlayerReadOperation({ kind: 'roster.list' })).toEqual({ kind: 'roster.list' });
    expect(resolvePlayerReadOperation({ kind: 'whitelist.list' })).toEqual({
      kind: 'whitelist.list',
    });
    for (const bad of [
      null,
      undefined,
      'roster.list',
      [],
      {},
      { kind: 'roster.list', extra: 1 },
      { kind: 'ROSTER.LIST' },
      { kind: 'whitelist.add', name: 'Alice' },
      { kind: 'whitelist.remove', name: 'Alice' },
      { kind: 'whitelist.enable' },
      { kind: 'whitelist.disable' },
      { kind: 'op', name: 'Alice' },
      { kind: 'deop', name: 'Alice' },
      { kind: 'ban', name: 'Alice' },
      { kind: 'pardon', name: 'Alice' },
      { kind: 'kick', name: 'Alice' },
      {
        get kind(): string {
          return 'roster.list';
        },
      },
    ]) {
      expect(resolvePlayerReadOperation(bad)).toBeNull();
    }
    const operation = resolvePlayerReadOperation({ kind: 'roster.list' });
    expect(Object.isFrozen(operation)).toBe(true);
  });

  it('serializes to the fixed native read commands and bounds the budgets', () => {
    expect(playerReadCommandLine({ kind: 'roster.list' })).toBe('list');
    expect(playerReadCommandLine({ kind: 'whitelist.list' })).toBe('whitelist list');
    expect(PLAYER_READ_STDOUT_LIMIT_BYTES).toBe(4096 + 5);
    expect(PLAYER_READ_RAW_LIMIT_BYTES).toBe(65_536);
    expect(PLAYER_READ_MAX_ENVELOPE_BYTES).toBe(4096);
  });
});

describe('strict raw stdout parser', () => {
  const suffix = '\x1b[0m\n';

  it('parses roster and whitelist snapshots with server-side observedAt', () => {
    const roster = parsePlayerReadSnapshot(
      { kind: 'roster.list' },
      bytes(`There are 2 of a max of 20 players online: Alice, Bob_1${suffix}`),
      false,
    );
    expect(roster).toMatchObject({
      type: 'roster',
      count: 2,
      maxPlayers: 20,
      players: [{ name: 'Alice' }, { name: 'Bob_1' }],
    });
    expect(roster?.observedAt).toBeInstanceOf(Date);
    expect(Object.isFrozen(roster)).toBe(true);
    const empty = parsePlayerReadSnapshot(
      { kind: 'roster.list' },
      bytes(`There are 0 of a max of 20 players online:${suffix}`),
      false,
    );
    expect(empty).toMatchObject({ type: 'roster', count: 0, maxPlayers: 20, players: [] });
    const whitelist = parsePlayerReadSnapshot(
      { kind: 'whitelist.list' },
      bytes(`There are 1 whitelisted player(s): Alice${suffix}`),
      false,
    );
    expect(whitelist).toMatchObject({ type: 'whitelist', players: [{ name: 'Alice' }] });
    const none = parsePlayerReadSnapshot(
      { kind: 'whitelist.list' },
      bytes(`There are no whitelisted players${suffix}`),
      false,
    );
    expect(none).toMatchObject({ type: 'whitelist', players: [] });
  });

  it('rejects truncation, missing wrapper, foreign, wrong-type, invalid UTF-8 and wrong name', () => {
    const rosterOp = { kind: 'roster.list' } as const;
    const whitelistOp = { kind: 'whitelist.list' } as const;
    const validRoster = `There are 1 of a max of 20 players online: Alice${suffix}`;
    expect(parsePlayerReadSnapshot(rosterOp, bytes(validRoster), true)).toBeNull();
    expect(
      parsePlayerReadSnapshot(
        rosterOp,
        bytes('There are 1 of a max of 20 players online: Alice'),
        false,
      ),
    ).toBeNull();
    expect(parsePlayerReadSnapshot(rosterOp, bytes(`Il y a 1 joueur${suffix}`), false)).toBeNull();
    expect(
      parsePlayerReadSnapshot(
        rosterOp,
        bytes(`There are 1 whitelisted player(s): Alice${suffix}`),
        false,
      ),
    ).toBeNull();
    expect(parsePlayerReadSnapshot(whitelistOp, bytes(validRoster), false)).toBeNull();
    expect(
      parsePlayerReadSnapshot(
        rosterOp,
        bytes(`There are 1 of a max of 20 players online: Alice;op${suffix}`),
        false,
      ),
    ).toBeNull();
    expect(parsePlayerReadSnapshot(rosterOp, Buffer.from([0xff, 0xfe]), false)).toBeNull();
    expect(parsePlayerReadSnapshot(rosterOp, bytes(''), false)).toBeNull();
    expect(
      parsePlayerReadSnapshot(
        rosterOp,
        bytes(`There are 1 of a max of 20 players online: Alice${suffix}`.repeat(64)),
        false,
      ),
    ).toBeNull();
  });
});
