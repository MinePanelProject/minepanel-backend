/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
import type { Request, RequestHandler, Response } from 'express';
import { getCanonicalCorsOrigin } from 'src/common/cors-origin';
import {
  PLAYER_MANAGEMENT_ENABLED_ENV,
  parsePlayerManagementFlag,
} from './player-management.config';
import { isCanonicalPlayerReadUuid } from './player-read-http';

type PlayerReadRouteKind = 'roster.list' | 'whitelist.list';

interface RawCandidate {
  readonly serverId: string;
  readonly kind: PlayerReadRouteKind;
}

interface PathAndQuery {
  readonly rawPath: string;
  readonly rawQuery: string;
}

interface PlayerReadBypassCorsOptions {
  readonly origin: false;
}

type PlayerReadCorsDelegate<T extends object> = (
  req: Request,
  callback: (error: Error | null, options: T | PlayerReadBypassCorsOptions) => void,
) => void;

const RAW_CANDIDATE_PATTERN =
  /^\/api\/servers\/([^/\\%]+)\/player-management\/(online|whitelist)$/u;
const ALLOWED_PREFLIGHT_HEADER = 'x-request-id';
const FIXED_METHOD_OVERRIDE_HEADERS = [
  'X-HTTP-Method-Override',
  'X-HTTP-Method',
  'X-Method-Override',
] as const;
const HEX_PAIR_PATTERN = /^[0-9A-Fa-f]{2}$/u;

const splitRawUrl = (rawUrl: string): PathAndQuery => {
  const queryIndex = rawUrl.indexOf('?');
  if (queryIndex === -1) return { rawPath: rawUrl, rawQuery: '' };
  return {
    rawPath: rawUrl.slice(0, queryIndex),
    rawQuery: rawUrl.slice(queryIndex + 1),
  };
};

const requestRawUrl = (req: Request): string => {
  const original = req.originalUrl;
  if (typeof original === 'string' && original.length > 0) return original;
  const url = req.url;
  if (typeof url === 'string' && url.length > 0) return url;
  return '';
};

/**
 * Lenient single-pass ASCII percent decoding for the deny fence only. Valid
 * ASCII escapes are decoded once; malformed or non-ASCII escapes stay literal
 * so they cannot hide a fixed segment or separator without entering the router.
 */
const decodeAsciiPercentOnce = (value: string): string => {
  let decoded = '';
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === '%' && index + 2 < value.length) {
      const hex = value.slice(index + 1, index + 3);
      if (HEX_PAIR_PATTERN.test(hex)) {
        const code = Number.parseInt(hex, 16);
        if (code <= 0x7f) {
          decoded += String.fromCharCode(code);
        } else {
          decoded += `%${hex}`;
        }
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
  for (let index = 0; index + 3 < segments.length; index += 1) {
    if (segments[index] !== 'api' || segments[index + 1] !== 'servers') continue;
    for (let cursor = index + 3; cursor < segments.length; cursor += 1) {
      if (segments[cursor] === 'player-management') return true;
    }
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

/**
 * Protected-subtree fence on the original raw path plus once-decoded and
 * case-folded views. Escaped/case/repeated/dot/backslash aliases are fenced for
 * the deny/no-store boundary; neighbors (`player-management-x`, `/players`,
 * console, scheduler) never match.
 */
export const isPlayerManagementProtectedPath = (rawPath: string): boolean => {
  if (pathViewIsProtected(rawPath)) return true;
  return pathViewIsProtected(decodeAsciiPercentOnce(rawPath));
};

export const isPlayerManagementProtectedRequest = (rawUrl: string): boolean =>
  isPlayerManagementProtectedPath(splitRawUrl(rawUrl).rawPath);

/** Compatibility helper for the dedicated subtree on a raw request path. */
export const isPlayerManagementSubtree = (rawPath: string): boolean =>
  isPlayerManagementProtectedPath(splitRawUrl(rawPath).rawPath);

const matchRawCandidate = (rawPath: string): RawCandidate | null => {
  const match = RAW_CANDIDATE_PATTERN.exec(rawPath);
  if (match === null) return null;
  const serverId = match[1];
  const route = match[2];
  if (serverId === undefined || serverId === '.' || serverId === '..') return null;
  if (route !== 'online' && route !== 'whitelist') return null;
  return {
    serverId,
    kind: route === 'online' ? 'roster.list' : 'whitelist.list',
  };
};

export const matchPlayerManagementRawCandidate = (
  rawUrl: string,
): Readonly<{ serverId: string; kind: PlayerReadRouteKind }> | null => {
  const { rawPath } = splitRawUrl(rawUrl);
  const candidate = matchRawCandidate(rawPath);
  return candidate === null ? null : Object.freeze(candidate);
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

const resolveCanonicalOrigin = (canonicalOrigin?: string): string => {
  if (canonicalOrigin !== undefined && canonicalOrigin.length > 0) return canonicalOrigin;
  return getCanonicalCorsOrigin({
    get: (key, fallback) => process.env[key] ?? fallback,
  });
};

const writeBodyless404 = (res: Response): void => {
  res.statusCode = 404;
  res.setHeader('Cache-Control', 'no-store');
  res.end();
};

const writeFixedJson = (
  res: Response,
  statusCode: number,
  error: string,
  message: string,
): void => {
  const body = JSON.stringify({ statusCode, error, message });
  res.statusCode = statusCode;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', String(Buffer.byteLength(body, 'utf8')));
  res.end(body);
};

const writeBadRequest = (res: Response): void => {
  writeFixedJson(res, 400, 'BAD_REQUEST', 'Invalid player read request');
};

const writeForbidden = (res: Response): void => {
  writeFixedJson(res, 403, 'FORBIDDEN', 'Player read forbidden');
};

const isSameOriginRequest = (req: Request, origin: string): boolean => {
  const host = req.get('Host');
  if (host === undefined || host.length === 0) return false;
  return origin === `${req.protocol}://${host}`;
};

const requestedHeadersAllowed = (raw: string | undefined): boolean => {
  if (raw === undefined) return true;
  const tokens = raw.split(',');
  if (tokens.length === 0) return false;
  for (const token of tokens) {
    const normalized = token.trim().toLowerCase();
    if (normalized !== ALLOWED_PREFLIGHT_HEADER) return false;
  }
  return true;
};

const grantGetCorsHeaders = (res: Response, canonicalOrigin: string): void => {
  res.setHeader('Access-Control-Allow-Origin', canonicalOrigin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Expose-Headers', 'Retry-After, X-Request-Id');
};

const handlePreflight = (
  req: Request,
  res: Response,
  candidate: RawCandidate,
  canonicalOrigin: string,
  rawQuery: string,
): void => {
  const origin = req.get('Origin');
  const requestedMethod = req.get('Access-Control-Request-Method');
  const requestedHeaders = req.get('Access-Control-Request-Headers');
  if (
    !isCanonicalPlayerReadUuid(candidate.serverId) ||
    rawQuery.length > 0 ||
    origin !== canonicalOrigin ||
    requestedMethod !== 'GET' ||
    !requestedHeadersAllowed(requestedHeaders) ||
    !hasZeroBodyFraming(req)
  ) {
    writeBodyless404(res);
    return;
  }
  res.statusCode = 204;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', canonicalOrigin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET');
  res.setHeader('Access-Control-Allow-Headers', 'X-Request-Id');
  res.setHeader('Vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers');
  res.end();
};

const handleGet = (
  req: Request,
  res: Response,
  next: () => void,
  candidate: RawCandidate,
  canonicalOrigin: string,
  rawQuery: string,
): void => {
  if (
    !isCanonicalPlayerReadUuid(candidate.serverId) ||
    rawQuery.length > 0 ||
    !hasZeroBodyFraming(req)
  ) {
    writeBadRequest(res);
    return;
  }
  const origin = req.get('Origin');
  if (origin !== undefined) {
    if (origin === canonicalOrigin) {
      grantGetCorsHeaders(res, canonicalOrigin);
    } else if (!isSameOriginRequest(req, origin)) {
      writeForbidden(res);
      return;
    }
  }
  next();
};

/**
 * Dedicated Player Management subtree ingress installed before body parsing.
 *
 * Off/invalid boot flag: every protected path/method/preflight is a uniform
 * bodyless `Cache-Control: no-store` 404 before parser, auth, DB or Docker.
 * On: stamps no-store, handles exact raw canonical GET/OPTIONS precedence,
 * fixed ingress 400/403 envelopes, route-scoped CORS and otherwise passes only
 * an admitted canonical GET shape to Nest guards/controller.
 */
export const playerManagementIngress = (
  enabled?: boolean,
  canonicalOrigin?: string,
): RequestHandler => {
  const active =
    enabled ??
    parsePlayerManagementFlag(
      PLAYER_MANAGEMENT_ENABLED_ENV,
      process.env[PLAYER_MANAGEMENT_ENABLED_ENV],
    ).value;
  const configuredOrigin = resolveCanonicalOrigin(canonicalOrigin);
  return (req, res, next) => {
    const rawUrl = requestRawUrl(req);
    const { rawPath, rawQuery } = splitRawUrl(rawUrl);
    if (!isPlayerManagementProtectedPath(rawPath)) {
      next();
      return;
    }
    if (!active) {
      writeBodyless404(res);
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    const candidate = matchRawCandidate(rawPath);
    if (candidate === null) {
      writeBodyless404(res);
      return;
    }
    if (req.method === 'OPTIONS') {
      handlePreflight(req, res, candidate, configuredOrigin, rawQuery);
      return;
    }
    if (req.method !== 'GET') {
      writeBodyless404(res);
      return;
    }
    handleGet(req, res, next, candidate, configuredOrigin, rawQuery);
  };
};

/**
 * Global CORS delegate that bypasses the shared broad policy only for the
 * dedicated protected subtree. Ingress owns that subtree's exact CORS headers.
 */
export const playerManagementCorsDelegate = <T extends object>(
  corsOptions: T,
): PlayerReadCorsDelegate<T> => {
  return (req, callback) => {
    if (isPlayerManagementProtectedRequest(requestRawUrl(req))) {
      callback(null, { origin: false });
      return;
    }
    callback(null, corsOptions);
  };
};
