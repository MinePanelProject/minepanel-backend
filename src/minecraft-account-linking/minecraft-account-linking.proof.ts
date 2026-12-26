/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/no-known-value-widening */
export const CANONICAL_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const COMPACT_UUID_PATTERN = /^[0-9a-fA-F]{32}$/u;
const HYPHENATED_UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/u;
export const JAVA_NAME_PATTERN = /^[A-Za-z0-9_]{3,16}$/u;
export const TOTP_PATTERN = /^\d{6}$/u;
export const MAX_PROOF_CREDENTIAL_BYTES = 12 * 1024;
export const MAX_PASSWORD_BYTES = 72;
const MAX_RECEIPT_LENGTH = 512;
const RECEIPT_PATTERN = /^[A-Za-z0-9_-]{1,512}$/u;

export const isCanonicalUuid = (value: unknown): value is string =>
  typeof value === 'string' && CANONICAL_UUID_PATTERN.test(value);

export const isValidJavaName = (value: unknown): value is string =>
  typeof value === 'string' && JAVA_NAME_PATTERN.test(value);

/** Normalize validated compact or hyphenated ASCII hex to canonical lowercase UUID. */
export const normalizeJavaUuid = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  if (!COMPACT_UUID_PATTERN.test(value) && !HYPHENATED_UUID_PATTERN.test(value)) return null;
  const hex = value.replaceAll('-', '').toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
};

/** Legacy users.minecraft_uuid quarantine lookup accepts only exact UUID-shaped strings. */
export const normalizeLegacyUuid = (value: unknown): string | null => normalizeJavaUuid(value);

export interface MinecraftTotpField {
  readonly totp?: string;
}

export type MinecraftStepUpProof =
  | ({ readonly kind: 'password'; readonly password: string } & MinecraftTotpField)
  | ({ readonly kind: 'google'; readonly credential: string } & MinecraftTotpField);

export interface MinecraftUnlinkRequest {
  readonly expectedLinkId: string;
  readonly proof: MinecraftStepUpProof;
}

export interface MinecraftPreviewRequest {
  readonly receipt: string;
}

export interface MinecraftConfirmRequest {
  readonly attemptId: string;
  readonly receipt: string;
  readonly proof: MinecraftStepUpProof;
}

export type MinecraftGoogleChallengeRequest =
  | { readonly action: 'unlink'; readonly expectedLinkId: string }
  | { readonly action: 'confirm'; readonly attemptId: string; readonly receipt: string };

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
  return { ok: true, totp: value };
};

export const parseStepUpProof = (value: unknown): MinecraftStepUpProof | null => {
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

const parseReceiptField = (value: unknown): string | null => {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_RECEIPT_LENGTH ||
    !RECEIPT_PATTERN.test(value)
  ) {
    return null;
  }
  return value;
};

export const parseStartRequest = (value: unknown): boolean =>
  isPlainRecord(value) && hasExactKeys(value, []);

export const parsePreviewRequest = (value: unknown): MinecraftPreviewRequest | null => {
  if (!isPlainRecord(value)) return null;
  if (!hasExactKeys(value, ['receipt'])) return null;
  const receipt = parseReceiptField(value.receipt);
  if (receipt === null) return null;
  return { receipt };
};

export const parseConfirmRequest = (value: unknown): MinecraftConfirmRequest | null => {
  if (!isPlainRecord(value)) return null;
  if (!hasExactKeys(value, ['attemptId', 'receipt', 'proof'])) return null;
  if (!isCanonicalUuid(value.attemptId)) return null;
  const receipt = parseReceiptField(value.receipt);
  if (receipt === null) return null;
  const proof = parseStepUpProof(value.proof);
  if (proof === null) return null;
  return { attemptId: value.attemptId, receipt, proof };
};

export const parseUnlinkRequest = (value: unknown): MinecraftUnlinkRequest | null => {
  if (!isPlainRecord(value)) return null;
  if (!hasExactKeys(value, ['expectedLinkId', 'proof'])) return null;
  const { expectedLinkId, proof } = value;
  if (!isCanonicalUuid(expectedLinkId)) return null;
  const parsedProof = parseStepUpProof(proof);
  if (parsedProof === null) return null;
  return { expectedLinkId, proof: parsedProof };
};

export const parseGoogleChallengeRequest = (
  value: unknown,
): MinecraftGoogleChallengeRequest | null => {
  if (!isPlainRecord(value)) return null;
  const action = value.action;
  if (action === 'unlink') {
    if (!hasExactKeys(value, ['action', 'expectedLinkId'])) return null;
    if (!isCanonicalUuid(value.expectedLinkId)) return null;
    return { action: 'unlink', expectedLinkId: value.expectedLinkId };
  }
  if (action === 'confirm') {
    if (!hasExactKeys(value, ['action', 'attemptId', 'receipt'])) return null;
    if (!isCanonicalUuid(value.attemptId)) return null;
    const receipt = value.receipt;
    if (
      typeof receipt !== 'string' ||
      receipt.length > MAX_RECEIPT_LENGTH ||
      !RECEIPT_PATTERN.test(receipt)
    ) {
      return null;
    }
    return { action: 'confirm', attemptId: value.attemptId, receipt };
  }
  return null;
};

export const totpPresenceMatches = (proof: MinecraftStepUpProof, totpRequired: boolean): boolean =>
  (proof.totp !== undefined) === totpRequired;
