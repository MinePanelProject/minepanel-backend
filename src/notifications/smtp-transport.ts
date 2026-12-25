import dns from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';
import { z } from 'zod';
import type { IpRange } from './notification-config';

export type SmtpFailureReason =
  | 'dns_unresolved'
  | 'relay_not_approved'
  | 'connect_failed'
  | 'tls_failed'
  | 'tls_certificate'
  | 'greeting_transient'
  | 'greeting_rejected'
  | 'ehlo_rejected'
  | 'starttls_unavailable'
  | 'starttls_rejected'
  | 'auth_unsupported'
  | 'auth_transient'
  | 'auth_rejected'
  | 'mail_transient'
  | 'mail_rejected'
  | 'rcpt_transient'
  | 'rcpt_rejected'
  | 'data_transient'
  | 'data_rejected'
  | 'data_ambiguous'
  | 'deadline'
  | 'aborted';

export type SmtpOutcome =
  | { status: 'DELIVERED' }
  | { status: 'RETRY'; reason: SmtpFailureReason }
  | { status: 'FAILED'; reason: SmtpFailureReason }
  | { status: 'UNKNOWN'; reason: SmtpFailureReason };

export interface SmtpSendRequest {
  host: string;
  port: number;
  implicitTls: boolean;
  // Addresses/ranges are validated public-only by notification-config at boot;
  // the transport only dials an address that is both resolved and allowlisted.
  allowedIps: IpRange[];
  from: string;
  to: string;
  username: string | null;
  password: string | null;
  caPem: string | null;
  message: Buffer;
  deadlineMs?: number;
  signal?: AbortSignal;
  resolveHost?: (host: string) => Promise<Array<{ address: string; family: number }>>;
}

interface Reply {
  code: number;
  lines: string[];
  text: string;
}

class SmtpTransportError extends Error {
  readonly reason: SmtpFailureReason;
  constructor(reason: SmtpFailureReason) {
    super(reason);
    this.reason = reason;
  }
}

const DEFAULT_DEADLINE_MS = 10_000;

const SOCKET_ERROR_CODE = z.object({ code: z.string() });

const isCertificateError = (error: Error): boolean => {
  const parsed = SOCKET_ERROR_CODE.safeParse(error);
  if (!parsed.success) return false;
  return /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS_CERT/u.test(parsed.data.code);
};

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

const ipv4InRange = (address: string, base: string, prefix: number): boolean => {
  const value = ipv4ToInt(address);
  const baseValue = ipv4ToInt(base);
  if (value === null || baseValue === null) return false;
  const mask = prefix === 32 ? 0xffffffff : (~((1 << (32 - prefix)) - 1) & 0xffffffff) >>> 0;
  return (value & mask) >>> 0 === (baseValue & mask) >>> 0;
};

const parseIpv6Groups = (address: string): number[] | null => {
  if (!address.includes(':')) return null;
  const lower = address.toLowerCase();
  const [headRaw, tailRaw, extra] = lower.split('::');
  if (extra !== undefined) return null;
  const parseSide = (side: string): number[] | null => {
    if (side.length === 0) return [];
    const out: number[] = [];
    for (const group of side.split(':')) {
      if (group.includes('.')) {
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

const ipv6InRange = (address: string, base: string, prefix: number): boolean => {
  const value = parseIpv6Groups(address);
  const baseGroups = parseIpv6Groups(base);
  if (value === null || baseGroups === null) return false;
  let remaining = prefix;
  for (let index = 0; index < 8 && remaining > 0; index += 1) {
    const bits = Math.min(16, remaining);
    const mask = bits === 16 ? 0xffff : (~((1 << (16 - bits)) - 1) & 0xffff) >>> 0;
    const left = (value[index] ?? 0) & mask;
    const right = (baseGroups[index] ?? 0) & mask;
    if (left !== right) return false;
    remaining -= bits;
  }
  return true;
};

export const addressAllowed = (address: string, allowedIps: IpRange[]): boolean => {
  const family = net.isIP(address);
  if (family === 4) {
    return allowedIps.some(
      (range) => range.family === 4 && ipv4InRange(address, range.address, range.prefix),
    );
  }
  if (family === 6) {
    return allowedIps.some(
      (range) => range.family === 6 && ipv6InRange(address, range.address, range.prefix),
    );
  }
  return false;
};

class SmtpReader {
  private buffer = Buffer.alloc(0);
  private lines: string[] = [];
  private pending: Reply[] = [];
  private waiter: { resolve: (reply: Reply) => void; reject: (error: Error) => void } | null = null;
  private failure: Error | null = null;
  private closed = false;
  private readonly socket: net.Socket;
  private readonly onData: (chunk: Buffer) => void;
  private readonly onError: (error: Error) => void;
  private readonly onClose: () => void;

  constructor(socket: net.Socket) {
    this.socket = socket;
    this.onData = (chunk: Buffer) => this.push(chunk);
    this.onError = (error: Error) => this.fail(error);
    this.onClose = () => this.fail(new Error('socket_closed'));
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
  }

  detach(): void {
    this.socket.removeListener('data', this.onData);
    this.socket.removeListener('error', this.onError);
    this.socket.removeListener('close', this.onClose);
  }

  private fail(error: Error): void {
    if (this.failure === null) this.failure = error;
    this.closed = true;
    if (this.waiter !== null) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter.reject(error);
    }
  }

  private push(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    let offset = this.buffer.indexOf(0x0a);
    while (offset >= 0) {
      const line = this.buffer.subarray(0, offset).toString('utf8').replace(/\r$/u, '');
      this.buffer = Buffer.from(this.buffer.subarray(offset + 1));
      this.lines.push(line);
      if (/^\d{3}(?: |$)/u.test(line)) {
        const reply = this.consumeReply();
        if (this.waiter !== null) {
          const waiter = this.waiter;
          this.waiter = null;
          waiter.resolve(reply);
        } else {
          this.pending.push(reply);
        }
      }
      offset = this.buffer.indexOf(0x0a);
    }
  }

  private consumeReply(): Reply {
    const lines = this.lines;
    this.lines = [];
    const lastLine = lines.at(-1) ?? '';
    const code = Number(lastLine.slice(0, 3));
    return { code, lines, text: lines.join('\n') };
  }

  readReply(): Promise<Reply> {
    const queued = this.pending.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.failure !== null) return Promise.reject(this.failure);
    if (this.closed) return Promise.reject(new Error('socket_closed'));
    return new Promise<Reply>((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
  }
}

const writeAll = (socket: net.Socket, data: string | Buffer): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    socket.write(data, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });

const dotStuff = (message: Buffer): Buffer => {
  const text = message.toString('utf8');
  const normalized = text.endsWith('\r\n') ? text.slice(0, -2) : text;
  const stuffed = normalized
    .split('\r\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line));
  return Buffer.from(`${stuffed.join('\r\n')}\r\n.\r\n`, 'utf8');
};

const parseCapabilities = (reply: Reply): Set<string> => {
  const capabilities = new Set<string>();
  for (const line of reply.lines.slice(1)) {
    const body = line.slice(4).trim();
    for (const token of body.split(/\s+/u)) {
      if (token.length > 0) capabilities.add(token.toUpperCase());
    }
  }
  return capabilities;
};

const authMechanisms = (reply: Reply): Set<string> => {
  const mechanisms = new Set<string>();
  for (const line of reply.lines.slice(1)) {
    const body = line.slice(4).trim();
    const match = /^AUTH[ =](.*)$/iu.exec(body);
    if (match?.[1] !== undefined) {
      for (const token of match[1].split(/\s+/u)) {
        if (token.length > 0) mechanisms.add(token.toUpperCase());
      }
    }
  }
  return mechanisms;
};

export const classifyReply = (
  code: number,
  transient: SmtpFailureReason,
  rejected: SmtpFailureReason,
): SmtpTransportError | null => {
  if (code >= 200 && code < 400) return null;
  if (code >= 400 && code < 500) return new SmtpTransportError(transient);
  return new SmtpTransportError(rejected);
};

const PERMANENT_REASONS = new Set<SmtpFailureReason>([
  'relay_not_approved',
  'tls_certificate',
  'greeting_rejected',
  'ehlo_rejected',
  'starttls_unavailable',
  'starttls_rejected',
  'auth_unsupported',
  'auth_rejected',
  'mail_rejected',
  'rcpt_rejected',
  'data_rejected',
]);

export const classifyFailure = (reason: SmtpFailureReason, bytesAdmitted: boolean): SmtpOutcome => {
  if (bytesAdmitted) return { status: 'UNKNOWN', reason: 'data_ambiguous' };
  if (PERMANENT_REASONS.has(reason)) return { status: 'FAILED', reason };
  return { status: 'RETRY', reason };
};

export const sendSmtp = async (request: SmtpSendRequest): Promise<SmtpOutcome> => {
  const deadlineMs = request.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const resolveHost =
    request.resolveHost ??
    ((host: string) =>
      dns.lookup(host, { all: true, verbatim: true }).then((addresses) => addresses));
  let bytesAdmitted = false;
  const sockets: net.Socket[] = [];
  const registerSocket = (socket: net.Socket): void => {
    sockets.push(socket);
  };
  let deadline: NodeJS.Timeout | null = null;
  let abortListener: (() => void) | null = null;

  const run = async (): Promise<SmtpOutcome> => {
    let answers: Array<{ address: string; family: number }>;
    try {
      answers = await resolveHost(request.host);
    } catch {
      return { status: 'RETRY', reason: 'dns_unresolved' };
    }
    if (answers.length === 0) return { status: 'RETRY', reason: 'dns_unresolved' };
    if (!answers.every((answer) => addressAllowed(answer.address, request.allowedIps))) {
      return { status: 'FAILED', reason: 'relay_not_approved' };
    }
    const candidates = answers.slice(0, 4);
    let socket: net.Socket | null = null;
    let connectError: SmtpFailureReason = 'connect_failed';
    for (const candidate of candidates) {
      try {
        socket = await connectSocket(candidate.address, request, registerSocket);
        break;
      } catch (error) {
        connectError = error instanceof SmtpTransportError ? error.reason : 'connect_failed';
      }
    }
    if (socket === null) return classifyFailure(connectError, false);

    let reader = new SmtpReader(socket);
    const expect = async (
      transient: SmtpFailureReason,
      rejected: SmtpFailureReason,
    ): Promise<Reply> => {
      const reply = await reader.readReply();
      const error = classifyReply(reply.code, transient, rejected);
      if (error !== null) throw error;
      return reply;
    };

    const greeting = await expect('greeting_transient', 'greeting_rejected');
    if (greeting.code !== 220) throw new SmtpTransportError('greeting_rejected');

    if (!request.implicitTls) {
      const ehloPlain = await ehlo(socket, reader, expect);
      const capabilities = parseCapabilities(ehloPlain);
      if (!capabilities.has('STARTTLS')) throw new SmtpTransportError('starttls_unavailable');
      await writeAll(socket, 'STARTTLS\r\n');
      await expect('starttls_rejected', 'starttls_rejected');
      reader.detach();
      socket = await upgradeTls(socket, request, registerSocket);
      reader = new SmtpReader(socket);
    }

    const ehloSecure = await ehlo(socket, reader, expect);
    if (request.username !== null && request.password !== null) {
      const mechanisms = authMechanisms(ehloSecure);
      const credentials = Buffer.from(
        `\u0000${request.username}\u0000${request.password}`,
        'utf8',
      ).toString('base64');
      if (mechanisms.has('PLAIN')) {
        await writeAll(socket, `AUTH PLAIN ${credentials}\r\n`);
        await expect('auth_transient', 'auth_rejected');
      } else if (mechanisms.has('LOGIN')) {
        await writeAll(socket, 'AUTH LOGIN\r\n');
        await expect('auth_transient', 'auth_rejected');
        await writeAll(socket, `${Buffer.from(request.username, 'utf8').toString('base64')}\r\n`);
        await expect('auth_transient', 'auth_rejected');
        await writeAll(socket, `${Buffer.from(request.password, 'utf8').toString('base64')}\r\n`);
        await expect('auth_transient', 'auth_rejected');
      } else {
        throw new SmtpTransportError('auth_unsupported');
      }
    }

    await writeAll(socket, `MAIL FROM:<${request.from}>\r\n`);
    await expect('mail_transient', 'mail_rejected');
    await writeAll(socket, `RCPT TO:<${request.to}>\r\n`);
    await expect('rcpt_transient', 'rcpt_rejected');
    await writeAll(socket, 'DATA\r\n');
    const dataReply = await expect('data_transient', 'data_rejected');
    if (dataReply.code !== 354) throw new SmtpTransportError('data_rejected');

    const payload = dotStuff(request.message);
    bytesAdmitted = true;
    await writeAll(socket, payload);
    const finalReply = await reader.readReply();
    if (finalReply.code >= 200 && finalReply.code < 300) {
      try {
        await writeAll(socket, 'QUIT\r\n');
      } catch {
        // Best-effort QUIT after an accepted message; the outcome is already decided.
      }
      return { status: 'DELIVERED' };
    }
    if (finalReply.code >= 400 && finalReply.code < 500) {
      bytesAdmitted = false;
      return { status: 'RETRY', reason: 'data_transient' };
    }
    bytesAdmitted = false;
    return { status: 'FAILED', reason: 'data_rejected' };
  };

  const deadlinePromise = new Promise<never>((_, reject) => {
    deadline = setTimeout(() => {
      reject(new SmtpTransportError('deadline'));
    }, deadlineMs);
  });
  const abortPromise = new Promise<never>((_, reject) => {
    if (request.signal === undefined) return;
    if (request.signal.aborted) {
      reject(new SmtpTransportError('aborted'));
      return;
    }
    abortListener = () => reject(new SmtpTransportError('aborted'));
    request.signal.addEventListener('abort', abortListener, { once: true });
  });

  try {
    return await Promise.race([run(), deadlinePromise, abortPromise]);
  } catch (error) {
    const reason = error instanceof SmtpTransportError ? error.reason : 'connect_failed';
    return classifyFailure(reason, bytesAdmitted);
  } finally {
    if (deadline !== null) clearTimeout(deadline);
    if (request.signal !== undefined && abortListener !== null) {
      request.signal.removeEventListener('abort', abortListener);
    }
    for (const socket of sockets) socket.destroy();
  }
};

const ehlo = async (
  socket: net.Socket,
  reader: SmtpReader,
  expect: (transient: SmtpFailureReason, rejected: SmtpFailureReason) => Promise<Reply>,
): Promise<Reply> => {
  await writeAll(socket, 'EHLO minepanel\r\n');
  const reply = await expect('ehlo_rejected', 'ehlo_rejected');
  if (reply.code !== 250) throw new SmtpTransportError('ehlo_rejected');
  return reply;
};

const connectSocket = (
  address: string,
  request: SmtpSendRequest,
  register: (socket: net.Socket) => void,
): Promise<net.Socket> =>
  new Promise<net.Socket>((resolve, reject) => {
    if (request.implicitTls) {
      const socket = tls.connect({
        host: address,
        port: request.port,
        servername: request.host,
        ca: request.caPem ?? undefined,
        minVersion: 'TLSv1.2',
        rejectUnauthorized: true,
      });
      register(socket);
      socket.once('secureConnect', () => {
        if (!socket.authorized) {
          socket.destroy();
          reject(new SmtpTransportError('tls_certificate'));
          return;
        }
        resolve(socket);
      });
      socket.once('error', (error: Error) => {
        socket.destroy();
        reject(
          new SmtpTransportError(isCertificateError(error) ? 'tls_certificate' : 'tls_failed'),
        );
      });
      return;
    }
    const socket = net.connect({ host: address, port: request.port });
    register(socket);
    socket.once('connect', () => resolve(socket));
    socket.once('error', () => {
      socket.destroy();
      reject(new SmtpTransportError('connect_failed'));
    });
  });

const upgradeTls = (
  socket: net.Socket,
  request: SmtpSendRequest,
  register: (socket: net.Socket) => void,
): Promise<tls.TLSSocket> =>
  new Promise<tls.TLSSocket>((resolve, reject) => {
    const secured = tls.connect({
      socket,
      servername: request.host,
      ca: request.caPem ?? undefined,
      minVersion: 'TLSv1.2',
      rejectUnauthorized: true,
    });
    register(secured);
    secured.once('secureConnect', () => {
      if (!secured.authorized) {
        secured.destroy();
        reject(new SmtpTransportError('tls_certificate'));
        return;
      }
      resolve(secured);
    });
    secured.once('error', (error: Error) => {
      secured.destroy();
      reject(new SmtpTransportError(isCertificateError(error) ? 'tls_certificate' : 'tls_failed'));
    });
  });
