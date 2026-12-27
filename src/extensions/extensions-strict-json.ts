/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-returns, anti-slop/no-known-value-widening */
export class ExtensionStrictJsonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExtensionStrictJsonError';
  }
}

const MAX_DEPTH = 32;
const MAX_NODES = 20_000;
const NUMBER_PATTERN = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/u;

interface Cursor {
  index: number;
  nodes: number;
}

const skipWhitespace = (text: string, cursor: Cursor): void => {
  while (cursor.index < text.length) {
    const char = text[cursor.index];
    if (char === ' ' || char === '\n' || char === '\r' || char === '\t') {
      cursor.index += 1;
    } else {
      break;
    }
  }
};

const parseString = (text: string, cursor: Cursor): string => {
  if (text[cursor.index] !== '"') throw new ExtensionStrictJsonError('expected string');
  const start = cursor.index;
  cursor.index += 1;
  while (cursor.index < text.length) {
    const char = text[cursor.index];
    if (char === '\\') {
      cursor.index += 2;
      continue;
    }
    if (char === '"') {
      cursor.index += 1;
      const slice = text.slice(start, cursor.index);
      try {
        const parsed: unknown = JSON.parse(slice);
        if (typeof parsed !== 'string' || parsed.includes('\u0000')) {
          throw new ExtensionStrictJsonError('invalid string');
        }
        return parsed;
      } catch {
        throw new ExtensionStrictJsonError('invalid string escape');
      }
    }
    const code = char?.codePointAt(0) ?? 0;
    if (code < 0x20) throw new ExtensionStrictJsonError('control character in string');
    cursor.index += 1;
  }
  throw new ExtensionStrictJsonError('unterminated string');
};

const parseValue = (text: string, cursor: Cursor, depth: number): unknown => {
  cursor.nodes += 1;
  if (cursor.nodes > MAX_NODES) throw new ExtensionStrictJsonError('json too large');
  if (depth > MAX_DEPTH) throw new ExtensionStrictJsonError('json too deep');
  skipWhitespace(text, cursor);
  const char = text[cursor.index];
  if (char === undefined) throw new ExtensionStrictJsonError('unexpected end of json');
  if (char === '{') return parseObject(text, cursor, depth + 1);
  if (char === '[') return parseArray(text, cursor, depth + 1);
  if (char === '"') return parseString(text, cursor);
  if (char === 't' && text.startsWith('true', cursor.index)) {
    cursor.index += 4;
    return true;
  }
  if (char === 'f' && text.startsWith('false', cursor.index)) {
    cursor.index += 5;
    return false;
  }
  if (char === 'n' && text.startsWith('null', cursor.index)) {
    cursor.index += 4;
    return null;
  }
  const match = NUMBER_PATTERN.exec(text.slice(cursor.index));
  if (match === null) throw new ExtensionStrictJsonError('invalid json token');
  cursor.index += match[0].length;
  const value = Number(match[0]);
  if (!Number.isFinite(value)) throw new ExtensionStrictJsonError('non-finite number');
  return value;
};

const parseObject = (text: string, cursor: Cursor, depth: number): Record<string, unknown> => {
  cursor.index += 1;
  const result: Record<string, unknown> = {};
  const seen = new Set<string>();
  skipWhitespace(text, cursor);
  if (text[cursor.index] === '}') {
    cursor.index += 1;
    return result;
  }
  while (cursor.index < text.length) {
    skipWhitespace(text, cursor);
    const key = parseString(text, cursor);
    if (seen.has(key)) throw new ExtensionStrictJsonError('duplicate object key');
    seen.add(key);
    skipWhitespace(text, cursor);
    if (text[cursor.index] !== ':') throw new ExtensionStrictJsonError('expected colon');
    cursor.index += 1;
    const value = parseValue(text, cursor, depth);
    Object.defineProperty(result, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    skipWhitespace(text, cursor);
    const separator = text[cursor.index];
    if (separator === ',') {
      cursor.index += 1;
      continue;
    }
    if (separator === '}') {
      cursor.index += 1;
      return result;
    }
    throw new ExtensionStrictJsonError('expected object separator');
  }
  throw new ExtensionStrictJsonError('unterminated object');
};

const parseArray = (text: string, cursor: Cursor, depth: number): unknown[] => {
  cursor.index += 1;
  const result: unknown[] = [];
  skipWhitespace(text, cursor);
  if (text[cursor.index] === ']') {
    cursor.index += 1;
    return result;
  }
  while (cursor.index < text.length) {
    const value = parseValue(text, cursor, depth);
    result.push(value);
    skipWhitespace(text, cursor);
    const separator = text[cursor.index];
    if (separator === ',') {
      cursor.index += 1;
      continue;
    }
    if (separator === ']') {
      cursor.index += 1;
      return result;
    }
    throw new ExtensionStrictJsonError('expected array separator');
  }
  throw new ExtensionStrictJsonError('unterminated array');
};

/** Strict JSON parse: duplicate keys, control characters and malformed tokens reject. */
export const parseExtensionStrictJson = (text: string): unknown => {
  const cursor: Cursor = { index: 0, nodes: 0 };
  const value = parseValue(text, cursor, 0);
  skipWhitespace(text, cursor);
  if (cursor.index !== text.length) throw new ExtensionStrictJsonError('trailing json content');
  return value;
};
