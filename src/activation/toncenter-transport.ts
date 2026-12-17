import { setTimeout as sleep } from 'node:timers/promises';
import axios, { type AxiosAdapter } from 'axios';
import { logger } from '../utils/logger.js';

const reads = new Set(['getAddressInformation', 'getTransactions', 'runGetMethod']);
const networkErrors = new Set(['EAI_AGAIN', 'ETIMEDOUT', 'ECONNABORTED', 'ECONNRESET', 'EPIPE', 'ECONNREFUSED']);

export function isTransientTonError(error: unknown): boolean {
  if (!axios.isAxiosError(error)) return false;
  const status = error.response?.status;
  if (status !== undefined) return status === 429 || status === 408 || (status >= 500 && status < 600);
  return networkErrors.has(error.code ?? '');
}

function retryDelay(header: unknown, fallback: number): number {
  if (typeof header !== 'string' && typeof header !== 'number') return fallback;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(String(header)) - Date.now();
  return Number.isFinite(ms) ? Math.max(fallback, ms) : fallback;
}

// Queue individual HTTP calls, including RPCs issued internally by opened contracts.
export function tonCenterTransport(
  dispatch: AxiosAdapter = axios.getAdapter(axios.defaults.adapter!),
  intervalMs = 2200,
): AxiosAdapter {
  let tail = Promise.resolve();
  let nextRequest = 0;

  return async config => {
    const method: string = JSON.parse(config.data).method;
    for (let attempt = 1; ; attempt++) {
      const request = tail.then(async () => {
        const wait = nextRequest - Date.now();
        // Do not hold a worker or a signed message through a long server cooldown.
        if (wait > 15_000) throw new Error('TON Center rate limit: retry after ' + Math.ceil(wait / 1000) + 's');
        if (wait > 0) await sleep(wait);
        try {
          return await dispatch(config);
        } catch (error) {
          if (axios.isAxiosError(error) && isTransientTonError(error)) {
            const limited = error.response?.status === 429;
            const baseDelay = limited ? Math.max(intervalMs, 1000) * 2 : intervalMs;
            const delayMs = retryDelay(error.response?.headers['retry-after'], baseDelay * 2 ** (attempt - 1));
            nextRequest = Date.now() + delayMs;
            logger.warn({ rpcMethod: method, attempt, delayMs, error },
              limited ? 'TON Center 429: общая пауза перед следующим RPC-запросом' : 'Временная ошибка связи с TON Center');
          }
          throw error;
        } finally {
          nextRequest = Math.max(nextRequest, Date.now() + intervalMs);
        }
      });
      tail = request.then(() => {}, () => {});
      try {
        return await request;
      } catch (error) {
        if (!reads.has(method) || attempt >= 3 || !isTransientTonError(error) || nextRequest - Date.now() > 15_000) throw error;
      }
    }
  };
}
