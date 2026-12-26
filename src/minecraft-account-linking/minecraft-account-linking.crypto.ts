import crypto from 'node:crypto';

export const createMinecraftBootEpoch = (): bigint => {
  const bytes = crypto.randomBytes(8);
  return bytes.readBigUInt64BE(0) & 0x7fffffffffffffffn;
};

export const createMinecraftStepUpNonce = (): string =>
  crypto.randomBytes(32).toString('base64url');

export const createMinecraftState = (): string => crypto.randomBytes(32).toString('base64url');

export const createMinecraftPkceVerifier = (): string =>
  crypto.randomBytes(32).toString('base64url');

export const minecraftPkceChallenge = (verifier: string): string =>
  crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');

export const createMinecraftReceipt = (): string => crypto.randomBytes(32).toString('base64url');

export const sha256Hex = (value: string): string =>
  crypto.createHash('sha256').update(value, 'utf8').digest('hex');

export const minecraftVerifierAad = (input: {
  readonly bootEpoch: bigint;
  readonly userId: string;
  readonly attemptId: string;
  readonly stateDigest: string;
}): string =>
  `minecraft-link:verifier:v1:${input.bootEpoch.toString()}:${input.userId}:${input.attemptId}:${input.stateDigest}`;

const SEALED_PREFIX = 'v1';
const IV_HEX_LENGTH = 24;
const TAG_HEX_LENGTH = 32;
const HEX_PATTERN = /^[0-9a-f]+$/u;

/**
 * Process-local AES-256-GCM sealer for a temporary PKCE verifier. The key is
 * generated at process start and never persisted, so a restart invalidates
 * every pending attempt.
 */
export class MinecraftAttemptSealer {
  private readonly key: Buffer = crypto.randomBytes(32);

  seal(plaintext: string, aad: string): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${SEALED_PREFIX}.${iv.toString('hex')}.${tag.toString('hex')}.${ciphertext.toString('hex')}`;
  }

  open(sealed: string, aad: string): string | null {
    const parts = sealed.split('.');
    if (parts.length !== 4) return null;
    const [prefix, ivHex, tagHex, cipherHex] = parts;
    if (prefix !== SEALED_PREFIX) return null;
    if (ivHex === undefined || tagHex === undefined || cipherHex === undefined) return null;
    if (ivHex.length !== IV_HEX_LENGTH || tagHex.length !== TAG_HEX_LENGTH) return null;
    if (!HEX_PATTERN.test(ivHex) || !HEX_PATTERN.test(tagHex) || !HEX_PATTERN.test(cipherHex)) {
      return null;
    }
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, Buffer.from(ivHex, 'hex'));
      decipher.setAAD(Buffer.from(aad, 'utf8'));
      decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
      return Buffer.concat([
        decipher.update(Buffer.from(cipherHex, 'hex')),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      return null;
    }
  }
}
