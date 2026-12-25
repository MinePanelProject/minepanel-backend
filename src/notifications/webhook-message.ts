import crypto from 'node:crypto';

export const WEBHOOK_BODY_MAX_BYTES = 2_048;
export const WEBHOOK_HEADER_MAX_BYTES = 8_192;
export const WEBHOOK_DISCARD_MAX_BYTES = 4_096;
export const WEBHOOK_DEADLINE_MS = 10_000;
export const WEBHOOK_SIGNATURE_VERSION = 'minepanel-webhook-v1';
export const WEBHOOK_SIGNATURE_HEADER = 'X-MinePanel-Signature';
export const WEBHOOK_TIMESTAMP_HEADER = 'X-MinePanel-Timestamp';
export const WEBHOOK_DELIVERY_ID_HEADER = 'X-MinePanel-Delivery-Id';
export const WEBHOOK_KEY_ID_HEADER = 'X-MinePanel-Key-Id';

const TOPIC = /^(SERVER_LIFECYCLE|BACKUP_RESTORE|SCHEDULER_OUTCOMES)$/u;
const KIND = /^[a-z0-9](?:[a-z0-9._-]{0,63})$/u;
const OUTCOME = /^[A-Z][A-Z0-9_]{0,31}$/u;

export interface WebhookPayloadInput {
  deliveryId: string;
  topic: string;
  kind: string;
  outcome: string;
  occurredAt: Date;
  serverId: string | null;
}

export interface WebhookSignatureInput {
  secret: string;
  timestamp: number;
  deliveryId: string;
  keyId: string;
  body: Buffer;
}

const signingPrefix = (
  timestamp: number,
  deliveryId: string,
  keyId: string,
  body: Buffer,
): Buffer =>
  Buffer.from(
    `${WEBHOOK_SIGNATURE_VERSION}\n${timestamp}\n${deliveryId}\n${keyId}\n${body.length}\n`,
    'utf8',
  );

/**
 * Fixed v1 payload: version, delivery ID, mapped topic/kind/outcome, occurrence
 * and server ID for server-scoped notifications only. No names, addresses,
 * actor, message text, paths, commands or arbitrary event fields.
 */
export const buildWebhookBody = (input: WebhookPayloadInput): Buffer | null => {
  if (
    !TOPIC.test(input.topic) ||
    !KIND.test(input.kind) ||
    !OUTCOME.test(input.outcome) ||
    input.serverId === null ||
    Number.isNaN(input.occurredAt.getTime())
  ) {
    return null;
  }
  const body = Buffer.from(
    JSON.stringify({
      version: 1,
      deliveryId: input.deliveryId,
      topic: input.topic,
      kind: input.kind,
      outcome: input.outcome,
      occurredAt: input.occurredAt.toISOString(),
      serverId: input.serverId,
    }),
    'utf8',
  );
  if (body.length === 0 || body.length > WEBHOOK_BODY_MAX_BYTES) return null;
  return body;
};

export const signWebhookRequest = (input: WebhookSignatureInput): string => {
  const hmac = crypto.createHmac('sha256', input.secret);
  hmac.update(signingPrefix(input.timestamp, input.deliveryId, input.keyId, input.body));
  hmac.update(input.body);
  return hmac.digest('hex');
};

export const verifyWebhookSignature = (
  input: WebhookSignatureInput,
  signature: string,
): boolean => {
  const expected = Buffer.from(signWebhookRequest(input), 'hex');
  if (!/^[0-9a-f]{64}$/u.test(signature)) return false;
  const actual = Buffer.from(signature, 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
};

export const buildWebhookHeaders = (input: WebhookSignatureInput) => {
  const signature = signWebhookRequest(input);
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'User-Agent': 'MinePanel-Webhook/1',
    'Idempotency-Key': input.deliveryId,
    [WEBHOOK_DELIVERY_ID_HEADER]: input.deliveryId,
    [WEBHOOK_TIMESTAMP_HEADER]: String(input.timestamp),
    [WEBHOOK_KEY_ID_HEADER]: input.keyId,
    [WEBHOOK_SIGNATURE_HEADER]: `v1=${signature}`,
  };
};
