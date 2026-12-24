/* eslint-disable anti-slop/no-known-value-widening, anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
/**
 * Test-only sealed enrollment / portable v2 profile fixtures. Never imported by
 * production wiring: the shipped generated module stays empty/frozen and the
 * production approved-evidence registry stays empty.
 */

import type { RuntimeTargetTuple } from 'src/docker/runtime-target-identity';
import type { SealedEnrollmentHandle } from 'src/player-management/evidence/sealed-enrollment';
import {
  listSealedEnrollmentHandles,
  SEALED_ENROLLMENT_SCHEMA_V1,
  type SealedEnrollmentInputV1,
  type SealedEnrollmentOperationName,
  type SealedEnrollmentRegistry,
} from 'src/player-management/evidence/sealed-enrollment';
import {
  type ApprovedCapabilityRecord,
  CapabilityLevel,
  PlayerProvider,
  type ProviderRuntimeProof,
} from 'src/player-management/player-management';
import type { BoundReadProof } from 'src/player-management/player-read.types';
import {
  computePortableProfileDigestV2,
  type PortableProfileV2,
} from 'src/player-management/player-read-profile';
import { createSealedEnrollmentRegistryForTests } from './enrollment-registry-fixture';

export const FIXTURE_RUNTIME_CONFIG_DIGEST = 'b'.repeat(64);
export const FIXTURE_STARTUP_ENVELOPE_DIGEST = 'e'.repeat(64);
export const FIXTURE_ARTIFACT_RUNTIME_IDENTITY = 'vanilla-1.21.1-java21-runtime-fixture';
export const FIXTURE_APPROVED_AT_MS = 1_800_000_000_000;
export const FIXTURE_WINDOW_MS = 60_000;

export const makePortableProfileV2 = (
  overrides: Partial<PortableProfileV2> = {},
): PortableProfileV2 =>
  Object.freeze({
    provider: 'VANILLA',
    gameVersion: '1.21.1',
    platform: 'linux/arm64',
    onlineMode: true,
    whiteList: false,
    enforceWhitelist: false,
    producerLocale: 'en_us',
    launcherLocale: 'en_US.UTF-8',
    enableRcon: true,
    rconClientHost: '127.0.0.1',
    rconClientPort: 25575,
    rconExposure: 'unpublished',
    launchPolicy: 'managed-vanilla-v1',
    extensionsPolicy: 'vanilla-only-v1',
    namePolicy: 'raw-name-only-v1',
    whitelistSourcePolicy: 'fixed-local-no-sync-v1',
    overridePolicy: 'image-plus-managed-v1',
    ...overrides,
  });

export interface EnrollmentFixtureOptions {
  readonly serverId: string;
  readonly containerId: string;
  readonly startedAt: string;
  readonly imageId: string;
  readonly onlineMode?: boolean;
  readonly runtimeConfigDigest?: string;
  readonly startupEnvelopeDigest?: string;
  readonly approvedAtEpochMs?: number;
  readonly expiresAtEpochMs?: number;
  readonly enrollmentId?: string;
  readonly enrollmentRevision?: string;
  readonly profileRevision?: string;
  readonly artifactRuntimeIdentity?: string;
  readonly operations?: readonly {
    readonly operation: SealedEnrollmentOperationName;
    readonly evidenceRevision: string;
  }[];
}

export const makeSealedEnrollmentInput = (
  options: EnrollmentFixtureOptions,
): SealedEnrollmentInputV1 => {
  const onlineMode = options.onlineMode ?? true;
  const portableProfile = makePortableProfileV2({ onlineMode });
  const profileConfigDigest = computePortableProfileDigestV2(portableProfile);
  if (profileConfigDigest === null) throw new Error('fixture portable profile invalid');
  const approvedAtEpochMs = options.approvedAtEpochMs ?? FIXTURE_APPROVED_AT_MS;
  const expiresAtEpochMs = options.expiresAtEpochMs ?? approvedAtEpochMs + FIXTURE_WINDOW_MS;
  const input: SealedEnrollmentInputV1 = {
    schema: SEALED_ENROLLMENT_SCHEMA_V1,
    enrollmentId: options.enrollmentId ?? 'fixture-enrollment-1',
    enrollmentRevision: options.enrollmentRevision ?? 'enrollment-rev-1',
    approvedAtEpochMs,
    expiresAtEpochMs,
    serverId: options.serverId,
    containerId: options.containerId,
    startedAt: options.startedAt,
    imageId: options.imageId,
    runtimeConfigDigest: options.runtimeConfigDigest ?? FIXTURE_RUNTIME_CONFIG_DIGEST,
    profileConfigDigest,
    profileRevision: options.profileRevision ?? 'profile-rev-1',
    startupEnvelopeDigest: options.startupEnvelopeDigest ?? FIXTURE_STARTUP_ENVELOPE_DIGEST,
    artifactRuntimeIdentity: options.artifactRuntimeIdentity ?? FIXTURE_ARTIFACT_RUNTIME_IDENTITY,
    provider: 'VANILLA',
    gameVersion: '1.21.1',
    platform: 'linux/arm64',
    onlineMode,
    portableProfile,
    operations: options.operations ?? [
      { operation: 'roster.list', evidenceRevision: 'fixture-revision-1' },
      { operation: 'whitelist.list', evidenceRevision: 'fixture-revision-1' },
    ],
  };
  return input;
};

export const makeSealedRegistryFor = (
  input: SealedEnrollmentInputV1,
): {
  readonly registry: SealedEnrollmentRegistry;
  readonly handle: SealedEnrollmentHandle;
} => {
  const registry = createSealedEnrollmentRegistryForTests([input]);
  const handles = listSealedEnrollmentHandles(registry);
  if (handles.length !== 1) throw new Error('fixture enrollment registry did not validate');
  const handle = handles[0];
  if (handle === undefined) throw new Error('fixture enrollment handle missing');
  return { registry, handle };
};

export const makeSealedRegistryForMany = (
  inputs: readonly SealedEnrollmentInputV1[],
): {
  readonly registry: SealedEnrollmentRegistry;
  readonly handleFor: (enrollmentId: string) => SealedEnrollmentHandle;
} => {
  const registry = createSealedEnrollmentRegistryForTests(inputs);
  const handles = listSealedEnrollmentHandles(registry);
  if (handles.length !== inputs.length) {
    throw new Error('fixture enrollment registry did not validate all inputs');
  }
  const byInput = new Map<SealedEnrollmentInputV1, SealedEnrollmentHandle>();
  // Input order is preserved for valid unique records; handles are minted in the same order.
  for (let index = 0; index < inputs.length; index += 1) {
    const input = inputs[index];
    const handle = handles[index];
    if (input === undefined || handle === undefined) {
      throw new Error('fixture enrollment handle mapping failed');
    }
    byInput.set(input, handle);
  }
  return {
    registry,
    handleFor: (enrollmentId: string): SealedEnrollmentHandle => {
      for (const input of inputs) {
        if (input.enrollmentId === enrollmentId) {
          const handle = byInput.get(input);
          if (handle !== undefined) return handle;
        }
      }
      throw new Error('fixture enrollment handle not found');
    },
  };
};

export const makeFixtureRuntimeConfigDigest = (input: SealedEnrollmentInputV1): string =>
  input.runtimeConfigDigest;

export const makeProfileProofForEnrollment = (
  input: SealedEnrollmentInputV1,
): ProviderRuntimeProof => ({
  artifactIdentity: input.imageId,
  runtimeIdentity: input.artifactRuntimeIdentity,
  configDigest: input.profileConfigDigest,
  mode: input.onlineMode ? 'ONLINE' : 'OFFLINE',
  provenance: 'MANAGED_CONTAINER',
  modifiedOrOverridden: false,
  evidenceVersion: 2,
  profileSchema: 'minepanel.player-read-profile.v2',
});

export const makeApprovedRecordForEnrollment = (
  input: SealedEnrollmentInputV1,
): ApprovedCapabilityRecord => ({
  provider: PlayerProvider.VANILLA,
  version: input.gameVersion,
  level: CapabilityLevel.PILOT_VERIFIED,
  operations: input.operations.map((entry) => entry.operation),
  evidence: {
    source: 'REAL_PRODUCER_FIXTURE',
    realProducerProof: true,
    reference: 'fixture-real-vanilla-1.21.1-enrollment',
    fixtureVersion: 2,
  },
  proof: makeProfileProofForEnrollment(input),
});

export const makeEnrollmentBoundProof = (options: {
  readonly input: SealedEnrollmentInputV1;
  readonly handle: SealedEnrollmentHandle;
  readonly kind: SealedEnrollmentOperationName;
  readonly bindSource?: string;
}): BoundReadProof => {
  const { input, handle, kind } = options as {
    readonly input: SealedEnrollmentInputV1;
    readonly handle: SealedEnrollmentHandle;
    readonly kind: SealedEnrollmentOperationName;
    readonly bindSource?: string;
  };
  const bindSource = options.bindSource ?? `/mc-data/${input.serverId}`;
  const operation = input.operations.find((entry) => entry.operation === kind);
  if (operation === undefined) throw new Error('fixture operation missing');
  const runtime: RuntimeTargetTuple = {
    containerId: input.containerId,
    managedLabel: 'true',
    serverLabel: input.serverId,
    running: true,
    paused: false,
    restarting: false,
    imageId: input.imageId,
    effectiveConfigDigest: input.runtimeConfigDigest,
    dataMountKind: 'bind',
    dataMountDestination: '/data',
    dataMountSource: bindSource,
    dataMountMode: 'rw',
    startedAt: input.startedAt,
  };
  return {
    serverId: input.serverId,
    containerId: input.containerId,
    kind,
    runIdentity: input.startedAt,
    runtime,
    provider: PlayerProvider.VANILLA,
    version: input.gameVersion,
    profile: {
      provider: PlayerProvider.VANILLA,
      version: input.gameVersion,
      proof: makeProfileProofForEnrollment(input),
    },
    evidenceRevision: operation.evidenceRevision,
    profileRevision: input.profileRevision,
    startupEnvelopeDigest: input.startupEnvelopeDigest,
    enrollmentHandle: handle,
    enrollmentId: input.enrollmentId,
    enrollmentRevision: input.enrollmentRevision,
    enrollmentExpiresAtEpochMs: input.expiresAtEpochMs,
  };
};
