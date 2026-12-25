import { sendWebhook } from '../src/notifications/https-transport';
import { buildWebhookHeaders, verifyWebhookSignature } from '../src/notifications/webhook-message';
import { type HttpsFixture, startHttpsFixture } from './support/https-fixture';

const LOOPBACK = [{ address: '127.0.0.1', prefix: 32, family: 4 as const }];
const BODY = Buffer.from(
  JSON.stringify({
    version: 1,
    deliveryId: '11111111-1111-4111-8111-111111111111',
    topic: 'SERVER_LIFECYCLE',
    kind: 'status.running',
    outcome: 'RUNNING',
    occurredAt: '2026-12-25T00:00:00.000Z',
    serverId: '22222222-2222-4222-8222-222222222222',
  }),
  'utf8',
);
const SECRET = 'test-hmac-secret-0123456789abcdef0123456789abcdef';
const TIMESTAMP = 1_798_000_000;
const HEADERS = buildWebhookHeaders({
  secret: SECRET,
  timestamp: TIMESTAMP,
  deliveryId: '11111111-1111-4111-8111-111111111111',
  keyId: 'key-1',
  body: BODY,
});

const request = (
  fixture: HttpsFixture,
  overrides: Partial<Parameters<typeof sendWebhook>[0]> = {},
) => ({
  host: 'hooks.test.invalid',
  path: '/hook/minepanel',
  allowedIps: LOOPBACK,
  caPem: fixture.certPem,
  body: BODY,
  headers: HEADERS,
  port: fixture.port,
  deadlineMs: 4_000,
  resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
  ...overrides,
});

describe('HTTPS webhook transport against a real local TLS peer', () => {
  let fixture: HttpsFixture | null = null;

  afterEach(async () => {
    await fixture?.close();
    fixture = null;
  });

  it('signs the exact body and sends fixed headers over pinned TLS', async () => {
    fixture = await startHttpsFixture();
    const outcome = await sendWebhook(request(fixture));
    expect(outcome).toEqual({ status: 'DELIVERED' });
    const transcript = fixture.transcript();
    expect(transcript.requests).toBe(1);
    expect(transcript.methods).toEqual(['POST']);
    expect(transcript.paths).toEqual(['/hook/minepanel']);
    expect(transcript.sni).toBe('hooks.test.invalid');
    expect(transcript.tlsVersion).toMatch(/^TLSv1\.[23]$/u);
    const sent = transcript.headers[0] ?? {};
    expect(sent['content-type']).toBe('application/json; charset=utf-8');
    expect(sent['content-length']).toBe(String(BODY.length));
    expect(sent['user-agent']).toBe('MinePanel-Webhook/1');
    expect(sent['idempotency-key']).toBe('11111111-1111-4111-8111-111111111111');
    expect(sent['x-minepanel-delivery-id']).toBe('11111111-1111-4111-8111-111111111111');
    expect(sent['x-minepanel-timestamp']).toBe(String(TIMESTAMP));
    expect(sent['x-minepanel-key-id']).toBe('key-1');
    expect(sent['x-minepanel-signature']).toMatch(/^v1=[0-9a-f]{64}$/u);
    const signature = (sent['x-minepanel-signature'] ?? '').replace(/^v1=/u, '');
    expect(
      verifyWebhookSignature(
        {
          secret: SECRET,
          timestamp: TIMESTAMP,
          deliveryId: '11111111-1111-4111-8111-111111111111',
          keyId: 'key-1',
          body: Buffer.from(transcript.bodies[0] ?? '', 'utf8'),
        },
        signature,
      ),
    ).toBe(true);
    expect(Buffer.from(transcript.bodies[0] ?? '', 'utf8').equals(BODY)).toBe(true);
  });

  it('fails before any request when the certificate name does not match', async () => {
    fixture = await startHttpsFixture({ certNames: ['other.test.invalid'] });
    const outcome = await sendWebhook(request(fixture));
    expect(outcome).toEqual({ status: 'FAILED', reason: 'tls_certificate' });
    expect(fixture.transcript().requests).toBe(0);
  });

  it('never dials mixed, unlisted or unresolved DNS answers', async () => {
    fixture = await startHttpsFixture();
    const mixed = await sendWebhook(
      request(fixture, {
        allowedIps: [{ address: '8.8.8.8', prefix: 32, family: 4 }],
        resolveHost: async () => [
          { address: '8.8.8.8', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ],
      }),
    );
    expect(mixed).toEqual({ status: 'FAILED', reason: 'address_not_approved' });
    const unlisted = await sendWebhook(
      request(fixture, {
        allowedIps: [{ address: '8.8.8.8', prefix: 32, family: 4 }],
      }),
    );
    expect(unlisted).toEqual({ status: 'FAILED', reason: 'address_not_approved' });
    const unresolved = await sendWebhook(
      request(fixture, {
        resolveHost: async () => {
          throw new Error('nxdomain');
        },
      }),
    );
    expect(unresolved).toEqual({ status: 'RETRY', reason: 'dns_unresolved' });
    expect(fixture.transcript().connections).toBe(0);
    expect(fixture.transcript().requests).toBe(0);
  });

  it('never follows redirects and classifies receiver statuses without retrying', async () => {
    fixture = await startHttpsFixture({ mode: 'redirect' });
    expect(await sendWebhook(request(fixture))).toEqual({
      status: 'FAILED',
      reason: 'redirect_rejected',
    });
    expect(fixture.transcript().requests).toBe(1);
    await fixture.close();
    fixture = await startHttpsFixture({ mode: 'status', status: 400 });
    expect(await sendWebhook(request(fixture))).toEqual({
      status: 'FAILED',
      reason: 'http_rejected',
    });
    await fixture.close();
    fixture = await startHttpsFixture({ mode: 'status', status: 500 });
    expect(await sendWebhook(request(fixture))).toEqual({
      status: 'UNKNOWN',
      reason: 'http_server_error',
    });
  });

  it('treats a dropped or timed-out request after bytes were sent as UNKNOWN', async () => {
    fixture = await startHttpsFixture({ mode: 'drop_after_request' });
    expect(await sendWebhook(request(fixture))).toEqual({
      status: 'UNKNOWN',
      reason: 'response_ambiguous',
    });
    await fixture.close();
    fixture = await startHttpsFixture({ mode: 'silent' });
    expect(await sendWebhook(request(fixture, { deadlineMs: 250 }))).toEqual({
      status: 'UNKNOWN',
      reason: 'deadline',
    });
    expect(fixture.transcript().requests).toBe(1);
  });

  it('bounds response headers and aborts only pre-request retryably', async () => {
    fixture = await startHttpsFixture({ mode: 'oversize_headers' });
    expect(await sendWebhook(request(fixture))).toEqual({
      status: 'UNKNOWN',
      reason: 'header_oversize',
    });
    await fixture.close();
    fixture = await startHttpsFixture({ mode: 'silent' });
    const controller = new AbortController();
    const pending = sendWebhook(request(fixture, { deadlineMs: 5_000, signal: controller.signal }));
    setTimeout(() => controller.abort(), 100);
    expect(await pending).toEqual({ status: 'UNKNOWN', reason: 'aborted' });
    const preConnect = new AbortController();
    preConnect.abort();
    expect(await sendWebhook(request(fixture, { signal: preConnect.signal }))).toEqual({
      status: 'RETRY',
      reason: 'aborted',
    });
  });
});
