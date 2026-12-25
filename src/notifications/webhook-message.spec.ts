import {
  buildWebhookBody,
  buildWebhookHeaders,
  signWebhookRequest,
  verifyWebhookSignature,
  WEBHOOK_BODY_MAX_BYTES,
} from './webhook-message';

const BASE = {
  deliveryId: '11111111-1111-4111-8111-111111111111',
  topic: 'SERVER_LIFECYCLE',
  kind: 'status.running',
  outcome: 'RUNNING',
  occurredAt: new Date('2026-12-25T00:00:00.000Z'),
  serverId: '22222222-2222-4222-8222-222222222222',
};

describe('webhook payload and signature primitives', () => {
  it('builds the fixed v1 JSON payload without untrusted fields', () => {
    const body = buildWebhookBody(BASE);
    expect(body).not.toBeNull();
    expect(body?.length ?? 0).toBeLessThanOrEqual(WEBHOOK_BODY_MAX_BYTES);
    expect(JSON.parse(body?.toString('utf8') ?? '{}')).toEqual({
      version: 1,
      deliveryId: BASE.deliveryId,
      topic: 'SERVER_LIFECYCLE',
      kind: 'status.running',
      outcome: 'RUNNING',
      occurredAt: '2026-12-25T00:00:00.000Z',
      serverId: BASE.serverId,
    });
    expect(buildWebhookBody({ ...BASE, topic: 'ACCOUNT_SECURITY' })).toBeNull();
    expect(buildWebhookBody({ ...BASE, serverId: null })).toBeNull();
    expect(buildWebhookBody({ ...BASE, outcome: 'bad value' })).toBeNull();
  });

  it('signs the canonical framing deterministically and verifies constant-time', () => {
    const body = buildWebhookBody(BASE) ?? Buffer.alloc(0);
    const input = {
      secret: 'unit-hmac-secret-0123456789abcdef0123456789',
      timestamp: 1_798_000_000,
      deliveryId: BASE.deliveryId,
      keyId: 'key-1',
      body,
    };
    const signature = signWebhookRequest(input);
    expect(signature).toMatch(/^[0-9a-f]{64}$/u);
    expect(signWebhookRequest({ ...input, timestamp: input.timestamp + 1 })).not.toBe(signature);
    expect(signWebhookRequest({ ...input, keyId: 'key-2' })).not.toBe(signature);
    expect(verifyWebhookSignature(input, signature)).toBe(true);
    expect(verifyWebhookSignature(input, `${signature.slice(0, -1)}0`)).toBe(false);
    expect(verifyWebhookSignature(input, 'not-hex')).toBe(false);
    const headers = buildWebhookHeaders(input);
    expect(headers['X-MinePanel-Signature']).toBe(`v1=${signature}`);
    expect(headers['Idempotency-Key']).toBe(BASE.deliveryId);
    expect(headers['X-MinePanel-Timestamp']).toBe(String(input.timestamp));
  });
});
