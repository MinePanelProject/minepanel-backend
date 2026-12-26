/* eslint-disable anti-slop/no-runtime-typeof */
import {
  MAX_PROOF_CREDENTIAL_BYTES,
  parseConfirmRequest,
  parsePrepareRequest,
  parseStepUpProof,
  TOTP_PATTERN,
} from './offline-player-linking.proof';

const LINK_ID = 'aaaaaaa1-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const SERVER_ID = 'abcdefab-cdef-4def-8def-abcdefabcdef';
const INTENT_ID = 'bbbbbbb1-bbbb-4bbb-8bbb-bbbbbbbbbbb1';

describe('offline player linking request parsing', () => {
  it('accepts only the three exact prepare shapes', () => {
    expect(parsePrepareRequest({ action: 'link', serverId: SERVER_ID, name: 'Alice' })).toEqual({
      action: 'link',
      serverId: SERVER_ID,
      name: 'Alice',
    });
    expect(parsePrepareRequest({ action: 'rename', linkId: LINK_ID, name: 'Alice' })).toEqual({
      action: 'rename',
      linkId: LINK_ID,
      name: 'Alice',
    });
    expect(parsePrepareRequest({ action: 'unlink', linkId: LINK_ID })).toEqual({
      action: 'unlink',
      linkId: LINK_ID,
    });
  });

  it('rejects extra fields, UUID overrides and malformed values', () => {
    const rejected: unknown[] = [
      null,
      [],
      'link',
      {},
      { action: 'link', serverId: SERVER_ID, name: 'Alice', offlineUuid: LINK_ID },
      { action: 'link', serverId: SERVER_ID, name: 'Alice', userId: 'x' },
      { action: 'link', serverId: SERVER_ID },
      { action: 'link', linkId: LINK_ID, name: 'Alice' },
      { action: 'link', serverId: SERVER_ID.toUpperCase(), name: 'Alice' },
      { action: 'link', serverId: SERVER_ID, name: 'Alice\n' },
      { action: 'link', serverId: SERVER_ID, name: 'Al' },
      { action: 'link', serverId: SERVER_ID, name: 'Älice' },
      { action: 'rename', linkId: 'nope', name: 'Alice' },
      { action: 'rename', linkId: LINK_ID },
      { action: 'unlink', linkId: LINK_ID, name: 'Alice' },
      { action: 'unlink', serverId: SERVER_ID, linkId: LINK_ID },
      { action: 'delete', linkId: LINK_ID },
      { action: 'link', serverId: `${SERVER_ID} `, name: 'Alice' },
    ];
    for (const candidate of rejected) expect(parsePrepareRequest(candidate)).toBeNull();
  });

  it('accepts only exact confirm shapes with a bounded proof', () => {
    expect(
      parseConfirmRequest({
        intentId: INTENT_ID,
        proof: { kind: 'password', password: 'secret' },
      }),
    ).toEqual({ intentId: INTENT_ID, proof: { kind: 'password', password: 'secret' } });
    expect(
      parseConfirmRequest({
        intentId: INTENT_ID,
        proof: { kind: 'google', credential: 'token', totp: '123456' },
      }),
    ).toEqual({
      intentId: INTENT_ID,
      proof: { kind: 'google', credential: 'token', totp: '123456' },
    });
  });

  it('rejects extra intent/proof fields, wrong TOTP and oversized credentials', () => {
    const proof = { kind: 'password', password: 'secret' };
    const rejected: unknown[] = [
      { intentId: INTENT_ID, proof, name: 'Alice' },
      { intentId: INTENT_ID, proof, serverId: SERVER_ID },
      { intentId: INTENT_ID.toUpperCase(), proof },
      { intentId: INTENT_ID },
      { intentId: INTENT_ID, proof: null },
      { intentId: INTENT_ID, proof: { kind: 'password', password: 'secret', extra: 1 } },
      { intentId: INTENT_ID, proof: { kind: 'password', password: '' } },
      { intentId: INTENT_ID, proof: { kind: 'password', password: 'x'.repeat(73) } },
      { intentId: INTENT_ID, proof: { kind: 'password', password: 'secret', totp: '12345' } },
      { intentId: INTENT_ID, proof: { kind: 'password', password: 'secret', totp: '1234567' } },
      { intentId: INTENT_ID, proof: { kind: 'password', password: 'secret', totp: 123456 } },
      { intentId: INTENT_ID, proof: { kind: 'google', credential: '' } },
      { intentId: INTENT_ID, proof: { kind: 'google', credential: 'x', totp: 'x' } },
      { intentId: INTENT_ID, proof: { kind: 'token', credential: 'x' } },
      { intentId: INTENT_ID, proof: { kind: 'password', password: 'secret', totp: null } },
    ];
    for (const candidate of rejected) expect(parseConfirmRequest(candidate)).toBeNull();
    expect(TOTP_PATTERN.test('123456')).toBe(true);
  });

  it('caps the Google credential at 12 KiB and the password at 72 UTF-8 bytes', () => {
    expect(MAX_PROOF_CREDENTIAL_BYTES).toBe(12 * 1024);
    expect(
      parseStepUpProof({ kind: 'google', credential: 'x'.repeat(MAX_PROOF_CREDENTIAL_BYTES) }),
    ).not.toBeNull();
    expect(
      parseStepUpProof({ kind: 'google', credential: 'x'.repeat(MAX_PROOF_CREDENTIAL_BYTES + 1) }),
    ).toBeNull();
    expect(parseStepUpProof({ kind: 'password', password: 'é'.repeat(36) })).not.toBeNull();
    expect(parseStepUpProof({ kind: 'password', password: 'é'.repeat(37) })).toBeNull();
  });
});
