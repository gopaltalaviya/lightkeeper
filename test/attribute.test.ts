import { describe, expect, it } from 'vitest';
import type { Address, Hex } from 'viem';
import { lockedAt, reconcile, renderMarkdown, type RpcClient } from '../src/attribute.ts';

const REG: Address = '0x6971878d08a820dcd2ac83a879752788ade4f6c5';
const SP: Address = '0x78e4f60a08118f57b63f063bac296cc38a4ada66';
const A: Address = '0x00000000000000000000000000000000000000aa';
const B: Address = '0x00000000000000000000000000000000000000bb';
const C: Address = '0x00000000000000000000000000000000000000cc';
const APP: Address = '0x00000000000000000000000000000000000000dd';
const h = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const x = (n: bigint) => `0x${n.toString(16)}`;

interface FakeTx { from: Address; to: Address; type: string; payer?: Address; value: bigint; status: string; gas: bigint }

/**
 * Block 10 holds, in order: A sponsored ok (fee 100), A sponsored revert (fee 50), B self-paid
 * (fee 70) and C sponsored by the same shared sponsor (fee 30), which the caller does not ask about.
 */
function fake(opts: { lockedPrev?: bigint; lockedPost: bigint; registryLog?: boolean; noBlockReceipts?: boolean; extra?: FakeTx[] }): RpcClient {
  const more = Object.fromEntries((opts.extra ?? []).map((t, i) => [h(5 + i), t]));
  const txs: Record<string, FakeTx> = {
    ...more,
    [h(1)]: { from: A, to: APP, type: '0x53', payer: SP, value: 0n, status: '0x1', gas: 100n },
    [h(2)]: { from: A, to: APP, type: '0x53', payer: SP, value: 0n, status: '0x0', gas: 50n },
    [h(3)]: { from: B, to: APP, type: '0x2', value: 0n, status: '0x1', gas: 70n },
    [h(4)]: { from: C, to: APP, type: '0x53', payer: SP, value: 0n, status: '0x1', gas: 30n },
  };
  const order: string[] = [h(1), h(2), h(3), h(4), ...Object.keys(more)];
  const txJson = (hash: string) => {
    const t = txs[hash];
    return { hash, from: t.from, to: t.to, type: t.type, payer: t.payer, value: x(t.value), blockNumber: '0xa', transactionIndex: x(BigInt(order.indexOf(hash))) };
  };
  const receipt = (hash: string) => {
    const t = txs[hash];
    return { transactionHash: hash, blockNumber: '0xa', transactionIndex: x(BigInt(order.indexOf(hash))), status: t.status, gasUsed: x(t.gas), effectiveGasPrice: '0x1' };
  };
  return {
    async request({ method, params }) {
      const p = params as unknown[];
      switch (method) {
        case 'eth_getTransactionByHash':
          return txJson(p[0] as string);
        case 'eth_getTransactionReceipt':
          return receipt(p[0] as string);
        case 'eth_getBlockByNumber':
          return { number: p[0], transactions: order.map(txJson) };
        case 'eth_getBlockReceipts':
          if (opts.noBlockReceipts) throw new Error('method not found');
          return order.map(receipt);
        case 'eth_getLogs':
          return opts.registryLog
            ? [{ address: REG, topics: ['0x' + 'ee'.repeat(32), `0x${'0'.repeat(24)}${SP.slice(2)}`], data: '0x' }]
            : [];
        case 'eth_call':
          return x(p[1] === '0x9' ? (opts.lockedPrev ?? 1000n) : opts.lockedPost);
        case 'eth_getBalance': {
          const who = p[0] as Address;
          if (who === B) return p[1] === '0x9' ? x(500n) : x(430n); // B paid its own 70
          return '0x64'; // A and C unchanged: sponsored
        }
      }
      throw new Error(method);
    },
  };
}

describe('fee attribution', () => {
  it('reconciles sponsored fees, including reverts and other senders sharing the sponsor', async () => {
    // owed by the payer in block 10 = 100 + 50 (ours) + 30 (C's) = 180
    const r = await reconcile(fake({ lockedPost: 820n }), REG, [h(3), h(1), h(2)]);
    expect(r.txs.map((t) => t.index)).toEqual([0, 1, 2]);
    expect(r.txs[1].status).toBe('reverted');
    expect(r.txs[1].fee).toBe(50n); // a revert still costs the payer
    expect(r.blocks).toHaveLength(1);
    expect(r.blocks[0]).toMatchObject({ owed: 180n, ownOwed: 150n, expectedPost: 820n, observedDebit: 180n, verdict: 'match' });
    expect(r.blocks[0].otherTxs).toEqual([h(4)]);
    const a = r.senders.find((s) => s.sender === A)!;
    const b = r.senders.find((s) => s.sender === B)!;
    expect(a.verdict).toBe('sender paid no gas');
    expect(b.verdict).toBe('sender paid gas');
    const md = renderMarkdown(r, { [h(2)]: 'A: revert consumes quota' });
    expect(md).toContain('A: revert consumes quota');
    expect(md).toContain('1 other');
  });

  it('flags a settlement that does not match the obligation', async () => {
    const r = await reconcile(fake({ lockedPost: 900n }), REG, [h(1), h(2)]);
    expect(r.blocks[0].verdict).toBe('mismatch');
  });

  it('applies charged = min(owed, L_prev, L_final): an underfunded vault is a shortfall, not a mismatch', async () => {
    const r = await reconcile(fake({ lockedPrev: 100n, lockedPost: 0n }), REG, [h(1)]);
    expect(r.blocks[0]).toMatchObject({ owed: 180n, expectedPost: 0n, verdict: 'shortfall' });
  });

  it('does not certify a block in which the vault itself was written', async () => {
    const r = await reconcile(fake({ lockedPost: 5000n, registryLog: true }), REG, [h(1)]);
    expect(r.blocks[0].verdict).toBe('vault-write-in-block');
  });

  it('falls back to per-tx receipts when eth_getBlockReceipts is unavailable', async () => {
    const r = await reconcile(fake({ lockedPost: 820n, noBlockReceipts: true }), REG, [h(1)]);
    expect(r.blocks[0].verdict).toBe('match');
  });

  it('explains clearly when the RPC exposes neither the payer field nor the raw tx', async () => {
    const rpc: RpcClient = {
      async request({ method }) {
        if (method === 'eth_getTransactionByHash') return { hash: h(9), from: A, to: APP, type: '0x53', value: '0x0' };
        if (method === 'eth_getTransactionReceipt') return { blockNumber: '0xa', transactionIndex: '0x0', status: '0x1', gasUsed: '0x1', effectiveGasPrice: '0x1' };
        if (method === 'eth_getRawTransactionByHash') throw new Error('method error; invalid method');
        throw new Error(method);
      },
    };
    await expect(reconcile(rpc, REG, [h(9)])).rejects.toThrow(/no payer field and no raw transaction/);
  });

  it('recognises a sponsored-type tx whose gas the sender paid (rejected sponsorship that was still included)', async () => {
    const base = fake({ lockedPost: 820n });
    const rpc: RpcClient = {
      async request(a) {
        const p = a.params as string[];
        // A's balance fell by its two fees (150): the sponsor did not cover them
        if (a.method === 'eth_getBalance' && p[0] === A) return p[1] === '0x9' ? x(1000n) : x(850n);
        return base.request(a);
      },
    };
    const r = await reconcile(rpc, REG, [h(1), h(2)]);
    expect(r.senders.find((s) => s.sender === A)!.verdict).toBe('sender paid gas (sponsorship not applied)');
  });

  it('a sponsor decline (status 0, the sender paid exactly that fee) is not owed by the payer', async () => {
    // A's reverted tx (fee 50) was declined in willPay: A paid it, the vault owes only 100 + 30
    const base = fake({ lockedPost: 870n });
    const rpc: RpcClient = {
      async request(a) {
        const p = a.params as string[];
        if (a.method === 'eth_getBalance' && p[0] === A) return p[1] === '0x9' ? x(1000n) : x(950n);
        return base.request(a);
      },
    };
    const r = await reconcile(rpc, REG, [h(1), h(2)]);
    expect(r.txs.find((t) => t.hash === h(2))!.declined).toBe(true);
    expect(r.txs.find((t) => t.hash === h(1))!.declined).toBeFalsy();
    expect(r.blocks[0]).toMatchObject({ owed: 130n, ownOwed: 100n, verdict: 'match' });
    expect(r.senders.find((s) => s.sender === A)!).toMatchObject({ expectedDelta: -50n, verdict: 'sender paid the gas of the declined request only' });
    expect(renderMarkdown(r)).toMatch(/declined: sender paid/);
  });

  describe('one sender with a decline and an app revert in the same block', () => {
    const aLoses = (base: RpcClient, loss: bigint): RpcClient => ({
      async request(a) {
        const p = a.params as string[];
        if (a.method === 'eth_getBalance' && p[0] === A) return p[1] === '0x9' ? x(1000n) : x(1000n - loss);
        return base.request(a);
      },
    });

    it('splits them when only one set of failed txs adds up to what the sender paid', async () => {
      // A: h(2) app revert (fee 50, vault pays) and h(5) declined (fee 20, A pays). Vault owes 100 + 50 + 30.
      const extra = [{ from: A, to: APP, type: '0x53', payer: SP, value: 0n, status: '0x0', gas: 20n }];
      const r = await reconcile(aLoses(fake({ lockedPost: 820n, extra }), 20n), REG, [h(1), h(2), h(5)]);
      expect(r.txs.find((t) => t.hash === h(5))!.declined).toBe(true);
      expect(r.txs.find((t) => t.hash === h(2))!.declined).toBeFalsy();
      expect(r.blocks[0]).toMatchObject({ owed: 180n, verdict: 'match' });
      expect(r.senders.find((s) => s.sender === A)!).toMatchObject({ balanceDelta: -20n, expectedDelta: -20n });
    });

    it('marks none when two sets fit (equal fees): it does not pick one', async () => {
      const extra = [{ from: A, to: APP, type: '0x53', payer: SP, value: 0n, status: '0x0', gas: 50n }];
      const r = await reconcile(aLoses(fake({ lockedPost: 820n, extra }), 50n), REG, [h(1), h(2), h(5)]);
      expect(r.txs.some((t) => t.declined)).toBe(false);
      expect(r.senders.find((s) => s.sender === A)!.verdict).toBe('other activity');
    });
  });
});

describe('lockedAt', () => {
  it('reads an empty eth_call result (registry not deployed yet at that block) as 0 locked', async () => {
    const rpc: RpcClient = { request: async () => '0x' };
    expect(await lockedAt(rpc, '0x6971878d08a820dcd2ac83a879752788ade4f6c5', '0x0000000000000000000000000000000000000001', 0n)).toBe(0n);
  });
});

