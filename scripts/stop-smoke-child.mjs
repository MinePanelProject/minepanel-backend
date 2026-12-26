// Deterministic teardown helpers for the trusted Docker lifecycle smoke.
// Sending a signal does not prove the child exited or its pipes drained.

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

export async function stopSmokeChild(child, options = {}) {
  const graceMs =
    Number.isFinite(options.graceMs) && options.graceMs >= 0 ? options.graceMs : 10_000;
  const killTimeoutMs =
    Number.isFinite(options.killTimeoutMs) && options.killTimeoutMs > 0
      ? options.killTimeoutMs
      : 5_000;
  const logger = options.logger ?? console;

  if (!child) {
    return { skipped: true, escalated: false, exitCode: null, signal: null };
  }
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
  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      let graceTimer;
      let killTimer;
      const cleanup = () => {
        if (graceTimer !== undefined) clearTimeout(graceTimer);
        if (killTimer !== undefined) clearTimeout(killTimer);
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
      const onClose = () => finish();
      const onError = (error) => finish(error instanceof Error ? error : new Error(String(error)));

      child.once?.('close', onClose);
      child.once?.('error', onError);

      graceTimer = setTimeout(() => {
        if (isExited(child)) {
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
        try {
          const killed = child.kill('SIGKILL');
          if (killed === false && isExited(child)) {
            destroyStdio(child);
            finish();
            return;
          }
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        killTimer = setTimeout(() => {
          finish(
            new Error(`Smoke backend did not exit within ${killTimeoutMs}ms after SIGKILL`),
          );
        }, killTimeoutMs);
      }, graceMs);

      if (isExited(child)) {
        destroyStdio(child);
        finish();
        return;
      }
      try {
        child.kill('SIGTERM');
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
    return {
      skipped: false,
      escalated,
      exitCode: child.exitCode ?? null,
      signal: child.signalCode ?? null,
    };
  } finally {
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
