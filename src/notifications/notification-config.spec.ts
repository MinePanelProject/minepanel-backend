import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigService } from '@nestjs/config';
import { normalizeMailbox } from './email-address';
import {
  isPublicIp,
  parseAllowedIps,
  parseIpRange,
  parseNotificationsFlag,
  readNotificationsConfig,
  webhookBindingFor,
} from './notification-config';

const makeConfig = (values: Record<string, string | undefined>): ConfigService =>
  // SAFETY: ConfigService.get only reads the provided map in this unit test.
  ({ get: (key: string) => values[key] }) as ConfigService;

interface SecretFileFixture {
  file: string;
  dir: string;
}

const withSecretFile = (content: string, mode: number): SecretFileFixture => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notif-config-'));
  const file = path.join(dir, 'smtp-password');
  fs.writeFileSync(file, content, { mode });
  fs.chmodSync(file, mode);
  return { file, dir };
};

const validEnv = (passwordFile: string) => ({
  SERVER_NOTIFICATIONS_ENABLED: 'true',
  SERVER_NOTIFICATIONS_SMTP_ENABLED: 'true',
  NOTIFICATIONS_SMTP_HOST: 'relay.example.com',
  NOTIFICATIONS_SMTP_PORT: '465',
  NOTIFICATIONS_SMTP_FROM: 'notify@example.com',
  NOTIFICATIONS_SMTP_ALLOWED_IPS: '8.8.8.8/32',
  NOTIFICATIONS_SMTP_USERNAME: 'relay-user',
  NOTIFICATIONS_SMTP_PASSWORD_FILE: passwordFile,
  NOTIFICATIONS_SMTP_CONFIG_REVISION: 'r1',
  NOTIFICATIONS_PUBLIC_URL: 'https://panel.example.com',
});

describe('notification flags and static SMTP configuration', () => {
  it('parses only exact true/false literals and disables on anything else', () => {
    expect(parseNotificationsFlag('true')).toEqual({ enabled: true, invalid: false });
    expect(parseNotificationsFlag('false')).toEqual({ enabled: false, invalid: false });
    expect(parseNotificationsFlag(undefined)).toEqual({ enabled: false, invalid: false });
    expect(parseNotificationsFlag('TRUE')).toEqual({ enabled: false, invalid: true });
    expect(parseNotificationsFlag('1')).toEqual({ enabled: false, invalid: true });
  });

  it('keeps email disabled unless the main feature flag is enabled', () => {
    const { file, dir } = withSecretFile('s3cret\n', 0o600);
    try {
      const config = readNotificationsConfig(
        makeConfig({ ...validEnv(file), SERVER_NOTIFICATIONS_ENABLED: 'false' }),
      );
      expect(config.email).toBe(false);
      expect(config.smtp).toBeNull();
      expect(config.warnings).toContain(
        'email notifications require the main notifications feature flag',
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds an effective email relay config from static env and a 0600 secret file', () => {
    const { file, dir } = withSecretFile('s3cret-pass\n', 0o600);
    try {
      const config = readNotificationsConfig(makeConfig(validEnv(file)));
      expect(config.email).toBe(true);
      expect(config.smtp?.host).toBe('relay.example.com');
      expect(config.smtp?.port).toBe(465);
      expect(config.smtp?.implicitTls).toBe(true);
      expect(config.smtp?.from).toBe('notify@example.com');
      expect(config.smtp?.username).toBe('relay-user');
      expect(config.smtp?.password).toBe('s3cret-pass');
      expect(config.smtp?.allowedIps).toEqual([{ address: '8.8.8.8', prefix: 32, family: 4 }]);
      expect(config.smtp?.preferencesUrl).toBe(
        'https://panel.example.com/notifications/preferences',
      );
      expect(JSON.stringify(config.warnings)).not.toContain('s3cret-pass');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects private, loopback and metadata relay IPs in the allowlist', () => {
    const { file, dir } = withSecretFile('pass\n', 0o600);
    try {
      for (const allowed of ['127.0.0.1/32', '10.0.0.5', '169.254.169.254', '::1', 'fd00::1']) {
        const config = readNotificationsConfig(
          makeConfig({ ...validEnv(file), NOTIFICATIONS_SMTP_ALLOWED_IPS: allowed }),
        );
        expect(config.email).toBe(false);
        expect(config.smtp).toBeNull();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects invalid hostnames, ports, senders, revisions and insecure public URLs', () => {
    const { file, dir } = withSecretFile('pass\n', 0o600);
    try {
      const cases: Array<Record<string, string>> = [
        { NOTIFICATIONS_SMTP_HOST: '8.8.8.8' },
        { NOTIFICATIONS_SMTP_HOST: 'localhost' },
        { NOTIFICATIONS_SMTP_PORT: '25' },
        { NOTIFICATIONS_SMTP_FROM: 'MinePanel <notify@example.com>' },
        { NOTIFICATIONS_SMTP_FROM: 'notify@example.com\r\nBcc: x@example.com' },
        { NOTIFICATIONS_SMTP_CONFIG_REVISION: '' },
        { NOTIFICATIONS_PUBLIC_URL: 'http://panel.example.com' },
        { NOTIFICATIONS_PUBLIC_URL: 'https://panel.example.com/path' },
        { NOTIFICATIONS_SMTP_PASSWORD_FILE: '' },
      ];
      for (const override of cases) {
        const config = readNotificationsConfig(makeConfig({ ...validEnv(file), ...override }));
        expect(config.email).toBe(false);
        expect(config.smtp).toBeNull();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a secret file readable by group or others and a missing secret file', () => {
    const wide = withSecretFile('pass\n', 0o644);
    try {
      const config = readNotificationsConfig(makeConfig(validEnv(wide.file)));
      expect(config.email).toBe(false);
    } finally {
      fs.rmSync(wide.dir, { recursive: true, force: true });
    }
    const missing = readNotificationsConfig(
      makeConfig(validEnv(path.join(os.tmpdir(), 'does-not-exist-smtp-secret'))),
    );
    expect(missing.email).toBe(false);
  });

  it('requires a private CA file with mode 0600 owned by the backend user', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notif-config-ca-'));
    try {
      const caFile = path.join(dir, 'ca.pem');
      fs.writeFileSync(caFile, '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n', {
        mode: 0o644,
      });
      const { file, dir: secretDir } = withSecretFile('pass\n', 0o600);
      try {
        const wide = readNotificationsConfig(
          makeConfig({ ...validEnv(file), NOTIFICATIONS_SMTP_CA_FILE: caFile }),
        );
        expect(wide.email).toBe(false);
        expect(wide.smtp).toBeNull();
        expect(wide.warnings.join(' ')).toContain('CA file permissions are too broad');
        fs.chmodSync(caFile, 0o600);
        const valid = readNotificationsConfig(
          makeConfig({ ...validEnv(file), NOTIFICATIONS_SMTP_CA_FILE: caFile }),
        );
        expect(valid.email).toBe(true);
        expect(valid.smtp?.caPem).toContain('BEGIN CERTIFICATE');
      } finally {
        fs.rmSync(secretDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports an invalid SMTP feature flag separately', () => {
    const config = readNotificationsConfig(
      makeConfig({
        SERVER_NOTIFICATIONS_ENABLED: 'true',
        SERVER_NOTIFICATIONS_SMTP_ENABLED: 'yes',
      }),
    );
    expect(config.smtpInvalidFlag).toBe(true);
    expect(config.email).toBe(false);
  });
});

describe('Webhook static operator configuration', () => {
  const userId = '11111111-1111-4111-8111-111111111111';
  interface WebhookBindingInput {
    id: string;
    userId: string;
    url: string;
    allowedIps: string;
    secretFile: string;
    keyId: string;
  }
  const makeWebhook = (
    bindingOverrides: Partial<WebhookBindingInput> = {},
    extraBindings: WebhookBindingInput[] = [],
  ) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notif-webhook-'));
    const secretFile = path.join(dir, 'secret');
    fs.writeFileSync(secretFile, 'webhook-hmac-secret-0123456789abcdef-0123456789\n', {
      mode: 0o600,
    });
    fs.chmodSync(secretFile, 0o600);
    const bindingsFile = path.join(dir, 'bindings.json');
    const binding = {
      id: 'b1',
      userId,
      url: 'https://hooks.example.com/minepanel/hook',
      allowedIps: '8.8.8.8/32',
      secretFile,
      keyId: 'key-1',
      ...bindingOverrides,
    };
    fs.writeFileSync(bindingsFile, JSON.stringify([binding, ...extraBindings]), { mode: 0o600 });
    fs.chmodSync(bindingsFile, 0o600);
    const env = {
      SERVER_NOTIFICATIONS_ENABLED: 'true',
      SERVER_NOTIFICATIONS_WEBHOOK_ENABLED: 'true',
      NOTIFICATIONS_WEBHOOK_BINDINGS_FILE: bindingsFile,
      NOTIFICATIONS_WEBHOOK_CONFIG_REVISION: 'w1',
    };
    return { dir, secretFile, bindingsFile, env };
  };

  it('enables webhook only with the main flag and complete static config', () => {
    const fixture = makeWebhook();
    try {
      const config = readNotificationsConfig(makeConfig(fixture.env));
      expect(config.webhook).toBe(true);
      expect(config.webhookConfig?.revision).toBe('w1');
      const binding = webhookBindingFor(config.webhookConfig, userId);
      expect(binding).toMatchObject({
        id: 'b1',
        userId,
        host: 'hooks.example.com',
        path: '/minepanel/hook',
        keyId: 'key-1',
      });
      expect(
        webhookBindingFor(config.webhookConfig, '22222222-2222-4222-8222-222222222222'),
      ).toBeNull();
      expect(JSON.stringify(config.warnings)).not.toContain('webhook-hmac-secret');
      const off = readNotificationsConfig(
        makeConfig({ ...fixture.env, SERVER_NOTIFICATIONS_ENABLED: 'false' }),
      );
      expect(off.webhook).toBe(false);
      expect(off.warnings).toContain(
        'webhook notifications require the main notifications feature flag',
      );
      const invalid = readNotificationsConfig(
        makeConfig({ ...fixture.env, SERVER_NOTIFICATIONS_WEBHOOK_ENABLED: 'yes' }),
      );
      expect(invalid.webhookInvalidFlag).toBe(true);
      expect(invalid.webhook).toBe(false);
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  it('rejects unsafe destinations, paths, allowlists, bindings and secrets', () => {
    const badUrls = [
      'http://hooks.example.com/hook',
      'https://user:pass@hooks.example.com/hook',
      'https://hooks.example.com/hook?x=1',
      'https://hooks.example.com/hook#frag',
      'https://8.8.8.8/hook',
      'https://localhost/hook',
      'https://*.example.com/hook',
      'https://hooks.example.com:8443/hook',
      'https://hooks.example.com/hook/../x',
      'https://hooks.example.com/hook%2fx',
      'https://hooks.example.com/bad path',
    ];
    for (const url of badUrls) {
      const fixture = makeWebhook({ url });
      try {
        const config = readNotificationsConfig(makeConfig(fixture.env));
        expect(config.webhook).toBe(false);
        expect(config.webhookConfig).toBeNull();
      } finally {
        fs.rmSync(fixture.dir, { recursive: true, force: true });
      }
    }
    for (const allowedIps of ['127.0.0.1/32', '10.0.0.5', '169.254.169.254', '::1', 'fd00::1']) {
      const fixture = makeWebhook({ allowedIps });
      try {
        expect(readNotificationsConfig(makeConfig(fixture.env)).webhook).toBe(false);
      } finally {
        fs.rmSync(fixture.dir, { recursive: true, force: true });
      }
    }
    const wide = makeWebhook();
    try {
      fs.chmodSync(wide.secretFile, 0o644);
      expect(readNotificationsConfig(makeConfig(wide.env)).webhook).toBe(false);
      fs.chmodSync(wide.secretFile, 0o600);
      fs.writeFileSync(wide.secretFile, 'short-secret\n', { mode: 0o600 });
      expect(readNotificationsConfig(makeConfig(wide.env)).webhook).toBe(false);
    } finally {
      fs.rmSync(wide.dir, { recursive: true, force: true });
    }
    const duplicate = makeWebhook({}, [
      {
        id: 'b2',
        userId: '22222222-2222-4222-8222-222222222222',
        url: 'https://hooks.example.com/minepanel/hook',
        allowedIps: '8.8.8.8/32',
        secretFile: '/tmp/whatever',
        keyId: 'key-2',
      },
    ]);
    try {
      expect(readNotificationsConfig(makeConfig(duplicate.env)).webhook).toBe(false);
    } finally {
      fs.rmSync(duplicate.dir, { recursive: true, force: true });
    }
    const tooMany = Array.from({ length: 9 }, (_, index) => ({
      id: `b${index}`,
      userId: `11111111-1111-4111-8111-11111111111${index}`,
      url: `https://hooks.example.com/hook/${index}`,
      allowedIps: '8.8.8.8/32',
      secretFile: '/tmp/whatever',
      keyId: `key-${index}`,
    }));
    const manyFixture = makeWebhook(tooMany[0], tooMany.slice(1));
    try {
      expect(readNotificationsConfig(makeConfig(manyFixture.env)).webhook).toBe(false);
    } finally {
      fs.rmSync(manyFixture.dir, { recursive: true, force: true });
    }
  });
});

describe('IP classification and mailbox validation', () => {
  it('classifies globally routable unicast addresses only', () => {
    expect(isPublicIp('8.8.8.8')).toBe(true);
    expect(isPublicIp('203.0.113.10')).toBe(false);
    expect(isPublicIp('10.0.0.1')).toBe(false);
    expect(isPublicIp('172.16.5.4')).toBe(false);
    expect(isPublicIp('192.168.1.1')).toBe(false);
    expect(isPublicIp('127.0.0.1')).toBe(false);
    expect(isPublicIp('169.254.169.254')).toBe(false);
    expect(isPublicIp('100.64.0.1')).toBe(false);
    expect(isPublicIp('::1')).toBe(false);
    expect(isPublicIp('fd00::1')).toBe(false);
    expect(isPublicIp('fe80::1')).toBe(false);
    expect(isPublicIp('::ffff:8.8.8.8')).toBe(false);
    expect(isPublicIp('2001:4860:4860::8888')).toBe(true);
  });

  it('accepts single ranges and rejects overly broad prefixes', () => {
    expect(parseIpRange('8.8.8.8')).toEqual({ address: '8.8.8.8', prefix: 32, family: 4 });
    expect(parseIpRange('8.8.8.0/24')).not.toBeNull();
    expect(parseIpRange('8.8.0.0/16')).toBeNull();
    expect(parseIpRange('8.0.0.0/8')).toBeNull();
    expect(parseIpRange('8.0.0.0/4')).toBeNull();
    expect(parseIpRange('2001:4860:4860::/64')).not.toBeNull();
    expect(parseIpRange('2001:4860::/32')).toBeNull();
    expect(parseAllowedIps('8.8.8.8, 2001:4860:4860::8888')).toHaveLength(2);
    expect(parseAllowedIps('')).toBeNull();
  });

  it('accepts only one plain mailbox without control characters', () => {
    expect(normalizeMailbox('User@Example.COM')).toBe('User@example.com');
    expect(normalizeMailbox('notify@example.com')).toBe('notify@example.com');
    expect(normalizeMailbox('a@b')).toBeNull();
    expect(normalizeMailbox('notify@example.com\r\nBcc: x@example.com')).toBeNull();
    expect(normalizeMailbox('Mine <notify@example.com>')).toBeNull();
    expect(normalizeMailbox('a@example.com,b@example.com')).toBeNull();
    expect(normalizeMailbox('.a@example.com')).toBeNull();
    expect(normalizeMailbox('')).toBeNull();
  });
});
