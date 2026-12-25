import dns from 'node:dns/promises';
import tls from 'node:tls';
import { z } from 'zod';
import type { IpRange } from './notification-config';
import { addressAllowed } from './smtp-transport';
import { WEBHOOK_DEADLINE_MS, WEBHOOK_HEADER_MAX_BYTES } from './webhook-message';

export type WebhookFailureReason =
  | 'dns_unresolved'
  | 'address_not_approved'
  | 'peer_not_approved'
  | 'connect_failed'
  | 'tls_certificate'
  | 'tls_failed'
  | 'invalid_headers'
  | 'header_oversize'
  | 'redirect_rejected'
  | 'http_rejected'
  | 'http_server_error'
  | 'response_ambiguous'
  | 'deadline'
  | 'aborted';

export type WebhookOutcome =
  | { status: 'DELIVERED' }
  | { status: 'RETRY'; reason: WebhookFailureReason }
  | { status: 'FAILED'; reason: WebhookFailureReason }
  | { status: 'UNKNOWN'; reason: WebhookFailureReason };

export interface WebhookSendRequest {
  host: string;
  path: string;
  allowedIps: IpRange[];
  caPem: string | null;
  body: Buffer;
  headers: Record<string, string>;
  port?: number;
  deadlineMs?: number;
  signal?: AbortSignal;
  resolveHost?: (host: string) => Promise<Array<{ address: string; family: number }>>;
}

const SOCKET_ERROR_CODE = z.object({ code: z.string() });
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/u;
const STATUS_LINE = /^HTTP\/1\.[01] (\d{3})(?: .*)?$/u;

const isCertificateError = (error: Error): boolean => {
  const parsed = SOCKET_ERROR_CODE.safeParse(error);
  if (!parsed.success) return false;
  return /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS_CERT/u.test(parsed.data.code);
};

const normalizeAddress = (address: string): string =>
  address.toLowerCase().startsWith('::ffff:') ? address.slice(7) : address.toLowerCase();

const responseOutcome = (code: number): WebhookOutcome => {
  if (code >= 200 && code < 300) return { status: 'DELIVERED' };
  if (code >= 300 && code < 400) return { status: 'FAILED', reason: 'redirect_rejected' };
  if (code >= 400 && code < 500) return { status: 'FAILED', reason: 'http_rejected' };
  return { status: 'UNKNOWN', reason: 'http_server_error' };
};

const buildRequestBytes = (request: WebhookSendRequest): Buffer | null => {
  const lines = [`POST ${request.path} HTTP/1.1`, `Host: ${request.host}`];
  for (const [name, value] of Object.entries(request.headers)) {
    if (!HEADER_NAME.test(name) || /[\r\n\0]/u.test(value)) return null;
    lines.push(`${name}: ${value}`);
  }
  lines.push(`Content-Length: ${request.body.length}`, 'Connection: close', '', '');
  const head = Buffer.from(lines.join('\r\n').replace(/\r\n\r\n\r\n$/u, '\r\n\r\n'), 'utf8');
  return Buffer.concat([head, request.body]);
};

export const sendWebhook = async (request: WebhookSendRequest): Promise<WebhookOutcome> => {
  const deadlineMs = request.deadlineMs ?? WEBHOOK_DEADLINE_MS;
  const port = request.port ?? 443;
  const resolveHost =
    request.resolveHost ??
    ((host: string) => dns.lookup(host, { all: true, verbatim: true }).then((answers) => answers));
  const wire = buildRequestBytes(request);
  if (wire === null) return { status: 'FAILED', reason: 'invalid_headers' };

  return new Promise<WebhookOutcome>((resolve) => {
    let done = false;
    let bytesAdmitted = false;
    let timer: NodeJS.Timeout | null = null;
    let abortListener: (() => void) | null = null;
    let socket: tls.TLSSocket | null = null;
    let responseBuffer = Buffer.alloc(0);

    const settle = (outcome: WebhookOutcome): void => {
      if (done) return;
      done = true;
      if (timer !== null) clearTimeout(timer);
      if (request.signal !== undefined && abortListener !== null) {
        request.signal.removeEventListener('abort', abortListener);
      }
      socket?.destroy();
      resolve(outcome);
    };

    const fail = (outcome: WebhookOutcome): void => settle(outcome);

    timer = setTimeout(() => {
      settle(
        bytesAdmitted
          ? { status: 'UNKNOWN', reason: 'deadline' }
          : { status: 'RETRY', reason: 'deadline' },
      );
    }, deadlineMs);
    if (request.signal !== undefined) {
      if (request.signal.aborted) {
        settle(
          bytesAdmitted
            ? { status: 'UNKNOWN', reason: 'aborted' }
            : { status: 'RETRY', reason: 'aborted' },
        );
        return;
      }
      abortListener = () => {
        settle(
          bytesAdmitted
            ? { status: 'UNKNOWN', reason: 'aborted' }
            : { status: 'RETRY', reason: 'aborted' },
        );
      };
      request.signal.addEventListener('abort', abortListener, { once: true });
    }

    void (async () => {
      let answers: Array<{ address: string; family: number }>;
      try {
        answers = await resolveHost(request.host);
      } catch {
        fail({ status: 'RETRY', reason: 'dns_unresolved' });
        return;
      }
      if (done) return;
      if (answers.length === 0) {
        fail({ status: 'RETRY', reason: 'dns_unresolved' });
        return;
      }
      if (!answers.every((answer) => addressAllowed(answer.address, request.allowedIps))) {
        fail({ status: 'FAILED', reason: 'address_not_approved' });
        return;
      }
      const pinned = answers[0];
      if (pinned === undefined) {
        fail({ status: 'RETRY', reason: 'dns_unresolved' });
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

      const sendRequest = (): void => {
        if (done || bytesAdmitted) return;
        if (!secureSocket.authorized) {
          fail({ status: 'FAILED', reason: 'tls_certificate' });
          return;
        }
        const remote = secureSocket.remoteAddress;
        if (remote === undefined || normalizeAddress(remote) !== pinnedAddress) {
          fail({ status: 'FAILED', reason: 'peer_not_approved' });
          return;
        }
        bytesAdmitted = true;
        secureSocket.write(wire, (error) => {
          if (error !== undefined && error !== null) {
            fail({ status: 'UNKNOWN', reason: 'response_ambiguous' });
          }
        });
      };

      secureSocket.once('secureConnect', sendRequest);
      secureSocket.on('data', (chunk: Buffer) => {
        if (done) return;
        responseBuffer = Buffer.concat([responseBuffer, chunk]);
        const headerEnd = responseBuffer.indexOf('\r\n\r\n');
        if (headerEnd < 0) {
          if (responseBuffer.length > WEBHOOK_HEADER_MAX_BYTES) {
            fail({ status: 'UNKNOWN', reason: 'header_oversize' });
          }
          return;
        }
        if (headerEnd > WEBHOOK_HEADER_MAX_BYTES) {
          fail({ status: 'UNKNOWN', reason: 'header_oversize' });
          return;
        }
        const firstLine =
          responseBuffer.subarray(0, headerEnd).toString('utf8').split('\r\n')[0] ?? '';
        const match = STATUS_LINE.exec(firstLine);
        if (match?.[1] === undefined) {
          fail({ status: 'UNKNOWN', reason: 'response_ambiguous' });
          return;
        }
        settle(responseOutcome(Number(match[1])));
      });
      secureSocket.on('error', (error: Error) => {
        if (done) return;
        if (bytesAdmitted) {
          fail({ status: 'UNKNOWN', reason: 'response_ambiguous' });
          return;
        }
        if (isCertificateError(error)) {
          fail({ status: 'FAILED', reason: 'tls_certificate' });
          return;
        }
        fail({ status: 'RETRY', reason: 'connect_failed' });
      });
      secureSocket.on('close', () => {
        if (done) return;
        if (bytesAdmitted) fail({ status: 'UNKNOWN', reason: 'response_ambiguous' });
        else fail({ status: 'RETRY', reason: 'connect_failed' });
      });
    })();
  });
};
