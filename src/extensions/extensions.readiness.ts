import { isSupportedExtensionProfile } from './extensions.profiles';
import type { ExtensionProfilePin } from './extensions-control';

export const EXTENSION_HEALTHCHECK_TEST = Object.freeze(['CMD-SHELL', 'mc-health'] as const);
export const EXTENSION_PROBE_MAX_AGE_MS = 30_000;

export interface ExtensionContainerReadinessInspect {
  readonly containerId: string;
  readonly image: string;
  readonly running: boolean;
  readonly status: string;
  readonly restarting: boolean;
  readonly paused: boolean;
  readonly startedAt: string;
  readonly pid: number;
  readonly healthcheckTest: readonly string[] | null;
}

export interface ExtensionHealthProbe {
  readonly containerId: string;
  readonly image: string;
  readonly startedAtRun: string;
  readonly pid: number;
  readonly command: readonly string[];
  readonly exitCode: number;
  readonly startedAt: string;
}

export interface ExtensionReadinessInput {
  readonly profile: ExtensionProfilePin;
  readonly expectedContainerId: string;
  readonly inspect: ExtensionContainerReadinessInspect;
  readonly probe: ExtensionHealthProbe;
  readonly reinspect: ExtensionContainerReadinessInspect;
  readonly prestartSetRevision: string | null;
  readonly currentSetRevision: string | null;
  readonly nowMs: number;
}

export type ExtensionReadinessRefusal =
  | 'unproved_profile'
  | 'replacement'
  | 'not_running'
  | 'restarting'
  | 'wrong_command'
  | 'probe_failed'
  | 'stale_probe'
  | 'revision_changed';

export type ExtensionReadinessDecision =
  | { readonly retire: true; readonly verifiedBootGeneration: string }
  | { readonly retire: false; readonly reason: ExtensionReadinessRefusal };

const parseTime = (value: string): number | null => {
  if (value.length === 0 || value === '0001-01-01T00:00:00Z') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const sameRunTuple = (
  a: ExtensionContainerReadinessInspect,
  b: ExtensionContainerReadinessInspect,
): boolean =>
  a.containerId === b.containerId &&
  a.image === b.image &&
  a.startedAt === b.startedAt &&
  a.pid === b.pid &&
  a.running === b.running &&
  a.status === b.status &&
  a.restarting === b.restarting &&
  a.paused === b.paused;

const sameCommand = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index]);

/**
 * Gate A readiness proof seam (design §3): accept `healthy` only with a fresh
 * exit-0 probe from the same container ID/image/exact State.StartedAt/PID
 * started after that run began, followed by a matching reinspect and an exact
 * prestart set-revision CAS. Anything else never retires a checkpoint.
 */
export const evaluateExtensionReadiness = (
  input: ExtensionReadinessInput,
): ExtensionReadinessDecision => {
  if (!isSupportedExtensionProfile(input.profile)) {
    return { retire: false, reason: 'unproved_profile' };
  }
  const inspect = input.inspect;
  if (
    inspect.containerId !== input.expectedContainerId ||
    inspect.image !== input.profile.image ||
    inspect.pid <= 0 ||
    parseTime(inspect.startedAt) === null
  ) {
    return { retire: false, reason: 'replacement' };
  }
  if (!inspect.running || inspect.status !== 'running') {
    return { retire: false, reason: 'not_running' };
  }
  if (inspect.restarting || inspect.paused) {
    return { retire: false, reason: 'restarting' };
  }
  if (
    inspect.healthcheckTest === null ||
    !sameCommand(inspect.healthcheckTest, EXTENSION_HEALTHCHECK_TEST)
  ) {
    return { retire: false, reason: 'wrong_command' };
  }
  const probe = input.probe;
  if (
    probe.containerId !== inspect.containerId ||
    probe.image !== inspect.image ||
    probe.startedAtRun !== inspect.startedAt ||
    probe.pid !== inspect.pid ||
    !sameCommand(probe.command, EXTENSION_HEALTHCHECK_TEST)
  ) {
    return { retire: false, reason: 'replacement' };
  }
  if (probe.exitCode !== 0) {
    return { retire: false, reason: 'probe_failed' };
  }
  const runStarted = parseTime(inspect.startedAt);
  const probeStarted = parseTime(probe.startedAt);
  if (
    runStarted === null ||
    probeStarted === null ||
    probeStarted <= runStarted ||
    probeStarted > input.nowMs ||
    input.nowMs - probeStarted > EXTENSION_PROBE_MAX_AGE_MS
  ) {
    return { retire: false, reason: 'stale_probe' };
  }
  if (!sameRunTuple(inspect, input.reinspect)) {
    return { retire: false, reason: 'replacement' };
  }
  if (
    input.prestartSetRevision === null ||
    input.currentSetRevision === null ||
    input.prestartSetRevision !== input.currentSetRevision
  ) {
    return { retire: false, reason: 'revision_changed' };
  }
  return { retire: true, verifiedBootGeneration: input.prestartSetRevision };
};
