import {
  asciiFoldOfflineName,
  isCanonicalId,
  isOfflinePlayerName,
  offlinePlayerUuid,
} from './offline-player-linking.identity';

describe('offline player identity derivation', () => {
  it('matches upstream Java UUID.nameUUIDFromBytes vectors', () => {
    expect(offlinePlayerUuid('Notch')).toBe('b50ad385-829d-3141-a216-7e7d7539ba7f');
    expect(offlinePlayerUuid('jeb_')).toBe('a762f560-4fce-3236-812a-b80efff0b62b');
    expect(offlinePlayerUuid('Steve')).toBe('5627dd98-e6be-3c21-b8a8-e92344183641');
    expect(offlinePlayerUuid('0123456789abcdef')).toBe('543aeb80-2772-36a8-be63-9a650fb23c64');
  });

  it('derives distinct UUIDs for exact-case twins and returns lowercase v3', () => {
    expect(offlinePlayerUuid('Alice')).toBe('10920508-d5d8-3eed-93d2-92f193afe7d7');
    expect(offlinePlayerUuid('alice')).toBe('40f5db53-a47a-33ee-b1f6-db0e20deded4');
    expect(offlinePlayerUuid('Alice')).not.toBe(offlinePlayerUuid('alice'));
    expect(offlinePlayerUuid('Alice')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-3[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
  });

  it('folds ASCII case only for the reservation guard', () => {
    expect(asciiFoldOfflineName('Alice')).toBe('alice');
    expect(asciiFoldOfflineName('ALICE')).toBe('alice');
    expect(asciiFoldOfflineName('alice')).toBe('alice');
    expect(asciiFoldOfflineName('a_B9')).toBe('a_b9');
  });

  it('accepts only whole ASCII Java names without trimming or Unicode', () => {
    expect(isOfflinePlayerName('abc')).toBe(true);
    expect(isOfflinePlayerName('0123456789abcdef')).toBe(true);
    expect(isOfflinePlayerName('a_b')).toBe(true);
    for (const invalid of [
      'ab',
      'a'.repeat(17),
      'Alice ',
      ' Alice',
      'Alice\n',
      'Älice',
      'alice-bob',
      'alice.bob',
      '',
      42,
      null,
      undefined,
      ['Alice'],
    ]) {
      expect(isOfflinePlayerName(invalid)).toBe(false);
    }
  });

  it('accepts only canonical lowercase hyphenated ids', () => {
    expect(isCanonicalId('11111111-1111-4111-8111-111111111111')).toBe(true);
    for (const invalid of [
      '11111111-1111-4111-8111-11111111111A',
      '11111111111141118111111111111111',
      '11111111-1111-4111-8111-11111111111',
      ' 11111111-1111-4111-8111-111111111111',
      '',
      42,
      null,
    ]) {
      expect(isCanonicalId(invalid)).toBe(false);
    }
  });
});
