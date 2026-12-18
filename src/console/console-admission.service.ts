import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import {
  CONSOLE_COOLDOWN_MS,
  CONSOLE_GLOBAL_RATE_LIMIT,
  CONSOLE_MAX_RATE_BUCKETS,
  CONSOLE_MAX_SLOTS,
  CONSOLE_RATE_WINDOW_MS,
  CONSOLE_USER_RATE_LIMIT,
} from './console.constants';
import { ConsoleBusyError, ConsoleRateLimitError } from './console.errors';

interface RateBucket {
  windowStartedAt: number;
  count: number;
}

interface SlotRecord {
  released: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

export interface ConsoleSlotReleaseOptions {
  cooldown: boolean;
}

export interface ConsoleSlotLease {
  release(options: ConsoleSlotReleaseOptions): void;
}

@Injectable()
export class ConsoleAdmissionService implements OnModuleDestroy {
  private readonly userBuckets = new Map<string, RateBucket>();
  private globalBucket: RateBucket | undefined;
  private readonly activeSlots = new Map<string, SlotRecord>();

  consumeRate(userId: string): void {
    const now = Date.now();
    this.pruneExpiredBuckets(now);

    let globalBucket = this.globalBucket;
    if (
      globalBucket === undefined ||
      now - globalBucket.windowStartedAt >= CONSOLE_RATE_WINDOW_MS
    ) {
      globalBucket = { windowStartedAt: now, count: 0 };
    }

    let userBucket = this.userBuckets.get(userId);
    if (userBucket === undefined) {
      if (this.userBuckets.size >= CONSOLE_MAX_RATE_BUCKETS) {
        throw new ConsoleRateLimitError();
      }
      userBucket = { windowStartedAt: now, count: 0 };
    }

    if (
      userBucket.count >= CONSOLE_USER_RATE_LIMIT ||
      globalBucket.count >= CONSOLE_GLOBAL_RATE_LIMIT
    ) {
      throw new ConsoleRateLimitError();
    }

    userBucket.count += 1;
    globalBucket.count += 1;
    this.userBuckets.set(userId, userBucket);
    this.globalBucket = globalBucket;
  }

  reserveSlot(serverId: string): ConsoleSlotLease {
    if (this.activeSlots.has(serverId)) {
      throw new ConsoleBusyError();
    }
    if (this.activeSlots.size >= CONSOLE_MAX_SLOTS) {
      throw new ConsoleRateLimitError();
    }

    const record: SlotRecord = { released: false };
    this.activeSlots.set(serverId, record);

    return {
      release: (options: ConsoleSlotReleaseOptions): void => {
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
        }, CONSOLE_COOLDOWN_MS);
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
  }

  private pruneExpiredBuckets(now: number): void {
    for (const [userId, bucket] of this.userBuckets) {
      if (now - bucket.windowStartedAt >= CONSOLE_RATE_WINDOW_MS) {
        this.userBuckets.delete(userId);
      }
    }
  }
}
