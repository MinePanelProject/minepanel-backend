export type ParsedPlayerLogEvent = Readonly<{
  kind: 'join' | 'leave';
  playerName: string;
  normalizedName: string;
}>;

const LINE =
  /^\[\d{2}:\d{2}:\d{2}\] \[Server thread\/INFO\]: ([A-Za-z0-9_]{1,16}) (joined|left) the game$/u;

/**
 * Strict vanilla 1.21.1 whole-line grammar for player joins/leaves.
 * Unrelated lines return null and are ignored; a lookalike with a suffix,
 * prefix, control byte, multiline content or another thread never matches.
 */
export const parsePlayerLogLine = (raw: string): ParsedPlayerLogEvent | null => {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 1024) return null;
  for (const character of raw) {
    const code = character.codePointAt(0);
    if (code === undefined || code < 0x20 || code === 0x7f || code === 0x2028 || code === 0x2029) {
      return null;
    }
  }
  const match = LINE.exec(raw);
  if (match === null) return null;
  return {
    kind: match[2] === 'joined' ? 'join' : 'leave',
    playerName: match[1],
    normalizedName: match[1].toLowerCase(),
  };
};
