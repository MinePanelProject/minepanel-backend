import { Injectable } from '@nestjs/common';

export interface ExtensionDrainSnapshot {
  readonly drained: boolean;
  readonly reason: string | null;
}

/**
 * Host-local extension drain control (design §4: "Watchdog and cancellation/
 * drain"; §2.1 rotation closes admission and drains admitted work). This is a
 * single-instance pilot control: it refuses new admissions and new worker
 * claims while drained, and never mutates existing rows or terminal evidence.
 * A durable operator drain belongs to the maintenance command (Gate B
 * remaining item), not to a new schema relation.
 */
@Injectable()
export class ExtensionsDrainState {
  private drained = false;
  private reason: string | null = null;

  drain(reason = 'HOST_DRAIN'): void {
    this.drained = true;
    this.reason = reason;
  }

  resume(): void {
    this.drained = false;
    this.reason = null;
  }

  isDrained(): boolean {
    return this.drained;
  }

  snapshot(): ExtensionDrainSnapshot {
    return { drained: this.drained, reason: this.reason };
  }
}
