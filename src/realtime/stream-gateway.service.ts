import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { and, eq, gt } from 'drizzle-orm';
import { AuditService } from 'src/audit/audit.service';
import { AUDIT_ACTIONS, AUDIT_TARGET_TYPES, userActor } from 'src/audit/audit-actions';
import { hasModPermission } from 'src/auth/mod-permission-policy';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { refreshTokens, type Server, servers, users } from 'src/db/schema';
import { DockerService } from 'src/docker/docker.service';
import type { ManagedLogStreamHandle } from 'src/docker/docker-log-stream.types';
import { ServersService } from 'src/servers/servers.service';
import {
  CONSOLE_STREAM_EVENTS,
  CONSOLE_STREAM_READ_PERMISSION,
  CONSOLE_STREAM_SOURCE,
  CONSOLE_STREAM_TIMINGS,
  type ConsoleStreamAuditReason,
  type ConsoleStreamStopCode,
  type ConsoleStreamTimings,
} from './realtime.constants';
import { ConsoleStreamSourceError } from './realtime.errors';
import {
  type DockerLogChannel,
  DockerLogFrameDecoder,
  DockerLogLineAssembler,
  type StreamLine,
  StreamTokenBucket,
  serializeStreamBatchBytes,
} from './stream-output';
import { ConsoleStreamSlotsService, type StreamSlotLease } from './stream-slots.service';
import type { ConsoleStreamTicketPayload } from './stream-ticket.store';

type StartedPayload = Readonly<{ streamId: string; serverId: string; expiresAt: string }>;
type ChunkLine = Readonly<{ channel: DockerLogChannel; text: string }>;
type ChunkPayload = Readonly<{
  streamId: string;
  seq: number;
  lines: ReadonlyArray<ChunkLine>;
  omittedLines: number;
}>;
type StoppedPayload = Readonly<{ streamId: string; code: ConsoleStreamStopCode }>;

export interface ConsoleStreamSocket {
  readonly id: string;
  readonly connected: boolean;
  emit(event: typeof CONSOLE_STREAM_EVENTS.started, payload: StartedPayload): boolean;
  emit(event: typeof CONSOLE_STREAM_EVENTS.chunk, payload: ChunkPayload, ack: () => void): boolean;
  emit(event: typeof CONSOLE_STREAM_EVENTS.stopped, payload: StoppedPayload): boolean;
  disconnect(close?: boolean): void;
  on(event: 'disconnect', listener: (...args: unknown[]) => void): void;
  off?(event: 'disconnect', listener: (...args: unknown[]) => void): void;
  readonly conn?: Readonly<{ readonly transport?: Readonly<{ readonly writable?: boolean }> }>;
}

type PolicyResult =
  | Readonly<{ ok: true; server: Server }>
  | Readonly<{ ok: false; code: ConsoleStreamStopCode }>;

type RingEntry = Readonly<{ line: StreamLine; bytes: number }>;

type StreamSession = {
  streamId: string;
  socket: ConsoleStreamSocket;
  ticket: ConsoleStreamTicketPayload;
  startedAtMs: number;
  expiresAtMs: number;
  closing: boolean;
  finalized: boolean;
  generation: number;
  stopReason: ConsoleStreamAuditReason | null;
  startedEmitted: boolean;
  startAuditRecorded: boolean;
  stopAuditStarted: boolean;
  abort: AbortController;
  lease: StreamSlotLease | null;
  reader: ManagedLogStreamHandle | null;
  decoder: DockerLogFrameDecoder | null;
  assembler: DockerLogLineAssembler | null;
  bucket: StreamTokenBucket | null;
  ring: RingEntry[];
  ringBytes: number;
  pendingOmitted: number;
  totalOmitted: number;
  seq: number;
  sentBytes: number;
  inFlight: boolean;
  lastBatchAt: number;
  sourceEnded: boolean;
  timers: Set<NodeJS.Timeout>;
  setupTimer: NodeJS.Timeout | null;
  ackTimer: NodeJS.Timeout | null;
  batchTimer: NodeJS.Timeout | null;
  writableTimer: NodeJS.Timeout | null;
  idleTimer: NodeJS.Timeout | null;
  expiryTimer: NodeJS.Timeout | null;
  revalidateTimer: NodeJS.Timeout | null;
  policyCheck: Promise<PolicyResult> | null;
  disconnectListener: (...args: unknown[]) => void;
  dataListener?: (chunk: Buffer | string) => void;
  endListener?: () => void;
  closeListener?: () => void;
  errorListener?: (error: Error) => void;
  abortedListener?: () => void;
};

class StreamSetupTimeout extends Error {
  constructor() {
    super('Stream setup deadline exceeded');
    this.name = 'StreamSetupTimeout';
  }
}

const isFailureReason = (reason: ConsoleStreamAuditReason): boolean =>
  !['STREAM_ENDED', 'STREAM_EXPIRED', 'STREAM_IDLE', 'client_disconnect', 'shutdown'].includes(
    reason,
  );

@Injectable()
export class ConsoleStreamService implements OnModuleDestroy {
  private readonly logger = new Logger(ConsoleStreamService.name);
  private readonly sessions = new Map<string, StreamSession>();
  private readonly sockets = new Map<string, StreamSession>();

  constructor(
    private readonly dockerService: DockerService,
    private readonly serversService: ServersService,
    private readonly auditService: AuditService,
    private readonly slots: ConsoleStreamSlotsService,
    @Inject(CONSOLE_STREAM_TIMINGS) private readonly timings: ConsoleStreamTimings,
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
  ) {}

  start(socket: ConsoleStreamSocket, ticket: ConsoleStreamTicketPayload): void {
    const now = Date.now();
    const expiresAtMs = Math.min(
      now + this.timings.maxDurationMs,
      ticket.accessExp,
      ticket.refreshExp,
    );
    const session: StreamSession = {
      streamId: randomUUID(),
      socket,
      ticket,
      startedAtMs: now,
      expiresAtMs,
      closing: false,
      finalized: false,
      generation: 0,
      stopReason: null,
      startedEmitted: false,
      startAuditRecorded: false,
      stopAuditStarted: false,
      abort: new AbortController(),
      lease: null,
      reader: null,
      decoder: null,
      assembler: null,
      bucket: null,
      ring: [],
      ringBytes: 0,
      pendingOmitted: 0,
      totalOmitted: 0,
      seq: 0,
      sentBytes: 0,
      inFlight: false,
      lastBatchAt: 0,
      sourceEnded: false,
      timers: new Set(),
      setupTimer: null,
      ackTimer: null,
      batchTimer: null,
      writableTimer: null,
      idleTimer: null,
      expiryTimer: null,
      revalidateTimer: null,
      policyCheck: null,
      disconnectListener: () => {
        if (!session.finalized) {
          this.finalize(session, 'client_disconnect', { emitStopped: false });
        }
      },
    };
    socket.on('disconnect', session.disconnectListener);
    this.sessions.set(session.streamId, session);
    this.sockets.set(socket.id, session);
    void this.bootstrap(session);
  }

  disconnect(socketId: string): void {
    const session = this.sockets.get(socketId);
    if (session) this.finalize(session, 'client_disconnect', { emitStopped: false });
  }

  onModuleDestroy(): void {
    for (const session of Array.from(this.sessions.values())) {
      this.finalize(session, 'shutdown', { emitStopped: false });
    }
    this.sessions.clear();
    this.sockets.clear();
  }

  private async bootstrap(session: StreamSession): Promise<void> {
    const timeoutPromise = new Promise<never>((_, reject) => {
      const timer = setTimeout(
        () => reject(new StreamSetupTimeout()),
        this.timings.setupDeadlineMs,
      );
      timer.unref();
      session.setupTimer = timer;
      session.timers.add(timer);
    });
    try {
      await Promise.race([this.openStream(session), timeoutPromise]);
    } catch (error) {
      if (error instanceof StreamSetupTimeout) {
        this.finalize(session, 'STREAM_OPEN_TIMEOUT');
      } else if (!session.finalized) {
        this.finalize(session, 'STATE_UNAVAILABLE');
      }
    } finally {
      this.clearTimer(session, session.setupTimer);
      session.setupTimer = null;
    }
  }

  private async openStream(session: StreamSession): Promise<void> {
    if (session.closing || session.finalized) return;
    const policy = await this.runPolicyCheck(session);
    if (session.closing || session.finalized) return;
    if (!policy.ok) {
      this.finalize(session, policy.code);
      return;
    }

    const reservation = this.slots.reserve(session.ticket.userId, session.ticket.serverId);
    if (!reservation.ok) {
      this.finalize(session, reservation.code);
      return;
    }
    session.lease = reservation.lease;

    const opened = await this.dockerService.openManagedLogStream(
      { serverId: session.ticket.serverId, localContainerId: session.ticket.containerId },
      session.abort.signal,
    );
    if (session.closing || session.finalized || session.abort.signal.aborted) {
      if (opened.ok) opened.handle.destroy();
      return;
    }
    if (!opened.ok) {
      this.finalize(
        session,
        opened.reason === 'target_changed' ? 'TARGET_UNAVAILABLE' : 'SOURCE_UNAVAILABLE',
      );
      return;
    }
    session.reader = opened.handle;

    const finalPolicy = await this.runPolicyCheck(session);
    if (session.closing || session.finalized) return;
    if (!finalPolicy.ok) {
      this.finalize(session, finalPolicy.code);
      return;
    }

    try {
      await this.auditService.record({
        actor: userActor(session.ticket.userId),
        action: AUDIT_ACTIONS.serverConsoleStreamStarted,
        targetType: AUDIT_TARGET_TYPES.server,
        targetId: session.ticket.serverId,
        outcome: 'SUCCESS',
        requestId: session.ticket.requestId,
        metadata: { streamId: session.streamId, source: CONSOLE_STREAM_SOURCE },
      });
    } catch {
      this.finalize(session, 'AUDIT_UNAVAILABLE', { emitStopped: false });
      return;
    }
    session.startAuditRecorded = true;
    if (session.finalized) {
      this.recordStopAudit(session, session.stopReason ?? 'client_disconnect');
      return;
    }

    const postAuditPolicy = await this.runPolicyCheck(session);
    if (session.closing || session.finalized) return;
    if (!postAuditPolicy.ok) {
      this.finalize(session, postAuditPolicy.code);
      return;
    }

    if (Date.now() >= session.expiresAtMs) {
      this.finalize(session, 'STREAM_EXPIRED');
      return;
    }

    session.decoder = new DockerLogFrameDecoder(this.timings.rawBurstBytes);
    session.assembler = new DockerLogLineAssembler(this.timings.lineMaxRawBytes, (line) =>
      this.onLine(session, line),
    );
    session.bucket = new StreamTokenBucket(
      this.timings.rawRateBytesPerSec,
      this.timings.rawBurstBytes,
    );

    this.attachReaderListeners(session, session.reader.stream);
    session.expiryTimer = this.addTimer(
      session,
      setTimeout(
        () => this.finalize(session, 'STREAM_EXPIRED'),
        Math.max(0, session.expiresAtMs - Date.now()),
      ),
    );
    this.resetIdleTimer(session);

    session.socket.emit(CONSOLE_STREAM_EVENTS.started, {
      streamId: session.streamId,
      serverId: session.ticket.serverId,
      expiresAt: new Date(session.expiresAtMs).toISOString(),
    });
    session.startedEmitted = true;
    this.clearTimer(session, session.setupTimer);
    session.setupTimer = null;
    this.scheduleRevalidate(session);
    try {
      session.reader.stream.resume();
    } catch {
      this.finalize(session, 'SOURCE_UNAVAILABLE');
    }
  }

  private attachReaderListeners(session: StreamSession, stream: Readable): void {
    session.dataListener = (chunk: Buffer | string) => this.onReaderData(session, chunk);
    session.endListener = () => this.onReaderEnd(session);
    session.closeListener = () => {
      if (!session.sourceEnded && !session.closing && !session.finalized) {
        this.finalize(session, 'SOURCE_UNAVAILABLE');
      }
    };
    session.errorListener = () => {
      if (!session.closing && !session.finalized) this.finalize(session, 'SOURCE_UNAVAILABLE');
    };
    session.abortedListener = () => {
      if (!session.closing && !session.finalized) this.finalize(session, 'SOURCE_UNAVAILABLE');
    };
    stream.on('data', session.dataListener);
    stream.on('end', session.endListener);
    stream.on('close', session.closeListener);
    stream.on('error', session.errorListener);
    stream.on('aborted', session.abortedListener);
  }

  private onReaderData(session: StreamSession, chunk: Buffer | string): void {
    if (session.closing || session.finalized) return;
    const bufferChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.resetIdleTimer(session);
    if (
      session.bucket === null ||
      session.decoder === null ||
      session.assembler === null ||
      !session.bucket.take(bufferChunk.length)
    ) {
      this.finalize(session, 'SOURCE_LIMIT');
      return;
    }
    const previousOmitted = session.assembler.currentOmittedLines;
    try {
      session.decoder.push(
        bufferChunk,
        (channel, data) => session.assembler?.push(channel, data),
        () => undefined,
      );
    } catch (error) {
      if (error instanceof ConsoleStreamSourceError) {
        this.finalize(session, error.code);
      } else {
        this.finalize(session, 'SOURCE_UNAVAILABLE');
      }
      return;
    }
    const newOmitted = session.assembler.currentOmittedLines - previousOmitted;
    if (newOmitted > 0) {
      session.pendingOmitted += newOmitted;
      session.totalOmitted += newOmitted;
      this.scheduleBatch(session);
    }
  }

  private onReaderEnd(session: StreamSession): void {
    if (session.closing || session.finalized) return;
    try {
      session.decoder?.finish();
      session.assembler?.finish();
    } catch {
      this.finalize(session, 'SOURCE_UNAVAILABLE');
      return;
    }
    session.sourceEnded = true;
    if (session.ring.length === 0 && session.pendingOmitted === 0 && !session.inFlight) {
      this.finalize(session, 'STREAM_ENDED');
      return;
    }
    this.scheduleBatch(session);
  }

  private onLine(session: StreamSession, line: StreamLine): void {
    if (session.closing || session.finalized) return;
    const bytes = serializeStreamBatchBytes(line);
    if (
      session.ring.length >= this.timings.ringMaxLines ||
      session.ringBytes + bytes > this.timings.ringMaxBytes
    ) {
      this.finalize(session, 'SLOW_CONSUMER');
      return;
    }
    session.ring.push({ line, bytes });
    session.ringBytes += bytes;
    this.scheduleBatch(session);
  }

  private scheduleBatch(session: StreamSession): void {
    if (session.closing || session.finalized || !session.startedEmitted || session.inFlight) return;
    if (session.ring.length === 0 && session.pendingOmitted === 0) return;
    if (!this.isWritable(session)) {
      if (session.writableTimer === null) {
        session.writableTimer = this.addTimer(
          session,
          setTimeout(() => this.finalize(session, 'SLOW_CONSUMER'), this.timings.ackTimeoutMs),
        );
      }
      return;
    }
    if (session.writableTimer !== null) {
      this.clearTimer(session, session.writableTimer);
      session.writableTimer = null;
    }
    if (session.batchTimer !== null) return;
    const delay = Math.max(
      this.timings.revalidateTickImmediateMs,
      session.lastBatchAt + this.timings.minBatchIntervalMs - Date.now(),
    );
    if (delay <= 0) {
      void this.flushBatch(session);
      return;
    }
    session.batchTimer = this.addTimer(
      session,
      setTimeout(() => {
        session.batchTimer = null;
        void this.flushBatch(session);
      }, delay),
    );
  }

  private async flushBatch(session: StreamSession): Promise<void> {
    if (session.closing || session.finalized || session.inFlight || !session.startedEmitted) return;
    if (session.ring.length === 0 && session.pendingOmitted === 0) {
      if (session.sourceEnded) this.finalize(session, 'STREAM_ENDED');
      return;
    }
    const policy = await this.runPolicyCheck(session);
    if (session.closing || session.finalized || session.inFlight) return;
    if (!policy.ok) {
      this.finalize(session, policy.code);
      return;
    }
    if (!this.isWritable(session)) {
      if (session.writableTimer === null) {
        session.writableTimer = this.addTimer(
          session,
          setTimeout(() => this.finalize(session, 'SLOW_CONSUMER'), this.timings.ackTimeoutMs),
        );
      }
      return;
    }

    const seq = session.seq + 1;
    const omitted = session.pendingOmitted;
    const chosen: RingEntry[] = [];
    let payloadBytes = 0;
    for (const entry of session.ring) {
      const candidateLines = [...chosen, entry].map((item) => item.line);
      const candidate: ChunkPayload = {
        streamId: session.streamId,
        seq,
        lines: candidateLines,
        omittedLines: omitted,
      };
      const candidateBytes = serializeStreamBatchBytes(candidate);
      if (candidateBytes > this.timings.batchMaxBytes) break;
      chosen.push(entry);
      payloadBytes = candidateBytes;
    }

    if (chosen.length === 0) {
      const omittedOnly: ChunkPayload = {
        streamId: session.streamId,
        seq,
        lines: [],
        omittedLines: omitted,
      };
      payloadBytes = serializeStreamBatchBytes(omittedOnly);
      if (payloadBytes > this.timings.batchMaxBytes || omitted === 0) {
        if (omitted > 0) {
          this.finalize(session, 'SLOW_CONSUMER');
          return;
        }
        if (session.sourceEnded) this.finalize(session, 'STREAM_ENDED');
        return;
      }
    }

    const selectedCount = chosen.length;
    if (selectedCount > 0) session.ring.splice(0, selectedCount);
    session.ringBytes = session.ring.reduce((sum, entry) => sum + entry.bytes, 0);
    session.pendingOmitted = 0;
    session.seq = seq;
    session.lastBatchAt = Date.now();
    session.sentBytes += payloadBytes;
    session.inFlight = true;

    const payload: ChunkPayload = {
      streamId: session.streamId,
      seq,
      lines: chosen.map((entry) => entry.line),
      omittedLines: omitted,
    };
    session.ackTimer = this.addTimer(
      session,
      setTimeout(() => this.finalize(session, 'SLOW_CONSUMER'), this.timings.ackTimeoutMs),
    );

    const onAck = () => {
      if (session.closing || session.finalized || !session.inFlight) return;
      session.inFlight = false;
      this.clearTimer(session, session.ackTimer);
      session.ackTimer = null;
      if (session.sourceEnded && session.ring.length === 0 && session.pendingOmitted === 0) {
        this.finalize(session, 'STREAM_ENDED');
        return;
      }
      this.scheduleBatch(session);
    };

    try {
      session.socket.emit(CONSOLE_STREAM_EVENTS.chunk, payload, onAck);
    } catch {
      this.finalize(session, 'SLOW_CONSUMER');
    }
  }

  private scheduleRevalidate(session: StreamSession): void {
    if (session.closing || session.finalized || !session.startedEmitted) return;
    session.revalidateTimer = this.addTimer(
      session,
      setTimeout(() => {
        session.revalidateTimer = null;
        void this.runQuietRevalidation(session);
      }, this.timings.revalidateIntervalMs),
    );
  }

  private async runQuietRevalidation(session: StreamSession): Promise<void> {
    if (session.closing || session.finalized || !session.startedEmitted) return;
    const policy = await this.runPolicyCheck(session);
    if (session.closing || session.finalized) return;
    if (!policy.ok) {
      this.finalize(session, policy.code);
      return;
    }
    this.scheduleRevalidate(session);
  }

  private runPolicyCheck(session: StreamSession): Promise<PolicyResult> {
    if (session.policyCheck !== null) return session.policyCheck;
    const check = this.checkPolicyWithTimeout(session).finally(() => {
      session.policyCheck = null;
    });
    session.policyCheck = check;
    return check;
  }

  private async checkPolicyWithTimeout(session: StreamSession): Promise<PolicyResult> {
    let timeout: NodeJS.Timeout | null = null;
    const timeoutPromise = new Promise<PolicyResult>((resolve) => {
      timeout = setTimeout(
        () => resolve({ ok: false, code: 'STATE_UNAVAILABLE' }),
        this.timings.revalidateTimeoutMs,
      );
      timeout.unref();
      session.timers.add(timeout);
    });
    try {
      return await Promise.race([this.checkPolicy(session.ticket), timeoutPromise]);
    } finally {
      if (timeout !== null) {
        this.clearTimer(session, timeout);
      }
    }
  }

  private async checkPolicy(ticket: ConsoleStreamTicketPayload): Promise<PolicyResult> {
    const now = Date.now();
    if (now >= ticket.accessExp || now >= ticket.refreshExp) {
      return { ok: false, code: 'STREAM_EXPIRED' };
    }
    try {
      const [user] = await this.db
        .select({
          role: users.role,
          status: users.status,
          mustChangePassword: users.mustChangePassword,
        })
        .from(users)
        .where(eq(users.id, ticket.userId))
        .limit(1);
      if (
        user === undefined ||
        user.status !== 'ACTIVE' ||
        user.mustChangePassword ||
        user.role !== ticket.roleAtIssue ||
        (user.role !== 'ADMIN' && user.role !== 'MOD')
      ) {
        return { ok: false, code: 'STREAM_REVOKED' };
      }

      const [refreshRow] = await this.db
        .select({ id: refreshTokens.id, expiresAt: refreshTokens.expiresAt })
        .from(refreshTokens)
        .where(
          and(
            eq(refreshTokens.id, ticket.refreshRowId),
            eq(refreshTokens.userId, ticket.userId),
            gt(refreshTokens.expiresAt, new Date(now)),
          ),
        )
        .limit(1);
      if (refreshRow === undefined || refreshRow.expiresAt.getTime() <= now) {
        return { ok: false, code: 'STREAM_REVOKED' };
      }

      const visible = await this.serversService.findVisibleServerForConsole(ticket.serverId, {
        id: ticket.userId,
        role: ticket.roleAtIssue,
      });
      if (visible === null) {
        const [existing] = await this.db
          .select({ status: servers.status, containerId: servers.containerId })
          .from(servers)
          .where(eq(servers.id, ticket.serverId))
          .limit(1);
        return {
          ok: false,
          code:
            existing !== undefined &&
            existing.status === 'RUNNING' &&
            existing.containerId === ticket.containerId
              ? 'STREAM_REVOKED'
              : 'TARGET_UNAVAILABLE',
        };
      }
      if (visible.status !== 'RUNNING' || visible.containerId !== ticket.containerId) {
        return { ok: false, code: 'TARGET_UNAVAILABLE' };
      }
      if (ticket.roleAtIssue === 'MOD') {
        const granted = await hasModPermission(this.db, {
          userId: ticket.userId,
          permission: CONSOLE_STREAM_READ_PERMISSION,
          serverId: ticket.serverId,
        });
        if (!granted) return { ok: false, code: 'STREAM_REVOKED' };
      }
      return { ok: true, server: visible };
    } catch {
      return { ok: false, code: 'STATE_UNAVAILABLE' };
    }
  }

  private resetIdleTimer(session: StreamSession): void {
    this.clearTimer(session, session.idleTimer);
    if (session.closing || session.finalized || !session.startedEmitted) return;
    session.idleTimer = this.addTimer(
      session,
      setTimeout(() => this.finalize(session, 'STREAM_IDLE'), this.timings.idleMs),
    );
  }

  private isWritable(session: StreamSession): boolean {
    return (
      session.socket.connected &&
      (session.socket.conn?.transport?.writable === undefined ||
        session.socket.conn.transport.writable === true)
    );
  }

  private addTimer(session: StreamSession, timer: NodeJS.Timeout): NodeJS.Timeout {
    timer.unref();
    session.timers.add(timer);
    return timer;
  }

  private clearTimer(session: StreamSession, timer: NodeJS.Timeout | null): void {
    if (timer === null) return;
    clearTimeout(timer);
    session.timers.delete(timer);
  }

  private finalize(
    session: StreamSession,
    reason: ConsoleStreamAuditReason,
    options: Readonly<{ emitStopped?: boolean }> = {},
  ): void {
    if (session.finalized) return;
    session.closing = true;
    session.finalized = true;
    session.generation += 1;
    session.stopReason = reason;

    for (const timer of session.timers) clearTimeout(timer);
    session.timers.clear();
    session.setupTimer = null;
    session.ackTimer = null;
    session.batchTimer = null;
    session.writableTimer = null;
    session.idleTimer = null;
    session.expiryTimer = null;
    session.revalidateTimer = null;
    session.abort.abort();

    if (session.reader !== null) {
      const stream = session.reader.stream;
      if (session.dataListener) stream.removeListener('data', session.dataListener);
      if (session.endListener) stream.removeListener('end', session.endListener);
      if (session.closeListener) stream.removeListener('close', session.closeListener);
      if (session.errorListener) stream.removeListener('error', session.errorListener);
      if (session.abortedListener) stream.removeListener('aborted', session.abortedListener);
      try {
        stream.on('error', () => undefined);
      } catch {
        // stream may already be destroyed
      }
      session.reader.destroy();
    }
    session.reader = null;
    session.decoder = null;
    session.assembler = null;
    session.bucket = null;
    session.ring = [];
    session.ringBytes = 0;

    if (session.lease !== null) {
      session.lease.release();
      session.lease = null;
    }

    const wireCode = this.toWireStopCode(reason);
    const shouldEmitStopped =
      (options.emitStopped ?? true) &&
      wireCode !== null &&
      !session.inFlight &&
      session.socket.connected &&
      this.isWritable(session);
    session.inFlight = false;
    if (shouldEmitStopped && wireCode !== null) {
      try {
        session.socket.emit(CONSOLE_STREAM_EVENTS.stopped, {
          streamId: session.streamId,
          code: wireCode,
        });
      } catch {
        // terminal event is best-effort
      }
    }
    session.socket.off?.('disconnect', session.disconnectListener);
    try {
      session.socket.disconnect(true);
    } catch {
      // socket may already be closed
    }
    this.sessions.delete(session.streamId);
    if (this.sockets.get(session.socket.id) === session) {
      this.sockets.delete(session.socket.id);
    }
    this.recordStopAudit(session, reason);
  }

  private toWireStopCode(reason: ConsoleStreamAuditReason): ConsoleStreamStopCode | null {
    if (reason === 'client_disconnect' || reason === 'shutdown') return null;
    return reason;
  }

  private recordStopAudit(session: StreamSession, reason: ConsoleStreamAuditReason): void {
    if (!session.startAuditRecorded || session.stopAuditStarted) return;
    session.stopAuditStarted = true;
    const durationMs = Math.max(
      0,
      Math.min(Number.MAX_SAFE_INTEGER, Math.floor(Date.now() - session.startedAtMs)),
    );
    const metadata = {
      streamId: session.streamId,
      durationMs,
      reason,
      sentBytes: Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, session.sentBytes)),
      omittedLines: session.totalOmitted,
    };
    void this.auditService
      .record({
        actor: userActor(session.ticket.userId),
        action: AUDIT_ACTIONS.serverConsoleStreamStopped,
        targetType: AUDIT_TARGET_TYPES.server,
        targetId: session.ticket.serverId,
        outcome: isFailureReason(reason) ? 'FAILURE' : 'SUCCESS',
        requestId: session.ticket.requestId,
        metadata,
      })
      .catch(() => {
        this.logger.warn(
          JSON.stringify({
            event: 'console.stream.audit_stop_failed',
            streamId: session.streamId,
            serverId: session.ticket.serverId,
            reason,
          }),
        );
      });
  }
}
