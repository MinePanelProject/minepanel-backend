import { currentRequestId, runWithRequestId } from './request-context';

describe('request-context', () => {
  it('returns null outside an active request context', () => {
    expect(currentRequestId()).toBeNull();
  });

  it('exposes the request id synchronously and across async boundaries', async () => {
    const observed = await runWithRequestId('req-123', async () => {
      expect(currentRequestId()).toBe('req-123');
      await new Promise((resolve) => setImmediate(resolve));
      return currentRequestId();
    });

    expect(observed).toBe('req-123');
    expect(currentRequestId()).toBeNull();
  });

  it('supports nested contexts without leaking the outer value after scope exit', () => {
    runWithRequestId('outer', () => {
      expect(currentRequestId()).toBe('outer');
      runWithRequestId('inner', () => {
        expect(currentRequestId()).toBe('inner');
      });
      expect(currentRequestId()).toBe('outer');
    });
  });
});
