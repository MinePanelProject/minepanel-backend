import {
  OFFLINE_PLAYER_LINKING_CLAIMS_ENABLED_ENV,
  OFFLINE_PLAYER_LINKING_ENABLED_ENV,
  OFFLINE_PLAYER_LINKING_SERVER_IDS_ENV,
  parseOfflinePlayerLinkingFlag,
  parseOfflinePlayerLinkingServerIds,
  resolveOfflinePlayerLinkingBootSnapshot,
} from './offline-player-linking.config';

const SERVER_A = '11111111-1111-4111-8111-111111111111';
const SERVER_B = 'abcdefab-cdef-4def-8def-abcdefabcdef';

const env = (values: Record<string, string | undefined>) => ({
  get: (key: string): string | undefined => values[key],
});

describe('offline player linking boot config', () => {
  it('parses only exact true/false flags and defaults off', () => {
    expect(parseOfflinePlayerLinkingFlag('X', undefined)).toEqual({ value: false, warning: null });
    expect(parseOfflinePlayerLinkingFlag('X', '')).toEqual({ value: false, warning: null });
    expect(parseOfflinePlayerLinkingFlag('X', 'false')).toEqual({ value: false, warning: null });
    expect(parseOfflinePlayerLinkingFlag('X', 'true')).toEqual({ value: true, warning: null });
    for (const raw of ['TRUE', '1', ' true', 'yes', 'on']) {
      const parsed = parseOfflinePlayerLinkingFlag('X', raw);
      expect(parsed.value).toBe(false);
      expect(parsed.warning).toContain('must be exactly "true" or "false"');
    }
  });

  it('validates the canonical server allowlist strictly', () => {
    expect(parseOfflinePlayerLinkingServerIds(undefined)).toEqual({
      valid: true,
      value: [],
      warning: null,
    });
    expect(parseOfflinePlayerLinkingServerIds(`${SERVER_A},${SERVER_B}`)).toEqual({
      valid: true,
      value: [SERVER_A, SERVER_B],
      warning: null,
    });
    for (const raw of [
      `${SERVER_A},`,
      `,${SERVER_A}`,
      `${SERVER_A},${SERVER_A}`,
      `${SERVER_A}, ${SERVER_B}`,
      SERVER_B.toUpperCase(),
      'not-a-uuid',
      `${SERVER_A},${'x'.repeat(8)}`,
    ]) {
      const parsed = parseOfflinePlayerLinkingServerIds(raw);
      expect(parsed.valid).toBe(false);
      expect(parsed.value).toEqual([]);
      expect(parsed.warning).toContain(OFFLINE_PLAYER_LINKING_SERVER_IDS_ENV);
    }
    const many = Array.from({ length: 33 }, (_, index) => {
      const hex = index.toString(16).padStart(12, '0');
      return `11111111-1111-4111-8111-${hex}`;
    }).join(',');
    expect(parseOfflinePlayerLinkingServerIds(many).valid).toBe(false);
    const max = Array.from({ length: 32 }, (_, index) => {
      const hex = index.toString(16).padStart(12, '0');
      return `11111111-1111-4111-8111-${hex}`;
    }).join(',');
    expect(parseOfflinePlayerLinkingServerIds(max).valid).toBe(true);
  });

  it('defaults everything off and immutable for an empty environment', () => {
    const snapshot = resolveOfflinePlayerLinkingBootSnapshot(env({}));
    expect(snapshot.enabled).toBe(false);
    expect(snapshot.claimsEnabled).toBe(false);
    expect(snapshot.claimsRequested).toBe(false);
    expect(snapshot.serverIds).toEqual([]);
    expect(snapshot.warnings).toEqual([]);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.serverIds)).toBe(true);
    expect(Object.isFrozen(snapshot.warnings)).toBe(true);
  });

  it('derives effective intake from master, claims flag and a usable allowlist', () => {
    const on = resolveOfflinePlayerLinkingBootSnapshot(
      env({
        [OFFLINE_PLAYER_LINKING_ENABLED_ENV]: 'true',
        [OFFLINE_PLAYER_LINKING_CLAIMS_ENABLED_ENV]: 'true',
        [OFFLINE_PLAYER_LINKING_SERVER_IDS_ENV]: SERVER_A,
      }),
    );
    expect(on.enabled).toBe(true);
    expect(on.claimsEnabled).toBe(true);
    expect(on.serverIds).toEqual([SERVER_A]);

    const noAllowlist = resolveOfflinePlayerLinkingBootSnapshot(
      env({
        [OFFLINE_PLAYER_LINKING_ENABLED_ENV]: 'true',
        [OFFLINE_PLAYER_LINKING_CLAIMS_ENABLED_ENV]: 'true',
      }),
    );
    expect(noAllowlist.enabled).toBe(true);
    expect(noAllowlist.claimsEnabled).toBe(false);
    expect(noAllowlist.warnings).toHaveLength(1);

    const invalidAllowlist = resolveOfflinePlayerLinkingBootSnapshot(
      env({
        [OFFLINE_PLAYER_LINKING_ENABLED_ENV]: 'true',
        [OFFLINE_PLAYER_LINKING_CLAIMS_ENABLED_ENV]: 'true',
        [OFFLINE_PLAYER_LINKING_SERVER_IDS_ENV]: 'bogus',
      }),
    );
    expect(invalidAllowlist.enabled).toBe(true);
    expect(invalidAllowlist.claimsEnabled).toBe(false);
    expect(invalidAllowlist.serverIds).toEqual([]);
    expect(invalidAllowlist.warnings.join(' ')).toContain(OFFLINE_PLAYER_LINKING_SERVER_IDS_ENV);

    const claimsWithoutMaster = resolveOfflinePlayerLinkingBootSnapshot(
      env({
        [OFFLINE_PLAYER_LINKING_CLAIMS_ENABLED_ENV]: 'true',
        [OFFLINE_PLAYER_LINKING_SERVER_IDS_ENV]: SERVER_A,
      }),
    );
    expect(claimsWithoutMaster.enabled).toBe(false);
    expect(claimsWithoutMaster.claimsEnabled).toBe(false);

    const invalidMaster = resolveOfflinePlayerLinkingBootSnapshot(
      env({
        [OFFLINE_PLAYER_LINKING_ENABLED_ENV]: 'yes',
        [OFFLINE_PLAYER_LINKING_CLAIMS_ENABLED_ENV]: 'true',
        [OFFLINE_PLAYER_LINKING_SERVER_IDS_ENV]: SERVER_A,
      }),
    );
    expect(invalidMaster.enabled).toBe(false);
    expect(invalidMaster.claimsEnabled).toBe(false);
    expect(invalidMaster.warnings.join(' ')).toContain(OFFLINE_PLAYER_LINKING_ENABLED_ENV);
  });
});
