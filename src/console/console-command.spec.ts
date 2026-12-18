import { BadRequestException } from '@nestjs/common';
import { CONSOLE_COMMAND_MAX_BYTES, CONSOLE_RCON_EXEC_PREFIX } from './console.constants';
import { ConsoleValidationError } from './console.errors';
import {
  buildConsoleExecArgv,
  parseConsoleCommand,
  parseConsoleRequestBody,
  serializeConsoleCommand,
} from './console-command';
import { consoleCommandPipe } from './console-command.pipe';
import { parseConsoleFlag } from './console-config';

describe('console command parser', () => {
  it('accepts exact list and say commands without rewriting input', () => {
    expect(parseConsoleCommand('list')).toEqual({ verb: 'list' });
    expect(parseConsoleCommand('say Hello world')).toEqual({
      verb: 'say',
      text: 'Hello world',
    });
    expect(parseConsoleCommand('say ciao 👋')).toEqual({ verb: 'say', text: 'ciao 👋' });
  });

  it.each([
    ['LIST', 'uppercase verb'],
    ['List', 'mixed case verb'],
    ['Say Hello', 'mixed case say'],
    ['SAY Hello', 'uppercase say'],
    [' list', 'leading space'],
    ['list ', 'trailing space'],
    ['/list', 'slash prefix'],
    ['say', 'missing text'],
    ['say ', 'empty text'],
    ['say  Hello', 'double space after verb'],
    ['say\tHello', 'tab after verb'],
    ['say Hello\nworld', 'newline'],
    ['list\n', 'trailing newline'],
    ['list extra', 'argument after list'],
    ['say Hello\u0000', 'NUL'],
    ['say Hello\u007f', 'DEL'],
    ['say Hello\u0085', 'C1 control'],
    ['say Hello\u2028world', 'line separator'],
    ['say Hello\u2029world', 'paragraph separator'],
    ['say \uD83D', 'lone high surrogate'],
    ['say \uDE00', 'lone low surrogate'],
  ])('rejects %j (%s)', (command) => {
    expect(() => parseConsoleCommand(command)).toThrow(ConsoleValidationError);
  });

  it('enforces the 256 UTF-8 byte limit exactly', () => {
    const exact = `say ${'a'.repeat(CONSOLE_COMMAND_MAX_BYTES - 4)}`;
    expect(Buffer.byteLength(exact, 'utf8')).toBe(CONSOLE_COMMAND_MAX_BYTES);
    expect(parseConsoleCommand(exact)).toEqual({
      verb: 'say',
      text: 'a'.repeat(CONSOLE_COMMAND_MAX_BYTES - 4),
    });

    const tooLong = `say ${'a'.repeat(CONSOLE_COMMAND_MAX_BYTES - 3)}`;
    expect(Buffer.byteLength(tooLong, 'utf8')).toBe(CONSOLE_COMMAND_MAX_BYTES + 1);
    expect(() => parseConsoleCommand(tooLong)).toThrow(ConsoleValidationError);

    const multibyteOver = `say ${'é'.repeat(130)}`;
    expect(Buffer.byteLength(multibyteOver, 'utf8')).toBeGreaterThan(CONSOLE_COMMAND_MAX_BYTES);
    expect(() => parseConsoleCommand(multibyteOver)).toThrow(ConsoleValidationError);
  });

  it('validates a strict request body without echoing caller input', () => {
    expect(parseConsoleRequestBody({ command: 'list' })).toEqual({ command: 'list' });
    expect(parseConsoleRequestBody({ command: 'say Hello' })).toEqual({
      command: 'say Hello',
    });

    for (const body of [
      null,
      [],
      'list',
      { command: 42 },
      { command: 'list', extra: 'sentinel' },
      { command: 'list', commandExtra: 'sentinel' },
      { verb: 'list' },
      Object.assign(Object.create({ inherited: true }), { command: 'list' }),
    ]) {
      expect(() => parseConsoleRequestBody(body)).toThrow(ConsoleValidationError);
    }
  });

  it('returns a fixed ValidationError from the HTTP pipe without caller values', () => {
    const sentinel = 'SENTINEL_COMMAND_VALUE';
    let caught: unknown;
    try {
      consoleCommandPipe.transform({ command: sentinel, extra: sentinel });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(BadRequestException);
    // SAFETY: The preceding instance assertion narrows the thrown exception to BadRequestException.
    const response = (caught as BadRequestException).getResponse();
    expect(response).toEqual({ error: 'ValidationError', message: 'Validation failed' });
    expect(JSON.stringify(response)).not.toContain(sentinel);
    expect(consoleCommandPipe.transform({ command: 'say Hello' })).toEqual({
      command: 'say Hello',
    });
  });

  it('builds the fixed argv with exactly one non-empty argument after --', () => {
    const argvs = [
      buildConsoleExecArgv(serializeConsoleCommand({ verb: 'list' })),
      buildConsoleExecArgv(serializeConsoleCommand({ verb: 'say', text: 'Hello world' })),
    ];
    expect(argvs[0]).toEqual([
      'timeout',
      '-k',
      '1s',
      '7s',
      'rcon-cli',
      '--host=127.0.0.1',
      '--port=25575',
      '--config=/data/.rcon-cli.yaml',
      '--',
      'list',
    ]);
    expect(argvs[1]?.[argvs[1].length - 1]).toBe('say Hello world');
    for (const argv of argvs) {
      expect(argv.length).toBe(CONSOLE_RCON_EXEC_PREFIX.length + 1);
      expect(argv[CONSOLE_RCON_EXEC_PREFIX.length - 1]).toBe('--');
      expect(argv.filter((arg) => arg === '--')).toHaveLength(1);
      expect(argv[CONSOLE_RCON_EXEC_PREFIX.length]).not.toBe('');
    }
    expect(() => buildConsoleExecArgv('')).toThrow(ConsoleValidationError);
  });

  it('parses the feature flag strictly as true/false', () => {
    expect(parseConsoleFlag('true')).toEqual({ enabled: true, invalid: false });
    expect(parseConsoleFlag('false')).toEqual({ enabled: false, invalid: false });
    expect(parseConsoleFlag(undefined)).toEqual({ enabled: false, invalid: false });
    expect(parseConsoleFlag('')).toEqual({ enabled: false, invalid: false });
    for (const invalid of ['TRUE', 'False', '1', '0', 'yes', ' true', 'false ']) {
      expect(parseConsoleFlag(invalid)).toEqual({ enabled: false, invalid: true });
    }
  });
});
