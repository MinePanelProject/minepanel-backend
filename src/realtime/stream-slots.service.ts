import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { CONSOLE_STREAM_SLOTS_GLOBAL } from './realtime.constants';

export type StreamSlotLease = Readonly<{ release: () => void }>;

export type StreamSlotReservation =
  | Readonly<{ ok: true; lease: StreamSlotLease }>
  | Readonly<{ ok: false; code: 'STREAM_BUSY' | 'RATE_LIMITED' }>;

@Injectable()
export class ConsoleStreamSlotsService implements OnModuleDestroy {
  private readonly byServer = new Map<string, string>();
  private readonly byUser = new Map<string, string>();
  private active = 0;

  reserve(userId: string, serverId: string): StreamSlotReservation {
    if (this.byServer.has(serverId) || this.byUser.has(userId)) {
      return { ok: false, code: 'STREAM_BUSY' };
    }
    if (this.active >= CONSOLE_STREAM_SLOTS_GLOBAL) {
      return { ok: false, code: 'RATE_LIMITED' };
    }
    this.byServer.set(serverId, userId);
    this.byUser.set(userId, serverId);
    this.active += 1;
    let released = false;
    return {
      ok: true,
      lease: {
        release: () => {
          if (released) return;
          released = true;
          if (this.byServer.get(serverId) === userId) this.byServer.delete(serverId);
          if (this.byUser.get(userId) === serverId) this.byUser.delete(userId);
          this.active = Math.max(0, this.active - 1);
        },
      },
    };
  }

  get activeCount(): number {
    return this.active;
  }

  onModuleDestroy(): void {
    this.byServer.clear();
    this.byUser.clear();
    this.active = 0;
  }
}
