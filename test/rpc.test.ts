import { afterEach, describe, expect, it, vi } from 'vitest';
import { httpRequest, parseRateLimit } from '../src/rpc.ts';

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

describe('JSON-RPC transport: rate limits', () => {
  const ok = () => reply(200, { jsonrpc: '2.0', id: 1, result: '0x1' });

  it('waits as long as Retry-After says (capped), not just the short backoff', async () => {
    const seq = [new Response('{}', { status: 429, headers: { 'retry-after': '20' } }), ok()];
    vi.stubGlobal('fetch', vi.fn(async () => seq.shift()!));
    const waits: number[] = [];
    const req = httpRequest('http://rpc', { sleep: async (ms) => void waits.push(ms) });
    expect(await req('eth_chainId', [])).toBe('0x1');
    expect(waits).toEqual([20_000]);
  });

  it('retries a rate limit reported as a JSON-RPC error (-32005 / "limit exceeded"), but no other JSON-RPC error', async () => {
    const seq = [reply(200, { jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'request limit exceeded' } }), ok()];
    const fetchMock = vi.fn(async () => seq.shift()!);
    vi.stubGlobal('fetch', fetchMock);
    const req = httpRequest('http://rpc', { sleep: async () => {} });
    expect(await req('eth_chainId', [])).toBe('0x1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not mistake a gas-limit rejection for a rate limit: no retry, code kept', async () => {
    const fetchMock = vi.fn(async () => reply(200, { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'gas limit exceeded' } }));
    vi.stubGlobal('fetch', fetchMock);
    const req = httpRequest('http://rpc', { sleep: async () => {} });
    await expect(req('eth_sendRawTransaction', ['0x'])).rejects.toMatchObject({ code: -32000 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('Retry-After: 0 still backs off (no burst of instant retries)', async () => {
    const seq = [new Response('{}', { status: 429, headers: { 'retry-after': '0' } }), new Response('{}', { status: 429, headers: { 'retry-after': '0' } }), ok()];
    vi.stubGlobal('fetch', vi.fn(async () => seq.shift()!));
    const waits: number[] = [];
    const req = httpRequest('http://rpc', { sleep: async (ms) => void waits.push(ms) });
    expect(await req('eth_chainId', [])).toBe('0x1');
    expect(waits).toEqual([500, 1000]);
  });

  it('by default rides out a limit window of about half a minute', async () => {
    let n = 0;
    vi.stubGlobal('fetch', vi.fn(async () => (++n <= 6 ? reply(429, {}) : ok())));
    const waits: number[] = [];
    const req = httpRequest('http://rpc', { sleep: async (ms) => void waits.push(ms) });
    expect(await req('eth_chainId', [])).toBe('0x1');
    expect(waits.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(30_000);
  });

  it('throttles on the client side: at most N requests per window', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok()));
    let t = 0;
    const waits: number[] = [];
    const req = httpRequest('http://rpc', { limit: { max: 2, windowMs: 1000 }, now: () => t, sleep: async (ms) => { waits.push(ms); t += ms; } });
    await req('a', []);
    t = 100;
    await req('b', []);
    t = 300;
    await req('c', []); // the window holds a (t=0) and b (t=100): wait until a leaves at t=1000
    expect(waits).toEqual([700]);
    expect(t).toBe(1000);
  });

  it('parses LK_RPC_LIMIT ("requests/seconds")', () => {
    expect(parseRateLimit('450/300')).toEqual({ max: 450, windowMs: 300_000 });
    expect(parseRateLimit(undefined)).toBeUndefined();
    expect(parseRateLimit('off')).toBeUndefined();
    expect(() => parseRateLimit('fast')).toThrow(/LK_RPC_LIMIT/);
    expect(() => parseRateLimit('0/10')).toThrow(/LK_RPC_LIMIT/);
  });
});

