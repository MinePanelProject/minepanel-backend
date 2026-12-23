export {
  RCON_COOLDOWN_MS as CONSOLE_COOLDOWN_MS,
  RCON_GLOBAL_RATE_LIMIT as CONSOLE_GLOBAL_RATE_LIMIT,
  RCON_MAX_RATE_BUCKETS as CONSOLE_MAX_RATE_BUCKETS,
  RCON_MAX_SLOTS as CONSOLE_MAX_SLOTS,
  RCON_RATE_WINDOW_MS as CONSOLE_RATE_WINDOW_MS,
  RCON_TRANSPORT_BUDGET_MS as CONSOLE_TRANSPORT_BUDGET_MS,
  RCON_USER_RATE_LIMIT as CONSOLE_USER_RATE_LIMIT,
} from 'src/servers/rcon-admission.service';

export const CONSOLE_COMMAND_MAX_BYTES = 256;
export const CONSOLE_STDOUT_LIMIT_BYTES = 16 * 1024;
export const CONSOLE_RAW_LIMIT_BYTES = 1024 * 1024;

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
