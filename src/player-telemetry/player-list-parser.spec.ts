import { parsePlayerListReply } from './player-list-parser';

describe('parsePlayerListReply', () => {
  it('accepts the supported vanilla replies and discards names', () => {
    expect(parsePlayerListReply('There are 0 of a max of 20 players online:')).toEqual({
      ok: true,
      count: 0,
    });
    expect(parsePlayerListReply('There are 2 of a max of 20 players online: Alice, Bob\n')).toEqual(
      {
        ok: true,
        count: 2,
      },
    );
    expect(parsePlayerListReply('There are 1 of a max of 100 players online: A_1')).toEqual({
      ok: true,
      count: 1,
    });
  });

  it('rejects malformed, truncated and mismatched replies', () => {
    expect(parsePlayerListReply('There are 2 of a max of 20 players online:')).toEqual({
      ok: false,
      reason: 'names_mismatch',
    });
    expect(parsePlayerListReply('There are 1 of a max of 20 players online: Alice, Bob')).toEqual({
      ok: false,
      reason: 'names_mismatch',
    });
    expect(parsePlayerListReply('There are 1 of a max of 20 players online: bad-name')).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(parsePlayerListReply('There are 0 of a max of 0 players online:')).toEqual({
      ok: false,
      reason: 'limit',
    });
    expect(parsePlayerListReply('There are 1 of a max of 20 players online: Alice extra')).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(parsePlayerListReply('There are 1 of a max of 20 players online: Alice\nBob')).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(parsePlayerListReply('There are 1 of a max of 20 players online: Alice\n')).toEqual({
      ok: true,
      count: 1,
    });
  });
});
