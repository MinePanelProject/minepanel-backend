export type PlayerListParseResult =
  | Readonly<{ ok: true; count: number }>
  | Readonly<{ ok: false; reason: 'malformed' | 'names_mismatch' | 'limit' }>;

const REPLY = /^There are (\d{1,5}) of a max of (\d{1,5}) players online:(?: (.*))?$/u;
const NAME = /^[A-Za-z0-9_]{1,16}$/u;

/**
 * Strict vanilla 1.21.1 `list` reply parser. The caller must discard the raw
 * reply and names; only the count crosses the adapter boundary.
 */
export const parsePlayerListReply = (raw: string): PlayerListParseResult => {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096) {
    return { ok: false, reason: 'malformed' };
  }
  const normalized = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
  const match = REPLY.exec(normalized);
  if (match === null) return { ok: false, reason: 'malformed' };
  const count = Number(match[1]);
  const max = Number(match[2]);
  if (
    !Number.isSafeInteger(count) ||
    !Number.isSafeInteger(max) ||
    count < 0 ||
    max < 1 ||
    max < count
  ) {
    return { ok: false, reason: 'limit' };
  }
  const namesRaw = match[3];
  const names = namesRaw === undefined || namesRaw === '' ? [] : namesRaw.split(', ');
  if (names.length !== count) return { ok: false, reason: 'names_mismatch' };
  for (const name of names) {
    if (!NAME.test(name)) return { ok: false, reason: 'malformed' };
  }
  return { ok: true, count };
};
