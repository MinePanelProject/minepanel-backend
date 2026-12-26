/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-known-value-widening */

import type { MinecraftAccountLinkingProviderConfig } from './minecraft-account-linking.config';
import { minecraftPkceChallenge } from './minecraft-account-linking.crypto';
import {
  buildMicrosoftAuthorizationUrl,
  exchangeMicrosoftCode,
  MinecraftProviderSlotLimiter,
  parseMinecraftCallbackQuery,
  parseMinecraftProfileResponse,
  parseMinecraftTokenResponse,
  parseXboxUserAuthResponse,
  parseXstsResponse,
} from './minecraft-account-linking.provider';
import {
  isPinnedProviderEndpoint,
  type MinecraftProviderRequest,
  type MinecraftProviderResponse,
  PINNED_PROVIDER_ENDPOINTS,
} from './minecraft-account-linking.provider-transport';

const PROVIDER: MinecraftAccountLinkingProviderConfig = Object.freeze({
  clientId: '11111111-2222-4333-8444-555555555555',
  clientSecret: 'provider-secret-sentinel',
  callbackUri: 'https://api.panel.example.com/api/me/minecraft-account/callback',
  landingUri: 'https://panel.example.com/account/link/return',
  scope: 'XboxLive.signin',
  responseMode: 'query',
  codeChallengeMethod: 'S256',
});

const okJson = (body: unknown): MinecraftProviderResponse => ({
  ok: true,
  status: 200,
  contentType: 'application/json; charset=utf-8',
  body: Buffer.from(JSON.stringify(body), 'utf8'),
});

const STATE = 'a'.repeat(43);

describe('minecraft provider contracts', () => {
  it('matches the RFC 7636 S256 PKCE test vector', () => {
    expect(minecraftPkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });

  it('builds the pinned consumer authorization URL with exact scopes and PKCE', () => {
    const url = new URL(
      buildMicrosoftAuthorizationUrl(PROVIDER, { state: STATE, codeChallenge: 'challenge' }),
    );
    expect(`${url.origin}${url.pathname}`).toBe(
      'https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize',
    );
    expect(url.searchParams.get('client_id')).toBe(PROVIDER.clientId);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('redirect_uri')).toBe(PROVIDER.callbackUri);
    expect(url.searchParams.get('response_mode')).toBe('query');
    expect(url.searchParams.get('scope')).toBe('XboxLive.signin');
    expect(url.searchParams.get('state')).toBe(STATE);
    expect(url.searchParams.get('code_challenge')).toBe('challenge');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('prompt')).toBe('select_account');
    expect(url.searchParams.has('nonce')).toBe(false);
    expect(url.searchParams.has('offline_access')).toBe(false);
  });

  it('accepts only the pinned provider endpoints', () => {
    for (const endpoint of Object.values(PINNED_PROVIDER_ENDPOINTS)) {
      expect(isPinnedProviderEndpoint(endpoint.host, endpoint.path, endpoint.method)).toBe(true);
    }
    expect(
      isPinnedProviderEndpoint('login.microsoftonline.com', '/common/oauth2/v2.0/token', 'POST'),
    ).toBe(false);
    expect(
      isPinnedProviderEndpoint('evil.example', PINNED_PROVIDER_ENDPOINTS.token.path, 'POST'),
    ).toBe(false);
  });

  it('parses exact single-state code or error callbacks and rejects ambiguity', () => {
    const code = parseMinecraftCallbackQuery(`state=${STATE}&code=abc%2Bdef`);
    expect(code).toEqual({ ok: true, state: STATE, kind: 'code', code: 'abc+def' });
    const cancelled = parseMinecraftCallbackQuery(`state=${STATE}&error=access_denied`);
    expect(cancelled).toEqual({
      ok: true,
      state: STATE,
      kind: 'error',
      providerError: 'access_denied',
    });
    const withInfo = parseMinecraftCallbackQuery(
      `state=${STATE}&code=abc&error_description=User%20cancelled&session_state=x&iss=https%3A%2F%2Flogin.microsoftonline.com%2F9188040d-6c67-4c5b-b112-36a304b66dad%2Fv2.0`,
    );
    expect(withInfo.ok).toBe(true);
    for (const bad of [
      '',
      `state=${STATE}`,
      `state=${STATE}&code=abc&error=access_denied`,
      `state=${STATE}&code=abc&code=def`,
      `state=${STATE}&state=${STATE}&code=abc`,
      `state=${STATE}&code=abc&unknown=1`,
      `state=${STATE}&code=abc&iss=https%3A%2F%2Fevil.example%2Fv2.0`,
      `state=short&code=abc`,
      `state=${STATE}&code=a+b`,
      `state=${STATE}&code=%zz`,
      `state=${STATE}&code=${'x'.repeat(4097)}`,
      `state=${STATE}&code=abc&pad=${'x'.repeat(5000)}`,
      `code=abc`,
    ]) {
      expect(parseMinecraftCallbackQuery(bad)).toEqual({ ok: false });
    }
  });

  it('validates bounded token, Xbox and profile response shapes', () => {
    expect(
      parseMinecraftTokenResponse(
        okJson({ access_token: 'ms-token', token_type: 'Bearer', scope: 'XboxLive.signin' }),
      ),
    ).toEqual({ accessToken: 'ms-token' });
    expect(
      parseMinecraftTokenResponse(
        okJson({
          access_token: 'ms-token',
          token_type: 'Bearer',
          scope: 'XboxLive.signin offline_access',
        }),
      ),
    ).toBeNull();
    expect(
      parseMinecraftTokenResponse(okJson({ access_token: 'ms-token', token_type: 'MAC' })),
    ).toBeNull();
    expect(
      parseMinecraftTokenResponse({
        ok: true,
        status: 200,
        contentType: 'text/html',
        body: Buffer.from('{"access_token":"x"}'),
      }),
    ).toBeNull();

    expect(
      parseXboxUserAuthResponse(
        okJson({
          Token: 'xbox-token',
          DisplayClaims: { xui: [{ uhs: '0123456789abcdef' }] },
        }),
      ),
    ).toEqual({ token: 'xbox-token', userHash: '0123456789abcdef' });
    expect(
      parseXstsResponse(
        okJson({ Token: 'xbox-token', DisplayClaims: { xui: [{ uhs: 'a' }, { uhs: 'b' }] } }),
      ),
    ).toBeNull();
    expect(
      parseXboxUserAuthResponse(
        okJson({ Token: 'xbox-token', DisplayClaims: { xui: [{ uhs: 'not-a-uhs' }] } }),
      ),
    ).toBeNull();

    expect(
      parseMinecraftProfileResponse(
        okJson({
          id: '0123456789abcdef0123456789abcdef',
          name: 'Steve_123',
          skins: [{ url: 'ignored' }],
        }),
      ),
    ).toEqual({ javaUuid: '01234567-89ab-cdef-0123-456789abcdef', javaName: 'Steve_123' });
    expect(parseMinecraftProfileResponse(okJson({ id: 'bad', name: 'Steve' }))).toBeNull();
    expect(
      parseMinecraftProfileResponse(
        okJson({ id: '0123456789abcdef0123456789abcdef', name: 'bad name' }),
      ),
    ).toBeNull();
  });

  it('runs exactly one pinned five-hop chain and verifies matching user hashes', async () => {
    const seen: MinecraftProviderRequest[] = [];
    const send = async (request: MinecraftProviderRequest): Promise<MinecraftProviderResponse> => {
      seen.push(request);
      const path = request.path;
      if (path === PINNED_PROVIDER_ENDPOINTS.token.path) {
        return okJson({ access_token: 'ms-token', token_type: 'Bearer', scope: 'XboxLive.signin' });
      }
      if (path === PINNED_PROVIDER_ENDPOINTS.xboxUserAuth.path) {
        return okJson({
          Token: 'xbox-token',
          DisplayClaims: { xui: [{ uhs: '0123456789abcdef' }] },
        });
      }
      if (path === PINNED_PROVIDER_ENDPOINTS.xstsAuthorize.path) {
        return okJson({
          Token: 'xsts-token',
          DisplayClaims: { xui: [{ uhs: '0123456789abcdef' }] },
        });
      }
      if (path === PINNED_PROVIDER_ENDPOINTS.minecraftLogin.path) {
        return okJson({ access_token: 'mc-token' });
      }
      return okJson({ id: '0123456789abcdef0123456789abcdef', name: 'Steve' });
    };
    const result = await exchangeMicrosoftCode({
      provider: PROVIDER,
      code: 'auth-code-sentinel',
      codeVerifier: 'verifier-sentinel',
      send,
    });
    expect(result).toEqual({
      kind: 'proved',
      javaUuid: '01234567-89ab-cdef-0123-456789abcdef',
      javaName: 'Steve',
    });
    expect(seen.map((request) => `${request.method} ${request.host}${request.path}`)).toEqual([
      'POST login.microsoftonline.com/consumers/oauth2/v2.0/token',
      'POST user.auth.xboxlive.com/user/authenticate',
      'POST xsts.auth.xboxlive.com/xsts/authorize',
      'POST api.minecraftservices.com/authentication/login_with_xbox',
      'GET api.minecraftservices.com/minecraft/profile',
    ]);
    const tokenBody = seen[0]?.body?.toString('utf8') ?? '';
    expect(tokenBody).toContain('grant_type=authorization_code');
    expect(tokenBody).toContain('code_verifier=verifier-sentinel');
    expect(tokenBody).toContain(`redirect_uri=${encodeURIComponent(PROVIDER.callbackUri)}`);
    expect(tokenBody).toContain(`client_id=${PROVIDER.clientId}`);
    const xboxBody = seen[1]?.body?.toString('utf8') ?? '';
    expect(xboxBody).toContain('d=ms-token');
    const loginBody = seen[3]?.body?.toString('utf8') ?? '';
    expect(loginBody).toContain('XBL3.0 x=0123456789abcdef;xsts-token');
    expect(seen[4]?.headers.Authorization).toBe('Bearer mc-token');
    for (const request of seen) {
      expect(request.headers['Accept-Encoding']).toBe('identity');
    }
  });

  it('maps provider failures to fixed codes without retrying the code', async () => {
    const makeSend = (
      override: (request: MinecraftProviderRequest) => MinecraftProviderResponse | null,
    ) => {
      let calls = 0;
      const send = async (
        request: MinecraftProviderRequest,
      ): Promise<MinecraftProviderResponse> => {
        calls += 1;
        const custom = override(request);
        if (custom !== null) return custom;
        if (request.path === PINNED_PROVIDER_ENDPOINTS.token.path) {
          return okJson({ access_token: 'ms-token', token_type: 'Bearer' });
        }
        if (request.path === PINNED_PROVIDER_ENDPOINTS.xboxUserAuth.path) {
          return okJson({
            Token: 'xbox-token',
            DisplayClaims: { xui: [{ uhs: '0123456789abcdef' }] },
          });
        }
        if (request.path === PINNED_PROVIDER_ENDPOINTS.xstsAuthorize.path) {
          return okJson({
            Token: 'xsts-token',
            DisplayClaims: { xui: [{ uhs: '0123456789abcdef' }] },
          });
        }
        if (request.path === PINNED_PROVIDER_ENDPOINTS.minecraftLogin.path) {
          return okJson({ access_token: 'mc-token' });
        }
        return okJson({ id: '0123456789abcdef0123456789abcdef', name: 'Steve' });
      };
      return { send, calls: () => calls };
    };

    const run = async (
      override: (request: MinecraftProviderRequest) => MinecraftProviderResponse | null,
    ) => {
      const harness = makeSend(override);
      const result = await exchangeMicrosoftCode({
        provider: PROVIDER,
        code: 'code-sentinel',
        codeVerifier: 'verifier-sentinel',
        send: harness.send,
      });
      return { result, calls: harness.calls() };
    };

    expect(
      await run((request) =>
        request.path === PINNED_PROVIDER_ENDPOINTS.token.path
          ? {
              ok: true,
              status: 400,
              contentType: 'application/json',
              body: Buffer.from(JSON.stringify({ error: 'access_denied' })),
            }
          : null,
      ),
    ).toEqual({ result: { kind: 'failed', failureCode: 'CONSENT_DENIED' }, calls: 1 });

    expect(
      await run((request) =>
        request.path === PINNED_PROVIDER_ENDPOINTS.token.path
          ? {
              ok: true,
              status: 400,
              contentType: 'application/json',
              body: Buffer.from(JSON.stringify({ error: 'invalid_grant' })),
            }
          : null,
      ),
    ).toEqual({ result: { kind: 'failed', failureCode: 'PROVIDER_REJECTED' }, calls: 1 });

    expect(
      await run((request) =>
        request.path === PINNED_PROVIDER_ENDPOINTS.xstsAuthorize.path
          ? {
              ok: true,
              status: 401,
              contentType: 'application/json',
              body: Buffer.from(JSON.stringify({ XErr: 2148916233 })),
            }
          : null,
      ),
    ).toEqual({ result: { kind: 'failed', failureCode: 'PROFILE_UNAVAILABLE' }, calls: 3 });

    expect(
      await run((request) =>
        request.path === PINNED_PROVIDER_ENDPOINTS.minecraftProfile.path
          ? { ok: false, reason: 'deadline' }
          : null,
      ),
    ).toEqual({ result: { kind: 'failed', failureCode: 'PROVIDER_TIMEOUT' }, calls: 5 });

    expect(
      await run((request) =>
        request.path === PINNED_PROVIDER_ENDPOINTS.xstsAuthorize.path
          ? okJson({ Token: 'xsts-token', DisplayClaims: { xui: [{ uhs: 'ffffffffffffffff' }] } })
          : null,
      ),
    ).toEqual({ result: { kind: 'failed', failureCode: 'PROVIDER_UNAVAILABLE' }, calls: 3 });

    expect(
      await run((request) =>
        request.path === PINNED_PROVIDER_ENDPOINTS.minecraftLogin.path
          ? { ok: true, status: 403, contentType: 'application/json', body: Buffer.from('{}') }
          : null,
      ),
    ).toEqual({ result: { kind: 'failed', failureCode: 'PROVIDER_UNAVAILABLE' }, calls: 4 });
  });

  it('caps provider concurrency at two per user and globally without queueing', () => {
    const limiter = new MinecraftProviderSlotLimiter();
    expect(limiter.tryAcquire('user-a')).toBe(true);
    expect(limiter.tryAcquire('user-b')).toBe(true);
    expect(limiter.tryAcquire('user-c')).toBe(false);
    limiter.release('user-a');
    expect(limiter.tryAcquire('user-c')).toBe(true);
    limiter.release('user-a');
    limiter.release('user-b');
    limiter.release('user-c');
    expect(limiter.active()).toBe(0);

    const perUser = new MinecraftProviderSlotLimiter(10, 2);
    expect(perUser.tryAcquire('same')).toBe(true);
    expect(perUser.tryAcquire('same')).toBe(true);
    expect(perUser.tryAcquire('same')).toBe(false);
    perUser.release('same');
    expect(perUser.tryAcquire('same')).toBe(true);
  });
});
