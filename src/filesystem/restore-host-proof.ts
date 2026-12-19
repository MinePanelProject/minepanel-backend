import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { FilesystemConfig } from './filesystem-config';
import { isCanonicalUuidV4 } from './filesystem-config';

export const HOST_PROOF_MAX_AGE_MS = 15 * 60 * 1000;
const SHA256 = /^[0-9a-f]{64}$/u;
const IMAGE_DIGEST = /@sha256:[a-f0-9]{64}$/u;

const absolutePath = z
  .string()
  .min(1)
  .refine((value) => path.isAbsolute(value) && path.resolve(value) === value, {
    message: 'must be canonical absolute path',
  });

export const hostProofSchema = z
  .object({
    version: z.literal(1),
    deploymentId: z.string().min(1).max(128),
    bootId: z.string().min(1).max(128),
    issuedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    restoreId: z.string().uuid(),
    serverId: z.string().uuid(),
    backupId: z.string().uuid(),
    backupManifestSha256: z.string().regex(SHA256),
    backupArchiveSha256: z.string().regex(SHA256),
    backupArchiveBytes: z.number().int().nonnegative(),
    roots: z
      .object({
        backup: absolutePath,
        stage: absolutePath,
        data: absolutePath,
      })
      .strict(),
    stageSlot: z
      .object({
        path: absolutePath,
        device: z.string().min(1).max(64),
        inode: z.string().min(1).max(64),
        empty: z.literal(true),
      })
      .strict(),
    mounts: z
      .array(
        z
          .object({
            source: absolutePath,
            destination: absolutePath,
            mode: z.enum(['ro', 'rw']),
            device: z.string().min(1).max(64),
            inode: z.string().min(1).max(64),
          })
          .strict(),
      )
      .length(3),
    quota: z
      .object({
        bytes: z.number().int().positive(),
        inodes: z.number().int().positive(),
        headroomBytes: z.number().int().nonnegative(),
        headroomInodes: z.number().int().nonnegative(),
      })
      .strict(),
    uidGid: z.tuple([z.literal(1000), z.literal(1000)]),
    writeSearch: z.literal(true),
    probes: z
      .object({
        openat2: z.literal(true),
        exchange: z.literal(true),
      })
      .strict(),
    imageDigest: z.string().regex(IMAGE_DIGEST),
  })
  .strict();

export type HostProof = z.infer<typeof hostProofSchema>;

const contained = (root: string, child: string): boolean => {
  const relative = path.relative(root, child);
  return relative.length > 0 && relative !== '..' && !relative.startsWith(`..${path.sep}`);
};

const expectedStageSlot = (stageRoot: string, serverId: string, restoreId: string): string =>
  path.join(stageRoot, serverId, restoreId);

const expectedBackupPair = (backupRoot: string, serverId: string, backupId: string): string =>
  path.join(backupRoot, 'v1', serverId, backupId);

const assertMounts = (
  proof: HostProof,
  backupPair: string,
  stageSlot: string,
  stageRoot: string,
): void => {
  const expected = new Map([
    [backupPair, { destination: `/backups/v1/${proof.serverId}/${proof.backupId}`, mode: 'ro' }],
    [
      stageSlot,
      {
        destination: `${stageRoot}/${proof.serverId}/${proof.restoreId}`,
        mode: 'rw',
      },
    ],
    [proof.roots.data, { destination: '/data', mode: 'rw' }],
  ]);
  if (proof.mounts.length !== expected.size) {
    throw new Error('mount set is not exact');
  }
  for (const mount of proof.mounts) {
    const contract = expected.get(mount.source);
    if (contract === undefined) throw new Error('unexpected mount source');
    if (contract.destination !== mount.destination || contract.mode !== mount.mode) {
      throw new Error('mount destination or mode mismatch');
    }
    if (mount.device.length === 0 || mount.inode.length === 0) {
      throw new Error('mount identity missing');
    }
  }
};

export type ExpectedRestore = {
  serverId: string;
  backupId: string;
  backupManifestSha256: string;
  backupArchiveSha256: string;
  backupArchiveBytes: number;
};

export const validateHostProof = (
  raw: z.input<typeof hostProofSchema>,
  config: FilesystemConfig,
  expected: ExpectedRestore,
  now = Date.now(),
): HostProof => {
  if (
    config.backupPathHost === null ||
    config.restoreStagePathHost === null ||
    config.dataPathHost === null ||
    config.dataBindSource === null
  ) {
    throw new Error('restore host roots are not configured');
  }
  if (config.dataBindSource !== config.dataPathHost) {
    throw new Error('MC_DATA_BIND_SOURCE must equal MC_DATA_PATH_HOST');
  }
  const proof = hostProofSchema.parse(raw);
  if (
    !isCanonicalUuidV4(proof.restoreId) ||
    !isCanonicalUuidV4(proof.serverId) ||
    !isCanonicalUuidV4(proof.backupId)
  ) {
    throw new Error('proof ids are not canonical');
  }
  if (
    proof.serverId !== expected.serverId ||
    proof.backupId !== expected.backupId ||
    proof.backupManifestSha256 !== expected.backupManifestSha256 ||
    proof.backupArchiveSha256 !== expected.backupArchiveSha256 ||
    proof.backupArchiveBytes !== expected.backupArchiveBytes
  ) {
    throw new Error('proof receipt mismatch');
  }
  if (proof.roots.backup !== config.backupPathHost) throw new Error('backup root mismatch');
  if (proof.roots.stage !== config.restoreStagePathHost) throw new Error('stage root mismatch');
  if (proof.roots.data !== config.dataPathHost) throw new Error('data root mismatch');
  const stageSlot = expectedStageSlot(proof.roots.stage, proof.serverId, proof.restoreId);
  const backupPair = expectedBackupPair(proof.roots.backup, proof.serverId, proof.backupId);
  if (proof.stageSlot.path !== stageSlot || !contained(proof.roots.stage, stageSlot)) {
    throw new Error('stage slot path mismatch');
  }
  if (!contained(proof.roots.backup, backupPair)) throw new Error('backup pair containment failed');
  if (!contained(proof.roots.data, path.join(proof.roots.data, proof.serverId))) {
    throw new Error('data target containment failed');
  }
  assertMounts(proof, backupPair, stageSlot, config.restoreStageRoot);
  if (
    proof.quota.bytes <= 0 ||
    proof.quota.inodes <= 0 ||
    proof.quota.headroomBytes > proof.quota.bytes ||
    proof.quota.headroomInodes > proof.quota.inodes
  ) {
    throw new Error('quota proof invalid');
  }
  const issued = Date.parse(proof.issuedAt);
  const expires = Date.parse(proof.expiresAt);
  if (
    !Number.isFinite(issued) ||
    !Number.isFinite(expires) ||
    issued > now ||
    expires < now ||
    now - issued > HOST_PROOF_MAX_AGE_MS
  ) {
    throw new Error('proof is stale or not yet valid');
  }
  return proof;
};

export const loadHostProof = async (
  config: FilesystemConfig,
  expected: ExpectedRestore,
): Promise<HostProof> => {
  if (config.hostProofDir === null) throw new Error('host proof directory is not configured');
  let names: string[];
  try {
    names = await fs.readdir(config.hostProofDir);
  } catch {
    throw new Error('host proof directory unavailable');
  }
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(await fs.readFile(path.join(config.hostProofDir, name), 'utf8'));
    } catch {
      continue;
    }
    try {
      // SAFETY: raw is produced by JSON.parse at this file boundary; validateHostProof applies the strict schema before returning.
      const proof = validateHostProof(raw as z.input<typeof hostProofSchema>, config, expected);
      return proof;
    } catch {}
  }
  throw new Error('no matching host proof');
};
