import { CONSOLE_COMMAND_MAX_BYTES, CONSOLE_RCON_EXEC_PREFIX } from './console.constants';
import { ConsoleValidationError } from './console.errors';
import type { ConsoleCommand, ConsoleCommandRequest } from './console.types';

const hasLoneSurrogate = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
};

const hasForbiddenCommandCharacter = (value: string): boolean => {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code === undefined) return true;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
};

const assertCommandText = (value: string): void => {
  if (
    hasLoneSurrogate(value) ||
    hasForbiddenCommandCharacter(value) ||
    Buffer.byteLength(value, 'utf8') > CONSOLE_COMMAND_MAX_BYTES
  ) {
    throw new ConsoleValidationError();
  }
};

export const parseConsoleCommand = (raw: string): ConsoleCommand => {
  assertCommandText(raw);

  if (raw === 'list') {
    return Object.freeze({ verb: 'list' });
  }

  if (!raw.startsWith('say ')) {
    throw new ConsoleValidationError();
  }

  const text = raw.slice('say '.length);
  if (text.length === 0) {
    throw new ConsoleValidationError();
  }

  const firstCodePoint = text.codePointAt(0);
  if (firstCodePoint === undefined || /\s/u.test(String.fromCodePoint(firstCodePoint))) {
    throw new ConsoleValidationError();
  }

  return Object.freeze({ verb: 'say', text });
};

export const parseConsoleRequestBody = (value: unknown): ConsoleCommandRequest => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ConsoleValidationError();
  }

  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new ConsoleValidationError();
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new ConsoleValidationError();
  }

  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== 'command') {
    throw new ConsoleValidationError();
  }

  const descriptor = Object.getOwnPropertyDescriptor(value, 'command');
  if (descriptor === undefined || !('value' in descriptor)) {
    throw new ConsoleValidationError();
  }
  if (typeof descriptor.value !== 'string') {
    throw new ConsoleValidationError();
  }

  parseConsoleCommand(descriptor.value);
  return Object.freeze({ command: descriptor.value });
};

export const serializeConsoleCommand = (command: ConsoleCommand): string =>
  command.verb === 'list' ? 'list' : `say ${command.text}`;

export const buildConsoleExecArgv = (commandLine: string): readonly string[] => {
  if (commandLine.length === 0) {
    throw new ConsoleValidationError();
  }
  return [...CONSOLE_RCON_EXEC_PREFIX, commandLine];
};
