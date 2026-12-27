/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
import crypto from 'node:crypto';
import { type BigIntStats, promises as fs, constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { EXTENSIONS_MAX_JAR_BYTES } from './extensions.resources';
import { isCanonicalExtensionUuid } from './extensions-control';
import {
  type ExtensionOperationState,
  isExtensionOperationState,
} from './extensions-operation-state';
import { parseExtensionStrictJson } from './extensions-strict-json';

export const EXTENSIONS_JOURNAL_MAX_BYTES = 4_096;
export const EXTENSIONS_INTAKE_CHUNK_BYTES = 64 * 1024;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const INODE_PATTERN = /^[0-9]{1,20}$/u;
const LEAF_PATTERN =
  /^mp-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.jar$/u;

export interface ExtensionJournalFingerprint {
  readonly leaf: string;
  readonly inode: string;
  readonly device: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface ExtensionJournalV1 {
  readonly version: 1;
  readonly serverId: string;
  readonly enrollmentId: string;
  readonly operationId: string;
  readonly phase: ExtensionOperationState;
  readonly orientation: {
    readonly expected: ExtensionJournalFingerprint | null;
    readonly actual: ExtensionJournalFingerprint | null;
  };
  readonly sealed: boolean;
  readonly seal: string;
}

export type ExtensionJournalParseResult =
  | { readonly ok: true; readonly journal: ExtensionJournalV1 }
  | { readonly ok: false; readonly reason: 'JOURNAL_PARSE' | 'JOURNAL_SCHEMA' | 'JOURNAL_SEAL' };

export type ExtensionIntakeFailure =
  | 'INVALID_APPROVAL'
  | 'TOO_LARGE'
  | 'SOURCE_OPEN'
  | 'SOURCE_NOT_REGULAR'
  | 'SOURCE_LINK_COUNT'
  | 'SOURCE_MODE'
  | 'SOURCE_SIZE_MISMATCH'
  | 'SOURCE_HASH_MISMATCH'
  | 'SOURCE_CHANGED'
  | 'DESTINATION_EXISTS'
  | 'DESTINATION_WRITE'
  | 'DESTINATION_VERIFY'
  | 'VERIFY_FAILED';

export interface ExtensionArtifactApproval {
  readonly bytes: number;
  readonly sha256: string;
}

export interface ExtensionIntakeReceipt {
  readonly bytes: number;
  readonly sha256: string;
  readonly inode: string;
  readonly device: string;
}

export type ExtensionIntakeResult =
  | { readonly ok: true; readonly receipt: ExtensionIntakeReceipt }
  | { readonly ok: false; readonly reason: ExtensionIntakeFailure };

interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly mode: number;
  readonly nlink: number;
  readonly uid: number;
}

const toIdentity = (stats: BigIntStats): FileIdentity => ({
  dev: stats.dev,
  ino: stats.ino,
  size: stats.size,
  mtimeMs: Number(stats.mtimeMs),
  ctimeMs: Number(stats.ctimeMs),
  mode: Number(stats.mode),
  nlink: Number(stats.nlink),
  uid: Number(stats.uid),
});

const sameIdentity = (a: FileIdentity, b: FileIdentity): boolean =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mtimeMs === b.mtimeMs &&
  a.ctimeMs === b.ctimeMs &&
  a.mode === b.mode &&
  a.nlink === b.nlink &&
  a.uid === b.uid;

const isValidApproval = (approval: ExtensionArtifactApproval): boolean =>
  Number.isSafeInteger(approval.bytes) &&
  approval.bytes > 0 &&
  approval.bytes <= EXTENSIONS_MAX_JAR_BYTES &&
  SHA256_PATTERN.test(approval.sha256);

const statSource = async (handle: Awaited<ReturnType<typeof fs.open>>): Promise<FileIdentity> => {
  const stats = await handle.stat({ bigint: true });
  return toIdentity(stats);
};

const hashHandle = async (
  handle: Awaited<ReturnType<typeof fs.open>>,
  limit: number,
): Promise<{ bytes: number; sha256: string }> => {
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.alloc(EXTENSIONS_INTAKE_CHUNK_BYTES);
  let offset = 0;
  let total = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > limit) break;
    hash.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return { bytes: total, sha256: hash.digest('hex') };
};

export const verifySealedExtensionArtifact = async (
  filePath: string,
  approval: ExtensionArtifactApproval,
): Promise<ExtensionIntakeResult> => {
  if (!isValidApproval(approval)) return { ok: false, reason: 'INVALID_APPROVAL' };
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const before = await statSource(handle);
    if ((before.mode & 0o170000) !== 0o100000) return { ok: false, reason: 'SOURCE_NOT_REGULAR' };
    if (before.nlink !== 1) return { ok: false, reason: 'SOURCE_LINK_COUNT' };
    if ((before.mode & 0o022) !== 0) return { ok: false, reason: 'SOURCE_MODE' };
    if (Number(before.size) !== approval.bytes) {
      return { ok: false, reason: 'SOURCE_SIZE_MISMATCH' };
    }
    const result = await hashHandle(handle, approval.bytes);
    if (result.bytes !== approval.bytes) return { ok: false, reason: 'SOURCE_SIZE_MISMATCH' };
    if (result.sha256 !== approval.sha256) return { ok: false, reason: 'SOURCE_HASH_MISMATCH' };
    const after = await statSource(handle);
    if (!sameIdentity(before, after)) return { ok: false, reason: 'SOURCE_CHANGED' };
    return {
      ok: true,
      receipt: {
        bytes: result.bytes,
        sha256: result.sha256,
        inode: after.ino.toString(),
        device: after.dev.toString(),
      },
    };
  } catch {
    return { ok: false, reason: 'SOURCE_OPEN' };
  } finally {
    if (handle !== null) await handle.close().catch(() => undefined);
  }
};

/**
 * Bounded intake copy: opens the exact approved inbox leaf without following
 * links, counts and hashes the stream, writes an exclusive private store copy
 * (0600) and fsyncs it plus its directory before returning a typed receipt.
 * Any mismatch, short write or churn fails closed and removes only the newly
 * created destination.
 */
export const sealExtensionIntakeArtifact = async (
  sourcePath: string,
  destinationPath: string,
  approval: ExtensionArtifactApproval,
): Promise<ExtensionIntakeResult> => {
  if (!isValidApproval(approval)) return { ok: false, reason: 'INVALID_APPROVAL' };
  let source: Awaited<ReturnType<typeof fs.open>> | null = null;
  let destination: Awaited<ReturnType<typeof fs.open>> | null = null;
  let destinationCreated = false;
  const cleanup = async (): Promise<void> => {
    if (destination !== null) await destination.close().catch(() => undefined);
    if (destinationCreated) {
      await fs.unlink(destinationPath).catch(() => undefined);
      try {
        const dir = await fs.open(path.dirname(destinationPath), fsConstants.O_RDONLY);
        await dir.sync().catch(() => undefined);
        await dir.close();
      } catch {
        // directory sync is best-effort only on cleanup after failure
      }
    }
  };
  try {
    source = await fs.open(sourcePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const sourceBefore = await statSource(source);
    if ((sourceBefore.mode & 0o170000) !== 0o100000) {
      return { ok: false, reason: 'SOURCE_NOT_REGULAR' };
    }
    if (sourceBefore.nlink !== 1) return { ok: false, reason: 'SOURCE_LINK_COUNT' };
    if ((sourceBefore.mode & 0o022) !== 0) return { ok: false, reason: 'SOURCE_MODE' };
    if (Number(sourceBefore.size) !== approval.bytes) {
      return { ok: false, reason: 'SOURCE_SIZE_MISMATCH' };
    }
    try {
      destination = await fs.open(
        destinationPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
        0o600,
      );
      destinationCreated = true;
    } catch {
      return { ok: false, reason: 'DESTINATION_EXISTS' };
    }
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.alloc(EXTENSIONS_INTAKE_CHUNK_BYTES);
    let offset = 0;
    let total = 0;
    for (;;) {
      const { bytesRead } = await source.read(buffer, 0, buffer.length, offset);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > approval.bytes) return { ok: false, reason: 'SOURCE_SIZE_MISMATCH' };
      hash.update(buffer.subarray(0, bytesRead));
      try {
        await destination.write(buffer, 0, bytesRead);
      } catch {
        return { ok: false, reason: 'DESTINATION_WRITE' };
      }
      offset += bytesRead;
    }
    if (total !== approval.bytes) return { ok: false, reason: 'SOURCE_SIZE_MISMATCH' };
    const digest = hash.digest('hex');
    if (digest !== approval.sha256) return { ok: false, reason: 'SOURCE_HASH_MISMATCH' };
    const sourceAfter = await statSource(source);
    if (!sameIdentity(sourceBefore, sourceAfter)) {
      return { ok: false, reason: 'SOURCE_CHANGED' };
    }
    try {
      await destination.sync();
      const entry = await statSource(destination);
      if ((entry.mode & 0o170000) !== 0o100000 || (entry.mode & 0o777) !== 0o600) {
        return { ok: false, reason: 'DESTINATION_VERIFY' };
      }
    } catch {
      return { ok: false, reason: 'DESTINATION_WRITE' };
    }
    await destination.close().catch(() => undefined);
    destination = null;
    try {
      const dir = await fs.open(path.dirname(destinationPath), fsConstants.O_RDONLY);
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    } catch {
      return { ok: false, reason: 'DESTINATION_WRITE' };
    }
    const verified = await verifySealedExtensionArtifact(destinationPath, approval);
    if (!verified.ok) return { ok: false, reason: 'DESTINATION_VERIFY' };
    destinationCreated = false;
    return verified;
  } catch {
    return { ok: false, reason: 'SOURCE_OPEN' };
  } finally {
    if (destination !== null) await destination.close().catch(() => undefined);
    if (source !== null) await source.close().catch(() => undefined);
    if (destinationCreated) await cleanup();
  }
};

const parseFingerprint = (
  raw: unknown,
  nullable: boolean,
): ExtensionJournalFingerprint | null | 'invalid' => {
  if (raw === null) return nullable ? null : 'invalid';
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'invalid';
  // SAFETY: parseExtensionStrictJson returned a bounded plain JSON object;
  // each field below is validated by type and pattern before use.
  const value = raw as {
    readonly leaf?: unknown;
    readonly inode?: unknown;
    readonly device?: unknown;
    readonly bytes?: unknown;
    readonly sha256?: unknown;
  };
  if (
    typeof value.leaf !== 'string' ||
    !LEAF_PATTERN.test(value.leaf) ||
    typeof value.inode !== 'string' ||
    !INODE_PATTERN.test(value.inode) ||
    typeof value.device !== 'string' ||
    !INODE_PATTERN.test(value.device) ||
    typeof value.bytes !== 'number' ||
    !Number.isSafeInteger(value.bytes) ||
    value.bytes <= 0 ||
    value.bytes > EXTENSIONS_MAX_JAR_BYTES ||
    typeof value.sha256 !== 'string' ||
    !SHA256_PATTERN.test(value.sha256)
  ) {
    return 'invalid';
  }
  return {
    leaf: value.leaf,
    inode: value.inode,
    device: value.device,
    bytes: value.bytes,
    sha256: value.sha256,
  };
};

const journalSeal = (payload: {
  readonly version: 1;
  readonly serverId: string;
  readonly enrollmentId: string;
  readonly operationId: string;
  readonly phase: ExtensionOperationState;
  readonly orientation: {
    readonly expected: ExtensionJournalFingerprint | null;
    readonly actual: ExtensionJournalFingerprint | null;
  };
  readonly sealed: boolean;
}): string =>
  crypto
    .createHash('sha256')
    .update(
      JSON.stringify([
        1,
        payload.serverId,
        payload.enrollmentId,
        payload.operationId,
        payload.phase,
        payload.orientation.expected,
        payload.orientation.actual,
        payload.sealed,
      ]),
      'utf8',
    )
    .digest('hex');

export const createSealedJournal = (input: {
  readonly serverId: string;
  readonly enrollmentId: string;
  readonly operationId: string;
  readonly phase: ExtensionOperationState;
  readonly orientation: {
    readonly expected: ExtensionJournalFingerprint | null;
    readonly actual: ExtensionJournalFingerprint | null;
  };
  readonly sealed: boolean;
}): ExtensionJournalV1 => {
  const payload = {
    version: 1 as const,
    serverId: input.serverId,
    enrollmentId: input.enrollmentId,
    operationId: input.operationId,
    phase: input.phase,
    orientation: input.orientation,
    sealed: input.sealed,
  };
  return { ...payload, seal: journalSeal(payload) };
};

export const parseExtensionJournal = (text: string): ExtensionJournalParseResult => {
  if (Buffer.byteLength(text, 'utf8') > EXTENSIONS_JOURNAL_MAX_BYTES) {
    return { ok: false, reason: 'JOURNAL_PARSE' };
  }
  let parsed: unknown;
  try {
    parsed = parseExtensionStrictJson(text);
  } catch {
    return { ok: false, reason: 'JOURNAL_PARSE' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: 'JOURNAL_SCHEMA' };
  }
  // SAFETY: strict JSON parse produced a plain object; fields are validated
  // explicitly below before any journal value is returned.
  const value = parsed as {
    readonly version?: unknown;
    readonly serverId?: unknown;
    readonly enrollmentId?: unknown;
    readonly operationId?: unknown;
    readonly phase?: unknown;
    readonly orientation?: unknown;
    readonly sealed?: unknown;
    readonly seal?: unknown;
  };
  if (
    value.version !== 1 ||
    typeof value.serverId !== 'string' ||
    !isCanonicalExtensionUuid(value.serverId) ||
    typeof value.enrollmentId !== 'string' ||
    !isCanonicalExtensionUuid(value.enrollmentId) ||
    typeof value.operationId !== 'string' ||
    !isCanonicalExtensionUuid(value.operationId) ||
    !isExtensionOperationState(value.phase) ||
    typeof value.sealed !== 'boolean' ||
    typeof value.seal !== 'string' ||
    !SHA256_PATTERN.test(value.seal) ||
    typeof value.orientation !== 'object' ||
    value.orientation === null ||
    Array.isArray(value.orientation)
  ) {
    return { ok: false, reason: 'JOURNAL_SCHEMA' };
  }
  // SAFETY: orientation was checked to be a non-array object; each nested
  // fingerprint is validated by parseFingerprint.
  const orientation = value.orientation as {
    readonly expected?: unknown;
    readonly actual?: unknown;
  };
  const expected = parseFingerprint(orientation.expected, true);
  const actual = parseFingerprint(orientation.actual, true);
  if (expected === 'invalid' || actual === 'invalid') {
    return { ok: false, reason: 'JOURNAL_SCHEMA' };
  }
  const payload = {
    version: 1 as const,
    serverId: value.serverId,
    enrollmentId: value.enrollmentId,
    operationId: value.operationId,
    phase: value.phase,
    orientation: { expected, actual },
    sealed: value.sealed,
  };
  if (journalSeal(payload) !== value.seal) {
    return { ok: false, reason: 'JOURNAL_SEAL' };
  }
  return { ok: true, journal: { ...payload, seal: value.seal } };
};

export const writeExtensionJournalExclusive = async (
  filePath: string,
  journal: ExtensionJournalV1,
): Promise<
  { readonly ok: true } | { readonly ok: false; readonly reason: ExtensionIntakeFailure }
> => {
  const text = JSON.stringify(journal);
  if (Buffer.byteLength(text, 'utf8') > EXTENSIONS_JOURNAL_MAX_BYTES) {
    return { ok: false, reason: 'DESTINATION_VERIFY' };
  }
  if (parseExtensionJournal(text).ok !== true) return { ok: false, reason: 'DESTINATION_VERIFY' };
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  let created = false;
  try {
    handle = await fs.open(
      filePath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600,
    );
    created = true;
    await handle.writeFile(text, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    const dir = await fs.open(path.dirname(filePath), fsConstants.O_RDONLY);
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
    return { ok: true };
  } catch {
    if (handle !== null) await handle.close().catch(() => undefined);
    if (created) await fs.unlink(filePath).catch(() => undefined);
    return { ok: false, reason: 'DESTINATION_WRITE' };
  }
};

export const readExtensionJournalBounded = async (
  filePath: string,
): Promise<ExtensionJournalParseResult> => {
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const before = await statSource(handle);
    if (
      (before.mode & 0o170000) !== 0o100000 ||
      before.nlink !== 1 ||
      (before.mode & 0o077) !== 0 ||
      before.size > BigInt(EXTENSIONS_JOURNAL_MAX_BYTES)
    ) {
      return { ok: false, reason: 'JOURNAL_SCHEMA' };
    }
    const buffer = Buffer.alloc(EXTENSIONS_JOURNAL_MAX_BYTES + 1);
    let offset = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
      if (offset > EXTENSIONS_JOURNAL_MAX_BYTES) break;
    }
    const after = await statSource(handle);
    if (!sameIdentity(before, after)) return { ok: false, reason: 'JOURNAL_SCHEMA' };
    return parseExtensionJournal(buffer.subarray(0, offset).toString('utf8'));
  } catch {
    return { ok: false, reason: 'JOURNAL_PARSE' };
  } finally {
    if (handle !== null) await handle.close().catch(() => undefined);
  }
};
