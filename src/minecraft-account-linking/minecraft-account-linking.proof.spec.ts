import {
  isCanonicalUuid,
  isValidJavaName,
  normalizeJavaUuid,
  normalizeLegacyUuid,
  parseGoogleChallengeRequest,
  parseStepUpProof,
  parseUnlinkRequest,
  totpPresenceMatches,
} from './minecraft-account-linking.proof';

const LINK_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const ATTEMPT_ID = '22222222-2222-4222-8222-222222222222';

describe('minecraft account linking proof contracts', () => {
  it('canonicalizes compact and hyphenated Java UUIDs and rejects malformed values', () => {
    expect(normalizeJavaUuid('0123456789ABCDEF0123456789abcdef')).toBe(
      '01234567-89ab-cdef-0123-456789abcdef',
    );
    expect(normalizeJavaUuid('01234567-89AB-CDEF-0123-456789ABCDEF')).toBe(
      '01234567-89ab-cdef-0123-456789abcdef',
    );
    for (const bad of [
      '',
      '01234567-89ab-cdef-0123-456789abcde',
      '01234567-89ab-cdef-0123-456789abcdeff',
      'g1234567-89ab-cdef-0123-456789abcdef',
      ' 01234567-89ab-cdef-0123-456789abcdef',
      null,
      123,
    ]) {
      expect(normalizeJavaUuid(bad)).toBeNull();
    }
    expect(normalizeLegacyUuid('01234567-89AB-CDEF-0123-456789ABCDEF')).toBe(
      '01234567-89ab-cdef-0123-456789abcdef',
    );
    expect(normalizeLegacyUuid('Steve')).toBeNull();
    expect(isCanonicalUuid('01234567-89ab-cdef-0123-456789abcdef')).toBe(true);
    expect(isCanonicalUuid('01234567-89AB-CDEF-0123-456789ABCDEF')).toBe(false);
  });

  it('validates Java names and TOTP field rules', () => {
    expect(isValidJavaName('Steve_123')).toBe(true);
    for (const bad of ['ab', 'a'.repeat(17), 'Steve Bob', 'Stève', 'Steve\n']) {
      expect(isValidJavaName(bad)).toBe(false);
    }
    const proof = parseStepUpProof({ kind: 'password', password: 'secret', totp: '123456' });
    expect(proof).not.toBeNull();
    if (proof === null) throw new Error('expected proof');
    expect(totpPresenceMatches(proof, true)).toBe(true);
    expect(totpPresenceMatches(proof, false)).toBe(false);
    expect(totpPresenceMatches({ kind: 'password', password: 'secret' }, false)).toBe(true);
  });

  it('parses exact proof objects and enforces byte caps', () => {
    expect(parseStepUpProof({ kind: 'password', password: 'a'.repeat(72) })).not.toBeNull();
    expect(parseStepUpProof({ kind: 'password', password: 'é'.repeat(37) })).toBeNull();
    expect(parseStepUpProof({ kind: 'password', password: 'a', extra: true })).toBeNull();
    expect(parseStepUpProof({ kind: 'password', password: 'a', totp: '12345' })).toBeNull();
    expect(parseStepUpProof({ kind: 'password', password: 'a', totp: 'abcdef' })).toBeNull();
    expect(parseStepUpProof({ kind: 'password', password: 'a', totp: '١٢٣٤٥٦' })).toBeNull();
    expect(parseStepUpProof({ kind: 'password', password: '' })).toBeNull();
    expect(parseStepUpProof({ kind: 'password' })).toBeNull();
    expect(parseStepUpProof({ kind: 'google', credential: 'x'.repeat(12 * 1024) })).not.toBeNull();
    expect(parseStepUpProof({ kind: 'google', credential: 'x'.repeat(12 * 1024 + 1) })).toBeNull();
    expect(parseStepUpProof({ kind: 'google', credential: 'abc', password: 'x' })).toBeNull();
    expect(parseStepUpProof({ kind: 'microsoft', credential: 'abc' })).toBeNull();
    expect(parseStepUpProof(null)).toBeNull();
    expect(parseStepUpProof([])).toBeNull();
  });

  it('parses exact unlink requests', () => {
    const valid = parseUnlinkRequest({
      expectedLinkId: LINK_ID,
      proof: { kind: 'google', credential: 'credential', totp: '123456' },
    });
    expect(valid).toEqual({
      expectedLinkId: LINK_ID,
      proof: { kind: 'google', credential: 'credential', totp: '123456' },
    });
    expect(parseUnlinkRequest({ expectedLinkId: LINK_ID, proof: null })).toBeNull();
    expect(
      parseUnlinkRequest({
        expectedLinkId: LINK_ID,
        proof: { kind: 'password', password: 'x' },
        extra: 1,
      }),
    ).toBeNull();
    expect(
      parseUnlinkRequest({
        expectedLinkId: 'not-a-uuid',
        proof: { kind: 'password', password: 'x' },
      }),
    ).toBeNull();
    expect(
      parseUnlinkRequest({
        expectedLinkId: LINK_ID.toUpperCase(),
        proof: { kind: 'password', password: 'x' },
      }),
    ).toBeNull();
    expect(parseUnlinkRequest({ expectedLinkId: LINK_ID, proof: undefined })).toBeNull();
  });

  it('parses exact Google challenge requests', () => {
    expect(parseGoogleChallengeRequest({ action: 'unlink', expectedLinkId: LINK_ID })).toEqual({
      action: 'unlink',
      expectedLinkId: LINK_ID,
    });
    expect(
      parseGoogleChallengeRequest({
        action: 'confirm',
        attemptId: ATTEMPT_ID,
        receipt: 'abc_DEF-123',
      }),
    ).toEqual({ action: 'confirm', attemptId: ATTEMPT_ID, receipt: 'abc_DEF-123' });
    expect(parseGoogleChallengeRequest({ action: 'confirm', attemptId: ATTEMPT_ID })).toBeNull();
    expect(
      parseGoogleChallengeRequest({
        action: 'confirm',
        attemptId: ATTEMPT_ID,
        receipt: 'r'.repeat(513),
      }),
    ).toBeNull();
    expect(
      parseGoogleChallengeRequest({ action: 'unlink', expectedLinkId: LINK_ID, extra: 'x' }),
    ).toBeNull();
    expect(parseGoogleChallengeRequest({ action: 'other' })).toBeNull();
  });
});
