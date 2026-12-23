import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { asc } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { servers } from 'src/db/schema';
import { buildServerTargetTuple, type ServerTargetTuple } from 'src/servers/target-identity';
import {
  COLLECTOR_LEASE_RENEW_MS,
  COLLECTOR_LEASE_TTL_MS,
  type CollectorLease,
  PlayerCollectorLeaseService,
} from './player-collector-lease.service';
import { type ParsedPlayerLogEvent, parsePlayerLogLine } from './player-log-parser';
import { parsePlayerTelemetryFlag } from './player-telemetry.config';
import {
  PLAYER_TELEMETRY_SOURCE,
  type PlayerTelemetrySource,
  type TelemetrySampleCompletion,
} from './player-telemetry-source';
import { type PlayerSegment, PlayerTelemetryWriter } from './player-telemetry-writer';

const SCAN_INTERVAL_MS = 30_000;
const RECONCILE_INTERVAL_MS = 10_000;
const TICK_INTERVAL_MS = 2_000;
const SAMPLE_BUDGET_MS = 10_000;
const MAX_SAMPLE_STARTS_PER_MINUTE = 8;
const MAX_CANDIDATES = 4;

type Follower = Readonly<{
  segment: PlayerSegment;
  containerId: string;
  runIdentity: string;
  controller: AbortController;
  task: Promise<void>;
}>;

type ApprovedTarget = Readonly<{
  serverId: string;
  containerId: string;
  runIdentity: string;
  expectedTarget: ServerTargetTuple;
}>;

const isCandidateProfile = (row: ServerRow): row is ServerRow & { containerId: string } =>
  row.status === 'RUNNING' &&
  row.provider === 'VANILLA' &&
  row.version === '1.21.1' &&
  row.containerId !== null;

type ServerRow = Readonly<{
  id: string;
  status: string;
  provider: string;
  version: string;
  containerId: string | null;
  createdAt: Date;
}>;

@Injectable()
export class PlayerTelemetryCollectorService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(PlayerTelemetryCollectorService.name);
  private readonly followers = new Map<string, Follower>();
  private readonly starting = new Set<string>();
  private readonly approved = new Map<string, ApprovedTarget>();
  private readonly sampleControllers = new Set<AbortController>();
  private readonly sampleStarts: number[] = [];
  private readonly retryAfter = new Map<string, number>();
  private lease: CollectorLease | null = null;
  private tickTimer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private lastRenewAt = 0;
  private lastScanAt = 0;
  private lastReconcileAt = 0;
  private stopping = false;

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly configService: ConfigService,
    private readonly leases: PlayerCollectorLeaseService,
    private readonly writer: PlayerTelemetryWriter,
    @Inject(PLAYER_TELEMETRY_SOURCE) private readonly source: PlayerTelemetrySource,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.enabled()) return;
    this.tickTimer = setInterval(() => void this.tick(), TICK_INTERVAL_MS);
    this.tickTimer.unref();
    void this.tick();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    if (this.tickTimer !== null) clearInterval(this.tickTimer);
    for (const controller of this.sampleControllers) controller.abort('shutdown');
    if (this.inFlight !== null) await this.inFlight.catch(() => undefined);
    await this.dropFollowers();
    if (this.lease !== null) {
      await this.leases.release(this.lease).catch(() => undefined);
      this.lease = null;
    }
  }

  /** Single-flight deterministic test/runtime step. */
  async collectOnce(now = Date.now()): Promise<void> {
    if (this.inFlight !== null) return this.inFlight;
    this.inFlight = this.runCollectOnce(now).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async runCollectOnce(now: number): Promise<void> {
    if (!this.enabled() || this.stopping) return;
    if (!(await this.ensureLease(now))) return;
    if (this.lease !== null && now - this.lastRenewAt >= COLLECTOR_LEASE_RENEW_MS) {
      const renewed = await this.leases.renew(this.lease, COLLECTOR_LEASE_TTL_MS);
      this.lease = renewed;
      this.lastRenewAt = now;
      if (renewed === null) {
        await this.dropFollowers();
        return;
      }
    }
    const lease = this.lease;
    if (lease === null) return;
    await this.reconcile(lease, now);
    if (now - this.lastScanAt >= SCAN_INTERVAL_MS) {
      await this.scan(lease, now);
      this.lastScanAt = now;
    }
  }

  private async reconcile(lease: CollectorLease, now: number): Promise<void> {
    if (now - this.lastReconcileAt < RECONCILE_INTERVAL_MS) return;
    this.lastReconcileAt = now;
    this.approved.clear();
    const rows = await this.db
      .select()
      .from(servers)
      .orderBy(asc(servers.createdAt), asc(servers.id))
      .limit(256);
    let approvedCount = 0;
    for (const row of rows) {
      if (!isCandidateProfile(row)) {
        await this.classify(
          lease,
          row.id,
          row.status === 'RUNNING' ? 'unsupported' : 'notRunning',
          row.status === 'RUNNING' ? 'unsupported' : 'not_running',
        );
        continue;
      }
      const inspected = await this.source.inspectRun(
        row.id,
        row.containerId,
        new AbortController().signal,
      );
      if (!inspected.ok) {
        const state = inspected.reason === 'unsupported' ? 'unsupported' : 'notRunning';
        await this.classify(lease, row.id, state, inspected.reason);
        continue;
      }
      if (approvedCount >= MAX_CANDIDATES) {
        await this.classify(lease, row.id, 'capacityLimited', 'capacity');
        continue;
      }
      const expectedTarget = buildServerTargetTuple(row);
      if (expectedTarget === null) {
        await this.classify(lease, row.id, 'unavailable', 'unsupported');
        continue;
      }
      approvedCount += 1;
      this.approved.set(row.id, {
        serverId: row.id,
        containerId: row.containerId,
        runIdentity: inspected.runIdentity,
        expectedTarget,
      });
      const follower = this.followers.get(row.id);
      if (follower !== undefined && follower.runIdentity !== inspected.runIdentity) {
        await this.closeFollower(row.id, lease, 'run_changed');
      }
    }
  }

  private async scan(lease: CollectorLease, now: number): Promise<void> {
    if (this.stopping) return;
    for (const target of this.approved.values()) {
      if (this.stopping) break;
      const retryAt = this.retryAfter.get(target.serverId) ?? 0;
      if (now < retryAt) continue;
      await this.sampleAndStart(lease, target, now);
    }
  }

  private async classify(
    lease: CollectorLease,
    serverId: string,
    onlineState: 'notRunning' | 'unsupported' | 'capacityLimited' | 'unavailable',
    reason: string,
  ): Promise<void> {
    this.approved.delete(serverId);
    this.retryAfter.delete(serverId);
    await this.closeFollower(serverId, lease, reason);
    await this.writer
      .recordEligibility(serverId, lease, onlineState, onlineState)
      .catch(() => undefined);
  }

  private async ensureLease(now: number): Promise<boolean> {
    if (this.lease !== null) return true;
    this.lease = await this.leases.acquire(COLLECTOR_LEASE_TTL_MS).catch(() => null);
    this.lastRenewAt = now;
    return this.lease !== null;
  }

  private async sampleAndStart(
    lease: CollectorLease,
    target: ApprovedTarget,
    now: number,
  ): Promise<void> {
    if (this.stopping || this.starting.has(target.serverId)) return;
    const { serverId, containerId } = target;
    const alreadyFollowing = this.followers.has(serverId);
    if (!this.canStartSample(now)) return;
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort('sample_timeout'), SAMPLE_BUDGET_MS);
    this.starting.add(serverId);
    this.sampleControllers.add(controller);
    try {
      this.sampleStarts.push(now);
      const sample = await this.source.sampleList(serverId, containerId, controller.signal, {
        expectedTarget: target.expectedTarget,
        expectedRunIdentity: target.runIdentity,
        lease,
      });
      if (!sample.ok && sample.reason === 'admission_busy') {
        // Busy sampling skips RCON only; it must not suppress independent log
        // follower startup below.
        if (this.sampleStarts[this.sampleStarts.length - 1] === now) this.sampleStarts.pop();
      } else if (sample.ok) {
        this.retryAfter.delete(serverId);
        await this.settleAfterWriter(sample.completion, () =>
          this.writer.recordSample(serverId, lease, sample.count, sample.observedAt, containerId),
        );
      } else {
        await this.settleAfterWriter(sample.completion, () =>
          this.writer.recordSampleUnavailable(serverId, lease, containerId),
        );
        this.scheduleRetry(serverId, now);
      }
      if (!alreadyFollowing) {
        const opened = await this.startFollower(lease, serverId, containerId, target.runIdentity);
        if (!opened) this.scheduleRetry(serverId, now);
      }
    } catch {
      await this.writer
        .recordSampleUnavailable(serverId, lease, containerId)
        .catch(() => undefined);
      this.scheduleRetry(serverId, now);
    } finally {
      clearTimeout(deadline);
      this.starting.delete(serverId);
      this.sampleControllers.delete(controller);
      const recent = this.sampleStarts.filter((startedAt) => now - startedAt < 60_000);
      this.sampleStarts.splice(0, this.sampleStarts.length, ...recent);
    }
  }

  /**
   * Keeps the telemetry sample reservation held through the collector's writer
   * transaction. A thrown writer error is an ambiguous outcome, so the slot
   * stays counted under the unknown-outcome hold rules instead of releasing.
   */
  private async settleAfterWriter<T>(
    completion: TelemetrySampleCompletion | undefined,
    write: () => Promise<T>,
  ): Promise<T> {
    let settled = false;
    try {
      const result = await write();
      settled = true;
      return result;
    } finally {
      completion?.settle(settled);
    }
  }

  private canStartSample(now: number): boolean {
    const recent = this.sampleStarts.filter((startedAt) => now - startedAt < 60_000);
    this.sampleStarts.splice(0, this.sampleStarts.length, ...recent);
    return recent.length < MAX_SAMPLE_STARTS_PER_MINUTE;
  }

  private scheduleRetry(serverId: string, now: number): void {
    const delay = 5_000 + Math.floor(Math.random() * 115_000);
    this.retryAfter.set(serverId, now + delay);
  }

  private async startFollower(
    lease: CollectorLease,
    serverId: string,
    containerId: string,
    expectedRunIdentity: string,
  ): Promise<boolean> {
    if (this.followers.has(serverId)) return false;
    this.retryAfter.delete(serverId);
    const controller = new AbortController();
    const opened = await this.source.openLog(serverId, containerId, controller.signal);
    if (!opened.ok) {
      await this.writer.markEventsUnavailable(serverId, lease, containerId).catch(() => undefined);
      return false;
    }
    if (opened.runIdentity !== expectedRunIdentity) {
      controller.abort('run_changed');
      return false;
    }
    const segment = await this.writer.ensureSegment(
      serverId,
      lease,
      opened.runIdentity,
      containerId,
    );
    if (segment === null) {
      controller.abort();
      return false;
    }
    const task = this.consume(serverId, segment, lease, controller, opened.lines);
    this.followers.set(serverId, {
      segment,
      containerId,
      runIdentity: opened.runIdentity,
      controller,
      task,
    });
    void task.finally(() => {
      const current = this.followers.get(serverId);
      if (current?.segment.id === segment.id) this.followers.delete(serverId);
    });
    return true;
  }

  private async consume(
    serverId: string,
    segment: PlayerSegment,
    lease: CollectorLease,
    controller: AbortController,
    lines: AsyncIterable<string>,
  ): Promise<void> {
    let batch: ParsedPlayerLogEvent[] = [];
    let baseOrdinal = 0;
    try {
      for await (const line of lines) {
        if (controller.signal.aborted) break;
        const event = parsePlayerLogLine(line);
        if (event === null) continue;
        batch.push(event);
        await this.flush(serverId, segment, lease, batch, baseOrdinal);
        baseOrdinal += batch.length;
        batch = [];
      }
      if (batch.length > 0) {
        await this.flush(serverId, segment, lease, batch, baseOrdinal);
      }
      const reason =
        controller.signal.reason === undefined ? 'eof' : String(controller.signal.reason);
      await this.writer.closeSegment(serverId, segment, lease, reason);
    } catch {
      await this.writer
        .markEventsUnavailable(serverId, lease, segment.containerId)
        .catch(() => undefined);
      await this.writer.closeSegment(serverId, segment, lease, 'error').catch(() => undefined);
    }
  }

  private async flush(
    serverId: string,
    segment: PlayerSegment,
    lease: CollectorLease,
    batch: readonly ParsedPlayerLogEvent[],
    baseOrdinal: number,
  ): Promise<void> {
    const inserted = await this.writer.recordEvents(
      serverId,
      segment,
      lease,
      batch,
      new Date(),
      baseOrdinal,
    );
    if (inserted < 0) throw new Error('telemetry batch rejected');
  }

  private async closeFollower(
    serverId: string,
    lease: CollectorLease,
    reason: string,
  ): Promise<void> {
    const follower = this.followers.get(serverId);
    if (follower === undefined) return;
    this.followers.delete(serverId);
    follower.controller.abort(reason);
    await follower.task.catch(() => undefined);
    await this.writer
      .closeSegment(serverId, follower.segment, lease, reason)
      .catch(() => undefined);
  }

  private async dropFollowers(): Promise<void> {
    const tasks: Promise<void>[] = [];
    for (const [serverId, follower] of this.followers) {
      this.followers.delete(serverId);
      follower.controller.abort('shutdown');
      tasks.push(follower.task.catch(() => undefined));
    }
    await Promise.allSettled(tasks);
  }

  private async tick(): Promise<void> {
    try {
      await this.collectOnce();
    } catch {
      this.logger.warn('player telemetry collector tick failed');
    }
  }

  private enabled(): boolean {
    return parsePlayerTelemetryFlag(
      this.configService.get<string>('SERVER_PLAYER_TELEMETRY_ENABLED'),
    ).enabled;
  }
}
