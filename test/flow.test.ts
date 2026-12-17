import { describe, expect, it } from 'vitest';
import { keccak256, type Hex } from 'viem';
import { broadcast } from '../src/flow.ts';

const RAW = '0x53c0ffee' as Hex;

describe('broadcast', () => {
  it('treats a send error as success when the node already has the tx (first attempt landed)', async () => {
    const calls: string[] = [];
    const r = await broadcast(async (m) => {
      calls.push(m);
      if (m === 'eth_sendRawTransaction') throw new Error('already known');
      return { hash: keccak256(RAW) };
    }, RAW);
    expect(r).toEqual({ hash: keccak256(RAW), accepted: true });
    expect(calls).toEqual(['eth_sendRawTransaction', 'eth_getTransactionByHash']);
  });

  it('reports a real rejection with the node message and the would-be hash', async () => {
    const r = await broadcast(async (m) => {
      if (m === 'eth_sendRawTransaction') throw Object.assign(new Error('errcode 80004 INVALID_ACCOUNT_ADDRESS'), { code: -32000 });
      return null;
    }, RAW);
    expect(r.accepted).toBe(false);
    expect(r.error).toMatch(/80004/);
    expect(r.hash).toBe(keccak256(RAW));
  });
});

describe('broadcast when the lookup itself fails', () => {
  it('reports "unknown" rather than rejected, so callers keep waiting for a receipt', async () => {
    const r = await broadcast(async (m) => {
      throw new Error(m === 'eth_sendRawTransaction' ? 'connection reset' : 'rpc unavailable');
    }, RAW);
    expect(r).toMatchObject({ accepted: 'unknown', hash: keccak256(RAW) });
  });
});

describe('broadcast: only a node (JSON-RPC) error is a rejection', () => {
  it('a transport failure (no JSON-RPC code) is "unknown" even if the lookup finds nothing', async () => {
    const r = await broadcast(async (m) => {
      if (m === 'eth_sendRawTransaction') throw new Error('fetch failed after 4 retries (HTTP 429)');
      return null;
    }, RAW);
    expect(r.accepted).toBe('unknown');
  });
});

describe('broadcast: coded errors that do not mean "rejected"', () => {
  it('"already known" means the node has it', async () => {
    const r = await broadcast(async (m) => {
      if (m === 'eth_sendRawTransaction') throw Object.assign(new Error('already known'), { code: -32000 });
      return null;
    }, RAW);
    expect(r.accepted).toBe(true);
  });

  it('a coded rate limit is "unknown", not a rejection', async () => {
    const r = await broadcast(async (m) => {
      if (m === 'eth_sendRawTransaction') throw Object.assign(new Error('request limit exceeded'), { code: -32005 });
      return null;
    }, RAW);
    expect(r.accepted).toBe('unknown');
  });
});

describe('broadcast: which coded errors are final', () => {
  const answer = (message: string, code = -32000) =>
    broadcast(async (m) => {
      if (m === 'eth_sendRawTransaction') throw Object.assign(new Error(message), { code });
      return null;
    }, RAW);

  it('a gas limit above the block limit is a rejection, not a rate limit', async () => {
    for (const m of ['gas limit exceeded', 'exceeds block gas limit']) expect((await answer(m)).accepted, m).toBe(false);
  });
});
