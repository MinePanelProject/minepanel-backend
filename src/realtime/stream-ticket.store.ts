import crypto from 'node:crypto';
import {
  CONSOLE_STREAM_TICKET_MAX_PENDING,
  CONSOLE_STREAM_TICKET_REDEEM_MS,
} from './realtime.constants';

export type ConsoleStreamTicketPayload = Readonly<{
  purpose: 'console_stream';
  userId: string;
  roleAtIssue: 'ADMIN' | 'MOD';
  serverId: string;
  containerId: string;
  originOrNone: string | null;
  refreshRowId: string;
  accessExp: number;
  refreshExp: number;
  redeemBy: number;
  requestId: string;
}>;

export type IssuedConsoleStreamTicket = Readonly<{
  ticket: string;
  expiresAt: number;
}>;

type StoredTicket = Readonly<{
  digest: string;
  payload: ConsoleStreamTicketPayload;
}>;

const TICKET_BYTES = 32;
const TICKET_LENGTH = 43;
const CANONICAL_TICKET = /^[A-Za-z0-9_-]{43}$/u;

const hashTicket = (ticket: string): string =>
  crypto.createHash('sha256').update(ticket, 'utf8').digest('hex');

const isCanonicalTicket = (value: unknown): value is string => {
  if (
    typeof value !== 'string' ||
    value.length !== TICKET_LENGTH ||
    !CANONICAL_TICKET.test(value)
  ) {
    return false;
  }
  const decoded = Buffer.from(value, 'base64url');
  return decoded.length === TICKET_BYTES && decoded.toString('base64url') === value;
};

export class ConsoleStreamTicketStore {
  private readonly byDigest = new Map<string, StoredTicket>();
  private readonly digestByUser = new Map<string, string>();
  private nowProvider: () => number = () => Date.now();

  setClock(now: () => number): void {
    this.nowProvider = now;
  }

  get size(): number {
    return this.byDigest.size;
  }

  mint(
    payload: Omit<ConsoleStreamTicketPayload, 'purpose' | 'redeemBy' | 'originOrNone'> & {
      originOrNone?: string | null;
      redeemBy?: number;
      now?: number;
    },
    maxPending = CONSOLE_STREAM_TICKET_MAX_PENDING,
  ): IssuedConsoleStreamTicket | null {
    const now = payload.now ?? this.nowProvider();
    this.sweep(now);

    const previousDigest = this.digestByUser.get(payload.userId);
    if (previousDigest !== undefined) {
      this.byDigest.delete(previousDigest);
      this.digestByUser.delete(payload.userId);
    }

    if (this.byDigest.size >= maxPending) {
      if (previousDigest !== undefined) this.restoreUserMapping(payload.userId, previousDigest);
      return null;
    }

    const redeemBy =
      payload.redeemBy ??
      Math.min(now + CONSOLE_STREAM_TICKET_REDEEM_MS, payload.accessExp, payload.refreshExp);
    if (redeemBy <= now) return null;

    const ticket = crypto.randomBytes(TICKET_BYTES).toString('base64url');
    const digest = hashTicket(ticket);
    const record: StoredTicket = Object.freeze({
      digest,
      payload: Object.freeze({
        purpose: 'console_stream',
        userId: payload.userId,
        roleAtIssue: payload.roleAtIssue,
        serverId: payload.serverId,
        containerId: payload.containerId,
        originOrNone: payload.originOrNone ?? null,
        refreshRowId: payload.refreshRowId,
        accessExp: payload.accessExp,
        refreshExp: payload.refreshExp,
        redeemBy,
        requestId: payload.requestId,
      }),
    });
    this.byDigest.set(digest, record);
    this.digestByUser.set(payload.userId, digest);
    return { ticket, expiresAt: redeemBy };
  }

  /**
   * Atomic synchronous lookup+delete before any await. A syntactically valid
   * ticket with wrong Origin or expired timing is still consumed (fail closed).
   */
  consume(
    ticket: string,
    origin: string | undefined,
    now = this.nowProvider(),
  ): ConsoleStreamTicketPayload | null {
    if (!isCanonicalTicket(ticket)) return null;
    const digest = hashTicket(ticket);
    const stored = this.byDigest.get(digest);
    if (stored === undefined) return null;

    this.byDigest.delete(digest);
    if (this.digestByUser.get(stored.payload.userId) === digest) {
      this.digestByUser.delete(stored.payload.userId);
    }

    if (stored.payload.purpose !== 'console_stream') return null;
    if (now >= stored.payload.redeemBy) return null;
    const originOrNone = origin === undefined ? null : origin;
    if (stored.payload.originOrNone !== originOrNone) return null;
    return stored.payload;
  }

  clear(): void {
    this.byDigest.clear();
    this.digestByUser.clear();
  }

  private restoreUserMapping(userId: string, digest: string): void {
    if (this.byDigest.has(digest)) this.digestByUser.set(userId, digest);
  }

  private sweep(now: number): void {
    for (const [digest, stored] of this.byDigest) {
      if (stored.payload.redeemBy <= now) {
        this.byDigest.delete(digest);
        if (this.digestByUser.get(stored.payload.userId) === digest) {
          this.digestByUser.delete(stored.payload.userId);
        }
      }
    }
  }
}
