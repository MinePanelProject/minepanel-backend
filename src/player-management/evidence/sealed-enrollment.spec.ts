/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */

import { createSealedEnrollmentRegistryForTests } from '../../../test/support/enrollment-registry-fixture';
import {
  FIXTURE_APPROVED_AT_MS,
  makeSealedEnrollmentInput,
  makeSealedRegistryFor,
} from '../../../test/support/player-read-enrollment-fixture';
import * as sealedEnrollmentModule from './sealed-enrollment';
import {
  captureSealedEnrollment,
  isSealedEnrollmentRegistryEmpty,
  listSealedEnrollmentHandles,
  parseSealedEnrollmentInputV1,
  readSealedEnrollment,
  SEALED_ENROLLMENT_REGISTRY,
  type SealedEnrollmentCapture,
  type SealedEnrollmentInputV1,
  sameSealedEnrollmentCapture,
  sealedEnrollmentHandleCount,
  validateSealedEnrollmentCapture,
} from './sealed-enrollment';
import {
  SEALED_ENROLLMENT_GENERATED_SCHEMA,
  SEALED_ENROLLMENT_INPUTS,
} from './sealed-enrollment.generated';

const SERVER_ID = '11111111-1111-4111-8111-111111111111';
const CONTAINER_ID = 'a'.repeat(64);
const STARTED_AT = '2026-01-01T00:00:00.000000000Z';
const IMAGE_ID = `sha256:${'a'.repeat(64)}`;
const APPROVED_AT = 1_000_000;
const EXPIRES_AT = 1_060_000;

const fixtureInput = (
  overrides: Partial<Parameters<typeof makeSealedEnrollmentInput>[0]> = {},
): SealedEnrollmentInputV1 =>
  makeSealedEnrollmentInput({
    serverId: SERVER_ID,
    containerId: CONTAINER_ID,
    startedAt: STARTED_AT,
    imageId: IMAGE_ID,
    approvedAtEpochMs: APPROVED_AT,
    expiresAtEpochMs: EXPIRES_AT,
    ...overrides,
  });

const captureFor = (
  input: SealedEnrollmentInputV1,
  wall: number = APPROVED_AT + 1_000,
  mono: number = 5_000,
): {
  capture: SealedEnrollmentCapture;
  registry: ReturnType<typeof makeSealedRegistryFor>['registry'];
  validate: (wall: unknown, mono: unknown) => unknown;
} => {
  const { registry, handle } = makeSealedRegistryFor(input);
  const captured = captureSealedEnrollment(registry, handle, 'roster.list', wall, mono);
  if (!captured.ok) throw new Error(`capture failed: ${captured.reason}`);
  return {
    capture: captured.capture,
    registry,
    validate: (nextWall: unknown, nextMono: unknown) =>
      validateSealedEnrollmentCapture(registry, captured.capture, nextWall, nextMono),
  };
};

describe('sealed enrollment build seam (normal build)', () => {
  it('ships an empty frozen generated input and registry with no production enrollment', () => {
    expect(SEALED_ENROLLMENT_GENERATED_SCHEMA).toBe('minepanel.sealed-enrollment.generated.v1');
    expect(SEALED_ENROLLMENT_INPUTS).toEqual([]);
    expect(Object.isFrozen(SEALED_ENROLLMENT_INPUTS)).toBe(true);
    expect(isSealedEnrollmentRegistryEmpty(SEALED_ENROLLMENT_REGISTRY)).toBe(true);
    expect(sealedEnrollmentHandleCount(SEALED_ENROLLMENT_REGISTRY)).toBe(0);
    expect(listSealedEnrollmentHandles(SEALED_ENROLLMENT_REGISTRY)).toEqual([]);
    expect(Object.isFrozen(listSealedEnrollmentHandles(SEALED_ENROLLMENT_REGISTRY))).toBe(true);
    expect(
      readSealedEnrollment(SEALED_ENROLLMENT_REGISTRY, { kind: 'sealed-enrollment-handle-v1' }),
    ).toBeNull();
  });

  it('ignores environment overrides and refuses untrusted input shapes', () => {
    process.env.SERVER_PLAYER_MANAGEMENT_ENABLED = 'true';
    process.env.SEALED_ENROLLMENT_INPUTS = JSON.stringify([fixtureInput()]);
    process.env.PLAYER_READ_SEALED_ENROLLMENT = JSON.stringify([fixtureInput()]);
    try {
      expect(SEALED_ENROLLMENT_INPUTS).toEqual([]);
      expect(isSealedEnrollmentRegistryEmpty(SEALED_ENROLLMENT_REGISTRY)).toBe(true);
      for (const bad of [undefined, null, {}, 'input', fixtureInput()]) {
        const registry = createSealedEnrollmentRegistryForTests(bad);
        expect(isSealedEnrollmentRegistryEmpty(registry)).toBe(true);
        expect(sealedEnrollmentHandleCount(registry)).toBe(0);
      }
    } finally {
      delete process.env.SERVER_PLAYER_MANAGEMENT_ENABLED;
      delete process.env.SEALED_ENROLLMENT_INPUTS;
      delete process.env.PLAYER_READ_SEALED_ENROLLMENT;
    }
  });
});

describe('sealed enrollment validation and registry', () => {
  it('validates and deep-freezes one closed non-secret enrollment record', () => {
    const input = fixtureInput();
    const parsed = parseSealedEnrollmentInputV1(input);
    expect(parsed).not.toBeNull();
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed?.portableProfile)).toBe(true);
    expect(Object.isFrozen(parsed?.operations)).toBe(true);
    expect(Object.isFrozen(parsed?.operations[0])).toBe(true);
    expect(JSON.stringify(parsed)).not.toMatch(/rconPassword|SECRET_VALUE/i);
    const { registry, handle } = makeSealedRegistryFor(input);
    expect(Object.isFrozen(registry)).toBe(true);
    expect(readSealedEnrollment(registry, handle)).toEqual(parsed);
    expect(readSealedEnrollment(registry, { ...handle })).toBeNull();
    expect(parseSealedEnrollmentInputV1({ ...input, rconPassword: 'SECRET_VALUE' })).toBeNull();
    expect(parseSealedEnrollmentInputV1({ ...input, env: [] })).toBeNull();
    expect(
      parseSealedEnrollmentInputV1({
        ...input,
        portableProfile: { ...input.portableProfile, extra: true },
      }),
    ).toBeNull();
  });

  it('rejects invalid schema, window, identity, operation, secret and digest fields', () => {
    const input = fixtureInput();
    const mutations: Array<Record<string, unknown>> = [
      { schema: 'minepanel.sealed-enrollment.v2' },
      { enrollmentId: '' },
      { enrollmentId: 'bad id' },
      { enrollmentRevision: 'bad revision' },
      { approvedAtEpochMs: APPROVED_AT + 0.5 },
      { approvedAtEpochMs: 0 },
      { expiresAtEpochMs: APPROVED_AT },
      { expiresAtEpochMs: APPROVED_AT + 24 * 60 * 60 * 1000 + 1 },
      { serverId: '11111111-1111-4111-8111-11111111111A' },
      { containerId: 'a'.repeat(63) },
      { startedAt: '2026-01-01T00:00:00.000Z' },
      { imageId: 'sha256:short' },
      { runtimeConfigDigest: 'z'.repeat(64) },
      { profileConfigDigest: 'a'.repeat(64) },
      { startupEnvelopeDigest: 'short' },
      { profileRevision: '' },
      { artifactRuntimeIdentity: 'bad identity' },
      { provider: 'PAPER' },
      { gameVersion: '1.21.2' },
      { platform: 'linux/amd64' },
      { onlineMode: false },
      { operations: [] },
      {
        operations: [
          { operation: 'roster.list', evidenceRevision: 'rev-1' },
          { operation: 'roster.list', evidenceRevision: 'rev-2' },
        ],
      },
      { operations: [{ operation: 'kick', evidenceRevision: 'rev-1' }] },
      { operations: [{ operation: 'roster.list', evidenceRevision: 'rev-1', extra: true }] },
      { rconPassword: 'SECRET_VALUE' },
      { extra: true },
    ];
    for (const mutation of mutations) {
      const parsed = parseSealedEnrollmentInputV1({ ...input, ...mutation });
      if (parsed !== null) {
        throw new Error(`unexpectedly accepted mutation: ${JSON.stringify(mutation)}`);
      }
    }
  });

  it('drops invalid records and ambiguous duplicate run or enrollment identities', () => {
    const first = fixtureInput();
    const invalidPlusValid = createSealedEnrollmentRegistryForTests([
      { ...first, extra: true },
      first,
    ]);
    expect(sealedEnrollmentHandleCount(invalidPlusValid)).toBe(1);
    const duplicateRun = createSealedEnrollmentRegistryForTests([
      first,
      fixtureInput({ enrollmentId: 'fixture-enrollment-2', enrollmentRevision: 'rev-2' }),
    ]);
    expect(sealedEnrollmentHandleCount(duplicateRun)).toBe(0);
    const duplicateIdentity = createSealedEnrollmentRegistryForTests([
      first,
      fixtureInput({
        serverId: '22222222-2222-4222-8222-222222222222',
        containerId: 'b'.repeat(64),
      }),
    ]);
    expect(sealedEnrollmentHandleCount(duplicateIdentity)).toBe(0);
    const twoRuns = createSealedEnrollmentRegistryForTests([
      first,
      fixtureInput({
        serverId: '22222222-2222-4222-8222-222222222222',
        containerId: 'b'.repeat(64),
        enrollmentId: 'fixture-enrollment-2',
      }),
    ]);
    expect(sealedEnrollmentHandleCount(twoRuns)).toBe(2);
  });

  it('keeps the production module mint-free and keeps the test factory test-only', () => {
    const exported = Object.keys(sealedEnrollmentModule).sort();
    const factoryLike =
      /(?:create|build|mint|make|new|construct|forge|spawn|produce|instantiate|hydrate|load|factory).*(?:enrollment|registry)|(?:enrollment|registry).*(?:factory|creator|builder|constructor|mint|create|build|make)|forTests|forTest/iu;
    expect(exported).toEqual([
      'SEALED_ENROLLMENT_GENERATED_MODULE_SCHEMA',
      'SEALED_ENROLLMENT_REGISTRY',
      'SEALED_ENROLLMENT_SCHEMA_V1',
      'captureSealedEnrollment',
      'findSealedEnrollmentHandlesForTarget',
      'isSealedEnrollmentRegistryEmpty',
      'listSealedEnrollmentHandles',
      'parseSealedEnrollmentInputV1',
      'readSealedEnrollment',
      'sameSealedEnrollmentCapture',
      'sealedEnrollmentHandleCount',
      'validateSealedEnrollmentCapture',
    ]);
    expect(exported.filter((name) => factoryLike.test(name))).toEqual([]);
    expect(Object.hasOwn(sealedEnrollmentModule, 'createSealedEnrollmentRegistry')).toBe(false);
    expect(Object.hasOwn(sealedEnrollmentModule, 'createSealedEnrollmentRegistryForTests')).toBe(
      false,
    );
    const original = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(() => createSealedEnrollmentRegistryForTests([])).toThrow(
        'Sealed enrollment registry factory is test-only',
      );
      expect(isSealedEnrollmentRegistryEmpty(SEALED_ENROLLMENT_REGISTRY)).toBe(true);
      expect(sealedEnrollmentHandleCount(SEALED_ENROLLMENT_REGISTRY)).toBe(0);
    } finally {
      if (original === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = original;
    }
  });
});

describe('sealed enrollment trusted clock and capture binding', () => {
  const ops = 'roster.list' as const;

  it('captures strictly inside [approvedAt, expiresAt) and freezes both clock cuts', () => {
    const input = fixtureInput();
    const { registry, handle } = makeSealedRegistryFor(input);
    const atApproved = captureSealedEnrollment(registry, handle, ops, APPROVED_AT, 5_000);
    expect(atApproved.ok).toBe(true);
    if (atApproved.ok) {
      expect(atApproved.capture.approvedAtEpochMs).toBe(APPROVED_AT);
      expect(atApproved.capture.expiresAtEpochMs).toBe(EXPIRES_AT);
      expect(atApproved.capture.monotonicExpiresAtMs).toBe(5_000 + (EXPIRES_AT - APPROVED_AT));
      expect(Object.isFrozen(atApproved.capture)).toBe(true);
      expect(sameSealedEnrollmentCapture(atApproved.capture, atApproved.capture)).toBe(true);
    }
    const fresh = makeSealedRegistryFor(input);
    expect(
      captureSealedEnrollment(fresh.registry, fresh.handle, ops, EXPIRES_AT - 1, 5_000).ok,
    ).toBe(true);
    const atExpiry = makeSealedRegistryFor(input);
    expect(
      captureSealedEnrollment(atExpiry.registry, atExpiry.handle, ops, EXPIRES_AT, 5_000),
    ).toEqual({ ok: false, reason: 'enrollment_expired' });
    const before = makeSealedRegistryFor(input);
    expect(
      captureSealedEnrollment(before.registry, before.handle, ops, APPROVED_AT - 1, 5_000),
    ).toEqual({ ok: false, reason: 'enrollment_mismatch' });
    const invalidSample = makeSealedRegistryFor(input);
    expect(
      captureSealedEnrollment(invalidSample.registry, invalidSample.handle, ops, Number.NaN, 5_000),
    ).toEqual({ ok: false, reason: 'enrollment_clock_untrusted' });
    const missingOp = makeSealedRegistryFor(
      fixtureInput({ operations: [{ operation: 'roster.list', evidenceRevision: 'rev-1' }] }),
    );
    expect(
      captureSealedEnrollment(
        missingOp.registry,
        missingOp.handle,
        'whitelist.list',
        APPROVED_AT,
        5_000,
      ),
    ).toEqual({ ok: false, reason: 'enrollment_mismatch' });
  });

  it('denies wall or monotonic expiry at exact boundary, before both cuts passes', () => {
    const { validate, capture } = captureFor(fixtureInput());
    expect(capture.monoCapturedAtMs).toBe(5_000);
    const monoCut = capture.monotonicExpiresAtMs;
    expect(validate(EXPIRES_AT - 1, monoCut - 1)).toEqual({ ok: true });
    const atMono = captureFor(fixtureInput());
    expect(atMono.validate(EXPIRES_AT - 1, atMono.capture.monotonicExpiresAtMs)).toEqual({
      ok: false,
      reason: 'enrollment_expired',
    });
    const atWall = captureFor(fixtureInput());
    expect(atWall.validate(EXPIRES_AT, atWall.capture.monotonicExpiresAtMs - 1)).toEqual({
      ok: false,
      reason: 'enrollment_expired',
    });
  });

  it('latches observed expiry and clock regression so rollback cannot revive it', () => {
    const expired = captureFor(fixtureInput());
    expect(expired.validate(EXPIRES_AT, 5_200)).toEqual({
      ok: false,
      reason: 'enrollment_expired',
    });
    expect(expired.validate(APPROVED_AT + 2_000, 5_100)).toEqual({
      ok: false,
      reason: 'enrollment_expired',
    });
    const wallRegression = captureFor(fixtureInput());
    expect(wallRegression.validate(APPROVED_AT + 2_000, 5_100)).toEqual({ ok: true });
    expect(wallRegression.validate(APPROVED_AT + 1_500, 5_200)).toEqual({
      ok: false,
      reason: 'enrollment_clock_untrusted',
    });
    expect(wallRegression.validate(APPROVED_AT + 2_500, 5_300)).toEqual({
      ok: false,
      reason: 'enrollment_clock_untrusted',
    });
    const monoRegression = captureFor(fixtureInput());
    expect(monoRegression.validate(APPROVED_AT + 1_100, 5_100)).toEqual({ ok: true });
    expect(monoRegression.validate(APPROVED_AT + 1_200, 5_099)).toEqual({
      ok: false,
      reason: 'enrollment_clock_untrusted',
    });
    const invalidSample = captureFor(fixtureInput());
    expect(invalidSample.validate(Number.POSITIVE_INFINITY, 5_100)).toEqual({
      ok: false,
      reason: 'enrollment_clock_untrusted',
    });
    expect(invalidSample.validate(APPROVED_AT + 1_100, 5_100)).toEqual({
      ok: false,
      reason: 'enrollment_clock_untrusted',
    });
  });

  it('rejects swapped metadata, forged handles, relocated handles and mixed records', () => {
    const base = captureFor(fixtureInput());
    const second = captureFor(
      fixtureInput({
        serverId: '22222222-2222-4222-8222-222222222222',
        containerId: 'b'.repeat(64),
        enrollmentId: 'fixture-enrollment-2',
        enrollmentRevision: 'enrollment-rev-2',
      }),
    );
    const swaps: Array<Partial<SealedEnrollmentCapture>> = [
      { enrollmentId: 'fixture-enrollment-2' },
      { enrollmentRevision: 'enrollment-rev-2' },
      { approvedAtEpochMs: APPROVED_AT + 1 },
      { expiresAtEpochMs: EXPIRES_AT + 1 },
      { serverId: '22222222-2222-4222-8222-222222222222' },
      { containerId: 'b'.repeat(64) },
      { startedAt: '2026-02-02T00:00:00.000000000Z' },
      { imageId: `sha256:${'b'.repeat(64)}` },
      { runtimeConfigDigest: 'c'.repeat(64) },
      { profileConfigDigest: 'd'.repeat(64) },
      { profileRevision: 'profile-rev-2' },
      { startupEnvelopeDigest: 'f'.repeat(64) },
      { artifactRuntimeIdentity: 'other-runtime' },
      { onlineMode: false },
      { operation: 'whitelist.list', evidenceRevision: 'other-revision' },
      { evidenceRevision: 'other-revision' },
      { handle: second.capture.handle },
      { handle: { kind: 'sealed-enrollment-handle-v1' } },
    ];
    for (const swap of swaps) {
      const forged = { ...base.capture, ...swap };
      expect(
        validateSealedEnrollmentCapture(base.registry, forged, APPROVED_AT + 1_000, 5_000),
      ).toEqual({
        ok: false,
        reason: 'enrollment_mismatch',
      });
    }
  });

  it('rejects foreign-registry captures, copied captures and fabricated handles', () => {
    const input = fixtureInput();
    const first = makeSealedRegistryFor(input);
    const second = makeSealedRegistryFor(input);
    expect(first.registry).not.toBe(second.registry);
    const captured = captureSealedEnrollment(
      first.registry,
      first.handle,
      ops,
      APPROVED_AT + 1_000,
      5_000,
    );
    expect(captured.ok).toBe(true);
    if (!captured.ok) return;
    expect(
      validateSealedEnrollmentCapture(first.registry, captured.capture, APPROVED_AT + 1_001, 5_001),
    ).toEqual({ ok: true });
    expect(
      validateSealedEnrollmentCapture(
        second.registry,
        captured.capture,
        APPROVED_AT + 1_001,
        5_001,
      ),
    ).toEqual({ ok: false, reason: 'enrollment_mismatch' });
    expect(
      validateSealedEnrollmentCapture(
        first.registry,
        { ...captured.capture },
        APPROVED_AT + 1_001,
        5_001,
      ),
    ).toEqual({ ok: false, reason: 'enrollment_mismatch' });
    expect(
      captureSealedEnrollment(second.registry, first.handle, ops, APPROVED_AT + 1_001, 5_001),
    ).toEqual({ ok: false, reason: 'enrollment_mismatch' });
    expect(
      captureSealedEnrollment(
        first.registry,
        { kind: 'sealed-enrollment-handle-v1' },
        ops,
        APPROVED_AT + 1_001,
        5_001,
      ),
    ).toEqual({ ok: false, reason: 'enrollment_mismatch' });
    expect(
      validateSealedEnrollmentCapture(
        first.registry,
        { ...captured.capture, handle: { kind: 'sealed-enrollment-handle-v1' } },
        APPROVED_AT + 1_001,
        5_001,
      ),
    ).toEqual({ ok: false, reason: 'enrollment_mismatch' });
  });
});

describe('enrollment fixture defaults stay isolated from production', () => {
  it('keeps the fixture approval timestamp far from production imports', () => {
    expect(FIXTURE_APPROVED_AT_MS).toBe(1_800_000_000_000);
    expect(SEALED_ENROLLMENT_INPUTS).toHaveLength(0);
  });
});
