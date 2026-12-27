/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
import { isCanonicalExtensionUuid } from './extensions-control';

export const EXTENSION_OPERATION_ACTIONS = [
  'install',
  'update',
  'enable',
  'disable',
  'remove',
  'rollback',
] as const;
export type ExtensionOperationAction = (typeof EXTENSION_OPERATION_ACTIONS)[number];

export interface ExtensionOperationHeaders {
  readonly idempotencyKey: string;
  readonly inventoryRevision: string;
}

export interface ExtensionOperationBody {
  readonly action: ExtensionOperationAction;
  readonly packageId: string;
  readonly releaseId?: string;
  readonly backupId?: string;
  readonly confirm: true;
}

export interface ExtensionOperationRequest {
  readonly idempotencyKey: string;
  readonly inventoryRevision: string;
  readonly action: ExtensionOperationAction;
  readonly packageId: string;
  readonly releaseId?: string;
  readonly backupId?: string;
  readonly confirm: true;
}

const STRONG_ETAG_PATTERN = /^"([0-9a-f]{64})"$/u;

const singleHeader = (
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | null => {
  const value = headers[name];
  if (typeof value !== 'string' || value.length === 0 || value.includes(',')) return null;
  return value;
};

/**
 * Canonical mutation headers (design §5): canonical UUID Idempotency-Key and
 * one strong quoted If-Match carrying the 64-hex inventory revision. Missing,
 * duplicate, weak, comma-joined or malformed headers return null.
 */
export const parseExtensionOperationHeaders = (
  headers: Record<string, string | string[] | undefined>,
): ExtensionOperationHeaders | null => {
  const idempotencyKey = singleHeader(headers, 'idempotency-key');
  if (idempotencyKey === null || !isCanonicalExtensionUuid(idempotencyKey)) return null;
  const ifMatch = singleHeader(headers, 'if-match');
  if (ifMatch === null) return null;
  const match = STRONG_ETAG_PATTERN.exec(ifMatch);
  if (match === null) return null;
  const inventoryRevision = match[1];
  if (inventoryRevision === undefined) return null;
  return Object.freeze({ idempotencyKey, inventoryRevision });
};

interface RawOperationBody {
  readonly action?: unknown;
  readonly packageId?: unknown;
  readonly confirm?: unknown;
  readonly releaseId?: unknown;
  readonly backupId?: unknown;
}

const isPlainObject = (value: unknown): value is RawOperationBody => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

interface MutableOperationBody {
  action: ExtensionOperationAction;
  packageId: string;
  confirm: true;
  releaseId?: string;
  backupId?: string;
}

export const isExtensionOperationAction = (value: unknown): value is ExtensionOperationAction =>
  typeof value === 'string' && EXTENSION_OPERATION_ACTIONS.some((action) => action === value);

const releaseRequiredFor = (action: ExtensionOperationAction): boolean =>
  action === 'install' || action === 'update' || action === 'rollback';

const backupRequiredFor = (action: ExtensionOperationAction): boolean =>
  action === 'update' || action === 'remove' || action === 'rollback';

/**
 * Exact JSON body per design §5: `{action, packageId, confirm: true}` plus
 * releaseId only for install/update/rollback and backupId only for
 * update/remove/rollback. Unknown or missing fields are rejected.
 */
export const parseExtensionOperationBody = (raw: unknown): ExtensionOperationBody | null => {
  if (!isPlainObject(raw)) return null;
  const action = raw.action;
  if (!isExtensionOperationAction(action)) return null;
  const keys = ['action', 'packageId', 'confirm'];
  if (releaseRequiredFor(action)) keys.push('releaseId');
  if (backupRequiredFor(action)) keys.push('backupId');
  const actualKeys = Object.keys(raw);
  if (actualKeys.length !== keys.length) return null;
  if (!keys.every((key) => Object.hasOwn(raw, key))) return null;
  if (raw.confirm !== true) return null;
  const packageId = raw.packageId;
  if (!isCanonicalExtensionUuid(packageId)) return null;
  let releaseId: string | undefined;
  if (releaseRequiredFor(action)) {
    if (!isCanonicalExtensionUuid(raw.releaseId)) return null;
    releaseId = raw.releaseId;
  }
  let backupId: string | undefined;
  if (backupRequiredFor(action)) {
    if (!isCanonicalExtensionUuid(raw.backupId)) return null;
    backupId = raw.backupId;
  }
  const body: MutableOperationBody = { action, packageId, confirm: true };
  if (releaseId !== undefined) body.releaseId = releaseId;
  if (backupId !== undefined) body.backupId = backupId;
  return Object.freeze(body);
};

export const parseExtensionOperationRequest = (
  headers: Record<string, string | string[] | undefined>,
  rawBody: unknown,
): ExtensionOperationRequest | null => {
  const parsedHeaders = parseExtensionOperationHeaders(headers);
  if (parsedHeaders === null) return null;
  const body = parseExtensionOperationBody(rawBody);
  if (body === null) return null;
  return Object.freeze({ ...parsedHeaders, ...body });
};
