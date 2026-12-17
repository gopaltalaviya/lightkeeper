import { afterEach, describe, expect, it, vi } from 'vitest';
import { httpRequest, parseRateLimit, preflightClient } from '../src/rpc.ts';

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

  it('a mistyped RPC url is an error at once, not a network problem to retry, and is not repeated (it may hold a key)', async () => {
    const fetchMock = vi.fn(async () => ok());
    vi.stubGlobal('fetch', fetchMock);
    const waits: number[] = [];
    for (const url of ['my-secret-key', 'ftp://host/my-secret-key', '']) {
      const e = await httpRequest(url, { sleep: async (ms) => void waits.push(ms) })('eth_chainId', []).then(() => undefined, (x: Error) => x);
      expect(e?.message, url).toMatch(/RPC URL is not a valid http\(s\) address/);
      expect(e?.message).not.toContain('my-secret-key');
    }
    expect(waits).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a user name or password in the RPC url (fetch would repeat the whole url in its error)', async () => {
    for (const url of ['https://user:my-secret-key@host.invalid', 'https://my-secret-key@host.invalid/x']) {
      const e = await httpRequest(url, { retries: 0, sleep: async () => {} })('eth_chainId', []).then(() => undefined, (x: Error) => x);
      expect(e?.message).toMatch(/user name or password/);
      expect(e?.message).not.toContain('my-secret-key');
    }
  });

  it('retries the Atlantic RPC\'s own per-second limit (-32011, with a trace id as data)', async () => {
    const limited = { jsonrpc: '2.0', id: 1, error: { code: -32011, message: 'cu limit exceeded; Request too fast per second.', data: { traceId: 'ab' } } };
    const seq = [reply(200, limited), reply(429, limited), ok()];
    vi.stubGlobal('fetch', vi.fn(async () => seq.shift()!));
    expect(await httpRequest('http://rpc', { sleep: async () => {} })('eth_chainId', [])).toBe('0x1');
  });

  it('a revert whose reason mentions a rate limit is a revert: no retry, data kept', async () => {
    const fetchMock = vi.fn(async () => reply(200, { jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted: rate limit', data: '0x08c379a0' } }));
    vi.stubGlobal('fetch', fetchMock);
    const req = httpRequest('http://rpc', { sleep: async () => {} });
    await expect(req('eth_call', [])).rejects.toMatchObject({ code: 3, data: '0x08c379a0' });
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


describe('preflightClient', () => {
  const A = '0x00000000000000000000000000000000000000a1' as const;
  const B = '0x00000000000000000000000000000000000000b2' as const;
  const record = () => {
    const calls: { method: string; params: unknown[] }[] = [];
    const req = async (method: string, params: unknown[]) => {
      calls.push({ method, params });
      return method === 'eth_getBlockByNumber' ? { baseFeePerGas: '0x3b9aca00', number: '0x64' } : '0x01';
    };
    return { calls, client: preflightClient(req) };
  };
  const priced = { gasPrice: 1_500_000_000n, gas: 30_000_000n, stateOverride: [{ address: A, balance: 10n ** 18n }], blockNumber: 100n };

  it('sends gasPrice, gas, the pinned block and a balance state override on a priced eth_call', async () => {
    const { calls, client } = record();
    await client.call({ account: A, to: B, data: '0x12', ...priced });
    expect(calls[0]).toEqual({
      method: 'eth_call',
      params: [{ from: A, to: B, data: '0x12', gasPrice: '0x59682f00', gas: '0x1c9c380' }, '0x64', { [A]: { balance: '0xde0b6b3a7640000' } }],
    });
  });

  it('prices eth_estimateGas the same way', async () => {
    const { calls, client } = record();
    await client.estimateGas({ account: A, to: B, data: '0x12', value: 0n, ...priced });
    expect(calls[0].params).toEqual([{ from: A, to: B, data: '0x12', value: '0x0', gasPrice: '0x59682f00', gas: '0x1c9c380' }, '0x64', { [A]: { balance: '0xde0b6b3a7640000' } }]);
  });

  it('keeps the plain forms when unpriced', async () => {
    const { calls, client } = record();
    await client.call({ account: A, to: B, data: '0x12' });
    await client.estimateGas({ account: A, to: B, data: '0x12', value: 0n });
    expect(calls[0].params).toEqual([{ from: A, to: B, data: '0x12' }, 'latest']);
    expect(calls[1].params).toEqual([{ from: A, to: B, data: '0x12', value: '0x0' }]);
  });

  it('reads the block number with the base fee', async () => {
    const { client } = record();
    expect(await client.getBlock()).toEqual({ baseFeePerGas: 1_000_000_000n, number: 100n });
  });
});
