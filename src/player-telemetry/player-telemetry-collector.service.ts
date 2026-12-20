import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, isNotNull } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { servers } from 'src/db/schema';
import {
  COLLECTOR_LEASE_RENEW_MS,
  COLLECTOR_LEASE_TTL_MS,
  type CollectorLease,
  PlayerCollectorLeaseService,
} from './player-collector-lease.service';
import { type ParsedPlayerLogEvent, parsePlayerLogLine } from './player-log-parser';
import { parsePlayerTelemetryFlag } from './player-telemetry.config';
import { PLAYER_TELEMETRY_SOURCE, type PlayerTelemetrySource } from './player-telemetry-source';
import { type PlayerSegment, PlayerTelemetryWriter } from './player-telemetry-writer';

const SCAN_INTERVAL_MS = 30_000;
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

@Injectable()
export class PlayerTelemetryCollectorService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(PlayerTelemetryCollectorService.name);
  private readonly followers = new Map<string, Follower>();
  private readonly sampleStarts: number[] = [];
  private lease: CollectorLease | null = null;
  private tickTimer: NodeJS.Timeout | null = null;
  private lastRenewAt = 0;
  private lastScanAt = 0;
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
    for (const follower of this.followers.values()) follower.controller.abort();
    await Promise.allSettled([...this.followers.values()].map((follower) => follower.task));
    this.followers.clear();
    if (this.lease !== null) {
      await this.leases.release(this.lease).catch(() => undefined);
      this.lease = null;
    }
  }

  /** Deterministic test/runtime step: acquire/renew, scan and maintain sources. */
  async collectOnce(now = Date.now()): Promise<void> {
    if (!this.enabled() || this.stopping) return;
    if (!(await this.ensureLease(now))) return;
    if (this.lease !== null && now - this.lastRenewAt >= COLLECTOR_LEASE_RENEW_MS) {
      const renewed = await this.leases.renew(this.lease, COLLECTOR_LEASE_TTL_MS);
      this.lease = renewed;
      this.lastRenewAt = now;
      if (renewed === null) {
        await this.dropFollowers('lease_lost');
        return;
      }
    }
    if (now - this.lastScanAt < SCAN_INTERVAL_MS) {
      await this.maintainFollowers();
      return;
    }
    this.lastScanAt = now;
    const lease = this.lease;
    if (lease === null) return;
    const candidates = await this.db
      .select({
        id: servers.id,
        containerId: servers.containerId,
      })
      .from(servers)
      .where(
        and(
          eq(servers.status, 'RUNNING'),
          isNotNull(servers.containerId),
          eq(servers.provider, 'VANILLA'),
          eq(servers.version, '1.21.1'),
        ),
      )
      .limit(MAX_CANDIDATES);
    for (const candidate of candidates) {
      if (candidate.containerId === null) continue;
      await this.sampleAndStart(lease, candidate.id, candidate.containerId, now);
    }
    const candidateIds = new Set(candidates.map((candidate) => candidate.id));
    for (const [serverId, follower] of this.followers) {
      if (candidateIds.has(serverId)) continue;
      follower.controller.abort();
      this.followers.delete(serverId);
      await this.writer.closeSegment(serverId, follower.segment, lease, 'not_running');
    }
    await this.refreshFollowers(candidates, lease);
    await this.maintainFollowers();
  }

  private async refreshFollowers(
    candidates: readonly { id: string; containerId: string | null }[],
    lease: CollectorLease,
  ): Promise<void> {
    for (const candidate of candidates) {
      if (candidate.containerId === null) continue;
      const follower = this.followers.get(candidate.id);
      if (follower === undefined) continue;
      const inspected = await this.source.inspectRun(
        candidate.id,
        candidate.containerId,
        follower.controller.signal,
      );
      if (inspected.ok && inspected.runIdentity === follower.runIdentity) continue;
      follower.controller.abort();
      this.followers.delete(candidate.id);
      await this.writer
        .closeSegment(candidate.id, follower.segment, lease, 'run_changed')
        .catch(() => undefined);
    }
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

  private async ensureLease(now: number): Promise<boolean> {
    if (this.lease !== null) return true;
    this.lease = await this.leases.acquire(COLLECTOR_LEASE_TTL_MS).catch(() => null);
    this.lastRenewAt = now;
    return this.lease !== null;
  }

  private async sampleAndStart(
    lease: CollectorLease,
    serverId: string,
    containerId: string,
    now: number,
  ): Promise<void> {
    const alreadyFollowing = this.followers.has(serverId);
    if (alreadyFollowing && !this.canStartSample(now)) return;
    if (!alreadyFollowing && !this.canStartSample(now)) return;
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), SAMPLE_BUDGET_MS);
    try {
      this.sampleStarts.push(now);
      const sample = await this.source.sampleList(serverId, containerId, controller.signal);
      if (sample.ok) {
        await this.writer.recordSample(serverId, lease, sample.count, sample.observedAt);
      } else {
        await this.writer.markGap(serverId, lease, sample.reason);
      }
    } catch {
      await this.writer.markGap(serverId, lease, 'sample_failed').catch(() => undefined);
    } finally {
      clearTimeout(deadline);
      this.sampleStarts.splice(
        0,
        Math.max(0, this.sampleStarts.length - MAX_SAMPLE_STARTS_PER_MINUTE),
      );
      if (!alreadyFollowing) await this.startFollower(lease, serverId, containerId);
    }
  }

  private canStartSample(now: number): boolean {
    const recent = this.sampleStarts.filter((startedAt) => now - startedAt < 60_000);
    this.sampleStarts.splice(0, this.sampleStarts.length, ...recent);
    return recent.length < MAX_SAMPLE_STARTS_PER_MINUTE;
  }

  private async startFollower(
    lease: CollectorLease,
    serverId: string,
    containerId: string,
  ): Promise<boolean> {
    if (this.followers.has(serverId)) return false;
    const controller = new AbortController();
    const opened = await this.source.openLog(serverId, containerId, controller.signal);
    if (!opened.ok) {
      await this.writer.markGap(serverId, lease, opened.reason).catch(() => undefined);
      return false;
    }
    const segment = await this.writer.ensureSegment(serverId, lease, opened.runIdentity);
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
      await this.writer.closeSegment(serverId, segment, lease, 'eof');
    } catch {
      await this.writer.markGap(serverId, lease, 'source_failed').catch(() => undefined);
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

  private async maintainFollowers(): Promise<void> {
    for (const [serverId, follower] of this.followers) {
      if (follower.controller.signal.aborted) {
        this.followers.delete(serverId);
      }
    }
  }

  private async dropFollowers(_reason: string): Promise<void> {
    for (const follower of this.followers.values()) follower.controller.abort();
    await Promise.allSettled([...this.followers.values()].map((follower) => follower.task));
    this.followers.clear();
  }
}
