/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import {
  PLAYER_READ_GRAMMAR_VERSION,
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
    expect(PLAYER_READ_STDOUT_LIMIT_BYTES).toBe(4096 + 1);
    expect(PLAYER_READ_RAW_LIMIT_BYTES).toBe(65_536);
    expect(PLAYER_READ_MAX_ENVELOPE_BYTES).toBe(4096);
    expect(PLAYER_READ_GRAMMAR_VERSION).toBe(2);
  });
});

describe('strict raw stdout parser', () => {
  const suffix = '\n';
  const ttySuffix = '\x1b[0m\n';

  it('parses real non-TTY roster and whitelist snapshots with server-side observedAt', () => {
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
    const observedZero = Buffer.from(
      '5468657265206172652030206f662061206d6178206f6620323020706c6179657273206f6e6c696e653a200a',
      'hex',
    );
    const empty = parsePlayerReadSnapshot({ kind: 'roster.list' }, observedZero, false);
    expect(empty).toMatchObject({ type: 'roster', count: 0, maxPlayers: 20, players: [] });
    const whitelist = parsePlayerReadSnapshot(
      { kind: 'whitelist.list' },
      bytes(`There are 1 whitelisted player(s): Alice${suffix}`),
      false,
    );
    expect(whitelist).toMatchObject({ type: 'whitelist', players: [{ name: 'Alice' }] });
    const observedWhitelistEmpty = Buffer.from(
      '546865726520617265206e6f2077686974656c697374656420706c61796572730a',
      'hex',
    );
    const none = parsePlayerReadSnapshot({ kind: 'whitelist.list' }, observedWhitelistEmpty, false);
    expect(none).toMatchObject({ type: 'whitelist', players: [] });
  });

  it('rejects truncation, missing terminator, TTY ANSI/CRLF/BOM/controls, foreign, wrong-type, invalid UTF-8 and wrong name', () => {
    const rosterOp = { kind: 'roster.list' } as const;
    const whitelistOp = { kind: 'whitelist.list' } as const;
    const validRoster = `There are 1 of a max of 20 players online: Alice${suffix}`;
    expect(parsePlayerReadSnapshot(rosterOp, bytes(validRoster), true)).toBeNull();
    for (const bad of [
      bytes('There are 1 of a max of 20 players online: Alice'),
      bytes(`There are 1 of a max of 20 players online: Alice${ttySuffix}`),
      bytes(`There are 1 of a max of 20 players online: Alice\r\n`),
      bytes(`\ufeffThere are 1 of a max of 20 players online: Alice${suffix}`),
      bytes(`There are 1 of a max of 20 players online: Alice\t${suffix}`),
      bytes(`There are 1 of a max of 20 players online: Alice${suffix}\n`),
      bytes(`There are 1 of a max of 20 players online: Alice${suffix}extra`),
      bytes(`Il y a 1 joueur${suffix}`),
      bytes(`There are 1 whitelisted player(s): Alice${suffix}`),
      bytes(`There are 1 of a max of 20 players online: Alice;op${suffix}`),
      bytes(''),
      bytes('\n'),
      Buffer.from([0xff, 0xfe]),
    ]) {
      expect(parsePlayerReadSnapshot(rosterOp, bad, false)).toBeNull();
    }
    expect(parsePlayerReadSnapshot(whitelistOp, bytes(validRoster), false)).toBeNull();
    expect(
      parsePlayerReadSnapshot(
        rosterOp,
        bytes(`There are 1 of a max of 20 players online: Alice${suffix}`.repeat(64)),
        false,
      ),
    ).toBeNull();
  });
});
