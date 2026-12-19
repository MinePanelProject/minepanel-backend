import { z } from 'zod';

const uuidV4 = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/u);
const nonNegativeInt = z.number().int().nonnegative();

export const manifestV1Schema = z.object({
  manifestVersion: z.literal(1),
  backupId: uuidV4,
  serverId: uuidV4,
  version: z.string().min(1).max(32),
  createdAt: z.string().min(1),
  format: z.literal('tar.gz'),
  archiveBytes: nonNegativeInt,
  sourceBytes: nonNegativeInt,
  largestFileBytes: nonNegativeInt,
  entries: nonNegativeInt,
  durationMs: nonNegativeInt,
  sha256: sha256Hex,
  exclusionPolicy: z.literal('d8-v1'),
});

export const backupStatusSchema = z.object({
  version: z.literal(1),
  serverId: uuidV4,
  backupId: uuidV4,
  state: z.enum(['RUNNING', 'SUCCEEDED', 'FAILED', 'AMBIGUOUS']),
  manifest: manifestV1Schema.nullable(),
  manifestSha256: sha256Hex.nullable(),
  error: z.string().min(1).max(64).nullable(),
});

export const capacitySchema = z.object({
  version: z.literal(1),
  quotaBytes: nonNegativeInt,
  usedBytes: nonNegativeInt,
  archiveBudgetBytes: nonNegativeInt,
});

export const readinessSchema = z.object({
  version: z.literal(1),
  ready: z.literal(true),
  sourceRoot: z.object({ device: z.string().min(1), inode: z.string().min(1) }),
});

export const verifyArtifactPayloadSchema = z.object({
  archiveBytes: nonNegativeInt,
  archiveSha256: sha256Hex,
  manifestSha256: sha256Hex,
  minecraftVersion: z.string().min(1).max(32),
  sourceBytes: nonNegativeInt,
  largestFileBytes: nonNegativeInt,
  entries: nonNegativeInt,
});

export const verifyArtifactStatusSchema = z.object({
  version: z.literal(1),
  status: z.enum(['VERIFYING', 'VERIFIED']),
});

export const helperErrorSchema = z.object({
  version: z.literal(1),
  error: z.string().min(1).max(64),
});

export type BackupStatusPayload = z.infer<typeof backupStatusSchema>;
export type VerifyArtifactPayload = z.infer<typeof verifyArtifactPayloadSchema>;
export type VerifyArtifactStatus = z.infer<typeof verifyArtifactStatusSchema>;
export type CapacityPayload = z.infer<typeof capacitySchema>;
