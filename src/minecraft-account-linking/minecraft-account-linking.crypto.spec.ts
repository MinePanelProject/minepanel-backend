import {
  createMinecraftBootEpoch,
  createMinecraftStepUpNonce,
  MinecraftAttemptSealer,
  minecraftVerifierAad,
  sha256Hex,
} from './minecraft-account-linking.crypto';

describe('minecraft account linking crypto contracts', () => {
  it('seals and opens a verifier bound to the exact AAD without storing plaintext', () => {
    const sealer = new MinecraftAttemptSealer();
    const aad = minecraftVerifierAad({
      bootEpoch: 7n,
      userId: 'user-1',
      attemptId: 'attempt-1',
      stateDigest: 'a'.repeat(64),
    });
    const sealed = sealer.seal('pkce-verifier-secret-value', aad);
    expect(sealed).not.toContain('pkce-verifier-secret-value');
    expect(sealer.open(sealed, aad)).toBe('pkce-verifier-secret-value');
    expect(sealer.open(sealed, `${aad}:wrong`)).toBeNull();
    const wrongBootAad = minecraftVerifierAad({
      bootEpoch: 8n,
      userId: 'user-1',
      attemptId: 'attempt-1',
      stateDigest: 'a'.repeat(64),
    });
    expect(sealer.open(sealed, wrongBootAad)).toBeNull();
    expect(sealer.open(`${sealed.slice(0, -2)}00`, aad)).toBeNull();
  });

  it('uses fresh nonces and a per-process key so restart loses access', () => {
    const first = new MinecraftAttemptSealer();
    const second = new MinecraftAttemptSealer();
    const aad = 'minecraft-link:verifier:v1:1:u:a:s';
    const sealedOne = first.seal('secret', aad);
    const sealedTwo = first.seal('secret', aad);
    expect(sealedOne).not.toBe(sealedTwo);
    expect(second.open(sealedOne, aad)).toBeNull();
  });

  it('rejects malformed sealed payloads', () => {
    const sealer = new MinecraftAttemptSealer();
    for (const bad of [
      '',
      'v1',
      'v1.x.y.z',
      'v2.' + '0'.repeat(24) + '.' + '0'.repeat(32) + '.00',
      'v1.' + 'g'.repeat(24) + '.' + '0'.repeat(32) + '.00',
    ]) {
      expect(sealer.open(bad, 'aad')).toBeNull();
    }
  });

  it('creates nonnegative boot epochs and 43-char base64url step-up nonces', () => {
    for (let index = 0; index < 10; index += 1) {
      const epoch = createMinecraftBootEpoch();
      expect(epoch >= 0n).toBe(true);
      expect(epoch <= 0x7fffffffffffffffn).toBe(true);
      const nonce = createMinecraftStepUpNonce();
      expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(sha256Hex(nonce)).toMatch(/^[0-9a-f]{64}$/u);
    }
  });
});
