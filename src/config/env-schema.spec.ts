import { ConfigService } from '@nestjs/config';
import {
  CONSUMED_ENV_KEYS,
  envSchema,
  PRODUCTION_PREFLIGHT_ERROR,
  parseEnv,
  validateProductionEnv,
} from './env-schema';

const BASE = {
  DATABASE_URL: 'postgresql://minepanel_app:app-pass@postgres:5432/minepanel',
  JWT_SECRET: 'jwt-secret-0123456789abcdef-0123456789',
  JWT_EXPIRES_IN: '15m',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  CORS_ORIGIN: 'https://panel.example.com',
} as const;

const invalidRequiredCases: ReadonlyArray<readonly [string, string, string]> = [
  ['DATABASE_URL', 'https://example.com/db', 'DATABASE_URL must be a valid postgres URL'],
  ['DATABASE_URL', ' postgresql://x@y/db', 'DATABASE_URL must be a valid postgres URL'],
  [
    'JWT_SECRET',
    'too-short',
    'JWT_SECRET must be at least 32 characters and not the documented placeholder',
  ],
  [
    'JWT_SECRET',
    'your-jwt-secret-here-make-it-long-and-random',
    'JWT_SECRET must be at least 32 characters and not the documented placeholder',
  ],
  ['JWT_EXPIRES_IN', '', 'JWT_EXPIRES_IN must not be empty'],
  ['ENCRYPTION_KEY', '0123456789abcdef', 'ENCRYPTION_KEY must be 64 hex characters'],
  ['ENCRYPTION_KEY', 'z'.repeat(64), 'ENCRYPTION_KEY must be 64 hex characters'],
  [
    'CORS_ORIGIN',
    'http://panel.example.com',
    'CORS_ORIGIN must be a single https origin or a loopback http(s) origin',
  ],
  [
    'CORS_ORIGIN',
    'https://panel.example.com/path',
    'CORS_ORIGIN must be a single https origin or a loopback http(s) origin',
  ],
  [
    'CORS_ORIGIN',
    'https://user:pass@panel.example.com',
    'CORS_ORIGIN must be a single https origin or a loopback http(s) origin',
  ],
  ['CORS_ORIGIN', '*', 'CORS_ORIGIN must be a single https origin or a loopback http(s) origin'],
];

describe('envSchema', () => {
  it('covers every consumed environment key and nothing else', () => {
    const allProvided = {
      ...BASE,
      MIGRATION_DATABASE_URL: '',
      ADMIN_DATABASE_URL: '',
      MC_DATA_BIND_SOURCE: '/host/mc-data',
      PANEL_VERSION: '1.0.0',
      NODE_ENV: 'production',
      GOOGLE_CLIENT_ID: '',
      SETUP_TOKEN: 'setup-token',
      SERVER_FILESYSTEM_ENABLED: 'false',
      SERVER_FILESYSTEM_RESTORE_ENABLED: 'false',
      FS_HELPER_URL: '',
      FS_FILES_HELPER_URL: '',
      FS_FILES_HELPER_TOKEN_FILE: '',
      FS_HELPER_TOKEN_FILE: '',
      FS_BACKUP_QUOTA_BYTES: '',
      FS_BACKUP_PATH_HOST: '',
      FS_RESTORE_STAGE_PATH_HOST: '',
      FS_RESTORE_STAGE_ROOT: '/restore-stage',
      FS_RESTORE_HOST_PROOF_DIR: '',
      FS_RESTORE_WORKER_IMAGE: '',
      MC_DATA_PATH_HOST: '/host/mc-data',
      NOTIFICATIONS_SMTP_HOST: '',
      NOTIFICATIONS_SMTP_PORT: '',
      NOTIFICATIONS_SMTP_FROM: '',
      NOTIFICATIONS_SMTP_ALLOWED_IPS: '',
      NOTIFICATIONS_SMTP_USERNAME: '',
      NOTIFICATIONS_SMTP_PASSWORD_FILE: '',
      NOTIFICATIONS_SMTP_CA_FILE: '',
      NOTIFICATIONS_SMTP_CONFIG_REVISION: '',
      NOTIFICATIONS_WEBHOOK_BINDINGS_FILE: '',
      NOTIFICATIONS_WEBHOOK_CONFIG_REVISION: '',
      NOTIFICATIONS_PUBLIC_URL: '',
      MINECRAFT_ACCOUNT_LINKING_ENABLED: 'false',
      MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED: 'false',
      MINECRAFT_ACCOUNT_LINKING_MICROSOFT_CLIENT_ID: '',
      MINECRAFT_ACCOUNT_LINKING_MICROSOFT_CLIENT_SECRET_FILE: '',
      MINECRAFT_ACCOUNT_LINKING_CALLBACK_URI: '',
      MINECRAFT_ACCOUNT_LINKING_LANDING_URI: '',
      MINECRAFT_OFFLINE_PLAYER_LINKING_ENABLED: 'false',
      MINECRAFT_OFFLINE_PLAYER_LINKING_CLAIMS_ENABLED: 'false',
      MINECRAFT_OFFLINE_PLAYER_LINKING_SERVER_IDS: '',
      SERVER_EXTENSIONS_CONTROL_DIR: '',
      SERVER_EXTENSIONS_STATE_DIR: '',
      SERVER_EXTENSIONS_INBOX_DIR: '',
      EXTENSIONS_INSPECTOR_IMAGE: '',
    };
    expect(Object.keys(parseEnv(allProvided)).sort()).toEqual([...CONSUMED_ENV_KEYS].sort());
  });

  it('applies documented production defaults from the minimal production config', () => {
    const env = parseEnv(BASE);
    expect(env).toMatchObject({
      DATABASE_URL: BASE.DATABASE_URL,
      JWT_SECRET: BASE.JWT_SECRET,
      JWT_EXPIRES_IN: BASE.JWT_EXPIRES_IN,
      JWT_REFRESH_EXPIRES_IN: '7d',
      ENCRYPTION_KEY: BASE.ENCRYPTION_KEY,
      DOCKER_SOCKET: '/var/run/docker.sock',
      DOCKER_NETWORK: 'minepanel_network',
      MC_CPU_NANO_CPUS: 2_000_000_000,
      MC_PIDS_LIMIT: 512,
      MC_DATA_PATH: '/mc-data',
      MC_PORT_MIN: 25565,
      MC_PORT_MAX: 25665,
      MIN_FREE_DISK_MB: 2048,
      MAX_MEMORY_RATIO: 0.9,
      STOP_WARN_SECONDS: 30,
      REQUIRE_ADMIN_APPROVAL: 'true',
      SERVER_CONSOLE_ENABLED: 'false',
      SERVER_CONSOLE_STREAM_ENABLED: 'false',
      CORS_ORIGIN: BASE.CORS_ORIGIN,
      PORT: 3000,
      PANEL_NAME: 'MinePanel',
      PANEL_DESCRIPTION: 'Minecraft server management panel API',
      SWAGGER_ENABLED: 'false',
    });
    expect(env.MINECRAFT_IMAGE).toContain('@sha256:');
    expect(env.MINECRAFT_IMAGE).not.toContain(':latest');
    expect(env.MIGRATION_DATABASE_URL).toBeUndefined();
    expect(env.ADMIN_DATABASE_URL).toBeUndefined();
    expect(env.MC_DATA_BIND_SOURCE).toBeUndefined();
    expect(env.PANEL_VERSION).toBeUndefined();
    expect(env.NODE_ENV).toBeUndefined();
    expect(env.GOOGLE_CLIENT_ID).toBeUndefined();
    expect(env.SETUP_TOKEN).toBeUndefined();
  });

  it.each(
    invalidRequiredCases,
  )('rejects invalid %s with a static error message', (key, value, expectedMessage) => {
    const result = envSchema.safeParse({ ...BASE, [key]: value });
    expect(result.success).toBe(false);
    if (result.success) throw new Error('expected schema rejection');
    expect(result.error.issues[0]?.message).toBe(expectedMessage);
  });

  it.each([
    [
      'MIGRATION_DATABASE_URL',
      'not-a-url',
      'MIGRATION_DATABASE_URL must be a valid postgres URL when set',
    ],
    ['ADMIN_DATABASE_URL', 'not-a-url', 'ADMIN_DATABASE_URL must be a valid postgres URL when set'],
    [
      'JWT_REFRESH_EXPIRES_IN',
      '0d',
      'JWT_REFRESH_EXPIRES_IN must be a positive duration such as 7d',
    ],
    [
      'DOCKER_SOCKET',
      'tcp://socket',
      'DOCKER_SOCKET must be an absolute socket path and not tcp://',
    ],
    ['DOCKER_NETWORK', 'host', 'DOCKER_NETWORK must be a named network'],
    ['DOCKER_NETWORK', 'container:abc', 'DOCKER_NETWORK must be a named network'],
    [
      'MINECRAFT_IMAGE',
      'itzg/minecraft-server:latest',
      'MINECRAFT_IMAGE must be a versioned image reference and not :latest',
    ],
    [
      'MC_CPU_NANO_CPUS',
      '99999999',
      'MC_CPU_NANO_CPUS must be an integer between 100000000 and 64000000000',
    ],
    [
      'MC_CPU_NANO_CPUS',
      '64000000001',
      'MC_CPU_NANO_CPUS must be an integer between 100000000 and 64000000000',
    ],
    ['MC_PIDS_LIMIT', '127', 'MC_PIDS_LIMIT must be an integer between 128 and 32768'],
    ['MC_PIDS_LIMIT', '32769', 'MC_PIDS_LIMIT must be an integer between 128 and 32768'],
    ['MC_DATA_PATH', 'relative', 'MC_DATA_PATH must be an absolute path without . or .. segments'],
    [
      'MC_DATA_PATH',
      '/mc-data/../x',
      'MC_DATA_PATH must be an absolute path without . or .. segments',
    ],
    [
      'MC_DATA_BIND_SOURCE',
      ' host/path ',
      'MC_DATA_BIND_SOURCE must be non-empty and without . or .. segments',
    ],
    [
      'MC_DATA_BIND_SOURCE',
      'a/../b',
      'MC_DATA_BIND_SOURCE must be non-empty and without . or .. segments',
    ],
    ['MC_PORT_MIN', '0', 'MC_PORT_MIN must be an integer between 1 and 65535'],
    ['MC_PORT_MAX', '65536', 'MC_PORT_MAX must be an integer between 1 and 65535'],
    ['MIN_FREE_DISK_MB', '0', 'MIN_FREE_DISK_MB must be a positive integer'],
    ['MAX_MEMORY_RATIO', '0', 'MAX_MEMORY_RATIO must be greater than 0 and at most 1'],
    ['MAX_MEMORY_RATIO', '1.1', 'MAX_MEMORY_RATIO must be greater than 0 and at most 1'],
    ['STOP_WARN_SECONDS', '301', 'STOP_WARN_SECONDS must be an integer between 0 and 300'],
    ['STOP_WARN_SECONDS', '-1', 'STOP_WARN_SECONDS must be an integer between 0 and 300'],
    ['STOP_WARN_SECONDS', 'abc', 'STOP_WARN_SECONDS must be an integer between 0 and 300'],
    ['PORT', '0', 'PORT must be an integer between 1 and 65535'],
    ['PORT', '65536', 'PORT must be an integer between 1 and 65535'],
  ])('rejects invalid %s=%s', (key, value, expectedMessage) => {
    const result = envSchema.safeParse({ ...BASE, [key]: value });
    expect(result.success).toBe(false);
    if (result.success) throw new Error('expected schema rejection');
    expect(result.error.issues[0]?.message).toBe(expectedMessage);
  });

  it('rejects an inverted MC_PORT_MIN/MC_PORT_MAX range and accepts the boundary values', () => {
    const inverted = envSchema.safeParse({ ...BASE, MC_PORT_MIN: '25665', MC_PORT_MAX: '25565' });
    expect(inverted.success).toBe(false);
    if (inverted.success) throw new Error('expected cross-field rejection');
    expect(inverted.error.issues[0]?.message).toBe('MC_PORT_MIN must not exceed MC_PORT_MAX');

    const boundaries = parseEnv({
      ...BASE,
      MIGRATION_DATABASE_URL: 'postgresql://owner:pass@postgres:5432/minepanel',
      ADMIN_DATABASE_URL: '',
      DOCKER_SOCKET: '/custom/docker.sock',
      DOCKER_NETWORK: ' custom_network ',
      MINECRAFT_IMAGE: 'itzg/minecraft-server:1.21.1',
      MC_CPU_NANO_CPUS: '100000000',
      MC_PIDS_LIMIT: '128',
      MC_DATA_PATH: '/srv/mc-data',
      MC_DATA_BIND_SOURCE: '/host/mc-data',
      MC_PORT_MIN: '1',
      MC_PORT_MAX: '65535',
      MIN_FREE_DISK_MB: '1',
      MAX_MEMORY_RATIO: '1',
      STOP_WARN_SECONDS: '300',
      PORT: '8080',
      NODE_ENV: 'production',
      GOOGLE_CLIENT_ID: 'client-id',
      SETUP_TOKEN: 'setup-token',
    });
    expect(boundaries.DOCKER_NETWORK).toBe('custom_network');
    expect(boundaries.MC_CPU_NANO_CPUS).toBe(100_000_000);
    expect(boundaries.MC_PIDS_LIMIT).toBe(128);
    expect(boundaries.MINECRAFT_IMAGE).toBe('itzg/minecraft-server:1.21.1');
    expect(boundaries.MAX_MEMORY_RATIO).toBe(1);
    expect(boundaries.STOP_WARN_SECONDS).toBe(300);
  });

  it('accepts loopback http(s) CORS origins and https non-loopback origins', () => {
    for (const origin of [
      'http://localhost:5173',
      'http://127.0.0.1:5173',
      'http://[::1]:5173',
      'https://panel.example.com',
    ]) {
      expect(parseEnv({ ...BASE, CORS_ORIGIN: origin }).CORS_ORIGIN).toBe(origin);
    }
  });

  it('preserves tolerant fallbacks for boolean flags and PANEL_VERSION', () => {
    const fallback = parseEnv({
      ...BASE,
      REQUIRE_ADMIN_APPROVAL: 'maybe',
      SERVER_CONSOLE_ENABLED: 'TRUE',
      SERVER_CONSOLE_STREAM_ENABLED: 'TRUE',
      SERVER_PLAYER_TELEMETRY_ENABLED: 'TRUE',
      SWAGGER_ENABLED: '1',
      PANEL_VERSION: 'not a version!',
    });
    expect(fallback.REQUIRE_ADMIN_APPROVAL).toBe('false');
    expect(fallback.SERVER_CONSOLE_ENABLED).toBe('false');
    expect(fallback.SERVER_CONSOLE_STREAM_ENABLED).toBe('false');
    expect(fallback.SERVER_PLAYER_TELEMETRY_ENABLED).toBe('false');
    expect(fallback.SWAGGER_ENABLED).toBe('false');
    expect(fallback.PANEL_VERSION).toBeUndefined();

    const explicit = parseEnv({
      ...BASE,
      REQUIRE_ADMIN_APPROVAL: 'false',
      SERVER_CONSOLE_ENABLED: 'true',
      SERVER_CONSOLE_STREAM_ENABLED: 'true',
      SERVER_PLAYER_TELEMETRY_ENABLED: 'true',
      SWAGGER_ENABLED: 'true',
      PANEL_VERSION: ' 1.2.3-rc1 ',
    });
    expect(explicit.REQUIRE_ADMIN_APPROVAL).toBe('false');
    expect(explicit.SERVER_CONSOLE_ENABLED).toBe('true');
    expect(explicit.SERVER_CONSOLE_STREAM_ENABLED).toBe('true');
    expect(explicit.SERVER_PLAYER_TELEMETRY_ENABLED).toBe('true');
    expect(explicit.SWAGGER_ENABLED).toBe('true');
    expect(explicit.PANEL_VERSION).toBe('1.2.3-rc1');
  });

  it('never includes secret or URL values in schema failure messages', () => {
    const sentinels = [
      'SENTINEL_SECRET_DB_PASSWORD',
      'SENTINEL_SECRET_JWT_SHORT',
      'SENTINEL_SECRET_ENCRYPTION_KEY',
      'SENTINEL_SECRET_ORIGIN',
    ];
    const results = [
      envSchema.safeParse({
        ...BASE,
        DATABASE_URL: `mysql://user:${sentinels[0]}@db:3306/minepanel`,
      }),
      envSchema.safeParse({ ...BASE, JWT_SECRET: sentinels[1] }),
      envSchema.safeParse({ ...BASE, ENCRYPTION_KEY: sentinels[2] }),
      envSchema.safeParse({
        ...BASE,
        CORS_ORIGIN: `https://user:${sentinels[3]}@panel.example.com`,
      }),
    ];
    for (const result of results) {
      expect(result.success).toBe(false);
      if (result.success) throw new Error('expected schema rejection');
      for (const sentinel of sentinels) {
        expect(result.error.message).not.toContain(sentinel);
      }
    }
  });
});

describe('validateProductionEnv', () => {
  it('accepts a minimal production config through ConfigService and returns schema defaults', () => {
    const configService = new ConfigService({ ...BASE });
    const env = validateProductionEnv(configService);
    expect(env.DOCKER_SOCKET).toBe('/var/run/docker.sock');
    expect(env.PORT).toBe(3000);
    expect(env.SERVER_CONSOLE_ENABLED).toBe('false');
  });

  it('fails fast with the generic preflight error and no secret in the message', () => {
    const secretSentinel = 'SENTINEL_JWT_SECRET_DO_NOT_ECHO';
    const configService = new ConfigService({ ...BASE, JWT_SECRET: secretSentinel });

    expect(() => validateProductionEnv(configService)).toThrow(PRODUCTION_PREFLIGHT_ERROR);
    try {
      validateProductionEnv(configService);
    } catch (error) {
      expect(error instanceof Error ? error.message : '').toBe(PRODUCTION_PREFLIGHT_ERROR);
      expect(error instanceof Error ? error.message : '').not.toContain(secretSentinel);
    }
  });

  it('fails fast when a required variable is missing', () => {
    const { DATABASE_URL: _missing, ...withoutDatabaseUrl } = BASE;
    const configService = new ConfigService({ ...withoutDatabaseUrl });
    expect(() => validateProductionEnv(configService)).toThrow(PRODUCTION_PREFLIGHT_ERROR);
  });
});
