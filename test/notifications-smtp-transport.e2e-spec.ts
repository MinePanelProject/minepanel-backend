import net, { type AddressInfo } from 'node:net';
import { sendSmtp } from '../src/notifications/smtp-transport';
import { type SmtpFixture, startSmtpFixture } from './support/smtp-fixture';

const LOOPBACK = [{ address: '127.0.0.1', prefix: 32, family: 4 as const }];
const MESSAGE = Buffer.from(
  [
    'From: <notify@example.com>',
    'To: <user@example.com>',
    'Subject: MinePanel test',
    'Message-ID: <delivery-1@example.com>',
    '',
    'Hello,',
    '.leading dot line',
    'bye',
    '',
  ].join('\r\n'),
  'utf8',
);

const request = (
  fixture: SmtpFixture,
  overrides: Partial<Parameters<typeof sendSmtp>[0]> = {},
): Parameters<typeof sendSmtp>[0] => ({
  host: 'relay.test.invalid',
  port: fixture.port,
  implicitTls: true,
  allowedIps: LOOPBACK,
  from: 'notify@example.com',
  to: 'user@example.com',
  username: 'relay-user',
  password: 'relay-pass',
  caPem: fixture.certPem,
  message: MESSAGE,
  deadlineMs: 4_000,
  resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
  ...overrides,
});

describe('SMTP transport over real TLS sockets to a controlled fake peer', () => {
  let fixture: SmtpFixture | null = null;

  afterEach(async () => {
    await fixture?.close();
    fixture = null;
  });

  it('delivers over implicit TLS with one RCPT, exact payload and verified peer name', async () => {
    fixture = await startSmtpFixture({
      implicitTls: true,
      auth: { username: 'relay-user', password: 'relay-pass' },
    });
    const outcome = await sendSmtp(request(fixture));
    expect(outcome).toEqual({ status: 'DELIVERED' });
    const transcript = fixture.transcript();
    expect(transcript.authMechanism).toBe('PLAIN');
    expect(transcript.authOk).toBe(true);
    expect(transcript.plaintextAuthSeen).toBe(false);
    expect(transcript.mailFrom).toEqual(['<notify@example.com>']);
    expect(transcript.rcptTo).toEqual(['<user@example.com>']);
    expect(transcript.dataCount).toBe(1);
    expect(transcript.message).toBe(MESSAGE.toString('utf8').replace(/\r\n$/u, ''));
    expect(transcript.sni).toBe('relay.test.invalid');
    expect(transcript.tlsVersion).toMatch(/^TLSv1\.[23]$/u);
  });

  it('requires STARTTLS on port 587 before AUTH and delivers on the upgraded session', async () => {
    fixture = await startSmtpFixture({
      implicitTls: false,
      auth: { username: 'relay-user', password: 'relay-pass' },
    });
    const outcome = await sendSmtp(request(fixture, { implicitTls: false, port: fixture.port }));
    expect(outcome).toEqual({ status: 'DELIVERED' });
    const transcript = fixture.transcript();
    expect(transcript.starttls).toBe(true);
    expect(transcript.plaintextAuthSeen).toBe(false);
    expect(transcript.authOk).toBe(true);
    expect(transcript.dataCount).toBe(1);
    expect(transcript.tlsVersion).toMatch(/^TLSv1\.[23]$/u);
  });

  it('fails permanently when the relay certificate does not match the configured host', async () => {
    fixture = await startSmtpFixture({ implicitTls: true, certNames: ['other.test.invalid'] });
    const outcome = await sendSmtp(request(fixture));
    expect(outcome).toEqual({ status: 'FAILED', reason: 'tls_certificate' });
    const transcript = fixture.transcript();
    expect(transcript.mailFrom).toEqual([]);
    expect(transcript.rcptTo).toEqual([]);
    expect(transcript.authMechanism).toBeNull();
  });

  it('fails closed without dialing when resolution is missing or outside the allowlist', async () => {
    fixture = await startSmtpFixture({ implicitTls: true });
    const mixed = await sendSmtp(
      request(fixture, {
        allowedIps: [{ address: '8.8.8.8', prefix: 32, family: 4 }],
        resolveHost: async () => [
          { address: '8.8.8.8', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ],
      }),
    );
    expect(mixed).toEqual({ status: 'FAILED', reason: 'relay_not_approved' });
    const unresolved = await sendSmtp(
      request(fixture, {
        resolveHost: async () => {
          throw new Error('nxdomain');
        },
      }),
    );
    expect(unresolved).toEqual({ status: 'RETRY', reason: 'dns_unresolved' });
    expect(fixture.transcript().connections).toBe(0);
  });

  it('refuses to downgrade when STARTTLS is not advertised and never sends credentials', async () => {
    fixture = await startSmtpFixture({ implicitTls: false, mode: 'no_starttls' });
    const outcome = await sendSmtp(request(fixture, { implicitTls: false, port: fixture.port }));
    expect(outcome).toEqual({ status: 'FAILED', reason: 'starttls_unavailable' });
    const transcript = fixture.transcript();
    expect(transcript.authMechanism).toBeNull();
    expect(transcript.plaintextAuthSeen).toBe(false);
    expect(transcript.mailFrom).toEqual([]);
  });

  it('classifies a permanent recipient rejection as FAILED without DATA', async () => {
    fixture = await startSmtpFixture({ implicitTls: true, mode: 'reject_rcpt' });
    const outcome = await sendSmtp(request(fixture));
    expect(outcome).toEqual({ status: 'FAILED', reason: 'rcpt_rejected' });
    expect(fixture.transcript().rcptTo).toEqual(['<user@example.com>']);
    expect(fixture.transcript().dataCount).toBe(0);
  });

  it('classifies a transient RCPT negative reply as retryable before any content', async () => {
    fixture = await startSmtpFixture({ implicitTls: true, mode: 'tempfail_rcpt' });
    const outcome = await sendSmtp(request(fixture));
    expect(outcome).toEqual({ status: 'RETRY', reason: 'rcpt_transient' });
    expect(fixture.transcript().dataCount).toBe(0);
  });

  it('retries only on a definitive transient reply after DATA', async () => {
    fixture = await startSmtpFixture({ implicitTls: true, mode: 'tempfail_data' });
    const outcome = await sendSmtp(request(fixture));
    expect(outcome).toEqual({ status: 'RETRY', reason: 'data_transient' });
    expect(fixture.transcript().dataCount).toBe(1);
  });

  it('treats a disconnect after DATA bytes as UNKNOWN and never as retryable', async () => {
    fixture = await startSmtpFixture({ implicitTls: true, mode: 'drop_after_data' });
    const outcome = await sendSmtp(request(fixture));
    expect(outcome).toEqual({ status: 'UNKNOWN', reason: 'data_ambiguous' });
    expect(fixture.transcript().dataCount).toBe(1);
  });

  it('rejects bad relay credentials before MAIL FROM', async () => {
    fixture = await startSmtpFixture({
      implicitTls: true,
      auth: { username: 'relay-user', password: 'different-pass' },
    });
    const outcome = await sendSmtp(request(fixture));
    expect(outcome).toEqual({ status: 'FAILED', reason: 'auth_rejected' });
    expect(fixture.transcript().authOk).toBe(false);
    expect(fixture.transcript().mailFrom).toEqual([]);
  });

  it('bounds the whole exchange with the deadline and aborts a silent peer', async () => {
    const silentSockets: net.Socket[] = [];
    const server = net.createServer((socket) => {
      silentSockets.push(socket);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    // SAFETY: the test server just bound a TCP port on 127.0.0.1, so address() is AddressInfo.
    const port = (server.address() as AddressInfo).port;
    try {
      const outcome = await sendSmtp({
        host: 'relay.test.invalid',
        port,
        implicitTls: false,
        allowedIps: LOOPBACK,
        from: 'notify@example.com',
        to: 'user@example.com',
        username: null,
        password: null,
        caPem: null,
        message: MESSAGE,
        deadlineMs: 300,
        resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
      });
      expect(outcome).toEqual({ status: 'RETRY', reason: 'deadline' });
    } finally {
      for (const socket of silentSockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
