import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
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
const LABEL = 'player-telemetry-cursor-v1';
const SUBKEY = (key: string): Buffer => createHmac('sha256', key).update(LABEL).digest();

export const encodePlayerTelemetryCursor = (
  payload: PlayerTelemetryCursor,
  key: string,
): string => {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', SUBKEY(key), iv);
  cipher.setAAD(Buffer.from(LABEL, 'utf8'));
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(payload), 'utf8')),
    cipher.final(),
  ]);
  return [iv, cipher.getAuthTag(), ciphertext].map((part) => part.toString('base64url')).join('.');
};

export const decodePlayerTelemetryCursor = (
  raw: string,
  key: string,
  now = Date.now(),
): PlayerTelemetryCursor => {
  if (raw.length === 0 || raw.length > MAX_CURSOR_LENGTH) {
    throw new PlayerTelemetryValidationError();
  }
  const [ivPart, tagPart, cipherPart, extra] = raw.split('.');
  if (
    ivPart === undefined ||
    tagPart === undefined ||
    cipherPart === undefined ||
    extra !== undefined
  ) {
    throw new PlayerTelemetryValidationError();
  }
  let parsed: unknown;
  try {
    const decipher = createDecipheriv('aes-256-gcm', SUBKEY(key), Buffer.from(ivPart, 'base64url'));
    decipher.setAAD(Buffer.from(LABEL, 'utf8'));
    decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
    parsed = JSON.parse(
      Buffer.concat([
        decipher.update(Buffer.from(cipherPart, 'base64url')),
        decipher.final(),
      ]).toString('utf8'),
    );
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
