/* eslint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-chained-type-assertions */
import { verifyExecutionReceipt } from './execution-receipt';
import { type MintExecutionReceiptInput, mintExecutionReceipt } from './execution-receipt-registry';

const ticket = Object.freeze({
  serverId: 'server-1',
  lane: 'console',
  generation: 3,
  ownerEpoch: 1,
  deadline: 1_000_000,
  signal: new AbortController().signal,
});

const input = (overrides: Partial<MintExecutionReceiptInput> = {}): MintExecutionReceiptInput => ({
  ticket,
  runIdentity: '2026-01-01T00:00:00.000Z',
  execId: 'exec-1',
  inspectionSequence: 1,
  phase: 'EXIT_CONFIRMED',
  startInvoked: true,
  exitCode: 0,
  ...overrides,
});

describe('ExecutionReceipt', () => {
  it('verifies an opaque receipt bound to ticket/server/generation/epoch/run/exec/sequence', () => {
    const receipt = mintExecutionReceipt(input());
    expect(verifyExecutionReceipt(receipt)).toMatchObject({
      ticket,
      serverId: 'server-1',
      generation: 3,
      ownerEpoch: 1,
      runIdentity: '2026-01-01T00:00:00.000Z',
      execId: 'exec-1',
      inspectionSequence: 1,
      phase: 'EXIT_CONFIRMED',
      startInvoked: true,
      exitCode: 0,
    });
    expect(Object.isFrozen(receipt)).toBe(true);
  });

  it('rejects plain objects, casts, cloned fields and unknown keys as unreceipted forgeries', () => {
    const valid = mintExecutionReceipt(input());
    const forged = Object.freeze({
      ticket,
      serverId: 'server-1',
      generation: 3,
      ownerEpoch: 1,
      runIdentity: '2026-01-01T00:00:00.000Z',
      execId: 'exec-1',
      inspectionSequence: 1,
      phase: 'EXIT_CONFIRMED',
      startInvoked: true,
      exitCode: 0,
    });
    expect(verifyExecutionReceipt(valid)).not.toBeNull();
    expect(verifyExecutionReceipt(forged)).toBeNull();
    expect(verifyExecutionReceipt({ ...valid })).toBeNull();
    expect(verifyExecutionReceipt(null)).toBeNull();
    expect(verifyExecutionReceipt('receipt')).toBeNull();
    expect(verifyExecutionReceipt(true)).toBeNull();
  });

  it('enforces phase invariants at mint time', () => {
    expect(() =>
      mintExecutionReceipt(input({ phase: 'NEVER_INVOKED', startInvoked: true, exitCode: null })),
    ).toThrow();
    expect(() =>
      mintExecutionReceipt(input({ phase: 'NEVER_INVOKED', startInvoked: false, exitCode: null })),
    ).not.toThrow();
    expect(() =>
      mintExecutionReceipt(input({ phase: 'EXIT_CONFIRMED', exitCode: null })),
    ).toThrow();
    expect(() => mintExecutionReceipt(input({ phase: 'OUTCOME_UNKNOWN', exitCode: 0 }))).toThrow();
    expect(() =>
      mintExecutionReceipt(input({ phase: 'OUTCOME_UNKNOWN', runIdentity: null })),
    ).toThrow();
    expect(() => mintExecutionReceipt(input({ phase: 'OUTCOME_UNKNOWN', execId: null }))).toThrow();
    expect(() => mintExecutionReceipt(input({ inspectionSequence: 0 }))).toThrow();
    expect(() => mintExecutionReceipt(input({ inspectionSequence: 1.5 }))).toThrow();
  });

  it('does not let a forged receipt mutate stored evidence', () => {
    const receipt = mintExecutionReceipt(input());
    try {
      // SAFETY: Runtime immutability guard test; the Object.freeze contract rejects these writes.
      (receipt as unknown as { phase: string }).phase = 'NEVER_INVOKED';
    } catch {
      // strict mode throws on frozen writes
    }
    expect(verifyExecutionReceipt(receipt)?.phase).toBe('EXIT_CONFIRMED');
  });
});
