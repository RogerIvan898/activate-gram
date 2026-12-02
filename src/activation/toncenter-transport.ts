import { setTimeout as sleep } from 'node:timers/promises';
import axios, { type AxiosAdapter } from 'axios';
import { logger } from '../utils/logger.js';

const reads = new Set(['getAddressInformation', 'getTransactions', 'runGetMethod']);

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
          if (axios.isAxiosError(error) && error.response?.status === 429) {
            const delayMs = retryDelay(error.response.headers['retry-after'], Math.max(intervalMs, 1000) * 2 ** attempt);
            nextRequest = Date.now() + delayMs;
            logger.warn({ rpcMethod: method, attempt, delayMs }, 'TON Center 429: общая пауза перед следующим RPC-запросом');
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
        if (!reads.has(method) || attempt >= 3 || !axios.isAxiosError(error) || error.response?.status !== 429) throw error;
      }
    }
  };
}
