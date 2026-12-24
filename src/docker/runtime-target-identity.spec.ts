import { runtimeDriftCases } from '../../test/support/runtime-drift-cases';
import {
  makeRuntimeContainerInspect,
  RUNTIME_TEST_IMAGE_ID,
  RUNTIME_TEST_STARTED_AT_CANONICAL,
  runtimeBindSource,
} from '../../test/support/runtime-inspect-fixture';
/* eslint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import {
  evaluateRuntimeTarget,
  isRuntimeTargetTuple,
  parseDockerStartedAtUtcNanos,
  type RuntimeTargetExpectation,
  sameRuntimeTargetTuple,
} from './runtime-target-identity';

const serverId = '11111111-1111-4111-8111-111111111111';
const containerId = 'a'.repeat(64);

const expectation = (): RuntimeTargetExpectation => ({
  serverId,
  containerId,
  dataBindSource: runtimeBindSource(serverId),
  approvedImageId: RUNTIME_TEST_IMAGE_ID,
});

const inspect = (): Record<string, unknown> =>
  makeRuntimeContainerInspect({ serverId, containerId });

const evaluatedTuple = () => {
  const evaluated = evaluateRuntimeTarget(inspect(), expectation());
  if (!evaluated.ok) throw new Error(`unexpected denial ${evaluated.reason}`);
  return evaluated.tuple;
};

describe('runtime target identity', () => {
  it('normalizes Docker StartedAt to canonical UTC nanoseconds without JS Date rounding', () => {
    expect(parseDockerStartedAtUtcNanos('2026-01-01T00:00:00.000Z')).toBe(
      '2026-01-01T00:00:00.000000000Z',
    );
    expect(parseDockerStartedAtUtcNanos('2026-01-01T12:34:56Z')).toBe(
      '2026-01-01T12:34:56.000000000Z',
    );
    expect(parseDockerStartedAtUtcNanos('2026-01-01T12:34:56.123456789Z')).toBe(
      '2026-01-01T12:34:56.123456789Z',
    );
    expect(parseDockerStartedAtUtcNanos('2026-01-01T12:34:56.1Z')).toBe(
      '2026-01-01T12:34:56.100000000Z',
    );
    expect(parseDockerStartedAtUtcNanos('2024-02-29T00:00:00Z')).toBe(
      '2024-02-29T00:00:00.000000000Z',
    );
  });

  it('rejects zero, malformed, offset and impossible StartedAt values', () => {
    for (const raw of [
      '',
      'run-1',
      '0001-01-01T00:00:00Z',
      '0001-01-01T00:00:00.000000000Z',
      '2025-02-29T00:00:00Z',
      '2026-13-01T00:00:00Z',
      '2026-01-32T00:00:00Z',
      '2026-01-01T24:00:00Z',
      '2026-01-01T00:60:00Z',
      '2026-01-01T00:00:60Z',
      '2026-01-01T00:00:00+01:00',
      '2026-01-01T00:00:00.1234567890Z',
      '2026-01-01 00:00:00Z',
      undefined,
      0,
    ]) {
      expect(parseDockerStartedAtUtcNanos(raw)).toBeNull();
    }
  });

  it('builds the exact frozen runtime tuple and compares canonical fields', () => {
    const tuple = evaluatedTuple();
    expect(tuple).toEqual({
      containerId,
      managedLabel: 'true',
      serverLabel: serverId,
      running: true,
      paused: false,
      restarting: false,
      imageId: RUNTIME_TEST_IMAGE_ID,
      effectiveConfigDigest: expect.stringMatching(/^[0-9a-f]{64}$/u),
      dataMountKind: 'bind',
      dataMountDestination: '/data',
      dataMountSource: runtimeBindSource(serverId),
      dataMountMode: 'rw',
      startedAt: RUNTIME_TEST_STARTED_AT_CANONICAL,
    });
    expect(Object.isFrozen(tuple)).toBe(true);
    expect(isRuntimeTargetTuple(tuple)).toBe(true);
    expect(sameRuntimeTargetTuple(tuple, evaluatedTuple())).toBe(true);
    const digest = tuple.effectiveConfigDigest;

    const displayChanged = inspect();
    inlineDisplayMutate(displayChanged);
    const rewritten = evaluateRuntimeTarget(displayChanged, expectation());
    if (!rewritten.ok) throw new Error('display change rejected');
    expect(rewritten.tuple.effectiveConfigDigest).toBe(digest);
    expect(sameRuntimeTargetTuple(rewritten.tuple, tuple)).toBe(true);
  });

  it('rejects unapproved or missing daemon image IDs as image_unapproved', () => {
    const wrongImage = inspect();
    wrongImage.Image = `sha256:${'f'.repeat(64)}`;
    expect(evaluateRuntimeTarget(wrongImage, expectation())).toEqual({
      ok: false,
      reason: 'image_unapproved',
    });

    const missingImage = inspect();
    delete missingImage.Image;
    expect(evaluateRuntimeTarget(missingImage, expectation())).toEqual({
      ok: false,
      reason: 'image_unapproved',
    });

    expect(
      evaluateRuntimeTarget(inspect(), {
        ...expectation(),
        approvedImageId: 'sha256:short',
      }),
    ).toEqual({ ok: false, reason: 'image_unapproved' });
  });

  it('rejects missing or malformed tuple components fail-closed', () => {
    const cases: Array<(value: Record<string, unknown>) => void> = [
      (value) => delete value.Image,
      (value) => delete value.Mounts,
      (value) => delete value.HostConfig,
      (value) => delete value.State,
      (value) => delete value.Config,
      (value) => delete value.Id,
      (value) => {
        value.State = {
          ...(value.State as object),
          StartedAt: '0001-01-01T00:00:00.000000000Z',
        };
      },
      (value) => {
        value.State = { ...(value.State as object), Running: 'true' };
      },
      (value) => {
        value.HostConfig = { ...(value.HostConfig as object), Binds: 'not-an-array' };
      },
    ];
    for (const mutate of cases) {
      const raw = inspect();
      mutate(raw);
      const evaluated = evaluateRuntimeTarget(raw, expectation());
      expect(evaluated.ok).toBe(false);
    }
    expect(evaluateRuntimeTarget(null, expectation())).toEqual({
      ok: false,
      reason: 'target_changed',
    });
    expect(evaluateRuntimeTarget(inspect(), { ...expectation(), containerId: 'short' })).toEqual({
      ok: false,
      reason: 'target_changed',
    });
  });

  it('rejects unrelated mounts, privileged containers and non-managed user/stdin', () => {
    const restricted = new Set([
      'unrelated extra bind mount',
      'unrelated extra volume mount',
      'privileged true',
      'wrong user',
      'wrong openStdin',
    ]);
    const cases = runtimeDriftCases({
      serverId,
      containerId,
      otherContainerId: 'b'.repeat(64),
      bindSource: runtimeBindSource(serverId),
    }).filter(([name]) => restricted.has(name));
    expect(cases.map(([name]) => name).sort()).toEqual([...restricted].sort());
    for (const [name, mutate] of cases) {
      const drifted = inspect();
      mutate(drifted);
      expect(evaluateRuntimeTarget(drifted, expectation())).toEqual({
        ok: false,
        reason: 'target_changed',
      });
      expect(name.length).toBeGreaterThan(0);
    }
  });

  it('accepts the observed Docker 29 empty bind Mode and explicit rw with one canonical digest', () => {
    const observed = inspect();
    const observedMount = (observed.Mounts as Array<Record<string, unknown>>)[0];
    expect(observedMount?.Mode).toBe('');
    expect(observedMount?.RW).toBe(true);
    const fromObserved = evaluateRuntimeTarget(observed, expectation());
    expect(fromObserved.ok).toBe(true);
    if (!fromObserved.ok) return;
    expect(fromObserved.tuple.dataMountMode).toBe('rw');
    const explicit = inspect();
    (explicit.Mounts as Array<Record<string, unknown>>)[0]!.Mode = 'rw';
    const fromExplicit = evaluateRuntimeTarget(explicit, expectation());
    expect(fromExplicit.ok).toBe(true);
    if (!fromExplicit.ok) return;
    expect(fromExplicit.tuple).toEqual(fromObserved.tuple);
    for (const mode of ['ro', 'rwm', 'z', 'rprivate']) {
      const drifted = inspect();
      (drifted.Mounts as Array<Record<string, unknown>>)[0]!.Mode = mode;
      expect(evaluateRuntimeTarget(drifted, expectation())).toEqual({
        ok: false,
        reason: 'target_changed',
      });
    }
    const readOnly = inspect();
    const mount = (readOnly.Mounts as Array<Record<string, unknown>>)[0]!;
    mount.Mode = '';
    mount.RW = false;
    expect(evaluateRuntimeTarget(readOnly, expectation())).toEqual({
      ok: false,
      reason: 'target_changed',
    });
  });

  it('validates supplied tuples strictly', () => {
    const tuple = evaluatedTuple();
    expect(isRuntimeTargetTuple({ ...tuple })).toBe(true);
    expect(isRuntimeTargetTuple({ ...tuple, startedAt: '2026-01-01T00:00:00Z' })).toBe(false);
    expect(isRuntimeTargetTuple({ ...tuple, extra: true })).toBe(false);
    const { paused: _paused, ...missing } = tuple;
    expect(isRuntimeTargetTuple(missing)).toBe(false);
  });
});

function inlineDisplayMutate(target: Record<string, unknown>): void {
  target.Name = '/renamed';
  const config = target.Config as Record<string, unknown>;
  config.Hostname = 'other';
  config.Image = 'declared/name:1';
  config.Env = ['OTHER=1'];
  const state = target.State as Record<string, unknown>;
  state.FinishedAt = '2026-01-01T00:00:05.000Z';
  state.Pid = 9999;
  target.Created = '2024-01-01T00:00:00.000Z';
  target.RestartCount = 7;
}
