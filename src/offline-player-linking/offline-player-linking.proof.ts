/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/no-known-value-widening */
import { isCanonicalId, isOfflinePlayerName } from './offline-player-linking.identity';

export const TOTP_PATTERN = /^\d{6}$/u;
export const MAX_PASSWORD_BYTES = 72;
export const MAX_PROOF_CREDENTIAL_BYTES = 12 * 1024;
const MAX_TOTP_BYTES = 6;

export interface OfflineTotpField {
  readonly totp?: string;
}

export type OfflineStepUpProof =
  | ({ readonly kind: 'password'; readonly password: string } & OfflineTotpField)
  | ({ readonly kind: 'google'; readonly credential: string } & OfflineTotpField);

export type OfflinePrepareRequest =
  | { readonly action: 'link'; readonly serverId: string; readonly name: string }
  | { readonly action: 'rename'; readonly linkId: string; readonly name: string }
  | { readonly action: 'unlink'; readonly linkId: string };

export interface OfflineConfirmRequest {
  readonly intentId: string;
  readonly proof: OfflineStepUpProof;
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

const hasExactKeys = (
  record: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean => {
  const keys = Object.keys(record);
  for (const key of required) {
    if (!Object.hasOwn(record, key)) return false;
  }
  for (const key of keys) {
    if (!required.includes(key) && !optional.includes(key)) return false;
  }
  return true;
};

const parseTotpOptional = (record: Record<string, unknown>): { ok: boolean; totp?: string } => {
  if (!Object.hasOwn(record, 'totp')) return { ok: true };
  const value = record.totp;
  if (typeof value !== 'string' || !TOTP_PATTERN.test(value)) return { ok: false };
  if (Buffer.byteLength(value, 'utf8') > MAX_TOTP_BYTES) return { ok: false };
  return { ok: true, totp: value };
};

export const parseStepUpProof = (value: unknown): OfflineStepUpProof | null => {
  if (!isPlainRecord(value)) return null;
  const kind = value.kind;
  if (kind === 'password') {
    if (!hasExactKeys(value, ['kind', 'password'], ['totp'])) return null;
    const password = value.password;
    if (typeof password !== 'string' || password.length === 0) return null;
    if (Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) return null;
    const totp = parseTotpOptional(value);
    if (!totp.ok) return null;
    return totp.totp === undefined
      ? { kind: 'password', password }
      : { kind: 'password', password, totp: totp.totp };
  }
  if (kind === 'google') {
    if (!hasExactKeys(value, ['kind', 'credential'], ['totp'])) return null;
    const credential = value.credential;
    if (typeof credential !== 'string' || credential.length === 0) return null;
    if (Buffer.byteLength(credential, 'utf8') > MAX_PROOF_CREDENTIAL_BYTES) return null;
    const totp = parseTotpOptional(value);
    if (!totp.ok) return null;
    return totp.totp === undefined
      ? { kind: 'google', credential }
      : { kind: 'google', credential, totp: totp.totp };
  }
  return null;
};

export const parsePrepareRequest = (value: unknown): OfflinePrepareRequest | null => {
  if (!isPlainRecord(value)) return null;
  const action = value.action;
  if (action === 'link') {
    if (!hasExactKeys(value, ['action', 'serverId', 'name'])) return null;
    if (!isCanonicalId(value.serverId)) return null;
    if (!isOfflinePlayerName(value.name)) return null;
    return { action: 'link', serverId: value.serverId, name: value.name };
  }
  if (action === 'rename') {
    if (!hasExactKeys(value, ['action', 'linkId', 'name'])) return null;
    if (!isCanonicalId(value.linkId)) return null;
    if (!isOfflinePlayerName(value.name)) return null;
    return { action: 'rename', linkId: value.linkId, name: value.name };
  }
  if (action === 'unlink') {
    if (!hasExactKeys(value, ['action', 'linkId'])) return null;
    if (!isCanonicalId(value.linkId)) return null;
    return { action: 'unlink', linkId: value.linkId };
  }
  return null;
};

export const parseConfirmRequest = (value: unknown): OfflineConfirmRequest | null => {
  if (!isPlainRecord(value)) return null;
  if (!hasExactKeys(value, ['intentId', 'proof'])) return null;
  if (!isCanonicalId(value.intentId)) return null;
  const proof = parseStepUpProof(value.proof);
  if (proof === null) return null;
  return { intentId: value.intentId, proof };
};
