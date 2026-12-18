import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestContext {
  requestId: string;
}

const requestContextStorage = new AsyncLocalStorage<RequestContext>();

export const runWithRequestId = <T>(requestId: string, callback: () => T): T =>
  requestContextStorage.run({ requestId }, callback);

export const currentRequestId = (): string | null =>
  requestContextStorage.getStore()?.requestId ?? null;
