/* eslint-disable anti-slop/no-unsafe-dictionary-type */
import {
  type D8BackupEvidence,
  type D8ContainerEvidence,
  evaluateD8BackupEvidence,
} from './extensions.d8';
import { SUPPORTED_EXTENSION_PROFILES } from './extensions.profiles';
import { type ExtensionReadinessInput, evaluateExtensionReadiness } from './extensions.readiness';
import { evaluateExtensionResourceBudget } from './extensions.resources';
import { ExtensionsReadBudget, normalizeExtensionSourceKey } from './extensions-read-budget';

const NOW = Date.parse('2026-12-26T12:00:00.000Z');
const RUN_STARTED = '2026-12-26T11:50:00.000Z';
const CONTAINER_ID = 'a'.repeat(64);

const inspect = (overrides: Record<string, unknown> = {}) => ({
  containerId: CONTAINER_ID,
  image: SUPPORTED_EXTENSION_PROFILES.paper.image,
  running: true,
  status: 'running',
  restarting: false,
  paused: false,
  startedAt: RUN_STARTED,
  pid: 1234,
  healthcheckTest: ['CMD-SHELL', 'mc-health'],
  ...overrides,
});

const probe = (overrides: Record<string, unknown> = {}) => ({
  containerId: CONTAINER_ID,
  image: SUPPORTED_EXTENSION_PROFILES.paper.image,
  startedAtRun: RUN_STARTED,
  pid: 1234,
  command: ['CMD-SHELL', 'mc-health'],
  exitCode: 0,
  startedAt: '2026-12-26T11:59:50.000Z',
  ...overrides,
});

const readinessInput = (
  overrides: Partial<ExtensionReadinessInput> = {},
): ExtensionReadinessInput => ({
  profile: SUPPORTED_EXTENSION_PROFILES.paper,
  expectedContainerId: CONTAINER_ID,
  inspect: inspect(),
  probe: probe(),
  reinspect: inspect(),
  prestartSetRevision: 'b'.repeat(64),
  currentSetRevision: 'b'.repeat(64),
  nowMs: NOW,
  ...overrides,
});

describe('extension readiness proof seam', () => {
  it('retires only with fresh exit-0 same-run probe, matching reinspect and exact revision CAS', () => {
    expect(evaluateExtensionReadiness(readinessInput())).toEqual({
      retire: true,
      verifiedBootGeneration: 'b'.repeat(64),
    });
  });

  it('never retires for failed startup, stale healthy, replacement, stopped, restarting, wrong command, unproved profile or revision change', () => {
    const cases: Array<[string, ExtensionReadinessInput]> = [
      ['probe_failed', readinessInput({ probe: probe({ exitCode: 1 }) })],
      ['stale_probe', readinessInput({ probe: probe({ startedAt: '2026-12-26T11:40:00.000Z' }) })],
      ['stale_probe', readinessInput({ probe: probe({ startedAt: '2026-12-26T11:59:00.000Z' }) })],
      ['replacement', readinessInput({ inspect: inspect({ containerId: 'c'.repeat(64) }) })],
      [
        'replacement',
        readinessInput({ reinspect: inspect({ startedAt: '2026-12-26T11:55:00.000Z' }) }),
      ],
      ['not_running', readinessInput({ inspect: inspect({ running: false, status: 'exited' }) })],
      ['restarting', readinessInput({ inspect: inspect({ restarting: true }) })],
      [
        'wrong_command',
        readinessInput({ inspect: inspect({ healthcheckTest: ['CMD-SHELL', 'true'] }) }),
      ],
      [
        'unproved_profile',
        readinessInput({
          profile: { ...SUPPORTED_EXTENSION_PROFILES.paper, loaderVersion: 'paper-999' },
        }),
      ],
      ['revision_changed', readinessInput({ currentSetRevision: 'c'.repeat(64) })],
      ['revision_changed', readinessInput({ prestartSetRevision: null })],
    ];
    for (const [reason, input] of cases) {
      expect(evaluateExtensionReadiness(input)).toEqual({ retire: false, reason });
    }
  });
});

const d8Container = (overrides: Partial<D8ContainerEvidence> = {}): D8ContainerEvidence => ({
  containerId: CONTAINER_ID,
  expectedContainerId: CONTAINER_ID,
  managedLabel: 'true',
  serverIdLabel: '11111111-1111-4111-8111-111111111111',
  expectedServerId: '11111111-1111-4111-8111-111111111111',
  running: false,
  paused: false,
  restarting: false,
  dead: false,
  status: 'exited',
  pid: 0,
  restartPolicyName: 'no',
  startedAt: '2026-12-26T10:00:00.000Z',
  finishedAt: '2026-12-26T10:10:00.000Z',
  ...overrides,
});

const d8Backup = (overrides: Partial<D8BackupEvidence> = {}): D8BackupEvidence => ({
  backupId: '22222222-2222-4222-8222-222222222222',
  serverId: '11111111-1111-4111-8111-111111111111',
  expectedServerId: '11111111-1111-4111-8111-111111111111',
  status: 'SUCCEEDED',
  containerIdAtClaim: CONTAINER_ID,
  startedAt: '2026-12-26T10:10:10.000Z',
  finishedAt: '2026-12-26T10:11:00.000Z',
  dispatchAt: '2026-12-26T10:10:00.000Z',
  bindingAttestedAt: '2026-12-26T09:00:00.000Z',
  dbNow: '2026-12-26T12:00:00.000Z',
  clockContinuityKnown: true,
  ...overrides,
});

describe('D-8 backup evidence seam', () => {
  it('accepts a valid stopped run and same-server SUCCEEDED backup with 5 s gaps', () => {
    const decision = evaluateD8BackupEvidence(d8Container(), d8Backup());
    expect(decision.ok).toBe(true);
    if (decision.ok) {
      expect(decision.receipt).toEqual({
        backupId: d8Backup().backupId,
        containerId: CONTAINER_ID,
        startedAt: d8Container().startedAt,
        finishedAt: d8Container().finishedAt,
      });
    }
  });

  it('refuses later run, wrong binding, never-run, clock/order/age and non-SUCCEEDED', () => {
    const cases: Array<[string, D8ContainerEvidence, D8BackupEvidence]> = [
      ['NOT_STOPPED', d8Container({ running: true, status: 'running', pid: 1 }), d8Backup()],
      ['NOT_STOPPED', d8Container({ restartPolicyName: 'unless-stopped' }), d8Backup()],
      ['TARGET_MISMATCH', d8Container({ containerId: 'c'.repeat(64) }), d8Backup()],
      ['RUN_INVALID', d8Container({ startedAt: '0001-01-01T00:00:00Z' }), d8Backup()],
      ['RUN_INVALID', d8Container({ finishedAt: '2026-12-26T09:59:00.000Z' }), d8Backup()],
      ['CLOCK_UNTRUSTED', d8Container(), d8Backup({ clockContinuityKnown: false })],
      ['BACKUP_REQUIRED', d8Container(), d8Backup({ status: 'FAILED' })],
      ['BACKUP_REQUIRED', d8Container(), d8Backup({ startedAt: '2026-12-26T10:10:03.000Z' })],
      [
        'BACKUP_REQUIRED',
        d8Container(),
        d8Backup({ bindingAttestedAt: '2026-12-26T10:10:08.000Z' }),
      ],
      ['BACKUP_REQUIRED', d8Container(), d8Backup({ finishedAt: '2026-12-26T10:09:00.000Z' })],
      ['BACKUP_REQUIRED', d8Container(), d8Backup({ dbNow: '2026-12-26T10:10:30.000Z' })],
      ['BACKUP_REQUIRED', d8Container(), d8Backup({ dispatchAt: '2026-12-25T09:00:00.000Z' })],
    ];
    for (const [reason, container, backup] of cases) {
      expect(evaluateD8BackupEvidence(container, backup)).toEqual({ ok: false, reason });
    }
  });
});

describe('extension resource and read budgets', () => {
  const base = {
    enrolledServers: 1,
    slots: 1,
    activeJars: 1,
    loaderEntries: 1,
    jarBytes: 1024,
    expandedBytes: 1024,
    largestEntryBytes: 1024,
    zipEntries: 1,
    descriptorBytes: 1024,
    projectUsedBytes: 1024,
    projectUsedInodes: 1,
    hostFreeBytes: 2 * 1024 * 1024 * 1024,
    hostFreeInodes: 2048,
    activeWorkers: 0,
    admittedOperationsToday: 0,
  };

  it('accepts within ceilings and refuses each over-limit case', () => {
    expect(evaluateExtensionResourceBudget(base)).toEqual({ ok: true });
    expect(evaluateExtensionResourceBudget({ ...base, enrolledServers: 5 })).toEqual({
      ok: false,
      reasons: ['ENROLLED_CAP'],
    });
    expect(evaluateExtensionResourceBudget({ ...base, activeWorkers: 1 })).toEqual({
      ok: false,
      reasons: ['WORKER_LANE'],
    });
    expect(evaluateExtensionResourceBudget({ ...base, admittedOperationsToday: 24 })).toEqual({
      ok: false,
      reasons: ['DAILY_OPERATION_CAP'],
    });
    expect(
      evaluateExtensionResourceBudget({
        ...base,
        projectUsedBytes: 512 * 1024 * 1024 - 1024,
      }),
    ).toEqual({ ok: false, reasons: ['PROJECT_QUOTA'] });
    expect(evaluateExtensionResourceBudget({ ...base, hostFreeBytes: 1024 })).toEqual({
      ok: false,
      reasons: ['HOST_DISK_FLOOR'],
    });
  });

  it('enforces per-user/host/source read windows with bounded buckets and IPv6 /64 keys', () => {
    let now = 0;
    const budget = new ExtensionsReadBudget(() => now);
    for (let index = 0; index < 6; index += 1) {
      expect(budget.charge('u1', 'h1', 's1').allowed).toBe(true);
    }
    const denied = budget.charge('u1', 'h1', 's1');
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterSeconds).toBe(60);
    now += 60_000;
    expect(budget.charge('u1', 'h1', 's1').allowed).toBe(true);
    expect(normalizeExtensionSourceKey('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64');
    expect(normalizeExtensionSourceKey('192.0.2.1')).toBe('192.0.2.1');
  });
});
