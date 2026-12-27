/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
import crypto from 'node:crypto';
import { promises as fs, constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { EXTENSIONS_MAX_JAR_BYTES, EXTENSIONS_MAX_LOADER_ENTRIES } from './extensions.resources';

export const extensionLiveLeaf = (packageId: string): string => `mp-${packageId}.jar`;

export const isManagedExtensionLeaf = (leaf: string): boolean =>
  /^mp-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.jar$/u.test(leaf);

export type ExtensionPrestartReason =
  | 'CUSTODY_MISMATCH'
  | 'CUSTODY_UNAVAILABLE'
  | 'HOLD_ACTIVE'
  | 'TARGET_MISMATCH'
  | 'CATALOG_DRIFT'
  | 'CATALOG_UNAVAILABLE'
  | 'SCRATCH_PRESENT'
  | 'LOADER_UNAVAILABLE'
  | 'LOADER_ENTRY_CAP'
  | 'UNEXPECTED_ENTRY'
  | 'BAD_ENTRY'
  | 'EXECUTABLE_ENTRY'
  | 'MISSING_ARTIFACT'
  | 'DIGEST_MISMATCH'
  | 'APPROVAL_REQUIRED';

export interface ExtensionExpectedEnabled {
  readonly packageId: string;
  readonly releaseId: string;
  readonly digest: string;
  readonly approved: boolean;
}

export interface ExtensionStoppedTreeEntry {
  readonly name: string;
  readonly type: 'file' | 'symlink' | 'directory' | 'other';
  readonly size: number;
  readonly mode: number;
  readonly nlink: number;
  readonly digest: string | null;
}

export interface ExtensionStoppedTreeScan {
  readonly directoryAvailable: boolean;
  readonly entries: readonly ExtensionStoppedTreeEntry[];
  readonly overflow: boolean;
}

export interface ExtensionPrestartContext {
  readonly custody: 'ok' | 'mismatch' | 'unavailable';
  readonly hold: boolean;
  readonly targetMatches: boolean;
  readonly catalog: 'stable' | 'drifted' | 'unavailable';
  readonly scratchPresent: boolean;
}

export type ExtensionPrestartDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly reasons: readonly ExtensionPrestartReason[] };

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const CHUNK_BYTES = 64 * 1024;

const hashFileBounded = async (
  filePath: string,
  maxBytes: number,
): Promise<{ digest: string; size: number } | null> => {
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.alloc(CHUNK_BYTES);
    let offset = 0;
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) return null;
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    return { digest: hash.digest('hex'), size: total };
  } catch {
    return null;
  } finally {
    if (handle !== null) await handle.close().catch(() => undefined);
  }
};

/**
 * Bounded read-only scan of a stopped profile loader directory. Never follows
 * links, never extracts files and refuses silently truncated views (overflow).
 */
export const scanStoppedExtensionLoaderTree = async (
  loaderDir: string,
): Promise<ExtensionStoppedTreeScan> => {
  let names: string[];
  try {
    const dir = await fs.opendir(loaderDir);
    names = [];
    try {
      for await (const entry of dir) {
        names.push(entry.name);
        if (names.length > EXTENSIONS_MAX_LOADER_ENTRIES) break;
      }
    } finally {
      await dir.close().catch(() => undefined);
    }
  } catch {
    return { directoryAvailable: false, entries: [], overflow: false };
  }
  const overflow = names.length > EXTENSIONS_MAX_LOADER_ENTRIES;
  const boundedNames = names.slice(0, EXTENSIONS_MAX_LOADER_ENTRIES).sort();
  const entries: ExtensionStoppedTreeEntry[] = [];
  for (const name of boundedNames) {
    const target = path.join(loaderDir, name);
    let stats: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      stats = await fs.lstat(target);
    } catch {
      return { directoryAvailable: false, entries: [], overflow: false };
    }
    const mode = stats.mode;
    if (stats.isSymbolicLink()) {
      entries.push({
        name,
        type: 'symlink',
        size: stats.size,
        mode,
        nlink: stats.nlink,
        digest: null,
      });
      continue;
    }
    if (stats.isDirectory()) {
      entries.push({
        name,
        type: 'directory',
        size: stats.size,
        mode,
        nlink: stats.nlink,
        digest: null,
      });
      continue;
    }
    if (!stats.isFile()) {
      entries.push({
        name,
        type: 'other',
        size: stats.size,
        mode,
        nlink: stats.nlink,
        digest: null,
      });
      continue;
    }
    if (stats.size > EXTENSIONS_MAX_JAR_BYTES || stats.nlink !== 1) {
      entries.push({
        name,
        type: 'file',
        size: stats.size,
        mode,
        nlink: stats.nlink,
        digest: null,
      });
      continue;
    }
    const hashed = await hashFileBounded(target, EXTENSIONS_MAX_JAR_BYTES);
    entries.push({
      name,
      type: 'file',
      size: stats.size,
      mode,
      nlink: stats.nlink,
      digest: hashed?.digest ?? null,
    });
  }
  return { directoryAvailable: true, entries, overflow };
};

/**
 * Pure stopped-tree prestart verifier seam (design §3). Evaluates the exact
 * enabled set against the scanned live loader tree, approvals, custody, hold,
 * catalog freshness and scratch inventory without performing I/O itself.
 */
export const evaluateExtensionPrestart = (input: {
  readonly context: ExtensionPrestartContext;
  readonly expected: readonly ExtensionExpectedEnabled[];
  readonly scan: ExtensionStoppedTreeScan;
}): ExtensionPrestartDecision => {
  const reasons: ExtensionPrestartReason[] = [];
  const { context, scan } = input;
  if (context.custody === 'mismatch') reasons.push('CUSTODY_MISMATCH');
  if (context.custody === 'unavailable') reasons.push('CUSTODY_UNAVAILABLE');
  if (context.hold) reasons.push('HOLD_ACTIVE');
  if (!context.targetMatches) reasons.push('TARGET_MISMATCH');
  if (context.catalog === 'drifted') reasons.push('CATALOG_DRIFT');
  if (context.catalog === 'unavailable') reasons.push('CATALOG_UNAVAILABLE');
  if (context.scratchPresent) reasons.push('SCRATCH_PRESENT');
  if (!scan.directoryAvailable) reasons.push('LOADER_UNAVAILABLE');
  if (scan.overflow) reasons.push('LOADER_ENTRY_CAP');
  const expectedByName = new Map<string, ExtensionExpectedEnabled>();
  for (const item of input.expected) {
    if (!isManagedExtensionLeaf(extensionLiveLeaf(item.packageId))) {
      reasons.push('TARGET_MISMATCH');
      continue;
    }
    if (!SHA256_PATTERN.test(item.digest)) reasons.push('TARGET_MISMATCH');
    if (!item.approved) reasons.push('APPROVAL_REQUIRED');
    const leaf = extensionLiveLeaf(item.packageId);
    if (expectedByName.has(leaf)) reasons.push('TARGET_MISMATCH');
    expectedByName.set(leaf, item);
  }
  if (scan.entries.length > EXTENSIONS_MAX_LOADER_ENTRIES) reasons.push('LOADER_ENTRY_CAP');
  const seen = new Set<string>();
  for (const entry of scan.entries) {
    if (seen.has(entry.name)) reasons.push('BAD_ENTRY');
    seen.add(entry.name);
    const expected = expectedByName.get(entry.name);
    if (expected === undefined) {
      reasons.push('UNEXPECTED_ENTRY');
      continue;
    }
    if (entry.type !== 'file' || entry.nlink !== 1) {
      reasons.push('BAD_ENTRY');
      continue;
    }
    if ((entry.mode & 0o111) !== 0) reasons.push('EXECUTABLE_ENTRY');
    if ((entry.mode & 0o170000) !== 0o100000) reasons.push('BAD_ENTRY');
    if (entry.digest === null || entry.digest !== expected.digest) {
      reasons.push('DIGEST_MISMATCH');
    }
    if (entry.size <= 0 || entry.size > EXTENSIONS_MAX_JAR_BYTES) reasons.push('BAD_ENTRY');
  }
  for (const leaf of expectedByName.keys()) {
    if (!seen.has(leaf)) reasons.push('MISSING_ARTIFACT');
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons: [...new Set(reasons)].sort() };
};
