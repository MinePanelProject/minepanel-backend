/* eslint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type, anti-slop/no-known-value-widening */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { modPermissionEnum } from 'src/db/schema';
import {
  ALL_OPERATIONS_FIXTURE_PENDING,
  APPROVED_CAPABILITY_EVIDENCE,
  type ApprovedCapabilityRecord,
  advertisedCapabilities,
  CAPABILITY_REGISTRY,
  CapabilityLevel,
  evaluateCapability,
  FIXTURE_PENDING_OPERATIONS,
  freezeApprovedCapabilityEvidence,
  isApprovedCapabilityRecord,
  isOperationSupported,
  isVerifiedCapabilityLevel,
  matchApprovedEvidence,
  mayExecuteOperation,
  OPERATION_METADATA,
  PLAYER_REPLY_GRAMMAR_VERSION,
  PLAYER_REPLY_TERMINATOR,
  type PlayerOperation,
  PlayerProvider,
  PlayerReplyError,
  parsePlayerReply,
  resolveCapability,
  sameProviderRuntimeProof,
  serializePlayerOperation,
  validatePlayerName,
} from './player-management';
import {
  PLAYER_MANAGEMENT_WRITES_UNSUPPORTED_WARNING,
  resolvePlayerManagementBootSnapshot,
  warnOnInvalidPlayerManagementFlags,
  warnOnUnsupportedPlayerManagementWrites,
} from './player-management.boot';
import { parsePlayerManagementFlag, readPlayerManagementConfig } from './player-management.config';

interface FixtureCase {
  operation: PlayerOperation;
  stdout: string;
  result: unknown;
  provisional?: boolean;
}

const fixture = JSON.parse(
  readFileSync(resolve(__dirname, 'fixtures/player-management-v1.json'), 'utf8'),
) as {
  version: number;
  grammarVersion: number;
  producerProof: string;
  replyWrapperSuffix: string;
  cases: FixtureCase[];
};

const bytes = (text: string): Uint8Array => Buffer.from(text, 'utf8');

describe('player name', () => {
  it('validates strict ASCII names and preserves submitted spelling', () => {
    expect(validatePlayerName('Alice_1')).toBe('Alice_1');
    for (const bad of [
      '',
      'a'.repeat(17),
      'Alice Bob',
      'Alice\n',
      'Alice;op',
      '/Alice',
      'Álice',
      'Alice\u0000',
    ]) {
      expect(() => validatePlayerName(bad)).toThrow(PlayerReplyError);
    }
  });
});

describe('operation model and exhaustive serializer', () => {
  it('serializes every operation to exact shared native commands', () => {
    const cases: [PlayerOperation, string][] = [
      [{ kind: 'roster.list' }, 'list'],
      [{ kind: 'whitelist.list' }, 'whitelist list'],
      [{ kind: 'whitelist.enable' }, 'whitelist on'],
      [{ kind: 'whitelist.disable' }, 'whitelist off'],
      [{ kind: 'whitelist.add', name: 'Alice' }, 'whitelist add Alice'],
      [{ kind: 'whitelist.remove', name: 'Alice' }, 'whitelist remove Alice'],
      [{ kind: 'op', name: 'Alice' }, 'op Alice'],
      [{ kind: 'deop', name: 'Alice' }, 'deop Alice'],
      [{ kind: 'ban', name: 'Alice' }, 'ban Alice MinePanel'],
      [{ kind: 'pardon', name: 'Alice' }, 'pardon Alice'],
      [{ kind: 'kick', name: 'Alice' }, 'kick Alice'],
    ];
    for (const [operation, command] of cases) {
      expect(serializePlayerOperation(operation)).toBe(command);
    }
    expect(OPERATION_METADATA.kick.persistence).toBe('TRANSIENT');
    expect(OPERATION_METADATA['whitelist.add'].persistence).toBe('PERSISTENT');
    expect(OPERATION_METADATA['roster.list'].operationClass).toBe('READ');
    expect(FIXTURE_PENDING_OPERATIONS).toEqual(['whitelist.enable', 'whitelist.disable', 'kick']);
    expect(() => serializePlayerOperation({ kind: 'kick', name: 'bad name' })).toThrow(
      PlayerReplyError,
    );
  });
});

describe('strict response grammar/parser fixture', () => {
  it('parses every fixture case with the pinned non-TTY LF terminator', () => {
    expect(fixture.version).toBe(2);
    expect(fixture.grammarVersion).toBe(PLAYER_REPLY_GRAMMAR_VERSION);
    expect(fixture.replyWrapperSuffix).toBe(PLAYER_REPLY_TERMINATOR);
    expect(PLAYER_REPLY_TERMINATOR).toBe('\n');
    expect(fixture.producerProof).toContain('fixture-pending');
    for (const item of fixture.cases) {
      expect(() => parsePlayerReply(item.operation, bytes(item.stdout))).toThrow(PlayerReplyError);
      expect(
        parsePlayerReply(item.operation, bytes(`${item.stdout}${fixture.replyWrapperSuffix}`)),
      ).toEqual(item.result);
      expect(() => parsePlayerReply(item.operation, bytes(`${item.stdout}\x1b[0m\n`))).toThrow(
        PlayerReplyError,
      );
      const metadata = OPERATION_METADATA[item.operation.kind];
      expect(metadata.fixturePending).toBe(true);
      expect(metadata.replyProvisional).toBe(item.provisional === true);
    }
    expect(ALL_OPERATIONS_FIXTURE_PENDING.length).toBe(11);
    for (const [kind, metadata] of Object.entries(OPERATION_METADATA)) {
      expect(metadata.fixturePending).toBe(true);
      expect(metadata.replyProvisional).toBe(FIXTURE_PENDING_OPERATIONS.includes(kind as never));
    }
  });

  it('rejects malformed, truncated, extra-line, wrong-name, duplicate, count and language outputs', () => {
    const roster: PlayerOperation = { kind: 'roster.list' };
    const add: PlayerOperation = { kind: 'whitelist.add', name: 'Alice' };
    const malformed: [PlayerOperation, string][] = [
      [roster, 'There are 1 of a max of 20 players online: Alice\ninvalid'],
      [roster, 'There are 2 of a max of 20 players online: Alice'],
      [roster, 'There are 01 of a max of 20 players online: Alice'],
      [roster, 'There are 2 of a max of 20 players online: Alice, alice'],
      [roster, 'There are 1 of a max of 21 players online: Alice, Bob'],
      [roster, 'There are 1 of a max of 0 players online: Alice'],
      [roster, 'Il y a 1 joueur'],
      [{ kind: 'whitelist.list' }, 'There are 2 whitelisted player(s): Alice'],
      [{ kind: 'whitelist.list' }, 'There are 1 whitelisted players: Alice'],
      [add, 'Added Bob to the whitelist'],
      [add, 'Added Alice to the whitelist extra'],
      [add, 'player is already whitelisted'],
      [{ kind: 'whitelist.enable' }, 'Whitelist is now turned on extra'],
      [{ kind: 'kick', name: 'Alice' }, 'Kicked Bob'],
    ];
    for (const [operation, stdout] of malformed) {
      expect(() => parsePlayerReply(operation, bytes(stdout))).toThrow(PlayerReplyError);
      expect(() => parsePlayerReply(operation, bytes(`${stdout}\n`))).toThrow(PlayerReplyError);
      expect(() => parsePlayerReply(operation, bytes(`${stdout}\x1b[0m\n`))).toThrow(
        PlayerReplyError,
      );
    }
  });

  it('rejects invalid UTF-8, BOM, CRLF, controls, ANSI, oversized stdout/raw and non-complete payloads', () => {
    const roster: PlayerOperation = { kind: 'roster.list' };
    const valid = 'There are 0 of a max of 20 players online: ';
    expect(parsePlayerReply(roster, bytes(`${valid}\n`))).toEqual({
      type: 'roster',
      count: 0,
      maxPlayers: 20,
      players: [],
    });
    expect(() => parsePlayerReply(roster, Uint8Array.from([0xff, 0xfe]))).toThrow(PlayerReplyError);
    for (const bad of [
      bytes(`\ufeff${valid}\n`),
      bytes(`${valid}\r\n`),
      bytes(`${valid}\n\n`),
      bytes(`\x1b[0m${valid}\n`),
      bytes(`${valid}\t\n`),
      bytes(`${valid}\x1b[0m\n`),
      bytes(valid),
      bytes('\n'),
      Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from(`${valid}\n`, 'utf8')]),
    ]) {
      expect(() => parsePlayerReply(roster, bad)).toThrow(PlayerReplyError);
    }
    expect(() =>
      parsePlayerReply({ kind: 'whitelist.add', name: 'Alice' }, bytes('x'.repeat(4097))),
    ).toThrow(PlayerReplyError);
    expect(() =>
      parsePlayerReply({ kind: 'whitelist.add', name: 'Alice' }, bytes(`${'x'.repeat(4096)}\n`)),
    ).toThrow(PlayerReplyError);
    expect(() =>
      parsePlayerReply({ kind: 'whitelist.add', name: 'Alice' }, bytes('x'.repeat(65537))),
    ).toThrow(PlayerReplyError);
    expect(() => parsePlayerReply(roster, bytes(''))).toThrow(PlayerReplyError);
  });
});

describe('provider capability model', () => {
  const proof = {
    artifactIdentity: 'sha256:approved-image',
    runtimeIdentity: 'java21.0.1',
    configDigest: 'a'.repeat(64),
    mode: 'ONLINE' as const,
    provenance: 'MANAGED_CONTAINER' as const,
    modifiedOrOverridden: false,
    evidenceVersion: 2 as const,
    profileSchema: 'minepanel.player-read-profile.v2' as const,
  };
  const vanilla = { provider: PlayerProvider.VANILLA, version: '1.21.1', proof };
  it('never verifies, advertises or executes synthetic fixture capability', () => {
    expect(resolveCapability(vanilla, 'roster.list')).toBe(CapabilityLevel.PROVISIONAL_UNVERIFIED);
    expect(resolveCapability(vanilla, 'whitelist.add')).toBe(CapabilityLevel.UNSUPPORTED);
    expect(advertisedCapabilities(PlayerProvider.VANILLA)).toEqual([]);
    expect(isOperationSupported(vanilla, { kind: 'roster.list' })).toBe(false);
    expect(mayExecuteOperation(vanilla, { kind: 'roster.list' })).toBe(false);
  });
  it('fails closed on missing/invalid/overridden profile proof', () => {
    expect(
      resolveCapability(
        { provider: PlayerProvider.VANILLA, version: '1.21.1' } as never,
        'roster.list',
      ),
    ).toBe(CapabilityLevel.UNSUPPORTED);
    for (const bad of [
      { ...vanilla, proof: { ...proof, configDigest: '' } },
      { ...vanilla, proof: { ...proof, artifactIdentity: '' } },
      { ...vanilla, proof: { ...proof, provenance: 'UNBOUND' as const } },
      { ...vanilla, proof: { ...proof, modifiedOrOverridden: true } },
    ]) {
      expect(resolveCapability(bad, 'roster.list')).toBe(CapabilityLevel.UNSUPPORTED);
    }
    for (const provider of [
      PlayerProvider.PAPER,
      PlayerProvider.PURPUR,
      PlayerProvider.FABRIC,
      PlayerProvider.FORGE,
      PlayerProvider.UNKNOWN,
      'OTHER',
    ]) {
      expect(resolveCapability({ provider, version: '1.21.1', proof }, 'roster.list')).toBe(
        CapabilityLevel.UNSUPPORTED,
      );
      expect(advertisedCapabilities(provider as PlayerProvider)).toEqual([]);
    }
  });
  it('marks PILOT_VERIFIED only with structured real producer evidence', () => {
    const realRecords = [
      {
        ...CAPABILITY_REGISTRY[0]!,
        level: CapabilityLevel.PILOT_VERIFIED,
        evidence: {
          source: 'REAL_PRODUCER_FIXTURE' as const,
          realProducerProof: true,
          reference: 'real-vanilla-1.21.1-fixture',
          fixtureVersion: 1,
        },
      },
    ];
    expect(evaluateCapability(vanilla, 'roster.list', realRecords)).toBe(
      CapabilityLevel.PILOT_VERIFIED,
    );
    expect(advertisedCapabilities(PlayerProvider.VANILLA, realRecords)).toEqual([
      'roster.list',
      'whitelist.list',
    ]);
    const fakeVerified = [
      { ...realRecords[0]!, evidence: { ...realRecords[0]!.evidence, realProducerProof: false } },
    ];
    expect(evaluateCapability(vanilla, 'roster.list', fakeVerified)).toBe(
      CapabilityLevel.PROVISIONAL_UNVERIFIED,
    );
    expect(advertisedCapabilities(PlayerProvider.VANILLA, fakeVerified)).toEqual([]);
  });
});

describe('exact approved evidence matching (B1 Phase 2)', () => {
  const proof = {
    artifactIdentity: `sha256:${'a'.repeat(64)}`,
    runtimeIdentity: 'vanilla-1.21.1',
    configDigest: 'b'.repeat(64),
    mode: 'ONLINE' as const,
    provenance: 'MANAGED_CONTAINER' as const,
    modifiedOrOverridden: false,
    evidenceVersion: 2 as const,
    profileSchema: 'minepanel.player-read-profile.v2' as const,
  };
  const vanilla = { provider: PlayerProvider.VANILLA, version: '1.21.1', proof };
  const approved: ApprovedCapabilityRecord = {
    provider: PlayerProvider.VANILLA,
    version: '1.21.1',
    level: CapabilityLevel.PILOT_VERIFIED,
    operations: ['roster.list', 'whitelist.list'],
    evidence: {
      source: 'REAL_PRODUCER_FIXTURE',
      realProducerProof: true,
      reference: 'real-vanilla-1.21.1-fixture',
      fixtureVersion: 1,
    },
    proof,
  };

  it('ships exactly the four reviewed real-producer records, deeply frozen', () => {
    expect(APPROVED_CAPABILITY_EVIDENCE).toHaveLength(4);
    expect(Object.isFrozen(APPROVED_CAPABILITY_EVIDENCE)).toBe(true);
    for (const record of APPROVED_CAPABILITY_EVIDENCE) {
      expect(isApprovedCapabilityRecord(record)).toBe(true);
      expect(Object.isFrozen(record)).toBe(true);
      expect(Object.isFrozen(record.operations)).toBe(true);
      expect(Object.isFrozen(record.evidence)).toBe(true);
      expect(Object.isFrozen(record.proof)).toBe(true);
      expect(record.provider).toBe(PlayerProvider.VANILLA);
      expect(record.version).toBe('1.21.1');
      expect(record.level).toBe(CapabilityLevel.PILOT_VERIFIED);
      expect(record.operations).toEqual(['roster.list', 'whitelist.list']);
      expect(record.evidence.source).toBe('REAL_PRODUCER_FIXTURE');
      expect(record.evidence.realProducerProof).toBe(true);
      expect(record.evidence.fixtureVersion).toBe(2);
      expect(record.proof.artifactIdentity).toBe(
        'sha256:efa878ddb49cf5251b2e5f2ad71b08fd2f7236c1f7907433f6697258b31d2ce4',
      );
      expect(record.proof.runtimeIdentity).toBe(
        'vanilla-1.21.1-bundler-e3bc55693e93cda0-server-c301de10f575027d',
      );
      expect(record.proof.provenance).toBe('MANAGED_CONTAINER');
      expect(record.proof.modifiedOrOverridden).toBe(false);
      expect(record.proof.evidenceVersion).toBe(2);
      expect(record.proof.profileSchema).toBe('minepanel.player-read-profile.v2');
    }
    expect(
      APPROVED_CAPABILITY_EVIDENCE.map((record) => ({
        reference: record.evidence.reference,
        mode: record.proof.mode,
        configDigest: record.proof.configDigest,
      })),
    ).toEqual([
      {
        reference: 'b21-real-capture-online-wloff-candidate',
        mode: 'ONLINE',
        configDigest: '81d59e40864ac3e8252e32ba536638e5bb26d9f8283bc5da3d5ac129a9cd19c2',
      },
      {
        reference: 'b21-real-capture-online-wlon-candidate',
        mode: 'ONLINE',
        configDigest: 'd3dc89f2631e8d023d7d8d1911c1d4044c601a06818516e87160f7d3c07e6761',
      },
      {
        reference: 'b21-real-capture-offline-wloff-candidate',
        mode: 'OFFLINE',
        configDigest: 'b9434781627333565581803c62cd1874bd78dc5775b5167a1cb376c00dfb4522',
      },
      {
        reference: 'b21-real-capture-offline-wlon-candidate',
        mode: 'OFFLINE',
        configDigest: '32cdf8fef1bb003ce2d1db1cb656d76f1d00462d5ae0a49495c11253e866aabf',
      },
    ]);
  });

  it('filters and deep-freezes approved evidence input', () => {
    expect(isApprovedCapabilityRecord(approved)).toBe(true);
    expect(isApprovedCapabilityRecord({ ...approved, extra: true })).toBe(false);
    expect(isApprovedCapabilityRecord({ ...approved, proof: { ...proof, extra: true } })).toBe(
      false,
    );
    expect(matchApprovedEvidence(vanilla, 'roster.list')).toBe(
      CapabilityLevel.PROVISIONAL_UNVERIFIED,
    );
    expect(matchApprovedEvidence(vanilla, 'roster.list', [])).toBe(CapabilityLevel.UNSUPPORTED);
    const frozen = freezeApprovedCapabilityEvidence([{ ...approved, extra: true }, approved]);
    expect(frozen).toHaveLength(1);
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(Object.isFrozen(frozen[0])).toBe(true);
    expect(Object.isFrozen(frozen[0]?.operations)).toBe(true);
    expect(Object.isFrozen(frozen[0]?.evidence)).toBe(true);
    expect(Object.isFrozen(frozen[0]?.proof)).toBe(true);
    expect(matchApprovedEvidence(vanilla, 'roster.list', frozen)).toBe(
      CapabilityLevel.PILOT_VERIFIED,
    );
  });

  it('admits only the four reviewed profiles on exact evidence match', () => {
    for (const record of APPROVED_CAPABILITY_EVIDENCE) {
      const profile = { provider: record.provider, version: record.version, proof: record.proof };
      expect(matchApprovedEvidence(profile, 'roster.list')).toBe(CapabilityLevel.PILOT_VERIFIED);
      expect(matchApprovedEvidence(profile, 'whitelist.list')).toBe(CapabilityLevel.PILOT_VERIFIED);
      expect(matchApprovedEvidence(profile, 'whitelist.add')).toBe(CapabilityLevel.UNSUPPORTED);
    }
  });

  it('rejects wrong fields and unknown providers with shipped records', () => {
    const first = APPROVED_CAPABILITY_EVIDENCE[0]!;
    const base = { provider: first.provider, version: first.version, proof: first.proof };
    for (const proofVariant of [
      { ...first.proof, artifactIdentity: `sha256:${'f'.repeat(64)}` },
      { ...first.proof, runtimeIdentity: 'vanilla-1.21.1-other' },
      { ...first.proof, configDigest: 'f'.repeat(64) },
      { ...first.proof, mode: 'OFFLINE' as const },
    ]) {
      expect(matchApprovedEvidence({ ...base, proof: proofVariant }, 'roster.list')).toBe(
        CapabilityLevel.PROVISIONAL_UNVERIFIED,
      );
    }
    expect(
      matchApprovedEvidence(
        { ...base, proof: { ...base.proof, provenance: 'UNBOUND' as const } },
        'roster.list',
      ),
    ).toBe(CapabilityLevel.UNSUPPORTED);
    expect(
      matchApprovedEvidence(
        { ...base, proof: { ...base.proof, modifiedOrOverridden: true } },
        'roster.list',
      ),
    ).toBe(CapabilityLevel.UNSUPPORTED);
    expect(
      matchApprovedEvidence(
        { ...base, proof: { ...base.proof, evidenceVersion: 1 } as never },
        'roster.list',
      ),
    ).toBe(CapabilityLevel.UNSUPPORTED);
    expect(matchApprovedEvidence({ ...base, version: '1.21.2' }, 'roster.list')).toBe(
      CapabilityLevel.UNSUPPORTED,
    );
    expect(matchApprovedEvidence({ ...base, provider: PlayerProvider.PAPER }, 'roster.list')).toBe(
      CapabilityLevel.UNSUPPORTED,
    );
    expect(
      matchApprovedEvidence({ ...base, provider: PlayerProvider.UNKNOWN }, 'roster.list'),
    ).toBe(CapabilityLevel.UNSUPPORTED);
    expect(matchApprovedEvidence({ ...base, provider: 'OTHER' }, 'roster.list')).toBe(
      CapabilityLevel.UNSUPPORTED,
    );
  });

  it('keeps public capability provisional with flags off and no advertisement', () => {
    expect(CAPABILITY_REGISTRY).toHaveLength(1);
    expect(CAPABILITY_REGISTRY[0]?.level).toBe(CapabilityLevel.PROVISIONAL_UNVERIFIED);
    expect(advertisedCapabilities(PlayerProvider.VANILLA)).toEqual([]);
    expect(readPlayerManagementConfig(new ConfigService({}))).toEqual({
      enabled: false,
      writesEnabled: false,
      warnings: [],
    });
    for (const record of APPROVED_CAPABILITY_EVIDENCE) {
      const profile = { provider: record.provider, version: record.version, proof: record.proof };
      expect(matchApprovedEvidence(profile, 'roster.list')).toBe(CapabilityLevel.PILOT_VERIFIED);
      expect(resolveCapability(profile, 'roster.list')).toBe(
        CapabilityLevel.PROVISIONAL_UNVERIFIED,
      );
      expect(isOperationSupported(profile, { kind: 'roster.list' })).toBe(false);
      expect(mayExecuteOperation(profile, { kind: 'roster.list' })).toBe(false);
    }
  });

  it('admits only an exact provider/version/operation/fingerprint match', () => {
    expect(matchApprovedEvidence(vanilla, 'roster.list', [approved])).toBe(
      CapabilityLevel.PILOT_VERIFIED,
    );
    expect(isVerifiedCapabilityLevel(CapabilityLevel.PILOT_VERIFIED)).toBe(true);
    expect(
      matchApprovedEvidence({ ...vanilla, version: '1.21.2' }, 'roster.list', [approved]),
    ).toBe(CapabilityLevel.UNSUPPORTED);
    expect(matchApprovedEvidence(vanilla, 'whitelist.add', [approved])).toBe(
      CapabilityLevel.UNSUPPORTED,
    );
    expect(
      matchApprovedEvidence({ ...vanilla, provider: PlayerProvider.PAPER }, 'roster.list', [
        approved,
      ]),
    ).toBe(CapabilityLevel.UNSUPPORTED);
  });

  it('rejects synthetic, provisional, unproven and drifted proof fingerprints', () => {
    const provisional: ApprovedCapabilityRecord = {
      ...approved,
      level: CapabilityLevel.PROVISIONAL_UNVERIFIED,
    };
    expect(matchApprovedEvidence(vanilla, 'roster.list', [provisional])).toBe(
      CapabilityLevel.PROVISIONAL_UNVERIFIED,
    );
    const synthetic: ApprovedCapabilityRecord = {
      ...approved,
      evidence: { ...approved.evidence, source: 'SYNTHETIC_FIXTURE', realProducerProof: false },
    };
    expect(matchApprovedEvidence(vanilla, 'roster.list', [synthetic])).toBe(
      CapabilityLevel.PROVISIONAL_UNVERIFIED,
    );
    for (const drifted of [
      { ...proof, artifactIdentity: `sha256:${'c'.repeat(64)}` },
      { ...proof, runtimeIdentity: 'vanilla-1.21.2' },
      { ...proof, configDigest: 'c'.repeat(64) },
      { ...proof, mode: 'OFFLINE' as const },
    ]) {
      expect(matchApprovedEvidence({ ...vanilla, proof: drifted }, 'roster.list', [approved])).toBe(
        CapabilityLevel.PROVISIONAL_UNVERIFIED,
      );
      expect(sameProviderRuntimeProof(proof, drifted)).toBe(false);
    }
    // An overridden profile proof is invalid shape: never even provisional.
    expect(
      matchApprovedEvidence(
        { ...vanilla, proof: { ...proof, modifiedOrOverridden: true } },
        'roster.list',
        [approved],
      ),
    ).toBe(CapabilityLevel.UNSUPPORTED);
    expect(sameProviderRuntimeProof(proof, { ...proof, modifiedOrOverridden: true })).toBe(false);
    expect(
      matchApprovedEvidence(
        { ...vanilla, proof: { ...proof, configDigest: 'not-hex' } },
        'roster.list',
        [approved],
      ),
    ).toBe(CapabilityLevel.UNSUPPORTED);
  });
});

describe('boot-only flags', () => {
  it('resolves exact boot flags with warnings and writes dependent on main', () => {
    const read = (values: Record<string, string | undefined>) =>
      readPlayerManagementConfig(new ConfigService(values));
    expect(read({})).toEqual({ enabled: false, writesEnabled: false, warnings: [] });
    expect(
      read({
        SERVER_PLAYER_MANAGEMENT_ENABLED: 'false',
        SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED: 'true',
      }),
    ).toEqual({
      enabled: false,
      writesEnabled: false,
      warnings: [],
    });
    expect(
      read({
        SERVER_PLAYER_MANAGEMENT_ENABLED: 'true',
        SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED: 'false',
      }),
    ).toEqual({
      enabled: true,
      writesEnabled: false,
      warnings: [],
    });
    expect(
      read({
        SERVER_PLAYER_MANAGEMENT_ENABLED: 'true',
        SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED: 'true',
      }),
    ).toEqual({
      enabled: true,
      writesEnabled: true,
      warnings: [],
    });
    const invalid = read({
      SERVER_PLAYER_MANAGEMENT_ENABLED: 'yes',
      SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED: 'TRUE',
    });
    expect(invalid.enabled).toBe(false);
    expect(invalid.writesEnabled).toBe(false);
    expect(invalid.warnings).toHaveLength(2);
    expect(parsePlayerManagementFlag('X', 'TRUE').warning).toContain('X is invalid');
  });

  it('emits static boot warnings for invalid flags', () => {
    const warnings: string[] = [];
    warnOnInvalidPlayerManagementFlags(
      new ConfigService({ SERVER_PLAYER_MANAGEMENT_ENABLED: 'invalid' }),
      {
        warn: (message: string) => warnings.push(message),
      },
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('SERVER_PLAYER_MANAGEMENT_ENABLED is invalid');
    warnings.length = 0;
    warnOnInvalidPlayerManagementFlags(
      new ConfigService({ SERVER_PLAYER_MANAGEMENT_ENABLED: 'true' }),
      {
        warn: (message: string) => warnings.push(message),
      },
    );
    expect(warnings).toEqual([]);
  });

  it('resolves the boot snapshot once and warns once for raw writes enabled', () => {
    const snapshot = resolvePlayerManagementBootSnapshot(
      new ConfigService({
        SERVER_PLAYER_MANAGEMENT_ENABLED: 'true',
        SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED: 'true',
      }),
    );
    expect(snapshot).toEqual({
      enabled: true,
      writesRequested: true,
      warnings: [],
    });
    const warnings: string[] = [];
    warnOnUnsupportedPlayerManagementWrites(snapshot, {
      warn: (message: string) => warnings.push(message),
    });
    expect(warnings).toEqual([PLAYER_MANAGEMENT_WRITES_UNSUPPORTED_WARNING]);
    warnings.length = 0;
    warnOnUnsupportedPlayerManagementWrites(
      resolvePlayerManagementBootSnapshot(
        new ConfigService({ SERVER_PLAYER_MANAGEMENT_ENABLED: 'false' }),
      ),
      { warn: (message: string) => warnings.push(message) },
    );
    expect(warnings).toEqual([]);
  });

  it('exposes the four new mod permissions without adding implicit grants', () => {
    const permissions = modPermissionEnum.enumValues;
    for (const permission of [
      'SERVER_PLAYER_ROSTER_READ',
      'SERVER_PLAYER_BAN',
      'SERVER_PLAYER_PARDON',
      'SERVER_PLAYER_KICK',
    ]) {
      expect(permissions).toContain(permission);
      expect(permission).not.toBe('WHITELIST_MANAGEMENT');
    }
  });
});
