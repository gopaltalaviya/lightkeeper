import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, keccak256, toHex, type Address, type Hex } from 'viem';
import type { RpcClient } from '../src/attribute.ts';
import { findSponsoredTxs, renderReport, spendReport } from '../src/report.ts';

const REG: Address = '0x6971878d08a820dcd2ac83a879752788ade4f6c5';
const SP: Address = '0x78e4f60a08118f57b63f063bac296cc38a4ada66';
const OTHER: Address = '0x00000000000000000000000000000000000000ee';
const A: Address = '0x00000000000000000000000000000000000000aa';
const B: Address = '0x00000000000000000000000000000000000000bb';
const C: Address = '0x00000000000000000000000000000000000000cc';
const APP: Address = '0x00000000000000000000000000000000000000dd';
const h = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const x = (n: bigint) => `0x${n.toString(16)}`;
const SPONSORED = keccak256(toHex('Sponsored(address,address,bytes4,uint8,uint256)'));

interface FakeTx { from: Address; to: Address; type: string; payer?: Address; status: string; gas: bigint }

/**
 * Block 10: A sponsored ok (fee 100), A sponsored but declined (fee 50, A paid it), B self-paid (70),
 * C sponsored ok (30), and D's tx sponsored by another payer (40). Fees use effectiveGasPrice 1.
 * The vault of SP falls by 130 in block 10 (100 + 30). Block 11 is empty.
 */
function fake(o: { lockedPost?: bigint; calls?: string[] } = {}): RpcClient {
  const txs: Record<string, FakeTx> = {
    [h(1)]: { from: A, to: APP, type: '0x53', payer: SP, status: '0x1', gas: 100n },
    [h(2)]: { from: A, to: APP, type: '0x53', payer: SP, status: '0x0', gas: 50n },
    [h(3)]: { from: B, to: APP, type: '0x2', status: '0x1', gas: 70n },
    [h(4)]: { from: C, to: APP, type: '0x53', payer: SP, status: '0x1', gas: 30n },
    [h(5)]: { from: C, to: APP, type: '0x53', payer: OTHER, status: '0x1', gas: 40n },
  };
  const order = Object.keys(txs);
  const txJson = (hash: string) => {
    const t = txs[hash];
    return { hash, from: t.from, to: t.to, type: t.type, payer: t.payer, value: '0x0', blockNumber: '0xa', transactionIndex: x(BigInt(order.indexOf(hash))) };
  };
  const receipt = (hash: string) => {
    const t = txs[hash];
    return { transactionHash: hash, blockNumber: '0xa', transactionIndex: x(BigInt(order.indexOf(hash))), status: t.status, gasUsed: x(t.gas), effectiveGasPrice: '0x1' };
  };
  return {
    async request({ method, params }) {
      const p = params as unknown[];
      o.calls?.push(method);
      switch (method) {
        case 'eth_getTransactionByHash':
          return txJson(p[0] as string);
        case 'eth_getTransactionReceipt':
          return receipt(p[0] as string);
        case 'eth_getBlockByNumber':
          return p[0] === '0xa' ? { number: '0xa', transactions: order.map(txJson) } : { number: p[0], transactions: [] };
        case 'eth_getBlockReceipts':
          return order.map(receipt);
        case 'eth_getLogs': {
          const f = p[0] as { address: string; topics?: string[] };
          if (f.address.toLowerCase() !== SP || f.topics?.[0] !== SPONSORED) return [];
          // Sponsored(sender indexed, to indexed, bytes4 selector, uint8 path, uint256 worstCaseWei)
          const ev = (hash: Hex, sender: Address, worst: bigint) => ({
            transactionHash: hash,
            blockNumber: '0xa',
            topics: [SPONSORED, `0x${'0'.repeat(24)}${sender.slice(2)}`, `0x${'0'.repeat(24)}${APP.slice(2)}`],
            data: encodeAbiParameters([{ type: 'bytes4' }, { type: 'uint8' }, { type: 'uint256' }], ['0x6057361d', 0, worst]),
          });
          return [ev(h(1), A, 1000n), ev(h(4), C, 400n)];
        }
        case 'eth_call':
          return x(p[1] === '0x9' ? 1000n : (o.lockedPost ?? 870n));
        case 'eth_getBalance': {
          const who = p[0] as Address;
          if (who === A) return p[1] === '0x9' ? x(500n) : x(450n); // A paid the declined tx's 50
          if (who === B) return p[1] === '0x9' ? x(500n) : x(430n); // B paid its own 70
          return '0x64';
        }
      }
      throw new Error(method);
    },
  };
}

describe('finding the sponsor\'s transactions', () => {
  it('from Sponsored events (GuardedSponsor), with the reservation each approval made', async () => {
    const f = await findSponsoredTxs(fake(), SP, { from: 10n, to: 11n, source: 'events' });
    expect(f.hashes).toEqual([h(1), h(4)]);
    expect(f.reserved.get(h(1).toLowerCase())).toBe(1000n);
  });

  it('by scanning blocks (any sponsor): every 0x53 tx naming the sponsor as payer, declined ones included', async () => {
    const f = await findSponsoredTxs(fake(), SP, { from: 10n, to: 11n, source: 'scan' });
    expect(f.hashes).toEqual([h(1), h(2), h(4)]);
  });

  it('refuses a scan wider than the cap before reading any block', async () => {
    const calls: string[] = [];
    await expect(findSponsoredTxs(fake({ calls }), SP, { from: 1n, to: 3000n, source: 'scan' })).rejects.toThrow(/scan of 3000 blocks is above the cap of 2000/);
    expect(calls).toEqual([]);
  });

  it('bounds the event search too (each 1,000 blocks is one log query against a rate-limited RPC)', async () => {
    const calls: string[] = [];
    await expect(findSponsoredTxs(fake({ calls }), SP, { from: 1n, to: 300_000n, source: 'events' })).rejects.toThrow(/event search of 300000 blocks is above the cap of 200000/);
    expect(calls).toEqual([]);
  });

  it('refuses a range that ends before it starts', async () => {
    await expect(findSponsoredTxs(fake(), SP, { from: 11n, to: 10n, source: 'scan' })).rejects.toThrow(/--from-block 11 is after --to-block 10/);
  });
});

describe('spend report', () => {
  it('splits each sender\'s calls into sponsored, app reverts (charged) and declines (sender paid), and reconciles the vault per block', async () => {
    const r = await spendReport(fake(), REG, SP, [h(1), h(2), h(4)]);
    expect(r.senders).toEqual([
      { sender: A, sponsored: 1, appReverts: 0, declined: 1, sponsorPaid: 100n, senderPaid: 50n, reserved: null },
      { sender: C, sponsored: 1, appReverts: 0, declined: 0, sponsorPaid: 30n, senderPaid: 0n, reserved: null },
    ]);
    expect(r.blocks).toEqual([{ block: 10n, owed: 130n, observedDebit: 130n, verdict: 'match' }]);
    expect(r.totals).toEqual({ txs: 3, sponsorPaid: 130n, senderPaid: 50n, mismatches: 0 });
  });

  it('reports a block whose vault debit does not match what was owed', async () => {
    const r = await spendReport(fake({ lockedPost: 800n }), REG, SP, [h(1), h(4)]);
    expect(r.blocks[0]).toMatchObject({ owed: 130n, observedDebit: 200n, verdict: 'mismatch' });
    expect(r.totals.mismatches).toBe(1);
  });

  it('ignores transactions paid by another sponsor', async () => {
    const r = await spendReport(fake(), REG, SP, [h(1), h(5)]);
    expect(r.senders.map((s) => s.sender)).toEqual([A]);
    expect(r.ignored).toEqual([h(5)]);
  });

  it('adds what the sponsor reserved per sender when the events give it', async () => {
    const f = await findSponsoredTxs(fake(), SP, { from: 10n, to: 10n, source: 'events' });
    const r = await spendReport(fake(), REG, SP, f.hashes, f.reserved);
    expect(r.senders.find((s) => s.sender === A)!.reserved).toBe(1000n);
  });

  it('says when declines cannot be seen (an event search finds approvals only), instead of reporting 0 paid', async () => {
    const r = await spendReport(fake(), REG, SP, [h(1), h(4)], undefined, { declinesVisible: false });
    expect(r.declinesVisible).toBe(false);
    const table = renderReport(r, 'table');
    expect(table).not.toMatch(/senders paid 0 wei for declined requests/);
    expect(table).toMatch(/declined requests emit no event.*--scan.*hashes/);
    expect(JSON.parse(renderReport(r, 'json')).declinesVisible).toBe(false);
    const listed = await spendReport(fake(), REG, SP, [h(1), h(2), h(4)]);
    expect(listed.declinesVisible).toBe(true);
    expect(renderReport(listed, 'table')).toMatch(/senders paid 50 wei for declined requests/);
  });

  it('renders a table, JSON and CSV', async () => {
    const r = await spendReport(fake(), REG, SP, [h(1), h(2), h(4)]);
    const table = renderReport(r, 'table');
    expect(table).toMatch(/sponsor 0x78e4f60a08118f57b63f063bac296cc38a4ada66/i);
    expect(table).toMatch(/block 10: owed 130 wei, vault debit 130 wei, match/);
    const csv = renderReport(r, 'csv').trim().split('\n');
    expect(csv[0]).toBe('sender,sponsored,app_reverts,declined,sponsor_paid_wei,sender_paid_wei,reserved_wei');
    expect(csv[1]).toBe(`${A},1,0,1,100,50,`);
    expect(JSON.parse(renderReport(r, 'json')).totals).toEqual({ txs: 3, sponsorPaid: '130', senderPaid: '50', mismatches: 0 });
  });
});
