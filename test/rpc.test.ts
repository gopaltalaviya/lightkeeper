import { afterEach, describe, expect, it, vi } from 'vitest';
import { httpRequest } from '../src/rpc.ts';

afterEach(() => vi.unstubAllGlobals());

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

describe('JSON-RPC transport', () => {
  it('retries rate limits and server errors with backoff, then succeeds', async () => {
    const seq = [reply(429, {}), reply(503, {}), reply(200, { jsonrpc: '2.0', id: 1, result: '0x1' })];
    const fetchMock = vi.fn(async () => seq.shift()!);
    vi.stubGlobal('fetch', fetchMock);
    const waits: number[] = [];
    const req = httpRequest('http://rpc', { sleep: async (ms) => void waits.push(ms) });
    expect(await req('eth_chainId', [])).toBe('0x1');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(waits[1]).toBeGreaterThan(waits[0]);
  });

  it('gives up after the retry budget and reports the status', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply(429, {})));
    const req = httpRequest('http://rpc', { sleep: async () => {}, retries: 2 });
    await expect(req('eth_chainId', [])).rejects.toThrow(/HTTP 429/);
  });

  it('surfaces JSON-RPC errors with code and revert data, without retrying them', async () => {
    const fetchMock = vi.fn(async () => reply(200, { jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted', data: '0x08c379a0' } }));
    vi.stubGlobal('fetch', fetchMock);
    const req = httpRequest('http://rpc', { sleep: async () => {} });
    await expect(req('eth_call', [])).rejects.toMatchObject({ code: 3, data: '0x08c379a0' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
