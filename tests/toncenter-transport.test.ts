import { expect, test } from 'vitest';
import axios, { AxiosError, type AxiosAdapter } from 'axios';
import { tonCenterTransport } from '../src/activation/toncenter-transport.js';

test('concurrent SDK reads are paced and retry after a shared 429 cooldown', async () => {
  const calls: { method: string; time: number }[] = [];
  const dispatch: AxiosAdapter = async config => {
    calls.push({ method: JSON.parse(config.data).method, time: Date.now() });
    const response = { config, status: 200, statusText: 'OK', data: {}, headers: {} };
    if (calls.length === 1) {
      throw new AxiosError('limited', 'ERR_BAD_REQUEST', config, undefined,
        { ...response, status: 429, headers: { 'retry-after': '2.1' } });
    }
    return response;
  };
  const client = axios.create({ adapter: tonCenterTransport(dispatch, 40) });
  await Promise.all(['getAddressInformation', 'runGetMethod'].map(method => client.post('/', { method })));
  expect(calls.map(call => call.method)).toEqual(['getAddressInformation', 'runGetMethod', 'getAddressInformation']);
  expect(calls[1]!.time - calls[0]!.time).toBeGreaterThanOrEqual(2090);
  expect(calls[2]!.time - calls[1]!.time).toBeGreaterThanOrEqual(35);
});

test('a rate-limited broadcast is not resubmitted', async () => {
  let broadcasts = 0;
  const client = axios.create({ adapter: tonCenterTransport(async config => {
    broadcasts++;
    throw new AxiosError('limited', 'ERR_BAD_REQUEST', config, undefined,
      { config, status: 429, statusText: 'Too Many Requests', headers: {}, data: {} });
  }) });
  await expect(client.post('/', { method: 'sendBoc' })).rejects.toThrow('limited');
  expect(broadcasts).toBe(1);
});

test.each(['EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT', 542, 503])('temporary %s retries reads only', async failure => {
  const calls: string[] = [];
  const dispatch: AxiosAdapter = async config => {
    const method = JSON.parse(config.data).method;
    calls.push(method);
    const response = { config, data: {}, status: 200, statusText: 'OK', headers: {} };
    if (calls.length === 2) return response;
    if (typeof failure === 'string') throw new AxiosError('offline', failure, config);
    throw new AxiosError('offline', 'ERR_BAD_RESPONSE', config, undefined, { ...response, status: failure });
  };
  const client = axios.create({ adapter: tonCenterTransport(dispatch, 1) });
  await client.post('/', { method: 'getAddressInformation' });
  await expect(client.post('/', { method: 'sendBoc' })).rejects.toThrow('offline');
  expect(calls).toEqual(['getAddressInformation', 'getAddressInformation', 'sendBoc']);
});

test.each([[403, 1], [502, 3], [429, 1]])('bounds attempts for HTTP %i and respects long cooldowns', async (status, expected) => {
  let calls = 0;
  const client = axios.create({ adapter: tonCenterTransport(async config => {
    calls++;
    const headers = status === 429 ? { 'retry-after': '60' } : {};
    throw new AxiosError('failed', 'ERR_BAD_RESPONSE', config, undefined,
      { config, status, statusText: 'failed', headers, data: {} });
  }, 1) });
  await expect(client.post('/', { method: 'getTransactions' })).rejects.toThrow('failed');
  expect(calls).toBe(expected);
  if (status === 429) {
    await expect(client.post('/', { method: 'runGetMethod' })).rejects.toThrow('rate limit');
    expect(calls).toBe(1);
  }
});
