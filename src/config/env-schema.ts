import path from 'node:path';
import type { ConfigService } from '@nestjs/config';
import { parseRefreshTokenTtl } from 'src/auth/refresh-token-ttl';
import { z } from 'zod';

export const PRODUCTION_PREFLIGHT_ERROR = 'Missing required environment configuration';

const PLACEHOLDER_JWT_SECRET = 'your-jwt-secret-here-make-it-long-and-random';
const DEFAULT_MINECRAFT_IMAGE =
  'itzg/minecraft-server:2026.8.2@sha256:efa878ddb49cf5251b2e5f2ad71b08fd2f7236c1f7907433f6697258b31d2ce4';
const MINECRAFT_IMAGE_PATTERN =
  /^[a-z0-9]+(?:[._/-][a-z0-9]+)*:[a-z0-9][a-z0-9._-]*(?:@sha256:[a-f0-9]{64})?$/iu;
const PANEL_VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/u;
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]', '::1'];

const isTrimmedNonEmptyString = (value: string): boolean =>
  value.length > 0 && value === value.trim();

const isValidPostgresUrl = (value: string): boolean => {
  if (!isTrimmedNonEmptyString(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'postgres:' || parsed.protocol === 'postgresql:';
  } catch {
    return false;
  }
};

const isValidJwtSecret = (value: string): boolean =>
  value.length >= 32 && value !== PLACEHOLDER_JWT_SECRET;

const isValidRefreshTtl = (value: string): boolean => {
  try {
    parseRefreshTokenTtl(value);
    return true;
  } catch {
    return false;
  }
};

const isDockerSocketPath = (value: string): boolean =>
  value.length > 0 && value.startsWith('/') && !value.startsWith('tcp://');

const isNamedDockerNetwork = (value: string): boolean =>
  value.length > 0 && value !== 'host' && value !== 'none' && !value.startsWith('container:');

const hasDotSegment = (value: string): boolean =>
  value.split(/[\\/]+/u).some((segment) => segment === '.' || segment === '..');

const isSafeAbsoluteDataPath = (value: string): boolean =>
  isTrimmedNonEmptyString(value) && path.isAbsolute(value) && !hasDotSegment(value);

const isSafeBindSource = (value: string): boolean =>
  isTrimmedNonEmptyString(value) && !hasDotSegment(value);

const isVersionedMinecraftImage = (value: string): boolean =>
  value === value.trim() && !value.endsWith(':latest') && MINECRAFT_IMAGE_PATTERN.test(value);

const isProductionCorsOrigin = (value: string): boolean => {
  if (!isTrimmedNonEmptyString(value)) return false;
  if (
    value.includes(',') ||
    value === 'null' ||
    value === '*' ||
    value.endsWith('/') ||
    !/^https?:\/\//iu.test(value)
  ) {
    return false;
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username !== '' || parsed.password !== '') return false;
    if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return false;
    return parsed.protocol === 'https:' || LOOPBACK_HOSTS.includes(parsed.hostname);
  } catch {
    return false;
  }
};

const integerEnv = (
  defaultValue: number,
  min: number,
  max: number,
  label: string,
  message: string,
) =>
  z
    .string()
    .transform((raw) => Number(raw))
    .pipe(z.number().int({ message }).min(min, { message }).max(max, { message }))
    .default(defaultValue);

const optionalUrlEnv = (label: string) =>
  z
    .string()
    .optional()
    .refine((value) => value === undefined || value === '' || isValidPostgresUrl(value), {
      message: `${label} must be a valid postgres URL when set`,
    });

const envFields = {
  DATABASE_URL: z
    .string()
    .refine(isValidPostgresUrl, { message: 'DATABASE_URL must be a valid postgres URL' }),
  MIGRATION_DATABASE_URL: optionalUrlEnv('MIGRATION_DATABASE_URL'),
  ADMIN_DATABASE_URL: optionalUrlEnv('ADMIN_DATABASE_URL'),
  JWT_SECRET: z.string().refine(isValidJwtSecret, {
    message: 'JWT_SECRET must be at least 32 characters and not the documented placeholder',
  }),
  JWT_EXPIRES_IN: z.string().min(1, { message: 'JWT_EXPIRES_IN must not be empty' }),
  JWT_REFRESH_EXPIRES_IN: z
    .string()
    .refine(isValidRefreshTtl, {
      message: 'JWT_REFRESH_EXPIRES_IN must be a positive duration such as 7d',
    })
    .default('7d'),
  ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-f]{64}$/iu, { message: 'ENCRYPTION_KEY must be 64 hex characters' }),
  DOCKER_SOCKET: z
    .string()
    .refine(isDockerSocketPath, {
      message: 'DOCKER_SOCKET must be an absolute socket path and not tcp://',
    })
    .default('/var/run/docker.sock'),
  DOCKER_NETWORK: z
    .string()
    .trim()
    .min(1, { message: 'DOCKER_NETWORK must be a named network' })
    .refine(isNamedDockerNetwork, { message: 'DOCKER_NETWORK must be a named network' })
    .default('minepanel_network'),
  MINECRAFT_IMAGE: z
    .string()
    .refine(isVersionedMinecraftImage, {
      message: 'MINECRAFT_IMAGE must be a versioned image reference and not :latest',
    })
    .default(DEFAULT_MINECRAFT_IMAGE),
  MC_CPU_NANO_CPUS: integerEnv(
    2_000_000_000,
    100_000_000,
    64_000_000_000,
    'MC_CPU_NANO_CPUS',
    'MC_CPU_NANO_CPUS must be an integer between 100000000 and 64000000000',
  ),
  MC_PIDS_LIMIT: integerEnv(
    512,
    128,
    32_768,
    'MC_PIDS_LIMIT',
    'MC_PIDS_LIMIT must be an integer between 128 and 32768',
  ),
  MC_DATA_PATH: z
    .string()
    .refine(isSafeAbsoluteDataPath, {
      message: 'MC_DATA_PATH must be an absolute path without . or .. segments',
    })
    .default('/mc-data'),
  MC_DATA_BIND_SOURCE: z
    .string()
    .optional()
    .refine((value) => value === undefined || isSafeBindSource(value), {
      message: 'MC_DATA_BIND_SOURCE must be non-empty and without . or .. segments',
    }),
  MC_PORT_MIN: integerEnv(
    25_565,
    1,
    65_535,
    'MC_PORT_MIN',
    'MC_PORT_MIN must be an integer between 1 and 65535',
  ),
  MC_PORT_MAX: integerEnv(
    25_665,
    1,
    65_535,
    'MC_PORT_MAX',
    'MC_PORT_MAX must be an integer between 1 and 65535',
  ),
  MIN_FREE_DISK_MB: integerEnv(
    2_048,
    1,
    Number.MAX_SAFE_INTEGER,
    'MIN_FREE_DISK_MB',
    'MIN_FREE_DISK_MB must be a positive integer',
  ),
  MAX_MEMORY_RATIO: z
    .string()
    .transform((raw) => Number(raw))
    .pipe(
      z
        .number()
        .gt(0, { message: 'MAX_MEMORY_RATIO must be greater than 0 and at most 1' })
        .lte(1, { message: 'MAX_MEMORY_RATIO must be greater than 0 and at most 1' }),
    )
    .default(0.9),
  STOP_WARN_SECONDS: z
    .string()
    .regex(/^\d+$/u, { message: 'STOP_WARN_SECONDS must be an integer between 0 and 300' })
    .transform((raw) => Number(raw))
    .pipe(
      z
        .number()
        .int({ message: 'STOP_WARN_SECONDS must be an integer between 0 and 300' })
        .min(0, { message: 'STOP_WARN_SECONDS must be an integer between 0 and 300' })
        .max(300, { message: 'STOP_WARN_SECONDS must be an integer between 0 and 300' }),
    )
    .default(30),
  // Compose/.env.example default is true; the runtime consumer's `=== 'true'` check treats
  // an unset variable as false (pre-existing, and the preflight result is discarded).
  REQUIRE_ADMIN_APPROVAL: z
    .enum(['true', 'false'], { message: 'REQUIRE_ADMIN_APPROVAL must be "true" or "false"' })
    .default('true')
    .catch('false'),
  SERVER_CONSOLE_ENABLED: z
    .enum(['true', 'false'], {
      message: 'SERVER_CONSOLE_ENABLED must be exactly "true" or "false"',
    })
    .default('false')
    .catch('false'),
  SERVER_PLAYER_TELEMETRY_ENABLED: z
    .enum(['true', 'false'], {
      message: 'SERVER_PLAYER_TELEMETRY_ENABLED must be exactly "true" or "false"',
    })
    .default('false')
    .catch('false'),
  SERVER_SCHEDULER_BACKUP_ENABLED: z
    .enum(['true', 'false'], {
      message: 'SERVER_SCHEDULER_BACKUP_ENABLED must be exactly "true" or "false"',
    })
    .default('false')
    .catch('false'),
  SERVER_SCHEDULER_ENABLED: z
    .enum(['true', 'false'], {
      message: 'SERVER_SCHEDULER_ENABLED must be exactly "true" or "false"',
    })
    .default('false')
    .catch('false'),
  SERVER_CONSOLE_STREAM_ENABLED: z
    .enum(['true', 'false'], {
      message: 'SERVER_CONSOLE_STREAM_ENABLED must be exactly "true" or "false"',
    })
    .default('false')
    .catch('false'),
  SERVER_FILESYSTEM_ENABLED: z
    .enum(['true', 'false'], {
      message: 'SERVER_FILESYSTEM_ENABLED must be exactly "true" or "false"',
    })
    .default('false')
    .catch('false'),
  SERVER_FILESYSTEM_WRITES_ENABLED: z
    .enum(['true', 'false'], {
      message: 'SERVER_FILESYSTEM_WRITES_ENABLED must be exactly "true" or "false"',
    })
    .default('false')
    .catch('false'),
  SERVER_NOTIFICATIONS_ENABLED: z
    .enum(['true', 'false'], {
      message: 'SERVER_NOTIFICATIONS_ENABLED must be exactly "true" or "false"',
    })
    .default('false')
    .catch('false'),
  SERVER_NOTIFICATIONS_SMTP_ENABLED: z
    .enum(['true', 'false'], {
      message: 'SERVER_NOTIFICATIONS_SMTP_ENABLED must be exactly "true" or "false"',
    })
    .default('false')
    .catch('false'),
  SERVER_NOTIFICATIONS_WEBHOOK_ENABLED: z
    .enum(['true', 'false'], {
      message: 'SERVER_NOTIFICATIONS_WEBHOOK_ENABLED must be exactly "true" or "false"',
    })
    .default('false')
    .catch('false'),
  NOTIFICATIONS_SMTP_HOST: z.string().optional(),
  NOTIFICATIONS_SMTP_PORT: z.string().optional(),
  NOTIFICATIONS_SMTP_FROM: z.string().optional(),
  NOTIFICATIONS_SMTP_ALLOWED_IPS: z.string().optional(),
  NOTIFICATIONS_SMTP_USERNAME: z.string().optional(),
  NOTIFICATIONS_SMTP_PASSWORD_FILE: z.string().optional(),
  NOTIFICATIONS_SMTP_CA_FILE: z.string().optional(),
  NOTIFICATIONS_SMTP_CONFIG_REVISION: z.string().optional(),
  NOTIFICATIONS_WEBHOOK_BINDINGS_FILE: z.string().optional(),
  NOTIFICATIONS_WEBHOOK_CONFIG_REVISION: z.string().optional(),
  NOTIFICATIONS_PUBLIC_URL: z.string().optional(),
  MINECRAFT_ACCOUNT_LINKING_ENABLED: z
    .enum(['true', 'false'], {
      message: 'MINECRAFT_ACCOUNT_LINKING_ENABLED must be exactly "true" or "false"',
    })
    .default('false')
    .catch('false'),
  MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED: z
    .enum(['true', 'false'], {
      message: 'MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED must be exactly "true" or "false"',
    })
    .default('false')
    .catch('false'),
  MINECRAFT_ACCOUNT_LINKING_MICROSOFT_CLIENT_ID: z.string().optional(),
  MINECRAFT_ACCOUNT_LINKING_MICROSOFT_CLIENT_SECRET_FILE: z.string().optional(),
  MINECRAFT_ACCOUNT_LINKING_CALLBACK_URI: z.string().optional(),
  MINECRAFT_ACCOUNT_LINKING_LANDING_URI: z.string().optional(),
  MINECRAFT_OFFLINE_PLAYER_LINKING_ENABLED: z
    .enum(['true', 'false'], {
      message: 'MINECRAFT_OFFLINE_PLAYER_LINKING_ENABLED must be exactly "true" or "false"',
    })
    .default('false')
    .catch('false'),
  MINECRAFT_OFFLINE_PLAYER_LINKING_CLAIMS_ENABLED: z
    .enum(['true', 'false'], {
      message: 'MINECRAFT_OFFLINE_PLAYER_LINKING_CLAIMS_ENABLED must be exactly "true" or "false"',
    })
    .default('false')
    .catch('false'),
  MINECRAFT_OFFLINE_PLAYER_LINKING_SERVER_IDS: z.string().optional(),
  SERVER_PLAYER_MANAGEMENT_ENABLED: z
    .enum(['true', 'false'], {
      message: 'SERVER_PLAYER_MANAGEMENT_ENABLED must be exactly "true" or "false"',
    })
    .default('false')
    .catch('false'),
  SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED: z
    .enum(['true', 'false'], {
      message: 'SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED must be exactly "true" or "false"',
    })
    .default('false')
    .catch('false'),
  SERVER_EXTENSIONS_ENABLED: z
    .enum(['true', 'false'], {
      message: 'SERVER_EXTENSIONS_ENABLED must be exactly "true" or "false"',
    })
    .default('false')
    .catch('false'),
  SERVER_EXTENSIONS_WRITES_ENABLED: z
    .enum(['true', 'false'], {
      message: 'SERVER_EXTENSIONS_WRITES_ENABLED must be exactly "true" or "false"',
    })
    .default('false')
    .catch('false'),
  SERVER_EXTENSIONS_CONTROL_DIR: z.string().optional(),
  SERVER_EXTENSIONS_STATE_DIR: z.string().optional(),
  SERVER_EXTENSIONS_INBOX_DIR: z.string().optional(),
  EXTENSIONS_INSPECTOR_IMAGE: z.string().optional(),
  SERVER_FILE_MANAGER_ENABLED: z
    .enum(['true', 'false'], {
      message: 'SERVER_FILE_MANAGER_ENABLED must be exactly "true" or "false"',
    })
    .default('false')
    .catch('false'),
  SERVER_FILESYSTEM_RESTORE_ENABLED: z
    .enum(['true', 'false'], {
      message: 'SERVER_FILESYSTEM_RESTORE_ENABLED must be exactly "true" or "false"',
    })
    .default('false')
    .catch('false'),
  FS_BACKUP_PATH_HOST: z.string().optional(),
  FS_RESTORE_STAGE_PATH_HOST: z.string().optional(),
  FS_RESTORE_STAGE_ROOT: z.string().default('/restore-stage'),
  FS_RESTORE_HOST_PROOF_DIR: z.string().optional(),
  FS_DEPLOYMENT_ID: z.string().optional(),
  FS_BOOT_ID: z.string().optional(),
  FS_RESTORE_WORKER_IMAGE: z.string().optional(),
  MC_DATA_PATH_HOST: z
    .string()
    .optional()
    .refine((value) => value === undefined || value === '' || isSafeAbsoluteDataPath(value), {
      message: 'MC_DATA_PATH_HOST must be an absolute path without . or .. segments',
    }),
  FS_HELPER_URL: z.string().optional(),
  FS_HELPER_TOKEN_FILE: z.string().optional(),
  FS_FILES_HELPER_URL: z.string().optional(),
  FS_FILES_HELPER_TOKEN_FILE: z.string().optional(),
  FS_BACKUP_QUOTA_BYTES: z.string().optional(),
  CORS_ORIGIN: z.string().refine(isProductionCorsOrigin, {
    message: 'CORS_ORIGIN must be a single https origin or a loopback http(s) origin',
  }),
  PORT: integerEnv(3000, 1, 65_535, 'PORT', 'PORT must be an integer between 1 and 65535'),
  PANEL_NAME: z.string().default('MinePanel'),
  PANEL_DESCRIPTION: z.string().default('Minecraft server management panel API'),
  PANEL_VERSION: z
    .string()
    .trim()
    .regex(PANEL_VERSION_PATTERN, { message: 'PANEL_VERSION must be a valid display version' })
    .optional()
    .catch(undefined),
  SWAGGER_ENABLED: z
    .enum(['true', 'false'], { message: 'SWAGGER_ENABLED must be "true" or "false"' })
    .default('false')
    .catch('false'),
  NODE_ENV: z.string().optional(),
  GOOGLE_CLIENT_ID: z.string().optional(),
  SETUP_TOKEN: z.string().optional(),
};

export const envSchema = z.object(envFields).refine((env) => env.MC_PORT_MIN <= env.MC_PORT_MAX, {
  message: 'MC_PORT_MIN must not exceed MC_PORT_MAX',
  path: ['MC_PORT_MIN'],
});

export type EnvConfig = z.infer<typeof envSchema>;

export const CONSUMED_ENV_KEYS = [
  'DATABASE_URL',
  'MIGRATION_DATABASE_URL',
  'ADMIN_DATABASE_URL',
  'JWT_SECRET',
  'JWT_EXPIRES_IN',
  'JWT_REFRESH_EXPIRES_IN',
  'ENCRYPTION_KEY',
  'DOCKER_SOCKET',
  'DOCKER_NETWORK',
  'MINECRAFT_IMAGE',
  'MC_CPU_NANO_CPUS',
  'MC_PIDS_LIMIT',
  'MC_DATA_PATH',
  'MC_DATA_BIND_SOURCE',
  'MC_PORT_MIN',
  'MC_PORT_MAX',
  'MIN_FREE_DISK_MB',
  'MAX_MEMORY_RATIO',
  'STOP_WARN_SECONDS',
  'REQUIRE_ADMIN_APPROVAL',
  'SERVER_CONSOLE_ENABLED',
  'SERVER_CONSOLE_STREAM_ENABLED',
  'SERVER_PLAYER_TELEMETRY_ENABLED',
  'SERVER_SCHEDULER_ENABLED',
  'SERVER_SCHEDULER_BACKUP_ENABLED',
  'SERVER_FILESYSTEM_ENABLED',
  'SERVER_FILESYSTEM_RESTORE_ENABLED',
  'SERVER_FILESYSTEM_WRITES_ENABLED',
  'SERVER_FILE_MANAGER_ENABLED',
  'SERVER_PLAYER_MANAGEMENT_ENABLED',
  'SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED',
  'SERVER_EXTENSIONS_ENABLED',
  'SERVER_EXTENSIONS_WRITES_ENABLED',
  'SERVER_EXTENSIONS_CONTROL_DIR',
  'SERVER_EXTENSIONS_STATE_DIR',
  'SERVER_EXTENSIONS_INBOX_DIR',
  'EXTENSIONS_INSPECTOR_IMAGE',
  'SERVER_NOTIFICATIONS_ENABLED',
  'SERVER_NOTIFICATIONS_SMTP_ENABLED',
  'SERVER_NOTIFICATIONS_WEBHOOK_ENABLED',
  'NOTIFICATIONS_SMTP_HOST',
  'NOTIFICATIONS_SMTP_PORT',
  'NOTIFICATIONS_SMTP_FROM',
  'NOTIFICATIONS_SMTP_ALLOWED_IPS',
  'NOTIFICATIONS_SMTP_USERNAME',
  'NOTIFICATIONS_SMTP_PASSWORD_FILE',
  'NOTIFICATIONS_SMTP_CA_FILE',
  'NOTIFICATIONS_SMTP_CONFIG_REVISION',
  'NOTIFICATIONS_WEBHOOK_BINDINGS_FILE',
  'NOTIFICATIONS_WEBHOOK_CONFIG_REVISION',
  'NOTIFICATIONS_PUBLIC_URL',
  'MINECRAFT_ACCOUNT_LINKING_ENABLED',
  'MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED',
  'MINECRAFT_ACCOUNT_LINKING_MICROSOFT_CLIENT_ID',
  'MINECRAFT_ACCOUNT_LINKING_MICROSOFT_CLIENT_SECRET_FILE',
  'MINECRAFT_ACCOUNT_LINKING_CALLBACK_URI',
  'MINECRAFT_ACCOUNT_LINKING_LANDING_URI',
  'MINECRAFT_OFFLINE_PLAYER_LINKING_ENABLED',
  'MINECRAFT_OFFLINE_PLAYER_LINKING_CLAIMS_ENABLED',
  'MINECRAFT_OFFLINE_PLAYER_LINKING_SERVER_IDS',
  'FS_BACKUP_PATH_HOST',
  'FS_RESTORE_STAGE_PATH_HOST',
  'FS_RESTORE_STAGE_ROOT',
  'FS_RESTORE_HOST_PROOF_DIR',
  'FS_RESTORE_WORKER_IMAGE',
  'MC_DATA_PATH_HOST',
  'FS_HELPER_URL',
  'FS_HELPER_TOKEN_FILE',
  'FS_FILES_HELPER_URL',
  'FS_FILES_HELPER_TOKEN_FILE',
  'FS_BACKUP_QUOTA_BYTES',
  'CORS_ORIGIN',
  'PORT',
  'PANEL_NAME',
  'PANEL_DESCRIPTION',
  'PANEL_VERSION',
  'SWAGGER_ENABLED',
  'NODE_ENV',
  'GOOGLE_CLIENT_ID',
  'SETUP_TOKEN',
] as const;

export type ConsumedEnvKey = (typeof CONSUMED_ENV_KEYS)[number];

/** Testable boundary for the declarative schema; errors are static messages only. */
export const parseEnv = (input: unknown): EnvConfig => envSchema.parse(input);

/**
 * Reads the consumed keys from ConfigService (same source precedence as the
 * former manual preflight), applies the Zod schema, and throws the existing
 * generic preflight error on any failure so values/URLs/secrets never leak.
 */
export const validateProductionEnv = (configService: Pick<ConfigService, 'get'>): EnvConfig => {
  const raw: Partial<Record<ConsumedEnvKey, string>> = {};
  for (const key of CONSUMED_ENV_KEYS) {
    const value = configService.get<string>(key);
    if (value !== undefined) raw[key] = value;
  }

  const result = envSchema.safeParse(raw);
  if (!result.success) {
    throw new Error(PRODUCTION_PREFLIGHT_ERROR);
  }
  return result.data;
};
