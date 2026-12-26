/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
import type { Request, RequestHandler, Response } from 'express';
import { json } from 'express';
import { getCanonicalCorsOrigin } from 'src/common/cors-origin';
import {
  MINECRAFT_ACCOUNT_LINKING_ENABLED_ENV,
  parseMinecraftAccountLinkingFlag,
} from './minecraft-account-linking.config';

export const MINECRAFT_ACCOUNT_LINKING_JSON_LIMIT_BYTES = 16 * 1024;

const PREFIX_SEGMENTS = ['api', 'me', 'minecraft-account'] as const;
const STATUS_PATH = '/api/me/minecraft-account';
const START_PATH = '/api/me/minecraft-account/start';
const CALLBACK_PATH = '/api/me/minecraft-account/callback';
const PREVIEW_PATH = '/api/me/minecraft-account/preview';
const STEP_UP_GOOGLE_PATH = '/api/me/minecraft-account/step-up/google/challenge';
const CONFIRM_PATH = '/api/me/minecraft-account/confirm';
const UNLINK_PATH = '/api/me/minecraft-account/unlink';

type RouteKind = 'status' | 'unlink' | 'stepup' | 'provider';

interface RouteRule {
  readonly path: string;
  readonly method: 'GET' | 'POST';
  readonly kind: RouteKind;
  readonly cors: boolean;
  readonly providerOnly: boolean;
}

const ROUTES: readonly RouteRule[] = [
  { path: STATUS_PATH, method: 'GET', kind: 'status', cors: true, providerOnly: false },
  { path: UNLINK_PATH, method: 'POST', kind: 'unlink', cors: true, providerOnly: false },
  { path: STEP_UP_GOOGLE_PATH, method: 'POST', kind: 'stepup', cors: true, providerOnly: false },
  { path: START_PATH, method: 'POST', kind: 'provider', cors: true, providerOnly: true },
  { path: CALLBACK_PATH, method: 'GET', kind: 'provider', cors: false, providerOnly: true },
  { path: PREVIEW_PATH, method: 'POST', kind: 'provider', cors: true, providerOnly: true },
  { path: CONFIRM_PATH, method: 'POST', kind: 'provider', cors: true, providerOnly: true },
];

const FIXED_METHOD_OVERRIDE_HEADERS = [
  'X-HTTP-Method-Override',
  'X-HTTP-Method',
  'X-Method-Override',
] as const;
const FETCH_METADATA_HEADERS = ['Sec-Fetch-Site', 'Sec-Fetch-Mode', 'Sec-Fetch-Dest'] as const;
const HEX_PAIR_PATTERN = /^[0-9A-Fa-f]{2}$/u;

interface PathAndQuery {
  readonly rawPath: string;
  readonly rawQuery: string;
}

const splitRawUrl = (rawUrl: string): PathAndQuery => {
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
  for (let index = 0; index + PREFIX_SEGMENTS.length <= segments.length; index += 1) {
    if (
      segments[index] === PREFIX_SEGMENTS[0] &&
      segments[index + 1] === PREFIX_SEGMENTS[1] &&
      segments[index + 2] === PREFIX_SEGMENTS[2]
    ) {
      return true;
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

export const isMinecraftAccountLinkingProtectedPath = (rawPath: string): boolean => {
  if (pathViewIsProtected(rawPath)) return true;
  return pathViewIsProtected(decodeAsciiPercentOnce(rawPath));
};

export const isMinecraftAccountLinkingProtectedRequest = (rawUrl: string): boolean =>
  isMinecraftAccountLinkingProtectedPath(splitRawUrl(rawUrl).rawPath);

const matchRoute = (rawPath: string, method: string): RouteRule | null => {
  for (const route of ROUTES) {
    if (route.method !== method) continue;
    if (route.path === rawPath) return route;
  }
  return null;
};

const routeForPath = (rawPath: string): RouteRule | null => {
  for (const route of ROUTES) {
    if (route.path === rawPath) return route;
  }
  return null;
};

const applyFeatureHeaders = (res: Response): void => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
};

const writeJson = (
  res: Response,
  statusCode: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): void => {
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', String(Buffer.byteLength(payload, 'utf8')));
  if (extraHeaders !== undefined) {
    for (const [name, value] of Object.entries(extraHeaders)) res.setHeader(name, value);
  }
  res.end(payload);
};

const writeBodyless404 = (res: Response): void => {
  res.statusCode = 404;
  res.end();
};

const writeValidation = (res: Response): void => {
  writeJson(res, 400, {
    statusCode: 400,
    error: 'ValidationError',
    message: 'Invalid minecraft account linking request',
  });
};

const writeCsrfForbidden = (res: Response): void => {
  writeJson(res, 403, {
    statusCode: 403,
    error: 'CsrfOriginForbidden',
    message: 'Forbidden',
  });
};

const isCanonicalOrigin = (origin: string | undefined, canonicalOrigin: string): boolean =>
  origin !== undefined && origin === canonicalOrigin;

const hasDuplicateOriginHeader = (req: Request): boolean => {
  const raw = req.rawHeaders;
  if (!Array.isArray(raw)) return false;
  let count = 0;
  for (let index = 0; index < raw.length; index += 2) {
    const name = raw[index];
    if (typeof name === 'string' && name.toLowerCase() === 'origin') count += 1;
  }
  return count > 1;
};

const hasAnyOneOfHeaders = (req: Request, names: readonly string[]): boolean => {
  for (const name of names) {
    if (req.get(name) !== undefined) return true;
  }
  return false;
};

const hasZeroBodyFraming = (req: Request): boolean => {
  const contentLength = req.get('Content-Length');
  if (contentLength !== undefined && contentLength !== '0') return false;
  if (req.get('Transfer-Encoding') !== undefined) return false;
  const contentEncoding = req.get('Content-Encoding');
  if (contentEncoding !== undefined && contentEncoding.toLowerCase() !== 'identity') return false;
  if (hasAnyOneOfHeaders(req, FIXED_METHOD_OVERRIDE_HEADERS)) return false;
  return true;
};

const isJsonContentType = (req: Request): boolean => {
  const raw = req.get('Content-Type');
  if (raw === undefined) return false;
  const mediaType = raw.split(';', 1)[0]?.trim().toLowerCase();
  return mediaType === 'application/json';
};

const validatePostOrigin = (req: Request, canonicalOrigin: string): boolean => {
  const origin = req.headers.origin;
  if (origin === undefined) {
    if (hasAnyOneOfHeaders(req, FETCH_METADATA_HEADERS)) return false;
    return true;
  }
  if (hasDuplicateOriginHeader(req)) return false;
  return typeof origin === 'string' && origin === canonicalOrigin;
};

const requestedHeadersAllowed = (raw: string | undefined): boolean => {
  if (raw === undefined || raw.trim().length === 0) return true;
  for (const token of raw.split(',')) {
    if (token.trim().toLowerCase() !== 'content-type') return false;
  }
  return true;
};

const grantCorsHeaders = (res: Response, canonicalOrigin: string): void => {
  res.setHeader('Access-Control-Allow-Origin', canonicalOrigin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Expose-Headers', 'Retry-After, X-Request-Id');
};

const handlePreflight = (
  req: Request,
  res: Response,
  canonicalOrigin: string,
  rawQuery: string,
  providerEnabled: boolean,
): void => {
  const route = routeForPath(splitRawUrl(requestRawUrl(req)).rawPath);
  const origin = req.get('Origin');
  const requestedMethod = req.get('Access-Control-Request-Method');
  const requestedHeaders = req.get('Access-Control-Request-Headers');
  if (
    route === null ||
    !route.cors ||
    (route.providerOnly && !providerEnabled) ||
    rawQuery.length > 0 ||
    origin !== canonicalOrigin ||
    hasDuplicateOriginHeader(req) ||
    requestedMethod !== route.method ||
    !requestedHeadersAllowed(requestedHeaders) ||
    !hasZeroBodyFraming(req)
  ) {
    writeBodyless404(res);
    return;
  }
  res.statusCode = 204;
  res.setHeader('Access-Control-Allow-Origin', canonicalOrigin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', route.method);
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers');
  res.end();
};

const parseJsonBody = (req: Request, res: Response, next: () => void): void => {
  const parser = json({ limit: MINECRAFT_ACCOUNT_LINKING_JSON_LIMIT_BYTES, strict: true });
  parser(req, res, (error?: unknown) => {
    if (error !== undefined && error !== null) {
      writeValidation(res);
      return;
    }
    next();
  });
};

const resolveCanonicalOrigin = (canonicalOrigin?: string): string => {
  if (canonicalOrigin !== undefined && canonicalOrigin.length > 0) return canonicalOrigin;
  return getCanonicalCorsOrigin({
    get: (key, fallback) => process.env[key] ?? fallback,
  });
};

export interface MinecraftAccountLinkingIngressOptions {
  readonly enabled?: boolean;
  readonly providerEnabled?: boolean;
  readonly canonicalOrigin?: string;
}

/**
 * Dedicated Minecraft account linking subtree ingress installed before body
 * parsing. Master-off is a uniform bodyless no-store 404 across methods,
 * aliases and malformed input without parser, auth, DB or provider work.
 */
export const minecraftAccountLinkingIngress = (
  options?: MinecraftAccountLinkingIngressOptions,
): RequestHandler => {
  const active =
    options?.enabled ??
    parseMinecraftAccountLinkingFlag(
      MINECRAFT_ACCOUNT_LINKING_ENABLED_ENV,
      process.env[MINECRAFT_ACCOUNT_LINKING_ENABLED_ENV],
    ).value;
  const providerEnabled = options?.providerEnabled ?? false;
  const configuredOrigin = resolveCanonicalOrigin(options?.canonicalOrigin);
  return (req, res, next) => {
    const rawUrl = requestRawUrl(req);
    const { rawPath, rawQuery } = splitRawUrl(rawUrl);
    if (!isMinecraftAccountLinkingProtectedPath(rawPath)) {
      next();
      return;
    }
    applyFeatureHeaders(res);
    if (!active) {
      writeBodyless404(res);
      return;
    }
    if (req.method === 'OPTIONS') {
      handlePreflight(req, res, configuredOrigin, rawQuery, providerEnabled);
      return;
    }
    const route = matchRoute(rawPath, req.method);
    if (route === null) {
      writeBodyless404(res);
      return;
    }
    const canonicalOriginRequest =
      !hasDuplicateOriginHeader(req) && isCanonicalOrigin(req.get('Origin'), configuredOrigin);
    // Browser-visible errors on admitted CORS routes carry the exact canonical
    // CORS headers, including ingress-level rejections before the controller.
    if (route.cors && canonicalOriginRequest) grantCorsHeaders(res, configuredOrigin);
    if (route.path === CALLBACK_PATH) {
      // Public provider callback: provider navigation, never CORS and never
      // cookies; exact query parsing and provider gating happen in the service
      // after rate-lane admission.
      if (!hasZeroBodyFraming(req)) {
        writeValidation(res);
        return;
      }
      next();
      return;
    }
    if (rawQuery.length > 0) {
      writeValidation(res);
      return;
    }
    if (route.method === 'GET') {
      if (!hasZeroBodyFraming(req)) {
        writeValidation(res);
        return;
      }
      next();
      return;
    }
    if (!validatePostOrigin(req, configuredOrigin)) {
      writeCsrfForbidden(res);
      return;
    }
    const contentEncoding = req.get('Content-Encoding');
    if (contentEncoding !== undefined && contentEncoding.toLowerCase() !== 'identity') {
      writeValidation(res);
      return;
    }
    if (hasAnyOneOfHeaders(req, FIXED_METHOD_OVERRIDE_HEADERS)) {
      writeValidation(res);
      return;
    }
    if (!isJsonContentType(req)) {
      writeValidation(res);
      return;
    }
    parseJsonBody(req, res, next);
  };
};

export const minecraftAccountLinkingCorsDelegate = <T extends object>(
  corsOptions: T,
): ((
  req: Request,
  callback: (error: Error | null, options: T | { origin: false }) => void,
) => void) => {
  return (req, callback) => {
    if (isMinecraftAccountLinkingProtectedRequest(requestRawUrl(req))) {
      callback(null, { origin: false });
      return;
    }
    callback(null, corsOptions);
  };
};
