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
      if (m === 'eth_sendRawTransaction') throw new Error('errcode 80004 INVALID_ACCOUNT_ADDRESS');
      return null;
    }, RAW);
    expect(r.accepted).toBe(false);
    expect(r.error).toMatch(/80004/);
    expect(r.hash).toBe(keccak256(RAW));
  });
});
