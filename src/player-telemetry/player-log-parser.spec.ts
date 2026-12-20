import { parsePlayerLogLine } from './player-log-parser';

describe('parsePlayerLogLine', () => {
  it('parses exact vanilla join and leave lines', () => {
    expect(parsePlayerLogLine('[12:34:56] [Server thread/INFO]: Alice joined the game')).toEqual({
      kind: 'join',
      playerName: 'Alice',
      normalizedName: 'alice',
    });
    expect(parsePlayerLogLine('[12:34:56] [Server thread/INFO]: Bob_1 left the game')).toEqual({
      kind: 'leave',
      playerName: 'Bob_1',
      normalizedName: 'bob_1',
    });
  });

  it('ignores unrelated lines and rejects forged or malformed lookalikes', () => {
    for (const line of [
      '[12:34:56] [Server thread/INFO]: <Alice> hello',
      '[12:34:56] [Server thread/INFO]: Alice joined the game ',
      '[12:34:56] [Server thread/INFO]: Alice joined the game now',
      '[12:34:56] [Server thread/WARN]: Alice joined the game',
      '[12:34:56] [Server thread/INFO]: Alice joined the game\n',
      '[12:34:56] [Server thread/INFO]: bad-name joined the game',
      '[12:34:56] [Server thread/INFO]: Alice joined the game\r',
    ]) {
      expect(parsePlayerLogLine(line)).toBeNull();
    }
  });

  it('rejects control and multiline content', () => {
    expect(
      parsePlayerLogLine('[12:34:56] [Server thread/INFO]: Alice\u0000 joined the game'),
    ).toBeNull();
    expect(
      parsePlayerLogLine('[12:34:56] [Server thread/INFO]: Alice\njoined the game'),
    ).toBeNull();
  });
});
