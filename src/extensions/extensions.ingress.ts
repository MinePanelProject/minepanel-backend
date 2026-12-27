/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/no-known-value-widening, anti-slop/require-safety-comment-for-type-assertion */
import { randomUUID } from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';
import { getCanonicalCorsOrigin } from 'src/common/cors-origin';
import { REQUEST_ID_HEADER, REQUEST_ID_PATTERN } from 'src/common/request-id.middleware';
import { parseExtensionStrictJson } from './extensions-strict-json';

const HEX_PAIR_PATTERN = /^[0-9A-Fa-f]{2}$/u;
const CANONICAL_UUID_V4 = '([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})';
const EXACT_INVENTORY_PATH = new RegExp(`^/api/servers/${CANONICAL_UUID_V4}/extensions$`, 'u');
const EXACT_OPERATION_PATH = new RegExp(
  `^/api/servers/${CANONICAL_UUID_V4}/extensions/operations/${CANONICAL_UUID_V4}$`,
  'u',
);
const EXACT_OPERATIONS_COLLECTION_PATH = new RegExp(
  `^/api/servers/${CANONICAL_UUID_V4}/extensions/operations$`,
  'u',
);
export const EXTENSIONS_WRITE_BODY_MAX_BYTES = 2 * 1024;
const FIXED_METHOD_OVERRIDE_HEADERS = [
  'x-http-method-override',
  'x-http-method',
  'x-method-override',
] as const;
const SENSITIVE_SINGLE_HEADERS = [
  'content-length',
  'content-type',
  'transfer-encoding',
  'content-encoding',
  'origin',
  'host',
  'if-match',
  'idempotency-key',
  ...FIXED_METHOD_OVERRIDE_HEADERS,
] as const;

const splitRawUrl = (rawUrl: string): { rawPath: string; rawQuery: string } => {
  const queryIndex = rawUrl.indexOf('?');
  if (queryIndex === -1) return { rawPath: rawUrl, rawQuery: '' };
  return { rawPath: rawUrl.slice(0, queryIndex), rawQuery: rawUrl.slice(queryIndex + 1) };
};

const requestRawUrl = (req: Request): string => {
  const original = req.originalUrl;
  if (typeof original === 'string' && original.length > 0) return original;
  const url = req.url;
  if (typeof url === 'string' && url.length > 0) return url;
  return '';
};

const decodeAsciiPercentOnce = (value: string): string => {
  let decoded = '';
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === '%' && index + 2 < value.length) {
      const hex = value.slice(index + 1, index + 3);
      if (HEX_PAIR_PATTERN.test(hex)) {
        const code = Number.parseInt(hex, 16);
        decoded += code <= 0x7f ? String.fromCharCode(code) : `%${hex}`;
        index += 2;
        continue;
      }
    }
    decoded += char ?? '';
  }
  return decoded;
};

const normalizeDotSegments = (segments: readonly string[]): readonly string[] => {
  const normalized: string[] = [];
  for (const segment of segments) {
    if (segment === '.') continue;
    if (segment === '..') {
      normalized.pop();
      continue;
    }
    normalized.push(segment);
  }
  return normalized;
};

const segmentListHasProtectedSubtree = (segments: readonly string[]): boolean => {
  if (segments.length < 3) return false;
  if (segments[0] !== 'api' || segments[1] !== 'servers') return false;
  for (let cursor = 2; cursor < segments.length; cursor += 1) {
    if (segments[cursor] === 'extensions') return true;
  }
  return false;
};

const pathViewIsProtected = (view: string): boolean => {
  const segments = view
    .toLowerCase()
    .replaceAll('\\', '/')
    .split('/')
    .filter((segment) => segment.length > 0);
  if (segmentListHasProtectedSubtree(segments)) return true;
  return segmentListHasProtectedSubtree(normalizeDotSegments(segments));
};

export const isExtensionsProtectedPath = (rawPath: string): boolean => {
  if (pathViewIsProtected(rawPath)) return true;
  return pathViewIsProtected(decodeAsciiPercentOnce(rawPath));
};

export const isExtensionsProtectedRequest = (rawUrl: string): boolean =>
  isExtensionsProtectedPath(splitRawUrl(rawUrl).rawPath);

const resolveCanonicalOrigin = (canonicalOrigin?: string): string => {
  if (canonicalOrigin !== undefined && canonicalOrigin.length > 0) return canonicalOrigin;
  return getCanonicalCorsOrigin({
    get: (key, fallback) => process.env[key] ?? fallback,
  });
};

const requestIdFor = (req: Request, res: Response): string => {
  const supplied = req.get(REQUEST_ID_HEADER);
  const requestId =
    typeof supplied === 'string' && REQUEST_ID_PATTERN.test(supplied) ? supplied : randomUUID();
  res.setHeader(REQUEST_ID_HEADER, requestId);
  return requestId;
};

const baseHeaders = (res: Response): void => {
  res.setHeader('Cache-Control', 'no-store, private');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
};

const writeBodyless404 = (res: Response): void => {
  baseHeaders(res);
  res.statusCode = 404;
  res.end();
};

const writeFixedJson = (
  req: Request,
  res: Response,
  statusCode: number,
  error: string,
  message: string,
): void => {
  const requestId = requestIdFor(req, res);
  const body = JSON.stringify({ statusCode, error, message, details: {}, requestId });
  baseHeaders(res);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', String(Buffer.byteLength(body, 'utf8')));
  res.end(body);
};

const hasDuplicateSensitiveHeaders = (req: Request): boolean => {
  const counts = new Map<string, number>();
  const raw = req.rawHeaders ?? [];
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const name = (raw[index] ?? '').toLowerCase();
    if (!(SENSITIVE_SINGLE_HEADERS as readonly string[]).includes(name)) continue;
    const next = (counts.get(name) ?? 0) + 1;
    if (next > 1) return true;
    counts.set(name, next);
  }
  return false;
};

const hasZeroBodyFraming = (req: Request): boolean => {
  const contentLength = req.get('Content-Length');
  if (contentLength !== undefined && contentLength !== '0') return false;
  if (req.get('Transfer-Encoding') !== undefined) return false;
  const contentEncoding = req.get('Content-Encoding');
  if (contentEncoding !== undefined && contentEncoding.toLowerCase() !== 'identity') return false;
  for (const header of FIXED_METHOD_OVERRIDE_HEADERS) {
    if (req.get(header) !== undefined) return false;
  }
  return true;
};

const isSameOriginRequest = (req: Request, origin: string): boolean => {
  const host = req.get('Host');
  if (host === undefined || host.length === 0) return false;
  return origin === `${req.protocol}://${host}`;
};

const grantCorsHeaders = (res: Response, canonicalOrigin: string): void => {
  res.setHeader('Access-Control-Allow-Origin', canonicalOrigin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Expose-Headers', 'Retry-After, X-Request-Id');
};

const requestedHeadersAllowed = (raw: string | undefined, writesEnabled: boolean): boolean => {
  if (raw === undefined) return true;
  const allowed = writesEnabled
    ? new Set(['x-request-id', 'content-type', 'if-match', 'idempotency-key'])
    : new Set(['x-request-id']);
  const tokens = raw.split(',');
  if (tokens.length === 0) return false;
  return tokens.every((token) => allowed.has(token.trim().toLowerCase()));
};

const handlePreflight = (
  req: Request,
  res: Response,
  canonicalOrigin: string,
  writesEnabled: boolean,
): void => {
  const origin = req.get('Origin');
  const requestedMethod = req.get('Access-Control-Request-Method');
  const requestedHeaders = req.get('Access-Control-Request-Headers');
  const methodAllowed = requestedMethod === 'GET' || (writesEnabled && requestedMethod === 'POST');
  if (
    origin !== canonicalOrigin ||
    !methodAllowed ||
    !requestedHeadersAllowed(requestedHeaders, writesEnabled) ||
    !hasZeroBodyFraming(req) ||
    hasDuplicateSensitiveHeaders(req)
  ) {
    writeBodyless404(res);
    return;
  }
  baseHeaders(res);
  res.statusCode = 204;
  res.setHeader('Access-Control-Allow-Origin', canonicalOrigin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', writesEnabled ? 'GET, POST' : 'GET');
  res.setHeader(
    'Access-Control-Allow-Headers',
    writesEnabled ? 'Content-Type, If-Match, Idempotency-Key, X-Request-Id' : 'X-Request-Id',
  );
  res.setHeader('Vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers');
  res.end();
};

const handleGet = (
  req: Request,
  res: Response,
  next: () => void,
  canonicalOrigin: string,
  rawQuery: string,
): void => {
  if (rawQuery.length > 0 || !hasZeroBodyFraming(req) || hasDuplicateSensitiveHeaders(req)) {
    writeFixedJson(req, res, 400, 'ValidationError', 'Validation failed');
    return;
  }
  const origin = req.get('Origin');
  if (origin !== undefined) {
    if (origin === canonicalOrigin) {
      grantCorsHeaders(res, canonicalOrigin);
    } else if (!isSameOriginRequest(req, origin)) {
      writeFixedJson(req, res, 403, 'FORBIDDEN', 'Extension read forbidden');
      return;
    }
  }
  next();
};

const hasStrictMutationFraming = (req: Request): boolean => {
  const contentLength = req.get('Content-Length');
  if (contentLength === undefined || !/^[0-9]{1,6}$/u.test(contentLength)) return false;
  const length = Number.parseInt(contentLength, 10);
  if (!Number.isSafeInteger(length) || length <= 0 || length > EXTENSIONS_WRITE_BODY_MAX_BYTES) {
    return false;
  }
  if (req.get('Transfer-Encoding') !== undefined) return false;
  const contentEncoding = req.get('Content-Encoding');
  if (contentEncoding !== undefined && contentEncoding.toLowerCase() !== 'identity') return false;
  const contentType = req.get('Content-Type');
  if (contentType === undefined) return false;
  const mediaType = contentType.split(';')[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json') return false;
  for (const header of FIXED_METHOD_OVERRIDE_HEADERS) {
    if (req.get(header) !== undefined) return false;
  }
  return true;
};

const handleMutation = (
  req: Request,
  res: Response,
  next: () => void,
  canonicalOrigin: string,
  rawQuery: string,
): void => {
  if (rawQuery.length > 0 || !hasStrictMutationFraming(req) || hasDuplicateSensitiveHeaders(req)) {
    writeFixedJson(req, res, 400, 'ValidationError', 'Validation failed');
    return;
  }
  const origin = req.get('Origin');
  if (origin !== undefined) {
    if (origin !== canonicalOrigin) {
      writeFixedJson(req, res, 403, 'FORBIDDEN', 'Extension write forbidden');
      return;
    }
    grantCorsHeaders(res, canonicalOrigin);
  } else if (req.get('Sec-Fetch-Site') !== undefined || req.get('Sec-Fetch-Mode') !== undefined) {
    writeFixedJson(req, res, 403, 'FORBIDDEN', 'Extension write forbidden');
    return;
  }
  const expectedLength = Number.parseInt(req.get('Content-Length') ?? '0', 10);
  const chunks: Buffer[] = [];
  let size = 0;
  let settled = false;
  const fail = (): void => {
    if (settled) return;
    settled = true;
    writeFixedJson(req, res, 400, 'ValidationError', 'Validation failed');
  };
  req.on('data', (chunk: Buffer | string) => {
    if (settled) return;
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > EXTENSIONS_WRITE_BODY_MAX_BYTES) {
      fail();
      req.resume();
      return;
    }
    chunks.push(buffer);
  });
  req.on('end', () => {
    if (settled) return;
    settled = true;
    if (size !== expectedLength) {
      writeFixedJson(req, res, 400, 'ValidationError', 'Validation failed');
      return;
    }
    let parsed: unknown;
    try {
      parsed = parseExtensionStrictJson(Buffer.concat(chunks).toString('utf8'));
    } catch {
      writeFixedJson(req, res, 400, 'ValidationError', 'Validation failed');
      return;
    }
    // SAFETY: Express Request.body is the parsed JSON slot read by the controller;
    // _body marks the stream consumed so Nest's default parser does not re-read it.
    const bodyRequest = req as Request & { _body?: boolean };
    bodyRequest.body = parsed;
    bodyRequest._body = true;
    next();
  });
  req.on('error', fail);
};

export interface ExtensionsIngressOptions {
  readonly enabled: boolean;
  readonly writesEnabled: boolean;
  readonly canonicalOrigin?: string;
}

/**
 * Exact-subtree pre-parser Express ingress for `/api/servers/:id/extensions`.
 * Off/invalid master: uniform bodyless no-store 404 over every method, alias,
 * encoding, separator, HEAD and preflight before parser/auth/DB/helper/egress.
 * On: only exact canonical GET/OPTIONS shapes pass; writes stay fail-closed.
 */
export const extensionsIngress = (options: ExtensionsIngressOptions): RequestHandler => {
  const canonicalOrigin = resolveCanonicalOrigin(options.canonicalOrigin);
  return (req, res, next) => {
    const rawUrl = requestRawUrl(req);
    const { rawPath, rawQuery } = splitRawUrl(rawUrl);
    if (!isExtensionsProtectedPath(rawPath)) {
      next();
      return;
    }
    if (!options.enabled) {
      writeBodyless404(res);
      return;
    }
    baseHeaders(res);
    const exactInventory = EXACT_INVENTORY_PATH.test(rawPath);
    const exactOperation = EXACT_OPERATION_PATH.test(rawPath);
    const exactOperationsCollection = EXACT_OPERATIONS_COLLECTION_PATH.test(rawPath);
    if (exactOperationsCollection) {
      if (!options.writesEnabled) {
        writeBodyless404(res);
        return;
      }
      if (req.method === 'OPTIONS') {
        if (req.get('Access-Control-Request-Method') !== 'POST') {
          writeBodyless404(res);
          return;
        }
        handlePreflight(req, res, canonicalOrigin, true);
        return;
      }
      if (req.method !== 'POST') {
        writeBodyless404(res);
        return;
      }
      handleMutation(req, res, next, canonicalOrigin, rawQuery);
      return;
    }
    if (!exactInventory && !exactOperation) {
      writeBodyless404(res);
      return;
    }
    if (req.method === 'OPTIONS') {
      handlePreflight(req, res, canonicalOrigin, options.writesEnabled);
      return;
    }
    if (req.method !== 'GET') {
      writeBodyless404(res);
      return;
    }
    handleGet(req, res, next, canonicalOrigin, rawQuery);
  };
};

type CorsDelegate<T extends object> = (
  req: Request,
  callback: (error: Error | null, options: T | { origin: false }) => void,
) => void;

/** Global CORS delegate: the extensions subtree owns its exact CORS headers. */
export const extensionsCorsDelegate = <T extends object>(corsOptions: T): CorsDelegate<T> => {
  return (req, callback) => {
    if (isExtensionsProtectedRequest(requestRawUrl(req))) {
      callback(null, { origin: false });
      return;
    }
    callback(null, corsOptions);
  };
};
