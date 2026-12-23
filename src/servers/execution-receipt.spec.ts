/* eslint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-chained-type-assertions */
import {
  type TrustedReceiptSpec,
  trustedExecutionReceipt,
} from '../../test/support/trusted-receipt-factory';
import { type ExecutionTicket, verifyExecutionReceipt } from './execution-receipt';

const ticketFor = (overrides: Partial<ExecutionTicket> = {}): ExecutionTicket =>
  Object.freeze({
    serverId: 'server-1',
    lane: 'console',
    generation: 3,
    ownerEpoch: 1,
    deadline: 1_000_000,
    signal: new AbortController().signal,
    ...overrides,
  });

describe('ExecutionReceipt', () => {
  it('verifies an opaque transport-produced receipt bound to ticket/server/generation/epoch/run/exec/sequence', async () => {
    const ticket = ticketFor();
    const receipt = await trustedExecutionReceipt(ticket, {
      phase: 'EXIT_CONFIRMED',
      runIdentity: '2026-01-01T00:00:00.000000000Z',
      execId: 'exec-1',
      exitCode: 0,
    });
    expect(verifyExecutionReceipt(receipt)).toMatchObject({
      ticket,
      serverId: 'server-1',
      generation: 3,
      ownerEpoch: 1,
      runIdentity: '2026-01-01T00:00:00.000000000Z',
      execId: 'exec-1',
      inspectionSequence: 1,
      phase: 'EXIT_CONFIRMED',
      startInvoked: true,
      exitCode: 0,
    });
    expect(Object.isFrozen(receipt)).toBe(true);
  });

  it('rejects plain objects, casts, clones, unknown-key copies, JSON round-trips, strings and booleans', async () => {
    const ticket = ticketFor();
    const valid = await trustedExecutionReceipt(ticket, {
      phase: 'EXIT_CONFIRMED',
      runIdentity: '2026-01-01T00:00:00.000000000Z',
      execId: 'exec-1',
      exitCode: 0,
    });
    const forged = Object.freeze({
      ticket,
      serverId: 'server-1',
      generation: 3,
      ownerEpoch: 1,
      runIdentity: '2026-01-01T00:00:00.000000000Z',
      execId: 'exec-1',
      inspectionSequence: 1,
      phase: 'EXIT_CONFIRMED',
      startInvoked: true,
      exitCode: 0,
    });
    const withExtraKey = Object.freeze({ ...forged, extra: 'cloned' });
    const withProto = Object.create(valid) as object;
    expect(verifyExecutionReceipt(valid)).not.toBeNull();
    expect(verifyExecutionReceipt(forged)).toBeNull();
    expect(verifyExecutionReceipt(withExtraKey)).toBeNull();
    expect(verifyExecutionReceipt({ ...valid })).toBeNull();
    expect(verifyExecutionReceipt(Object.assign({}, valid))).toBeNull();
    expect(verifyExecutionReceipt(withProto)).toBeNull();
    expect(verifyExecutionReceipt(JSON.parse(JSON.stringify(valid)))).toBeNull();
    expect(verifyExecutionReceipt(null)).toBeNull();
    expect(verifyExecutionReceipt('receipt')).toBeNull();
    expect(verifyExecutionReceipt(true)).toBeNull();
    expect(verifyExecutionReceipt(String(valid))).toBeNull();
  });

  it('owns the strictly increasing per-ticket inspection sequence and ignores caller-supplied values', async () => {
    const ticket = ticketFor();
    const forgedInput = {
      phase: 'EXIT_CONFIRMED',
      exitCode: 0,
      inspectionSequence: 99,
    } as TrustedReceiptSpec;
    const first = await trustedExecutionReceipt(ticket, forgedInput);
    const second = await trustedExecutionReceipt(ticket, {
      phase: 'EXIT_CONFIRMED',
      exitCode: 1,
    });
    expect(verifyExecutionReceipt(first)?.inspectionSequence).toBe(1);
    expect(verifyExecutionReceipt(second)?.inspectionSequence).toBe(2);
    expect(verifyExecutionReceipt(second)?.exitCode).toBe(1);
  });

  it('keeps phase invariants on transport-produced receipts', async () => {
    const unused = ticketFor({ generation: 1 });
    const neverInvoked = await trustedExecutionReceipt(unused, {
      phase: 'NEVER_INVOKED',
      runIdentity: null,
      execId: null,
    });
    expect(verifyExecutionReceipt(neverInvoked)).toMatchObject({
      phase: 'NEVER_INVOKED',
      startInvoked: false,
      exitCode: null,
      runIdentity: null,
      execId: null,
    });

    const unknown = ticketFor({ generation: 2 });
    const outcomeUnknown = await trustedExecutionReceipt(unknown, {
      phase: 'OUTCOME_UNKNOWN',
      runIdentity: '2026-01-01T00:00:00.000000000Z',
      execId: 'exec-1',
    });
    expect(verifyExecutionReceipt(outcomeUnknown)).toMatchObject({
      phase: 'OUTCOME_UNKNOWN',
      startInvoked: true,
      exitCode: null,
      runIdentity: '2026-01-01T00:00:00.000000000Z',
      execId: 'exec-1',
    });

    const exited = ticketFor({ generation: 3 });
    const exitConfirmed = await trustedExecutionReceipt(exited, {
      phase: 'EXIT_CONFIRMED',
      runIdentity: '2026-01-01T00:00:00.000000000Z',
      execId: 'exec-1',
      exitCode: 137,
    });
    expect(verifyExecutionReceipt(exitConfirmed)).toMatchObject({
      phase: 'EXIT_CONFIRMED',
      startInvoked: true,
      exitCode: 137,
      runIdentity: '2026-01-01T00:00:00.000000000Z',
      execId: 'exec-1',
    });
  });

  it('does not let a forged receipt mutate stored evidence', async () => {
    const receipt = await trustedExecutionReceipt(ticketFor(), {
      phase: 'EXIT_CONFIRMED',
      runIdentity: '2026-01-01T00:00:00.000000000Z',
      execId: 'exec-1',
      exitCode: 0,
    });
    try {
      // SAFETY: Runtime immutability guard test; the Object.freeze contract rejects these writes.
      (receipt as unknown as { phase: string }).phase = 'NEVER_INVOKED';
    } catch {
      // strict mode throws on frozen writes
    }
    expect(verifyExecutionReceipt(receipt)?.phase).toBe('EXIT_CONFIRMED');
  });
});
