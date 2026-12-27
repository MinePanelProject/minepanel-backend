/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */

import { ExtensionsMaintenanceError } from './extensions-maintenance';
import {
  countExtensionsDrainRemaining,
  type ExtensionsDrainEffectOutcome,
  type ExtensionsDrainWatchdogSummary,
  runExtensionsDurableDrain,
  selectExtensionsDrainCandidates,
} from './extensions-maintenance-runner';

const OPERATION_A = '22222222-2222-4222-8222-222222222221';
const OPERATION_B = '22222222-2222-4222-8222-222222222222';
const OPERATION_C = '22222222-2222-4222-8222-222222222223';

interface DrainDbDouble {
  readonly execute: jest.Mock;
}

const dbDouble = (responses: Array<unknown>): DrainDbDouble => {
  const execute = jest.fn();
  for (const response of responses) {
    if (response instanceof Error) execute.mockRejectedValueOnce(response);
    else execute.mockResolvedValueOnce(response);
  }
  return { execute };
};

const watchdogOf = (
  summary: ExtensionsDrainWatchdogSummary = { examined: 0, failed: 0, ambiguous: 0 },
) => ({ runWatchdog: jest.fn(async () => summary) });

const effectOf = (outcomes: readonly ExtensionsDrainEffectOutcome[]) => {
  const queue = [...outcomes];
  return {
    executeOperation: jest.fn(
      async (operationId: string): Promise<ExtensionsDrainEffectOutcome> => {
        const next = queue.shift();
        if (next === undefined) throw new Error(`unexpected operation ${operationId}`);
        return next;
      },
    ),
  };
};

const drainDeps = (
  db: DrainDbDouble,
  worker: ReturnType<typeof watchdogOf>,
  effect: ReturnType<typeof effectOf>,
  limit: number,
) => {
  // SAFETY: the double exposes only the Drizzle execute method the drain selection uses.
  const dbValue = db as never;
  return { db: dbValue, worker, effect, limit };
};

describe('extensions durable drain pass', () => {
  it('claims each resumable candidate once, then runs the bounded watchdog', async () => {
    const db = dbDouble([
      [{ id: OPERATION_A }, { id: OPERATION_B }, { id: OPERATION_C }],
      [{ count: 1 }],
    ]);
    const worker = watchdogOf({ examined: 2, failed: 1, ambiguous: 1 });
    const effect = effectOf([
      { ok: true, operationId: OPERATION_A, state: 'SUCCEEDED' },
      {
        ok: false,
        operationId: OPERATION_B,
        stage: 'recheck',
        refusal: 'TARGET_BUSY',
        state: 'FAILED',
      },
      {
        ok: false,
        operationId: OPERATION_C,
        stage: 'verify',
        refusal: 'INVENTORY_MISMATCH',
        state: 'AMBIGUOUS',
      },
    ]);
    const result = await runExtensionsDurableDrain(drainDeps(db, worker, effect, 3));
    expect(worker.runWatchdog).toHaveBeenCalledWith(3);
    expect(worker.runWatchdog.mock.invocationCallOrder[0]).toBeGreaterThan(
      effect.executeOperation.mock.invocationCallOrder[0] ?? 0,
    );
    expect(effect.executeOperation.mock.calls).toEqual([
      [OPERATION_A],
      [OPERATION_B],
      [OPERATION_C],
    ]);
    expect(result).toMatchObject({
      ok: true,
      verb: 'drain',
      examined: 3,
      succeeded: 1,
      failed: 1,
      ambiguous: 1,
      refused: 0,
      remaining: 1,
      watchdog: { examined: 2, failed: 1, ambiguous: 1 },
    });
    expect(result.results).toEqual([
      { operationId: OPERATION_A, ok: true, state: 'SUCCEEDED', stage: null, refusal: null },
      {
        operationId: OPERATION_B,
        ok: false,
        state: 'FAILED',
        stage: 'recheck',
        refusal: 'TARGET_BUSY',
      },
      {
        operationId: OPERATION_C,
        ok: false,
        state: 'AMBIGUOUS',
        stage: 'verify',
        refusal: 'INVENTORY_MISMATCH',
      },
    ]);
    expect(JSON.stringify(result)).not.toMatch(/sha256|digest|bytes|path|token/i);
  });

  it('clamps the batch to the documented bound before watchdog and selection', async () => {
    const db = dbDouble([[{ id: OPERATION_A }], [{ count: 0 }]]);
    const worker = watchdogOf();
    const effect = effectOf([{ ok: true, operationId: OPERATION_A, state: 'SUCCEEDED' }]);
    await runExtensionsDurableDrain(drainDeps(db, worker, effect, 99));
    expect(worker.runWatchdog).toHaveBeenCalledWith(16);
  });

  it('stops the pass when the host lane or drain gate refuses further claims', async () => {
    const db = dbDouble([[{ id: OPERATION_A }, { id: OPERATION_B }], [{ count: 2 }]]);
    const worker = watchdogOf();
    const effect = effectOf([
      { ok: false, operationId: OPERATION_A, stage: 'claim', refusal: 'WORKER_LANE', state: null },
    ]);
    const result = await runExtensionsDurableDrain(drainDeps(db, worker, effect, 2));
    expect(effect.executeOperation).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ examined: 1, succeeded: 0, refused: 1, remaining: 2 });
    expect(result.results[0]?.refusal).toBe('WORKER_LANE');
  });

  it('continues past a stale-lease refusal so another server can still be drained', async () => {
    const db = dbDouble([[{ id: OPERATION_A }, { id: OPERATION_B }], [{ count: 0 }]]);
    const worker = watchdogOf();
    const effect = effectOf([
      {
        ok: false,
        operationId: OPERATION_A,
        stage: 'claim',
        refusal: 'OPERATION_STALE',
        state: null,
      },
      { ok: true, operationId: OPERATION_B, state: 'SUCCEEDED' },
    ]);
    const result = await runExtensionsDurableDrain(drainDeps(db, worker, effect, 2));
    expect(effect.executeOperation).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ examined: 2, succeeded: 1, refused: 1, remaining: 0 });
  });

  it('refuses typed DATABASE_UNAVAILABLE when selection or counting fails', async () => {
    const worker = watchdogOf();
    const failingSelection = dbDouble([new Error('db down')]);
    await expect(
      runExtensionsDurableDrain(drainDeps(failingSelection, worker, effectOf([]), 4)),
    ).rejects.toMatchObject({ refusal: 'DATABASE_UNAVAILABLE' });
    const failingCount = dbDouble([[{ id: OPERATION_A }], new Error('db down')]);
    const effect = effectOf([{ ok: true, operationId: OPERATION_A, state: 'SUCCEEDED' }]);
    let caught: ExtensionsMaintenanceError | null = null;
    try {
      await runExtensionsDurableDrain(drainDeps(failingCount, worker, effect, 1));
    } catch (error) {
      if (error instanceof ExtensionsMaintenanceError) caught = error;
    }
    expect(caught?.refusal).toBe('DATABASE_UNAVAILABLE');
  });

  it('returns candidate ids and remaining count through the bounded queries', async () => {
    const candidates = dbDouble([[{ id: OPERATION_A }, { id: OPERATION_B }]]);
    // SAFETY: the double exposes only the Drizzle execute method the queries use.
    expect(await selectExtensionsDrainCandidates(candidates as never, 2)).toEqual([
      OPERATION_A,
      OPERATION_B,
    ]);
    const remaining = dbDouble([[{ count: 5 }]]);
    // SAFETY: the double exposes only the Drizzle execute method the queries use.
    expect(await countExtensionsDrainRemaining(remaining as never)).toBe(5);
    const empty = dbDouble([[]]);
    // SAFETY: the double exposes only the Drizzle execute method the queries use.
    expect(await selectExtensionsDrainCandidates(empty as never, 0)).toEqual([]);
  });
});
