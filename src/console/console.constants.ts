export const CONSOLE_COMMAND_MAX_BYTES = 256;
export const CONSOLE_STDOUT_LIMIT_BYTES = 16 * 1024;
export const CONSOLE_RAW_LIMIT_BYTES = 1024 * 1024;
export const CONSOLE_TRANSPORT_BUDGET_MS = 10_000;
export const CONSOLE_COOLDOWN_MS = 10_000;
export const CONSOLE_USER_RATE_LIMIT = 6;
export const CONSOLE_GLOBAL_RATE_LIMIT = 30;
export const CONSOLE_RATE_WINDOW_MS = 60_000;
export const CONSOLE_MAX_RATE_BUCKETS = 1024;
export const CONSOLE_MAX_SLOTS = 4;

export const CONSOLE_RCON_EXEC_PREFIX = [
  'timeout',
  '-k',
  '1s',
  '7s',
  'rcon-cli',
  '--host=127.0.0.1',
  '--port=25575',
  '--config=/data/.rcon-cli.yaml',
  '--',
] as const;

export const CONSOLE_RCON_EXEC_USER = '1000:1000';
