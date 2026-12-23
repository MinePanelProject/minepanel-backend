import { performance } from 'node:perf_hooks';
import { Inject, Injectable, type OnModuleDestroy, Optional } from '@nestjs/common';
import {
  ConsoleBusyError,
  ConsoleRateLimitError,
  ConsoleStateUnavailableError,
} from 'src/console/console.errors';
import { PROCESS_OWNERSHIP, type ProcessOwnershipGuard } from './process-ownership';

export const RCON_TRANSPORT_BUDGET_MS = 10_000;
export const RCON_COOLDOWN_MS = 10_000;
export const RCON_USER_RATE_LIMIT = 6;
export const RCON_GLOBAL_RATE_LIMIT = 30;
export const RCON_RATE_WINDOW_MS = 60_000;
export const RCON_MAX_RATE_BUCKETS = 1024;
export const RCON_MAX_SLOTS = 4;
export const RCON_MAX_PLAYER_READ_SLOTS = 1;
export const RCON_MAX_TELEMETRY_SLOTS = 1;

export const RCON_BOOT_BARRIER_MIN_MS = RCON_TRANSPORT_BUDGET_MS + RCON_COOLDOWN_MS;
// No larger tested drain bound exists yet; future shutdown/drain evidence may raise this floor.
export const RCON_TESTED_DRAIN_BOUND_MS = 0;
export const RCON_BOOT_BARRIER_MS = Math.max(RCON_BOOT_BARRIER_MIN_MS, RCON_TESTED_DRAIN_BOUND_MS);
export const RCON_SHUTDOWN_DRAIN_MS = Math.max(
  RCON_TRANSPORT_BUDGET_MS + RCON_COOLDOWN_MS,
  RCON_TESTED_DRAIN_BOUND_MS,
);

export const RCON_ADMISSION_OPTIONS = Symbol('RCON_ADMISSION_OPTIONS');

export interface RconAdmissionOptions {
  readonly now?: () => number;
  readonly bootStartedAt?: number;
  readonly testedDrainBoundMs?: number;
}

export type RconAdmissionLane = 'console' | 'playerRead' | 'telemetry';

interface RateBucket {
  windowStartedAt: number;
  count: number;
}

interface SlotRecord {
  lane: RconAdmissionLane;
  released: boolean;
  timer?: ReturnType<typeof setTimeout>;
  deadlineTimer?: ReturnType<typeof setTimeout>;
  readonly controller: AbortController;
  deadline: number;
}

export interface RconSlotReleaseOptions {
  cooldown: boolean;
}

export interface RconSlotLease {
  readonly lane: RconAdmissionLane;
  readonly signal: AbortSignal;
  readonly deadline: number;
  release(options: RconSlotReleaseOptions): void;
}

export type ConsoleSlotReleaseOptions = RconSlotReleaseOptions;
export type ConsoleSlotLease = RconSlotLease;

/**
 * Sole process-local RCON admission owner for console, playerRead and telemetry lanes.
 * Serializes each server across lanes and caps aggregate active slots at four.
 */
@Injectable()
export class RconAdmissionService implements OnModuleDestroy {
  private readonly userBuckets = new Map<string, RateBucket>();
  private globalBucket: RateBucket | undefined;
  private readonly activeSlots = new Map<string, SlotRecord>();
  private readonly drainWaiters = new Set<() => void>();
  private readonly monotonicNow: () => number;
  private readonly provisionedAfterBoot = new Set<string>();
  private shuttingDown = false;
  readonly bootNotBefore: number;

  constructor(
    @Optional()
    @Inject(PROCESS_OWNERSHIP)
    private readonly ownership?: ProcessOwnershipGuard,
    @Optional()
    @Inject(RCON_ADMISSION_OPTIONS)
    options?: RconAdmissionOptions,
  ) {
    this.monotonicNow = options?.now ?? (() => performance.now());
    const bootStartedAt = options?.bootStartedAt ?? this.monotonicNow();
    const barrierMs = Math.max(
      RCON_BOOT_BARRIER_MIN_MS,
      options?.testedDrainBoundMs ?? RCON_TESTED_DRAIN_BOUND_MS,
    );
    this.bootNotBefore = bootStartedAt + barrierMs;
  }

  get isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  isBootHeld(serverId: string): boolean {
    if (this.shuttingDown) return true;
    return this.monotonicNow() < this.bootNotBefore && !this.provisionedAfterBoot.has(serverId);
  }

  markProvisionedAfterBoot(serverId: string): void {
    this.provisionedAfterBoot.add(serverId);
  }

  assertTargetEligible(serverId: string): void {
    this.assertProcessOwned();
    this.assertBootAllowed(serverId);
  }

  consumeRate(userId: string): void {
    this.assertProcessOwned();
    const now = Date.now();
    this.pruneExpiredBuckets(now);

    let globalBucket = this.globalBucket;
    if (globalBucket === undefined || now - globalBucket.windowStartedAt >= RCON_RATE_WINDOW_MS) {
      globalBucket = { windowStartedAt: now, count: 0 };
    }

    let userBucket = this.userBuckets.get(userId);
    if (userBucket === undefined) {
      if (this.userBuckets.size >= RCON_MAX_RATE_BUCKETS) {
        throw new ConsoleRateLimitError();
      }
      userBucket = { windowStartedAt: now, count: 0 };
    }

    if (userBucket.count >= RCON_USER_RATE_LIMIT || globalBucket.count >= RCON_GLOBAL_RATE_LIMIT) {
      throw new ConsoleRateLimitError();
    }

    userBucket.count += 1;
    globalBucket.count += 1;
    this.userBuckets.set(userId, userBucket);
    this.globalBucket = globalBucket;
  }

  reserveSlot(serverId: string, lane: RconAdmissionLane = 'console'): RconSlotLease {
    this.assertProcessOwned();
    this.assertBootAllowed(serverId);
    if (this.activeSlots.has(serverId)) {
      throw new ConsoleBusyError();
    }
    if (this.activeSlots.size >= RCON_MAX_SLOTS) {
      throw new ConsoleRateLimitError();
    }
    const laneCount = (wanted: RconAdmissionLane): number => {
      let count = 0;
      for (const entry of this.activeSlots.values()) {
        if (entry.lane === wanted) count += 1;
      }
      return count;
    };
    if (lane === 'playerRead' && laneCount('playerRead') >= RCON_MAX_PLAYER_READ_SLOTS) {
      throw new ConsoleRateLimitError();
    }
    if (lane === 'telemetry' && laneCount('telemetry') >= RCON_MAX_TELEMETRY_SLOTS) {
      throw new ConsoleRateLimitError();
    }

    const record: SlotRecord = {
      lane,
      released: false,
      controller: new AbortController(),
      deadline: this.monotonicNow() + RCON_TRANSPORT_BUDGET_MS,
    };
    this.activeSlots.set(serverId, record);
    this.armDeadlineTimer(serverId, record);

    return {
      lane,
      get signal(): AbortSignal {
        return record.controller.signal;
      },
      get deadline(): number {
        return record.deadline;
      },
      release: (options: RconSlotReleaseOptions): void => {
        if (record.released) return;
        record.released = true;
        if (record.deadlineTimer !== undefined) {
          clearTimeout(record.deadlineTimer);
          record.deadlineTimer = undefined;
        }

        if (this.shuttingDown || !options.cooldown) {
          if (this.activeSlots.get(serverId) === record) {
            this.activeSlots.delete(serverId);
          }
          this.notifyDrainWaiters();
          return;
        }

        const timer = setTimeout(() => {
          record.timer = undefined;
          if (this.activeSlots.get(serverId) === record) {
            this.activeSlots.delete(serverId);
          }
          this.notifyDrainWaiters();
        }, RCON_COOLDOWN_MS);
        timer.unref();
        record.timer = timer;
      },
    };
  }

  /**
   * Synchronously bars new tickets/admissions, aborts in-flight grants with
   * monotonic deadlines and clears cooldown holds so timers cannot hold the process.
   */
  beginShutdown(): void {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    const now = this.monotonicNow();
    for (const [serverId, record] of this.activeSlots) {
      if (record.deadlineTimer !== undefined) {
        clearTimeout(record.deadlineTimer);
        record.deadlineTimer = undefined;
      }
      if (record.released) {
        if (record.timer !== undefined) {
          clearTimeout(record.timer);
          record.timer = undefined;
        }
        if (this.activeSlots.get(serverId) === record) {
          this.activeSlots.delete(serverId);
        }
        continue;
      }
      record.deadline = now;
      if (!record.controller.signal.aborted) {
        record.controller.abort('shutdown');
      }
    }
    this.notifyDrainWaiters();
  }

  drainUntil(deadline: number): Promise<boolean> {
    if (this.activeSlots.size === 0) return Promise.resolve(true);
    if (this.monotonicNow() >= deadline) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = (result: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.drainWaiters.delete(check);
        resolve(result);
      };
      const arm = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        const remaining = deadline - this.monotonicNow();
        if (remaining <= 0) {
          settle(this.activeSlots.size === 0);
          return;
        }
        timer = setTimeout(check, remaining);
        timer.unref();
      };
      const check = (): void => {
        if (settled) return;
        if (this.activeSlots.size === 0) {
          settle(true);
          return;
        }
        if (this.monotonicNow() >= deadline) {
          settle(false);
          return;
        }
        arm();
      };
      this.drainWaiters.add(check);
      arm();
    });
  }

  onModuleDestroy(): void {
    this.beginShutdown();
    for (const record of this.activeSlots.values()) {
      if (record.timer !== undefined) clearTimeout(record.timer);
      if (record.deadlineTimer !== undefined) clearTimeout(record.deadlineTimer);
    }
    this.activeSlots.clear();
    this.userBuckets.clear();
    this.globalBucket = undefined;
    this.provisionedAfterBoot.clear();
  }

  private armDeadlineTimer(serverId: string, record: SlotRecord): void {
    if (record.released || this.shuttingDown) return;
    if (record.deadlineTimer !== undefined) {
      clearTimeout(record.deadlineTimer);
      record.deadlineTimer = undefined;
    }
    const remaining = record.deadline - this.monotonicNow();
    if (remaining <= 0) {
      record.deadline = this.monotonicNow();
      if (!record.controller.signal.aborted) {
        record.controller.abort('deadline');
      }
      return;
    }
    const timer = setTimeout(() => {
      record.deadlineTimer = undefined;
      this.handleDeadline(serverId, record);
    }, remaining);
    timer.unref();
    record.deadlineTimer = timer;
  }

  private handleDeadline(serverId: string, record: SlotRecord): void {
    if (record.released || this.shuttingDown) return;
    const now = this.monotonicNow();
    if (now < record.deadline) {
      this.armDeadlineTimer(serverId, record);
      return;
    }
    record.deadline = now;
    if (!record.controller.signal.aborted) {
      record.controller.abort('deadline');
    }
  }

  private notifyDrainWaiters(): void {
    for (const waiter of this.drainWaiters) {
      waiter();
    }
  }

  private assertProcessOwned(): void {
    if (this.shuttingDown) {
      throw new ConsoleStateUnavailableError();
    }
    if (this.ownership !== undefined && !this.ownership.canAdmit()) {
      throw new ConsoleStateUnavailableError();
    }
  }

  private assertBootAllowed(serverId: string): void {
    if (this.isBootHeld(serverId)) {
      throw new ConsoleStateUnavailableError();
    }
  }

  private pruneExpiredBuckets(now: number): void {
    for (const [userId, bucket] of this.userBuckets) {
      if (now - bucket.windowStartedAt >= RCON_RATE_WINDOW_MS) {
        this.userBuckets.delete(userId);
      }
    }
  }
}
