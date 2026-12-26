import { performance } from 'node:perf_hooks';
import { RCON_SHUTDOWN_DRAIN_MS } from './rcon-admission.service';

export type ShutdownReason = 'signal' | 'ownership_lost';

export interface ShutdownAdmission {
  beginShutdown(): void;
  drainUntil(deadline: number): Promise<boolean>;
}

export interface ShutdownOwnership {
  teardown(drain?: () => Promise<void> | void): Promise<{ drained: boolean }>;
}

export interface ShutdownLogger {
  error(message: string, context?: string): void;
  warn(message: string, context?: string): void;
}

export interface ShutdownCoordinatorOptions {
  readonly admission: ShutdownAdmission;
  readonly ownership: ShutdownOwnership;
  readonly closeApp: () => Promise<void> | void;
  readonly now?: () => number;
  readonly drainBudgetMs?: number;
  readonly closeAppTimeoutMs?: number;
  readonly logger?: ShutdownLogger;
}

export type ShutdownOutcome = Readonly<{ drained: boolean; exitCode: number }>;

const silentLogger: ShutdownLogger = {
  error: () => {},
  warn: () => {},
};

export const DEFAULT_CLOSE_APP_TIMEOUT_MS = 3_000;

/**
 * Single orderly-shutdown coordinator: bars admission synchronously, waits for
 * the bounded shared-grant drain, then closes the Nest app and only after
 * proven drain releases/closes the pinned ownership connection. Unproven drain
 * fails closed without releasing the ownership lock.
 */
export class ShutdownCoordinator {
  private readonly now: () => number;
  private readonly drainBudgetMs: number;
  private readonly closeAppTimeoutMs: number;
  private readonly logger: ShutdownLogger;
  private inFlight: Promise<ShutdownOutcome> | null = null;

  constructor(private readonly options: ShutdownCoordinatorOptions) {
    this.now = options.now ?? (() => performance.now());
    this.drainBudgetMs = options.drainBudgetMs ?? RCON_SHUTDOWN_DRAIN_MS;
    this.closeAppTimeoutMs =
      options.closeAppTimeoutMs !== undefined &&
      Number.isFinite(options.closeAppTimeoutMs) &&
      options.closeAppTimeoutMs > 0
        ? options.closeAppTimeoutMs
        : DEFAULT_CLOSE_APP_TIMEOUT_MS;
    this.logger = options.logger ?? silentLogger;
  }

  shutdown(reason: ShutdownReason): Promise<ShutdownOutcome> {
    if (this.inFlight !== null) return this.inFlight;
    // Synchronously blocks new tickets/admissions before any await.
    this.options.admission.beginShutdown();
    this.inFlight = this.run(reason);
    return this.inFlight;
  }

  private async run(reason: ShutdownReason): Promise<ShutdownOutcome> {
    const deadline = this.now() + this.drainBudgetMs;
    let drained = false;
    try {
      drained = await this.options.admission.drainUntil(deadline);
    } catch {
      drained = false;
    }
    if (!drained) {
      this.logger.error(
        'Shutdown drain could not be proven within the bounded budget; exiting unclean without releasing ownership',
        'Shutdown',
      );
      return { drained: false, exitCode: 1 };
    }

    let exitCode = reason === 'ownership_lost' ? 1 : 0;
    let result: { drained: boolean };
    try {
      result = await this.options.ownership.teardown(async () => {
        await this.closeAppBounded();
      });
    } catch {
      this.logger.error('Shutdown teardown failed after drain', 'Shutdown');
      return { drained: false, exitCode: 1 };
    }
    if (!result.drained) {
      this.logger.error('Shutdown drain did not complete cleanly', 'Shutdown');
      exitCode = 1;
    }
    return { drained: result.drained, exitCode };
  }

  /**
   * A stuck lifecycle hook or transport close must not keep the ownership lock
   * held past the Compose stop grace. Bound app.close(); a timeout rejects so
   * ownership teardown still releases the lock and reports an unclean exit.
   */
  private async closeAppBounded(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        this.logger.error(
          `Shutdown app close exceeded ${this.closeAppTimeoutMs}ms; continuing ownership release`,
          'Shutdown',
        );
        reject(new Error(`app close exceeded ${this.closeAppTimeoutMs}ms`));
      }, this.closeAppTimeoutMs);
    });
    try {
      await Promise.race([Promise.resolve().then(() => this.options.closeApp()), timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
