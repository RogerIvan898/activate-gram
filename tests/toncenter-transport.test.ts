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
