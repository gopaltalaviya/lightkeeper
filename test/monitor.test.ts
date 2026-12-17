import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, type Address } from 'viem';
import { assess, checkSponsor, decodeWithdrawal, LOCKED_TOPIC, SPONSORED_TOPIC } from '../src/monitor.ts';
import type { RpcClient } from '../src/attribute.ts';

const REG: Address = '0x6971878d08a820dcd2ac83a879752788ade4f6c5';
const SP: Address = '0x78e4f60a08118f57b63f063bac296cc38a4ada66';
const x = (n: bigint) => `0x${n.toString(16)}`;
const ETH = 10n ** 18n;
const H = 3600;

describe('runway assessment', () => {
  const base = { locked: 10n * ETH, pending: 0n, lockedThen: 11n * ETH, seconds: H, warnHours: 24, criticalHours: 2, minTxs: 10 };

  it('derives burn rate and runway from the vault, in hours', () => {
    const r = assess(base); // burned 1 ETH per hour, 10 ETH left
    expect(r.burnPerHour).toBe(ETH);
    expect(r.runwayHours).toBe(10);
    expect(r.status).toBe('warn');
  });

  it('is ok with plenty of runway, critical when nearly dry', () => {
    expect(assess({ ...base, lockedThen: base.locked + ETH / 100n }).status).toBe('ok'); // 1000 h
    expect(assess({ ...base, locked: ETH, lockedThen: 2n * ETH }).status).toBe('critical'); // 1 h
  });

  it('is critical on an empty vault or a pending withdrawal (sponsorship halts)', () => {
    expect(assess({ ...base, locked: 0n, lockedThen: 0n }).status).toBe('critical');
    const p = assess({ ...base, pending: 1n });
    expect(p.status).toBe('critical');
    expect(p.reasons.join(' ')).toMatch(/withdrawal/);
  });

  it('does not invent a burn rate when a deposit landed in the window', () => {
    const r = assess({ ...base, lockedThen: 5n * ETH }); // balance went up
    expect(r.runwayHours).toBeNull();
    expect(r.reasons.join(' ')).toMatch(/deposit/);
    expect(r.status).toBe('ok');
  });

  it('a deposit smaller than the spend hides part of the burn: the runway is unknown, not overstated', () => {
    // spent 5, received 3: the balance fell by 2 only
    const r = assess({ ...base, locked: 98n * ETH, lockedThen: 100n * ETH, deposits: 1, txCount: 100 });
    expect([r.runwayHours, r.burnPerHour, r.burned, r.avgFee, r.runwayTxs]).toEqual([null, null, null, null, null]);
    expect(r.reasons.join(' ')).toMatch(/deposit landed in the window/);
  });

  it('still alerts after a deposit when even the visible burn leaves too little runway', () => {
    const r = assess({ ...base, locked: ETH, lockedThen: 2n * ETH, deposits: 1 }); // at most 1 h left
    expect(r.status).toBe('critical');
    expect(r.reasons.join(' ')).toMatch(/at most 1 h/);
    expect(r.runwayHours).toBeNull();
  });

  it('is critical when the vault max gas price is 0: the node admits nothing', () => {
    const r = assess({ ...base, lockedThen: base.locked, maxGasPrice: 0n });
    expect(r.status).toBe('critical');
    expect(r.reasons.join(' ')).toMatch(/max gas price is 0/);
    for (const ok of [2_000_000_000n, null, undefined]) expect(assess({ ...base, lockedThen: base.locked, maxGasPrice: ok }).status).toBe('ok');
  });

  it('says so when deposits could not be read, instead of reporting a runway', () => {
    const r = assess({ ...base, deposits: null });
    expect(r.runwayHours).toBeNull();
    expect(r.reasons.join(' ')).toMatch(/deposits in the window could not be read/);
  });

  it('turns a Sponsored event count into a per-transaction runway', () => {
    const r = assess({ ...base, lockedThen: base.locked + ETH / 100n, txCount: 100 }); // 1e14 wei per tx
    expect(r.avgFee).toBe(ETH / 10_000n);
    expect(r.runwayTxs).toBe(100_000n);
    const low = assess({ ...base, locked: ETH / 10_000n * 5n, lockedThen: ETH / 10_000n * 6n, txCount: 1 });
    expect(low.runwayTxs).toBe(5n);
    expect(low.status).toBe('critical'); // fewer than minTxs sponsored txs left
  });
});

describe('checkSponsor', () => {
  it('reads the vault at both ends of the window and counts Sponsored events', async () => {
    const rpc: RpcClient = {
      async request({ method, params }) {
        const p = params as unknown[];
        if (method === 'eth_blockNumber') return x(1000n);
        if (method === 'eth_getBlockByNumber') return { timestamp: x(p[0] === x(1000n) ? 10_000n + 3600n : 10_000n) };
        if (method === 'eth_call') {
          const data = (p[0] as { data: string }).data;
          if (data.startsWith('0x59355736')) return x(p[1] === x(1000n) ? 10n * ETH : 11n * ETH); // lockedBalanceOf
          return x(0n); // withdrawalOf
        }
        if (method === 'eth_getLogs') {
          const f = p[0] as { address: string; topics: string[] };
          if (f.topics[0] === LOCKED_TOPIC) {
            expect(f).toMatchObject({ address: REG, topics: [LOCKED_TOPIC, `0x${SP.slice(2).padStart(64, '0')}`] });
            return [];
          }
          expect(f).toMatchObject({ address: SP, topics: [SPONSORED_TOPIC] });
          return [{ data: encodeAbiParameters([{ type: 'bytes4' }, { type: 'uint8' }, { type: 'uint256' }], ['0x12345678', 0, 1n]) }, { data: '0x' }];
        }
        throw new Error(method);
      },
    };
    const r = await checkSponsor(rpc, REG, SP, { windowBlocks: 600 });
    expect(r).toMatchObject({ sponsor: SP, fromBlock: 400n, toBlock: 1000n, locked: 10n * ETH, txCount: 2, runwayHours: 10 });
  });

  it('queries logs in ranges the RPC accepts (at most 1,000 blocks each)', async () => {
    const ranges: [bigint, bigint][] = [];
    const rpc: RpcClient = {
      async request({ method, params }) {
        const p = params as { fromBlock: string; toBlock: string; topics: string[] }[];
        if (method === 'eth_blockNumber') return x(10_000n);
        if (method === 'eth_getBlockByNumber') return { timestamp: x(BigInt(ranges.length)) };
        if (method === 'eth_call') return x(ETH);
        if (method === 'eth_getLogs') {
          const r: [bigint, bigint] = [BigInt(p[0].fromBlock), BigInt(p[0].toBlock)];
          if (r[1] - r[0] + 1n > 1000n) throw new Error('block range too large');
          if (p[0].topics[0] === LOCKED_TOPIC) return [];
          ranges.push(r);
          return [{ data: '0x' }];
        }
        throw new Error(method);
      },
    };
    const r = await checkSponsor(rpc, REG, SP, { windowBlocks: 2500 });
    expect(ranges.map(([a, b]) => b - a + 1n).reduce((a, b) => a + b, 0n)).toBe(2500n);
    expect(r.txCount).toBe(3);
  });

  it('finds a deposit from the registry event and reports the runway as unknown', async () => {
    // topic of the registry's Locked event, as recorded on Atlantic in block 34831533
    expect(LOCKED_TOPIC).toBe('0xd4665e3049283582ba6f9eba07a5b3e12dab49e02da99e8927a47af5d134bea5');
    const rpc = (locks: () => unknown[]): RpcClient => ({
      async request({ method, params }) {
        const p = params as unknown[];
        if (method === 'eth_blockNumber') return x(1000n);
        if (method === 'eth_getBlockByNumber') return { timestamp: x(p[0] === x(1000n) ? 13_600n : 10_000n) };
        if (method === 'eth_call') return (p[0] as { data: string }).data.startsWith('0x59355736') ? x(p[1] === x(1000n) ? 98n * ETH : 100n * ETH) : x(0n);
        if (method === 'eth_getLogs') return (p[0] as { topics: string[] }).topics[0] === LOCKED_TOPIC ? locks() : [];
        throw new Error(method);
      },
    });
    const seen = await checkSponsor(rpc(() => [{}]), REG, SP);
    expect(seen.runwayHours).toBeNull();
    expect(seen.reasons.join(' ')).toMatch(/deposit landed/);
    const unread = await checkSponsor(rpc(() => { throw new Error('logs unavailable'); }), REG, SP);
    expect(unread.reasons.join(' ')).toMatch(/could not be read/);
    expect((await checkSponsor(rpc(() => []), REG, SP)).runwayHours).toBe(49);
  });

  const exitRpc = (withdrawal: string): RpcClient => ({
    async request({ method, params }) {
      const p = params as unknown[];
      if (method === 'eth_blockNumber') return x(1000n);
      if (method === 'eth_getBlockByNumber') return { timestamp: x(p[0] === x(1000n) ? 13_600n : 10_000n) };
      if (method === 'eth_call') {
        const data = (p[0] as { data: string }).data;
        if (data.startsWith('0x59355736')) return x(10n * ETH); // lockedBalanceOf
        if (data.startsWith('0x14bf9d2b')) return withdrawal; // withdrawalOf
        throw new Error(`unexpected call ${data.slice(0, 10)}`);
      }
      if (method === 'eth_getLogs') return [];
      throw new Error(method);
    },
  });

  it('reports a pending exit with its claimable block from the two-word withdrawalOf reply', async () => {
    const reply = encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [5n * ETH, 1256n]);
    const r = await checkSponsor(exitRpc(reply), REG, SP);
    expect(r.pending).toBe(5n * ETH);
    expect(r.readyBlock).toBe(1256n);
    expect(r.status).toBe('critical');
    expect(r.reasons.join('\n')).toContain(`exit pending: ${5n * ETH} wei, claimable from block 1256`);
  });

  it('still reads the amount from an older one-word reply, with the claimable block unknown', async () => {
    const reply = encodeAbiParameters([{ type: 'uint256' }], [7n]);
    const r = await checkSponsor(exitRpc(reply), REG, SP);
    expect(r.pending).toBe(7n);
    expect(r.readyBlock).toBeNull();
    expect(r.reasons.join('\n')).toContain('exit pending: 7 wei, claimable from block unknown');
  });

  it('reports no exit when both words are zero', async () => {
    const r = await checkSponsor(exitRpc(encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [0n, 0n])), REG, SP);
    expect(r.pending).toBe(0n);
    expect(r.reasons.join('\n')).not.toMatch(/exit pending/);
  });
});

describe('decodeWithdrawal', () => {
  it('decodes two words, one word, a short quantity and an empty reply', () => {
    expect(decodeWithdrawal(encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [3n, 9n]))).toEqual({ amount: 3n, readyBlock: 9n });
    expect(decodeWithdrawal(encodeAbiParameters([{ type: 'uint256' }], [3n]))).toEqual({ amount: 3n, readyBlock: null });
    expect(decodeWithdrawal('0x5')).toEqual({ amount: 5n, readyBlock: null });
    expect(decodeWithdrawal('0x')).toEqual({ amount: 0n, readyBlock: null });
  });
});
