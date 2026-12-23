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
}

export interface RconSlotReleaseOptions {
  cooldown: boolean;
}

export interface RconSlotLease {
  readonly lane: RconAdmissionLane;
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
  private readonly monotonicNow: () => number;
  private readonly provisionedAfterBoot = new Set<string>();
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

  isBootHeld(serverId: string): boolean {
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

    const record: SlotRecord = { lane, released: false };
    this.activeSlots.set(serverId, record);

    return {
      lane,
      release: (options: RconSlotReleaseOptions): void => {
        if (record.released) return;
        record.released = true;

        if (!options.cooldown) {
          if (this.activeSlots.get(serverId) === record) {
            this.activeSlots.delete(serverId);
          }
          return;
        }

        record.timer = setTimeout(() => {
          if (this.activeSlots.get(serverId) === record) {
            this.activeSlots.delete(serverId);
          }
          record.timer = undefined;
        }, RCON_COOLDOWN_MS);
      },
    };
  }

  onModuleDestroy(): void {
    for (const record of this.activeSlots.values()) {
      if (record.timer !== undefined) clearTimeout(record.timer);
    }
    this.activeSlots.clear();
    this.userBuckets.clear();
    this.globalBucket = undefined;
    this.provisionedAfterBoot.clear();
  }

  private assertProcessOwned(): void {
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
