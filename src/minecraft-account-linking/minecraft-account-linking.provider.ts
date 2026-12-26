/* eslint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-returns, anti-slop/no-known-value-widening, anti-slop/require-safety-comment-for-type-assertion */
import { Logger } from '@nestjs/common';
import type { MinecraftAccountLinkingProviderConfig } from './minecraft-account-linking.config';
import { isValidJavaName, normalizeJavaUuid } from './minecraft-account-linking.proof';
import {
  isPinnedProviderEndpoint,
  MICROSOFT_CONSUMER_ISSUER,
  type MinecraftProviderRequest,
  type MinecraftProviderResponse,
  type MinecraftProviderSend,
  PINNED_PROVIDER_ENDPOINTS,
} from './minecraft-account-linking.provider-transport';

export const MINECRAFT_AUTHORIZE_ENDPOINT = `https://${PINNED_PROVIDER_ENDPOINTS.authorize.host}${PINNED_PROVIDER_ENDPOINTS.authorize.path}`;

export const MAX_CALLBACK_QUERY_BYTES = 8 * 1024;
export const MAX_CALLBACK_CODE_BYTES = 4 * 1024;
export const PROVIDER_HOP_DEADLINE_MS = 3_000;
export const PROVIDER_CHAIN_DEADLINE_MS = 10_000;
export const PROVIDER_MAX_CONCURRENCY = 2;

const STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const PRINTABLE_ASCII = /^[\x21-\x7e]{1,16384}$/u;
const ERROR_TOKEN = /^[A-Za-z0-9_.-]{1,64}$/u;
const BOUNDED_INFO_FIELDS: Readonly<Record<string, number>> = {
  error_description: 2048,
  error_codes: 256,
  session_state: 256,
  client_info: 4096,
  trace_id: 128,
  correlation_id: 128,
  timestamp: 32,
};

export type MinecraftAttemptFailureCode =
  | 'CONSENT_DENIED'
  | 'PROFILE_UNAVAILABLE'
  | 'PROVIDER_UNAVAILABLE'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_REJECTED'
  | 'LINK_CHANGED';

export type MinecraftCallbackParse =
  | { readonly ok: true; readonly state: string; readonly kind: 'code'; readonly code: string }
  | {
      readonly ok: true;
      readonly state: string;
      readonly kind: 'error';
      readonly providerError: string;
    }
  | { readonly ok: false };

const FULLWIDTH_HEX = /^[0-9A-Fa-f]{2}$/u;

const strictDecodeComponent = (raw: string, maxBytes: number): string | null => {
  if (raw.length === 0 || raw.length > maxBytes) return null;
  let out = '';
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (char === undefined) return null;
    if (char === '+') return null;
    if (char === '%') {
      const hex = raw.slice(index + 1, index + 3);
      if (!FULLWIDTH_HEX.test(hex)) return null;
      const code = Number.parseInt(hex, 16);
      if (code < 0x20 || code > 0x7e) return null;
      out += String.fromCharCode(code);
      index += 2;
      continue;
    }
    const code = char.charCodeAt(0);
    if (code < 0x20 || code > 0x7e) return null;
    out += char;
  }
  return out;
};

export const parseMinecraftCallbackQuery = (rawQuery: string): MinecraftCallbackParse => {
  if (rawQuery.length === 0 || rawQuery.length > MAX_CALLBACK_QUERY_BYTES) return { ok: false };
  const seen = new Set<string>();
  const values = new Map<string, string>();
  const pairs = rawQuery.split('&');
  if (pairs.length > 16) return { ok: false };
  for (const pair of pairs) {
    if (pair.length === 0) return { ok: false };
    const separator = pair.indexOf('=');
    if (separator <= 0) return { ok: false };
    const rawKey = pair.slice(0, separator);
    const rawValue = pair.slice(separator + 1);
    if (!/^[a-z_]{1,32}$/u.test(rawKey)) return { ok: false };
    if (seen.has(rawKey)) return { ok: false };
    seen.add(rawKey);
    if (rawValue.includes('=')) return { ok: false };
    const maxValue = rawKey === 'code' ? MAX_CALLBACK_CODE_BYTES * 3 : 4096;
    const decoded = strictDecodeComponent(rawValue, maxValue);
    if (decoded === null) return { ok: false };
    values.set(rawKey, decoded);
  }

  const state = values.get('state');
  if (state === undefined || !STATE_PATTERN.test(state)) return { ok: false };
  const code = values.get('code');
  const providerError = values.get('error');
  if ((code === undefined) === (providerError === undefined)) return { ok: false };
  if (code !== undefined) {
    if (Buffer.byteLength(code, 'utf8') > MAX_CALLBACK_CODE_BYTES) return { ok: false };
    if (!PRINTABLE_ASCII.test(code)) return { ok: false };
  }
  if (providerError !== undefined && !ERROR_TOKEN.test(providerError)) return { ok: false };

  for (const [key, value] of values) {
    if (key === 'state' || key === 'code' || key === 'error') continue;
    if (key === 'iss') {
      if (value !== MICROSOFT_CONSUMER_ISSUER) return { ok: false };
      continue;
    }
    const bound = BOUNDED_INFO_FIELDS[key];
    if (bound === undefined || Buffer.byteLength(value, 'utf8') > bound) return { ok: false };
  }

  if (code !== undefined) return { ok: true, state, kind: 'code', code };
  return { ok: true, state, kind: 'error', providerError: providerError ?? '' };
};

export const buildMicrosoftAuthorizationUrl = (
  provider: MinecraftAccountLinkingProviderConfig,
  input: { readonly state: string; readonly codeChallenge: string },
): string => {
  const params = new URLSearchParams();
  params.set('client_id', provider.clientId);
  params.set('response_type', 'code');
  params.set('redirect_uri', provider.callbackUri);
  params.set('response_mode', provider.responseMode);
  params.set('scope', provider.scope);
  params.set('state', input.state);
  params.set('code_challenge', input.codeChallenge);
  params.set('code_challenge_method', provider.codeChallengeMethod);
  params.set('prompt', 'select_account');
  return `${MINECRAFT_AUTHORIZE_ENDPOINT}?${params.toString()}`;
};

const providerResponseJson = (
  response: MinecraftProviderResponse,
): Record<string, unknown> | null => {
  if (!response.ok) return null;
  if (response.status !== 200) return null;
  if (!response.contentType.startsWith('application/json')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(response.body.toString('utf8'));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
};

const isBoundedToken = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && PRINTABLE_ASCII.test(value);

const errorPayload = (response: MinecraftProviderResponse): Record<string, unknown> | null => {
  if (response.ok && response.contentType.startsWith('application/json')) {
    try {
      const parsed: unknown = JSON.parse(response.body.toString('utf8'));
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
};

interface TokenResponse {
  readonly accessToken: string;
}

interface XboxAuthResponse {
  readonly token: string;
  readonly userHash: string;
}

interface MinecraftLoginResponse {
  readonly accessToken: string;
}

interface MinecraftProfileResponse {
  readonly javaUuid: string;
  readonly javaName: string;
}

export const parseMinecraftTokenResponse = (
  response: MinecraftProviderResponse,
): TokenResponse | null => {
  const json = providerResponseJson(response);
  if (json === null) return null;
  const accessToken = json.access_token;
  if (!isBoundedToken(accessToken)) return null;
  if (typeof json.token_type !== 'string' || json.token_type.toLowerCase() !== 'bearer')
    return null;
  if (json.scope !== undefined) {
    if (typeof json.scope !== 'string') return null;
    const scopes = json.scope.split(/\s+/u).filter((entry) => entry.length > 0);
    if (scopes.some((scope) => scope === 'offline_access') || !scopes.includes('XboxLive.signin')) {
      return null;
    }
  }
  return { accessToken };
};

const parseXboxClaims = (json: Record<string, unknown>): XboxAuthResponse | null => {
  const token = json.Token;
  if (!isBoundedToken(token)) return null;
  const displayClaims = json.DisplayClaims;
  if (displayClaims === null || typeof displayClaims !== 'object' || Array.isArray(displayClaims)) {
    return null;
  }
  const xui = (displayClaims as { xui?: unknown }).xui;
  if (!Array.isArray(xui) || xui.length !== 1) return null;
  const entry = xui[0];
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const userHash = (entry as { uhs?: unknown }).uhs;
  if (typeof userHash !== 'string' || !/^[0-9a-fA-F]{16}$/u.test(userHash)) return null;
  return { token, userHash };
};

export const parseXboxUserAuthResponse = (
  response: MinecraftProviderResponse,
): XboxAuthResponse | null => {
  const json = providerResponseJson(response);
  if (json === null) return null;
  return parseXboxClaims(json);
};

export const parseXstsResponse = (response: MinecraftProviderResponse): XboxAuthResponse | null => {
  const json = providerResponseJson(response);
  if (json === null) return null;
  return parseXboxClaims(json);
};

export const parseMinecraftLoginResponse = (
  response: MinecraftProviderResponse,
): MinecraftLoginResponse | null => {
  const json = providerResponseJson(response);
  if (json === null) return null;
  const accessToken = json.access_token;
  if (!isBoundedToken(accessToken)) return null;
  return { accessToken };
};

export const parseMinecraftProfileResponse = (
  response: MinecraftProviderResponse,
): MinecraftProfileResponse | null => {
  const json = providerResponseJson(response);
  if (json === null) return null;
  const javaUuid = normalizeJavaUuid(json.id);
  if (javaUuid === null) return null;
  if (!isValidJavaName(json.name)) return null;
  return { javaUuid, javaName: json.name };
};

class ProviderHopError extends Error {
  readonly failureCode: MinecraftAttemptFailureCode;
  constructor(failureCode: MinecraftAttemptFailureCode) {
    super(failureCode);
    this.failureCode = failureCode;
  }
}

const mapTransportFailure = (
  response: Extract<MinecraftProviderResponse, { ok: false }>,
): ProviderHopError => {
  if (response.reason === 'deadline' || response.reason === 'aborted') {
    return new ProviderHopError('PROVIDER_TIMEOUT');
  }
  return new ProviderHopError('PROVIDER_UNAVAILABLE');
};

const mapHttpStatus = (
  status: number,
  response: MinecraftProviderResponse,
  stage: 'token' | 'xbox' | 'xsts' | 'login' | 'profile',
  allowedStatus: number,
): ProviderHopError | null => {
  if (status === allowedStatus) return null;
  if (status === 429 || status >= 500) {
    return new ProviderHopError('PROVIDER_UNAVAILABLE');
  }
  if (stage === 'token' && (status === 400 || status === 401)) {
    const payload = errorPayload(response);
    const error = payload?.error;
    if (
      error === 'access_denied' ||
      error === 'consent_required' ||
      error === 'interaction_required'
    ) {
      return new ProviderHopError('CONSENT_DENIED');
    }
    return new ProviderHopError('PROVIDER_REJECTED');
  }
  if (stage === 'xsts' && status === 401) {
    const payload = errorPayload(response);
    const xerr = payload?.XErr;
    if (
      typeof xerr === 'number' &&
      (xerr === 2148916233 || xerr === 2148916235 || xerr === 2148916238)
    ) {
      return new ProviderHopError('PROFILE_UNAVAILABLE');
    }
    return new ProviderHopError('PROVIDER_UNAVAILABLE');
  }
  if (stage === 'login' && status === 403) {
    return new ProviderHopError('PROVIDER_UNAVAILABLE');
  }
  if (stage === 'profile' && status === 404) {
    return new ProviderHopError('PROFILE_UNAVAILABLE');
  }
  if (stage === 'profile' && (status === 401 || status === 403)) {
    return new ProviderHopError('PROVIDER_UNAVAILABLE');
  }
  if (status >= 300 && status < 400) {
    return new ProviderHopError('PROVIDER_UNAVAILABLE');
  }
  if (status >= 400 && status < 500) {
    return new ProviderHopError('PROVIDER_REJECTED');
  }
  return new ProviderHopError('PROVIDER_UNAVAILABLE');
};

export const exchangeMicrosoftCode = async (input: {
  readonly provider: MinecraftAccountLinkingProviderConfig;
  readonly code: string;
  readonly codeVerifier: string;
  readonly send: MinecraftProviderSend;
  readonly logger?: Pick<Logger, 'log'>;
}): Promise<
  | { readonly kind: 'proved'; readonly javaUuid: string; readonly javaName: string }
  | { readonly kind: 'failed'; readonly failureCode: MinecraftAttemptFailureCode }
> => {
  const chainController = new AbortController();
  let chainTimedOut = false;
  const chainTimer = setTimeout(() => {
    chainTimedOut = true;
    chainController.abort();
  }, PROVIDER_CHAIN_DEADLINE_MS);
  if (typeof chainTimer.unref === 'function') chainTimer.unref();

  const log = (stage: string, outcome: string): void => {
    input.logger?.log(JSON.stringify({ event: 'minecraft_link.exchange', stage, outcome }));
  };

  const runHop = async (
    endpoint: { host: string; path: string; method: 'GET' | 'POST' },
    headers: Record<string, string>,
    body: Buffer | null,
  ): Promise<Extract<MinecraftProviderResponse, { ok: true }>> => {
    if (chainController.signal.aborted) {
      throw new ProviderHopError('PROVIDER_TIMEOUT');
    }
    const hopController = new AbortController();
    let hopTimedOut = false;
    const hopTimer = setTimeout(
      () => {
        hopTimedOut = true;
        hopController.abort();
      },
      Math.min(PROVIDER_HOP_DEADLINE_MS, PROVIDER_CHAIN_DEADLINE_MS),
    );
    if (typeof hopTimer.unref === 'function') hopTimer.unref();
    const onChainAbort = (): void => hopController.abort();
    chainController.signal.addEventListener('abort', onChainAbort, { once: true });
    const request: MinecraftProviderRequest = {
      host: endpoint.host,
      path: endpoint.path,
      method: endpoint.method,
      headers,
      body,
      signal: hopController.signal,
      deadlineMs: PROVIDER_HOP_DEADLINE_MS,
    };
    try {
      if (!isPinnedProviderEndpoint(request.host, request.path, request.method)) {
        throw new ProviderHopError('PROVIDER_UNAVAILABLE');
      }
      const response = await input.send(request);
      if (!response.ok) {
        if (
          hopTimedOut ||
          chainTimedOut ||
          response.reason === 'deadline' ||
          response.reason === 'aborted'
        ) {
          throw new ProviderHopError('PROVIDER_TIMEOUT');
        }
        throw mapTransportFailure(response);
      }
      return response;
    } finally {
      clearTimeout(hopTimer);
      chainController.signal.removeEventListener('abort', onChainAbort);
      hopController.abort();
    }
  };

  const commonHeaders = {
    Accept: 'application/json',
    'Accept-Encoding': 'identity',
  };

  try {
    const tokenForm = new URLSearchParams();
    tokenForm.set('client_id', input.provider.clientId);
    tokenForm.set('client_secret', input.provider.clientSecret);
    tokenForm.set('grant_type', 'authorization_code');
    tokenForm.set('code', input.code);
    tokenForm.set('redirect_uri', input.provider.callbackUri);
    tokenForm.set('code_verifier', input.codeVerifier);
    const tokenResponse = await runHop(
      PINNED_PROVIDER_ENDPOINTS.token,
      { ...commonHeaders, 'Content-Type': 'application/x-www-form-urlencoded' },
      Buffer.from(tokenForm.toString(), 'utf8'),
    );
    const tokenStatusError = mapHttpStatus(tokenResponse.status, tokenResponse, 'token', 200);
    if (tokenStatusError !== null) throw tokenStatusError;
    const token = parseMinecraftTokenResponse(tokenResponse);
    if (token === null) throw new ProviderHopError('PROVIDER_UNAVAILABLE');

    const xboxResponse = await runHop(
      PINNED_PROVIDER_ENDPOINTS.xboxUserAuth,
      {
        ...commonHeaders,
        'Content-Type': 'application/json',
        'x-xbl-contract-version': '1',
      },
      Buffer.from(
        JSON.stringify({
          Properties: {
            AuthMethod: 'RPS',
            SiteName: 'user.auth.xboxlive.com',
            RpsTicket: `d=${token.accessToken}`,
          },
          RelyingParty: 'http://auth.xboxlive.com',
          TokenType: 'JWT',
        }),
        'utf8',
      ),
    );
    const xboxStatusError = mapHttpStatus(xboxResponse.status, xboxResponse, 'xbox', 200);
    if (xboxStatusError !== null) throw xboxStatusError;
    const xbox = parseXboxUserAuthResponse(xboxResponse);
    if (xbox === null) throw new ProviderHopError('PROVIDER_UNAVAILABLE');

    const xstsResponse = await runHop(
      PINNED_PROVIDER_ENDPOINTS.xstsAuthorize,
      {
        ...commonHeaders,
        'Content-Type': 'application/json',
        'x-xbl-contract-version': '1',
      },
      Buffer.from(
        JSON.stringify({
          Properties: {
            SandboxId: 'RETAIL',
            UserTokens: [xbox.token],
          },
          RelyingParty: 'rp://api.minecraftservices.com/',
          TokenType: 'JWT',
        }),
        'utf8',
      ),
    );
    const xstsStatusError = mapHttpStatus(xstsResponse.status, xstsResponse, 'xsts', 200);
    if (xstsStatusError !== null) throw xstsStatusError;
    const xsts = parseXstsResponse(xstsResponse);
    if (xsts === null || xsts.userHash !== xbox.userHash) {
      throw new ProviderHopError('PROVIDER_UNAVAILABLE');
    }

    const loginResponse = await runHop(
      PINNED_PROVIDER_ENDPOINTS.minecraftLogin,
      { ...commonHeaders, 'Content-Type': 'application/json' },
      Buffer.from(
        JSON.stringify({
          identityToken: `XBL3.0 x=${xsts.userHash};${xsts.token}`,
        }),
        'utf8',
      ),
    );
    const loginStatusError = mapHttpStatus(loginResponse.status, loginResponse, 'login', 200);
    if (loginStatusError !== null) throw loginStatusError;
    const login = parseMinecraftLoginResponse(loginResponse);
    if (login === null) throw new ProviderHopError('PROVIDER_UNAVAILABLE');

    const profileResponse = await runHop(
      PINNED_PROVIDER_ENDPOINTS.minecraftProfile,
      {
        ...commonHeaders,
        Authorization: `Bearer ${login.accessToken}`,
      },
      null,
    );
    const profileStatusError = mapHttpStatus(
      profileResponse.status,
      profileResponse,
      'profile',
      200,
    );
    if (profileStatusError !== null) throw profileStatusError;
    const profile = parseMinecraftProfileResponse(profileResponse);
    if (profile === null) throw new ProviderHopError('PROVIDER_UNAVAILABLE');

    log('complete', 'proved');
    return { kind: 'proved', javaUuid: profile.javaUuid, javaName: profile.javaName };
  } catch (error) {
    if (error instanceof ProviderHopError) {
      const outcome =
        error.failureCode === 'PROVIDER_TIMEOUT'
          ? 'timeout'
          : error.failureCode === 'CONSENT_DENIED'
            ? 'consent'
            : error.failureCode === 'PROFILE_UNAVAILABLE'
              ? 'eligibility'
              : 'unavailable';
      log('chain', outcome);
      return { kind: 'failed', failureCode: error.failureCode };
    }
    log('chain', 'unavailable');
    return { kind: 'failed', failureCode: 'PROVIDER_UNAVAILABLE' };
  } finally {
    clearTimeout(chainTimer);
    if (!chainController.signal.aborted) chainController.abort();
  }
};

export class MinecraftProviderSlotLimiter {
  private global = 0;
  private readonly byUser = new Map<string, number>();

  constructor(
    private readonly maxGlobal: number = PROVIDER_MAX_CONCURRENCY,
    private readonly maxPerUser: number = PROVIDER_MAX_CONCURRENCY,
  ) {}

  tryAcquire(userId: string): boolean {
    if (this.global >= this.maxGlobal) return false;
    const current = this.byUser.get(userId) ?? 0;
    if (current >= this.maxPerUser) return false;
    this.global += 1;
    this.byUser.set(userId, current + 1);
    return true;
  }

  release(userId: string): void {
    const current = this.byUser.get(userId);
    if (current === undefined) return;
    if (current <= 1) this.byUser.delete(userId);
    else this.byUser.set(userId, current - 1);
    if (this.global > 0) this.global -= 1;
  }

  active(): number {
    return this.global;
  }
}
