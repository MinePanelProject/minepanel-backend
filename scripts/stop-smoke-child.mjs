// Deterministic teardown helpers for the trusted Docker lifecycle smoke.
// Sending a signal does not prove the child exited or its pipes drained.

// Grace must exceed the backend RCON shutdown drain (RCON_SHUTDOWN_DRAIN_MS is
// 20s) so a healthy backend can finish shutting down before SIGKILL escalation.
export const DEFAULT_STOP_GRACE_MS = 25_000;
export const DEFAULT_KILL_TIMEOUT_MS = 5_000;

const isExited = (child) => child.exitCode !== null || child.signalCode !== null;

const destroyStdio = (child) => {
  for (const streamName of ['stdin', 'stdout', 'stderr']) {
    const stream = child?.[streamName];
    if (stream && typeof stream.destroy === 'function' && stream.destroyed !== true) {
      try {
        stream.destroy();
      } catch {}
    }
  }
};

const signalChild = (child, signal) => {
  try {
    return child.kill(signal);
  } catch {
    return false;
  }
};

export async function stopSmokeChild(child, options = {}) {
  const graceMs =
    Number.isFinite(options.graceMs) && options.graceMs >= 0 ? options.graceMs : DEFAULT_STOP_GRACE_MS;
  const killTimeoutMs =
    Number.isFinite(options.killTimeoutMs) && options.killTimeoutMs > 0
      ? options.killTimeoutMs
      : DEFAULT_KILL_TIMEOUT_MS;
  const logger = options.logger ?? console;

  if (!child) {
    return { skipped: true, escalated: false, exitCode: null, signal: null };
  }
  // Permanent no-op listener: a late 'error' after teardown settled must never
  // become an unhandled 'error' event and crash the parent.
  child.on?.('error', () => {});
  if (isExited(child)) {
    destroyStdio(child);
    return {
      skipped: true,
      escalated: false,
      exitCode: child.exitCode ?? null,
      signal: child.signalCode ?? null,
    };
  }

  let escalated = false;
  let exitCode = null;
  let exitSignal = null;
  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      let graceTimer;
      let killTimer;
      const snapshot = (code, signal) => {
        if (code !== undefined && code !== null) exitCode = code;
        if (signal !== undefined && signal !== null) exitSignal = signal;
      };
      const cleanup = () => {
        if (graceTimer !== undefined) clearTimeout(graceTimer);
        if (killTimer !== undefined) clearTimeout(killTimer);
        child.off?.('exit', onExit);
        child.off?.('close', onClose);
        child.off?.('error', onError);
      };
      const finish = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve();
      };
      // 'exit' fires even when a grandchild keeps the stdio pipes open (which
      // delays or prevents 'close'); destroying stdio there prevents an
      // inherited pipe from holding the parent.
      const onExit = (code, signal) => {
        snapshot(code, signal);
        destroyStdio(child);
        finish();
      };
      const onClose = (code, signal) => {
        snapshot(code, signal);
        destroyStdio(child);
        finish();
      };
      const onError = (error) =>
        finish(error instanceof Error ? error : new Error(String(error)));

      child.once?.('exit', onExit);
      child.once?.('close', onClose);
      child.once?.('error', onError);

      if (isExited(child)) {
        snapshot(child.exitCode, child.signalCode);
        destroyStdio(child);
        finish();
        return;
      }
      graceTimer = setTimeout(() => {
        if (isExited(child)) {
          snapshot(child.exitCode, child.signalCode);
          destroyStdio(child);
          finish();
          return;
        }
        escalated = true;
        try {
          logger.warn?.(
            `Smoke backend did not exit within ${graceMs}ms after SIGTERM; sending SIGKILL`,
          );
        } catch {}
        const killed = signalChild(child, 'SIGKILL');
        if (killed === false && isExited(child)) {
          snapshot(child.exitCode, child.signalCode);
          destroyStdio(child);
          finish();
          return;
        }
        killTimer = setTimeout(() => {
          finish(
            new Error(`Smoke backend did not exit within ${killTimeoutMs}ms after SIGKILL`),
          );
        }, killTimeoutMs);
      }, graceMs);

      const signaled = signalChild(child, 'SIGTERM');
      if (signaled === false && isExited(child)) {
        snapshot(child.exitCode, child.signalCode);
        destroyStdio(child);
        finish();
      }
    });
    return {
      skipped: false,
      escalated,
      exitCode: exitCode ?? child.exitCode ?? null,
      signal: exitSignal ?? child.signalCode ?? null,
    };
  } finally {
    // Last-resort escalation so error paths never leave a live child behind.
    if (!isExited(child)) {
      signalChild(child, 'SIGKILL');
    }
    destroyStdio(child);
  }
}

export function formatActiveResources() {
  try {
    const resources = process.getActiveResourcesInfo?.();
    if (!Array.isArray(resources)) return 'unavailable';
    const counts = new Map();
    for (const resource of resources) {
      const name = String(resource);
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return Array.from(counts, ([name, count]) => (count > 1 ? `${name}x${count}` : name)).join(
      ',',
    );
  } catch {
    return 'unavailable';
  }
}

export function startTeardownWatchdog({
  timeoutMs,
  getPhase,
  onStall,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  const startedAt = now();
  let fired = false;
  const timer = setTimer(() => {
    if (fired) return;
    fired = true;
    const phase = typeof getPhase === 'function' ? getPhase() : String(getPhase ?? 'unknown');
    onStall({
      phase,
      elapsedMs: Math.max(0, now() - startedAt),
      activeResources: formatActiveResources(),
    });
  }, timeoutMs);
  return {
    disarm() {
      if (!fired) clearTimer(timer);
    },
    get fired() {
      return fired;
    },
  };
}
