import crypto from 'node:crypto';

export const createOfflinePlayerBootEpoch = (): bigint => {
  const bytes = crypto.randomBytes(8);
  return bytes.readBigUInt64BE(0) & 0x7fffffffffffffffn;
};

export const createOfflineStepUpNonce = (): string => crypto.randomBytes(32).toString('base64url');

export const sha256Hex = (value: string): string =>
  crypto.createHash('sha256').update(value, 'utf8').digest('hex');
