import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { PlayerTelemetryValidationError } from './player-telemetry.errors';

const cursorSchema = z
  .object({
    v: z.literal(1),
    serverId: z.string().uuid(),
    kind: z.enum(['join', 'leave']).nullable(),
    from: z.string().datetime(),
    to: z.string().datetime(),
    limit: z.number().int().min(1).max(100),
    ceiling: z.number().int().nonnegative(),
    afterObservedAt: z.string().datetime(),
    afterSeq: z.number().int().nonnegative(),
    issuedAt: z.number().int().positive(),
  })
  .strict();

export type PlayerTelemetryCursor = z.infer<typeof cursorSchema>;
const CURSOR_TTL_MS = 10 * 60 * 1000;
const MAX_CURSOR_LENGTH = 2048;
const base64url = (value: Buffer): string => value.toString('base64url');

export const encodePlayerTelemetryCursor = (
  payload: PlayerTelemetryCursor,
  key: string,
): string => {
  const body = base64url(Buffer.from(JSON.stringify(payload), 'utf8'));
  const signature = createHmac('sha256', key).update(body).digest('base64url');
  return `${body}.${signature}`;
};

export const decodePlayerTelemetryCursor = (
  raw: string,
  key: string,
  now = Date.now(),
): PlayerTelemetryCursor => {
  if (raw.length === 0 || raw.length > MAX_CURSOR_LENGTH) {
    throw new PlayerTelemetryValidationError();
  }
  const [body, signature, extra] = raw.split('.');
  if (body === undefined || signature === undefined || extra !== undefined) {
    throw new PlayerTelemetryValidationError();
  }
  const expected = createHmac('sha256', key).update(body).digest();
  let provided: Buffer;
  try {
    provided = Buffer.from(signature, 'base64url');
  } catch {
    throw new PlayerTelemetryValidationError();
  }
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    throw new PlayerTelemetryValidationError();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throw new PlayerTelemetryValidationError();
  }
  const result = cursorSchema.safeParse(parsed);
  if (!result.success) throw new PlayerTelemetryValidationError();
  if (result.data.issuedAt > now + 60_000 || now - result.data.issuedAt > CURSOR_TTL_MS) {
    throw new PlayerTelemetryValidationError();
  }
  return result.data;
};
