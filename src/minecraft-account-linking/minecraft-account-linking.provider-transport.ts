/* eslint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion */
import dns from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';

export interface MinecraftProviderEndpoint {
  readonly host: string;
  readonly path: string;
  readonly method: 'GET' | 'POST';
}

export const PINNED_PROVIDER_ENDPOINTS = {
  authorize: {
    host: 'login.microsoftonline.com',
    path: '/consumers/oauth2/v2.0/authorize',
    method: 'GET',
  },
  token: {
    host: 'login.microsoftonline.com',
    path: '/consumers/oauth2/v2.0/token',
    method: 'POST',
  },
  xboxUserAuth: {
    host: 'user.auth.xboxlive.com',
    path: '/user/authenticate',
    method: 'POST',
  },
  xstsAuthorize: {
    host: 'xsts.auth.xboxlive.com',
    path: '/xsts/authorize',
    method: 'POST',
  },
  minecraftLogin: {
    host: 'api.minecraftservices.com',
    path: '/authentication/login_with_xbox',
    method: 'POST',
  },
  minecraftProfile: {
    host: 'api.minecraftservices.com',
    path: '/minecraft/profile',
    method: 'GET',
  },
} as const satisfies Record<string, MinecraftProviderEndpoint>;

export const PINNED_PROVIDER_HOSTS: readonly string[] = Object.freeze([
  ...new Set(Object.values(PINNED_PROVIDER_ENDPOINTS).map((endpoint) => endpoint.host)),
]);

export const isPinnedProviderEndpoint = (host: string, path: string, method: string): boolean =>
  Object.values(PINNED_PROVIDER_ENDPOINTS).some(
    (endpoint) => endpoint.host === host && endpoint.path === path && endpoint.method === method,
  );

export const MICROSOFT_CONSUMER_ISSUER =
  'https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0';

export const PROVIDER_MAX_RESPONSE_BYTES = 64 * 1024;
const PROVIDER_MAX_HEADER_BYTES = 16 * 1024;
const PROVIDER_MAX_RAW_CHUNKED_BYTES = 192 * 1024;

export interface MinecraftIpRange {
  readonly address: string;
  readonly prefix: number;
  readonly family: 4 | 6;
}

export type MinecraftProviderFailureReason =
  | 'invalid_endpoint'
  | 'dns_unresolved'
  | 'address_not_approved'
  | 'connect_failed'
  | 'tls_certificate'
  | 'tls_failed'
  | 'peer_not_approved'
  | 'protocol'
  | 'header_oversize'
  | 'redirect_rejected'
  | 'body_oversize'
  | 'encoding_rejected'
  | 'deadline'
  | 'aborted'
  | 'response_ambiguous';

export interface MinecraftProviderRequest {
  readonly host: string;
  readonly path: string;
  readonly method: 'GET' | 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer | null;
  readonly signal: AbortSignal;
  readonly deadlineMs: number;
  // Test-fixture connection overrides only. Production callers never supply these.
  readonly port?: number;
  readonly caPem?: string;
  readonly resolveHost?: (host: string) => Promise<Array<{ address: string; family: number }>>;
  readonly allowedIps?: readonly MinecraftIpRange[];
}

export type MinecraftProviderResponse =
  | {
      readonly ok: true;
      readonly status: number;
      readonly contentType: string;
      readonly body: Buffer;
    }
  | { readonly ok: false; readonly reason: MinecraftProviderFailureReason };

export const MINECRAFT_ACCOUNT_LINKING_PROVIDER_SEND = 'MINECRAFT_ACCOUNT_LINKING_PROVIDER_SEND';

export type MinecraftProviderSend = (
  request: MinecraftProviderRequest,
) => Promise<MinecraftProviderResponse>;

const ipv4ToInt = (address: string): number | null => {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
};

const IPV4_BLOCKED: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

const ipv4RangeMatch = (value: number, base: string, prefix: number): boolean => {
  const baseValue = ipv4ToInt(base);
  if (baseValue === null) return false;
  if (prefix === 0) return true;
  const mask = prefix === 32 ? 0xffffffff : (~((1 << (32 - prefix)) - 1) & 0xffffffff) >>> 0;
  return (value & mask) >>> 0 === (baseValue & mask) >>> 0;
};

export const isPublicUnicastIpv4 = (address: string): boolean => {
  const value = ipv4ToInt(address);
  if (value === null) return false;
  for (const [base, prefix] of IPV4_BLOCKED) {
    if (ipv4RangeMatch(value, base, prefix)) return false;
  }
  return true;
};

const parseIpv6 = (address: string): number[] | null => {
  if (!address.includes(':')) return null;
  const lower = address.toLowerCase();
  const [headRaw, tailRaw, extra] = lower.split('::');
  if (extra !== undefined) return null;
  const parseSide = (side: string): number[] | null => {
    if (side.length === 0) return [];
    const groups = side.split(':');
    const out: number[] = [];
    for (const [index, group] of groups.entries()) {
      if (group.includes('.')) {
        if (index !== groups.length - 1) return null;
        const v4 = ipv4ToInt(group);
        if (v4 === null) return null;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/u.test(group)) return null;
      out.push(Number.parseInt(group, 16));
    }
    return out;
  };
  if (tailRaw === undefined) {
    const groups = parseSide(headRaw ?? '');
    return groups !== null && groups.length === 8 ? groups : null;
  }
  const head = parseSide(headRaw ?? '');
  const tail = parseSide(tailRaw);
  if (head === null || tail === null) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...Array<number>(missing).fill(0), ...tail];
};

export const isPublicUnicastIpv6 = (address: string): boolean => {
  const groups = parseIpv6(address);
  if (groups === null) return false;
  const [g0 = 0, g1 = 0] = groups;
  if (groups.every((group) => group === 0)) return false;
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return false;
  if ((g0 & 0xffc0) === 0xfe80) return false;
  if ((g0 & 0xfe00) === 0xfc00) return false;
  if ((g0 & 0xff00) === 0xff00) return false;
  if (g0 === 0x2001 && g1 === 0x0db8) return false;
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0010) return false;
  if (g0 === 0x2001 && g1 === 0x0000) return false;
  if (g0 === 0x2002) return false;
  if (g0 === 0x0064 && g1 === 0xff9b) return false;
  if (g0 === 0x0100 && g1 === 0) return false;
  if (g0 === 0 && g1 === 0) return false;
  const isMapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  if (isMapped) return false;
  return true;
};

export const isPublicUnicastAddress = (address: string): boolean => {
  const normalized = normalizeAddress(address);
  const family = net.isIP(normalized);
  if (family === 4) return isPublicUnicastIpv4(normalized);
  if (family === 6) return isPublicUnicastIpv6(normalized);
  return false;
};

const normalizeAddress = (address: string): string =>
  address.toLowerCase().startsWith('::ffff:') ? address.slice(7) : address.toLowerCase();

const addressInRange = (address: string, range: MinecraftIpRange): boolean => {
  const family = net.isIP(address);
  if (family !== range.family) return false;
  if (family === 4) {
    const value = ipv4ToInt(address);
    return value !== null && ipv4RangeMatch(value, range.address, range.prefix);
  }
  const groups = parseIpv6(address);
  const baseGroups = parseIpv6(range.address);
  if (groups === null || baseGroups === null) return false;
  let remaining = range.prefix;
  for (let index = 0; index < 8 && remaining > 0; index += 1) {
    const bits = Math.min(16, remaining);
    const mask = bits === 16 ? 0xffff : (~((1 << (16 - bits)) - 1) & 0xffff) >>> 0;
    if (((groups[index] ?? 0) & mask) !== ((baseGroups[index] ?? 0) & mask)) return false;
    remaining -= bits;
  }
  return true;
};

const addressAllowed = (address: string, request: MinecraftProviderRequest): boolean => {
  const normalized = normalizeAddress(address);
  if (request.allowedIps !== undefined) {
    return request.allowedIps.some((range) => addressInRange(normalized, range));
  }
  return isPublicUnicastAddress(normalized);
};

const SOCKET_ERROR_CODE = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS_CERT/u;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/u;
const STATUS_LINE = /^HTTP\/1\.[01] (\d{3})(?: .*)?$/u;

const isCertificateError = (error: Error): boolean => {
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && SOCKET_ERROR_CODE.test(code);
};

const buildRequestBytes = (request: MinecraftProviderRequest): Buffer | null => {
  if (!isPinnedProviderEndpoint(request.host, request.path, request.method)) return null;
  if (request.body !== null && request.method === 'GET') return null;
  if (request.body !== null && request.body.length > 32 * 1024) return null;
  const lines = [`${request.method} ${request.path} HTTP/1.1`, `Host: ${request.host}`];
  for (const [name, value] of Object.entries(request.headers)) {
    if (!HEADER_NAME.test(name) || /[\r\n\0]/u.test(value)) return null;
    lines.push(`${name}: ${value}`);
  }
  if (request.body !== null) lines.push(`Content-Length: ${request.body.length}`);
  lines.push('Connection: close', '', '');
  const head = Buffer.from(lines.join('\r\n'), 'utf8');
  return request.body === null ? head : Buffer.concat([head, request.body]);
};

export const sendMinecraftProviderRequest: MinecraftProviderSend = async (request) => {
  const wire = buildRequestBytes(request);
  if (wire === null) return { ok: false, reason: 'invalid_endpoint' };
  const port = request.port ?? 443;
  const resolveHost =
    request.resolveHost ??
    ((host: string) => dns.lookup(host, { all: true, verbatim: true }).then((answers) => answers));

  return new Promise<MinecraftProviderResponse>((resolve) => {
    let done = false;
    let timer: NodeJS.Timeout | null = null;
    let abortListener: (() => void) | null = null;
    let socket: tls.TLSSocket | null = null;
    let responseBuffer = Buffer.alloc(0);
    const endpoint = Object.values(PINNED_PROVIDER_ENDPOINTS).find(
      (candidate) =>
        candidate.host === request.host &&
        candidate.path === request.path &&
        candidate.method === request.method,
    );
    if (endpoint === undefined) {
      resolve({ ok: false, reason: 'invalid_endpoint' });
      return;
    }

    const settle = (response: MinecraftProviderResponse): void => {
      if (done) return;
      done = true;
      if (timer !== null) clearTimeout(timer);
      if (request.signal !== undefined && abortListener !== null) {
        request.signal.removeEventListener('abort', abortListener);
      }
      socket?.destroy();
      resolve(response);
    };

    if (request.deadlineMs <= 0) {
      resolve({ ok: false, reason: 'deadline' });
      return;
    }
    timer = setTimeout(() => settle({ ok: false, reason: 'deadline' }), request.deadlineMs);
    if (request.signal.aborted) {
      settle({ ok: false, reason: 'aborted' });
      return;
    }
    abortListener = () => settle({ ok: false, reason: 'aborted' });
    request.signal.addEventListener('abort', abortListener, { once: true });

    void (async () => {
      let answers: Array<{ address: string; family: number }>;
      try {
        answers = await resolveHost(request.host);
      } catch {
        settle({ ok: false, reason: 'dns_unresolved' });
        return;
      }
      if (done) return;
      if (answers.length === 0) {
        settle({ ok: false, reason: 'dns_unresolved' });
        return;
      }
      if (!answers.every((answer) => addressAllowed(answer.address, request))) {
        settle({ ok: false, reason: 'address_not_approved' });
        return;
      }
      const pinned = answers[0];
      if (pinned === undefined) {
        settle({ ok: false, reason: 'dns_unresolved' });
        return;
      }
      const pinnedAddress = normalizeAddress(pinned.address);

      const secureSocket = tls.connect({
        host: pinnedAddress,
        port,
        servername: request.host,
        ca: request.caPem ?? undefined,
        minVersion: 'TLSv1.2',
        rejectUnauthorized: true,
      });
      socket = secureSocket;

      let sent = false;
      let headersEnd = -1;
      let contentLength: number | null = null;
      let chunked = false;
      let contentType = '';
      let bodyStart = 0;
      let settled = false;

      const fail = (reason: MinecraftProviderFailureReason): void => {
        if (settled) return;
        settled = true;
        settle({ ok: false, reason });
      };

      const tryComplete = (): void => {
        if (settled || headersEnd < 0) return;
        const rawBody = responseBuffer.subarray(bodyStart);
        if (chunked) {
          const consumed = decodeChunkedConsumed(rawBody);
          if (consumed !== null) {
            settled = true;
            settle({
              ok: true,
              status: statusCode,
              contentType,
              body: consumed.body,
            });
          }
          return;
        }
        if (contentLength !== null) {
          if (rawBody.length > PROVIDER_MAX_RESPONSE_BYTES) {
            fail('body_oversize');
            return;
          }
          if (rawBody.length >= contentLength) {
            settled = true;
            settle({
              ok: true,
              status: statusCode,
              contentType,
              body: rawBody.subarray(0, contentLength),
            });
          }
          return;
        }
        if (rawBody.length > PROVIDER_MAX_RESPONSE_BYTES) fail('body_oversize');
      };

      let statusCode = 0;

      const onHeaders = (): void => {
        const headerText = responseBuffer.subarray(0, headersEnd).toString('utf8');
        const lines = headerText.split('\r\n');
        const first = lines[0] ?? '';
        const match = STATUS_LINE.exec(first);
        if (match?.[1] === undefined) {
          fail('protocol');
          return;
        }
        statusCode = Number(match[1]);
        if (statusCode >= 300 && statusCode < 400) {
          fail('redirect_rejected');
          return;
        }
        let encodingRejected = false;
        for (const line of lines.slice(1)) {
          const separator = line.indexOf(':');
          if (separator <= 0) continue;
          const name = line.slice(0, separator).trim().toLowerCase();
          const value = line.slice(separator + 1).trim();
          if (name === 'content-length') {
            if (!/^\d{1,9}$/u.test(value)) {
              fail('protocol');
              return;
            }
            contentLength = Number(value);
            if (contentLength > PROVIDER_MAX_RESPONSE_BYTES) {
              fail('body_oversize');
              return;
            }
          } else if (name === 'transfer-encoding') {
            if (value.toLowerCase() !== 'chunked') {
              fail('protocol');
              return;
            }
            chunked = true;
          } else if (name === 'content-encoding') {
            if (value.toLowerCase() !== 'identity') encodingRejected = true;
          } else if (name === 'content-type') {
            contentType = value.toLowerCase();
          }
        }
        if (encodingRejected) {
          fail('encoding_rejected');
          return;
        }
        bodyStart = headersEnd + 4;
        if (chunked && contentLength !== null) {
          fail('protocol');
          return;
        }
        tryComplete();
      };

      const onData = (chunk: Buffer): void => {
        if (settled) return;
        responseBuffer = Buffer.concat([responseBuffer, chunk]);
        if (headersEnd < 0) {
          headersEnd = responseBuffer.indexOf('\r\n\r\n');
          if (headersEnd < 0) {
            if (responseBuffer.length > PROVIDER_MAX_HEADER_BYTES) fail('header_oversize');
            return;
          }
          if (headersEnd > PROVIDER_MAX_HEADER_BYTES) {
            fail('header_oversize');
            return;
          }
          onHeaders();
          if (settled) return;
        }
        const rawBody = responseBuffer.subarray(bodyStart);
        if (!chunked && contentLength === null && rawBody.length > PROVIDER_MAX_RESPONSE_BYTES) {
          fail('body_oversize');
          return;
        }
        if (chunked && rawBody.length > PROVIDER_MAX_RAW_CHUNKED_BYTES) {
          fail('body_oversize');
          return;
        }
        tryComplete();
      };

      const onClose = (): void => {
        if (settled) return;
        headersEnd = headersEnd < 0 ? responseBuffer.indexOf('\r\n\r\n') : headersEnd;
        if (headersEnd < 0) {
          fail(sent ? 'response_ambiguous' : 'connect_failed');
          return;
        }
        if (bodyStart === 0) {
          onHeaders();
          if (settled) return;
        }
        const rawBody = responseBuffer.subarray(bodyStart);
        if (chunked) {
          const consumed = decodeChunkedConsumed(rawBody);
          if (consumed !== null) {
            settled = true;
            settle({
              ok: true,
              status: statusCode,
              contentType,
              body: consumed.body,
            });
            return;
          }
          fail('response_ambiguous');
          return;
        }
        if (contentLength !== null) {
          if (rawBody.length < contentLength) {
            fail('response_ambiguous');
            return;
          }
          settled = true;
          settle({
            ok: true,
            status: statusCode,
            contentType,
            body: rawBody.subarray(0, contentLength),
          });
          return;
        }
        if (rawBody.length > PROVIDER_MAX_RESPONSE_BYTES) {
          fail('body_oversize');
          return;
        }
        settled = true;
        settle({ ok: true, status: statusCode, contentType, body: rawBody });
      };

      const sendRequest = (): void => {
        if (settled || sent) return;
        if (!secureSocket.authorized) {
          fail('tls_certificate');
          return;
        }
        const remote = secureSocket.remoteAddress;
        if (remote === undefined || normalizeAddress(remote) !== pinnedAddress) {
          fail('peer_not_approved');
          return;
        }
        sent = true;
        secureSocket.write(wire, (error) => {
          if (error !== undefined && error !== null) fail('response_ambiguous');
        });
      };

      secureSocket.once('secureConnect', sendRequest);
      secureSocket.on('data', onData);
      secureSocket.on('close', onClose);
      secureSocket.on('error', (error: Error) => {
        if (settled) return;
        if (isCertificateError(error)) fail('tls_certificate');
        else if (sent) fail('response_ambiguous');
        else fail('connect_failed');
      });
    })();
  });
};

// Decode complete HTTP chunked body and report how many raw bytes were consumed.
const decodeChunkedConsumed = (raw: Buffer): { body: Buffer; consumed: number } | null => {
  const chunks: Buffer[] = [];
  let offset = 0;
  let total = 0;
  for (;;) {
    const lineEnd = raw.indexOf('\r\n', offset);
    if (lineEnd < 0) return null;
    const sizeLine = raw.subarray(offset, lineEnd).toString('ascii').split(';')[0] ?? '';
    if (!/^[0-9a-fA-F]{1,8}$/u.test(sizeLine)) return null;
    const size = Number.parseInt(sizeLine, 16);
    offset = lineEnd + 2;
    if (size === 0) {
      // Trailer section ends with CRLF after the zero chunk line.
      if (raw.length >= offset + 2 && raw[offset] === 0x0d && raw[offset + 1] === 0x0a) {
        return { body: Buffer.concat(chunks), consumed: offset + 2 };
      }
      const trailerEnd = raw.indexOf('\r\n\r\n', offset - 2);
      if (trailerEnd < 0) return null;
      return { body: Buffer.concat(chunks), consumed: trailerEnd + 4 };
    }
    if (raw.length < offset + size + 2) return null;
    total += size;
    if (total > PROVIDER_MAX_RESPONSE_BYTES) return null;
    chunks.push(raw.subarray(offset, offset + size));
    if (raw[offset + size] !== 0x0d || raw[offset + size + 1] !== 0x0a) return null;
    offset += size + 2;
  }
};
