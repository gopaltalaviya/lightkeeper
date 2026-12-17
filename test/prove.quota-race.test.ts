/**
 * Quota race: per-sender quota under same-block contention. A has exactly one sponsored call left on a
 * QuotaSponsor and sends two; at most one may be approved. This is not the micro-pool race.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeAbiParameters, keccak256, toFunctionSelector, toHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { cases, renderProof, runProof, type ProofConfig, type ProveDeps, type Who } from '../src/prove.ts';
import { decodeSponsoredTx } from '../src/tx.ts';

const key = (w: string) => keccak256(toHex(`quota race test ${w}`));
const KEYS: Record<Who, Hex> = { A: key('A'), B: key('B'), C: key('C') };
const ADDR = Object.fromEntries((['A', 'B', 'C'] as Who[]).map((w) => [w, privateKeyToAccount(KEYS[w]).address])) as Record<Who, Address>;
const SPONSOR: Address = '0x78e4f60a08118f57b63f063bac296cc38a4ada66';
const REGISTRY: Address = '0x6971878d08a820dcd2ac83a879752788ade4f6c5';
const APP: Address = '0x00000000000000000000000000000000000000b2';
const TRUE = `0x${'0'.repeat(63)}1`;
const x = (n: bigint) => `0x${n.toString(16)}`;
const QUOTAS = 'function quotas(address) view returns (uint32 callsLeft, uint128 weiLeft, uint64 version)';
const QUOTAS_SEL = toFunctionSelector('function quotas(address)');

const cfg = (o: Partial<ProofConfig> = {}): ProofConfig => ({
  sponsor: SPONSOR, app: APP, call: 'function bump(uint256 x)', accounts: ADDR, quotaRace: true, sponsorReads: [QUOTAS], ...o,
});

interface ChainOpts {
  /** A's callsLeft before the race block (and at 'latest' before it is mined), and at the race block 0x65. */
  callsBefore?: number;
  callsAfter?: number;
  /** Receipt status per send, in send order. */
  statuses?: string[];
  /** What A's balance lost in block 0x65. */
  aPaid?: bigint;
  /** Send indices the node refuses with a JSON-RPC error. */
  refuse?: number[];
  /** A's pending nonce after the first lookup (the first request is built at 0, then another tx takes nonces). */
  pendingLater?: bigint;
}

const PRICE = 1_000_000_000n;
const FEE = 60_000n * PRICE; // gasUsed x effectiveGasPrice in every receipt

/** A fake chain where A has a QuotaSponsor quota; every willPay preview approves; mined txs land in block 0x65. */
function chain(callsOrOpts: number | ChainOpts = {}) {
  const o: ChainOpts = typeof callsOrOpts === 'number' ? { callsBefore: callsOrOpts, callsAfter: callsOrOpts } : callsOrOpts;
  const sent: string[] = [];
  const byHash = new Map<string, string>();
  let sends = 0;
  let pendingCalls = 0;
  const req: ProveDeps['req'] = async (method, params) => {
    const p = params as Record<string, string>[];
    const tag = (params as unknown[])[1] as string | undefined;
    switch (method) {
      case 'eth_chainId':
        return x(688689n);
      case 'eth_getBlockByNumber':
        return { number: '0x64', timestamp: '0x1000', baseFeePerGas: x(1_000_000_000n), transactions: [] };
      case 'eth_blockNumber':
        return '0x64';
      case 'eth_getCode':
        return '0x6080';
      case 'eth_getBalance': {
        const isA = ((params as unknown[])[0] as string).toLowerCase() === ADDR.A.toLowerCase();
        return x(10n ** 18n - (isA && tag === '0x65' ? (o.aPaid ?? 0n) : 0n));
      }
      case 'eth_getTransactionCount':
        if (tag === 'pending' && o.pendingLater !== undefined && pendingCalls++ > 0) return x(o.pendingLater);
        return '0x0';
      case 'eth_getTransactionByHash':
        return null;
      case 'eth_call':
        if (p[0].to.toLowerCase() === SPONSOR) {
          if (p[0].data.startsWith(QUOTAS_SEL)) {
            const calls = tag === '0x65' ? (o.callsAfter ?? 1) : (o.callsBefore ?? 1);
            return encodeAbiParameters([{ type: 'uint32' }, { type: 'uint128' }, { type: 'uint64' }], [calls, 10n ** 16n, 1n]);
          }
          return TRUE;
        }
        return p[0].data.startsWith('0x14bf9d2b') ? x(0n) : x(10n ** 21n);
      case 'eth_estimateGas':
        return x(60_000n);
      case 'eth_sendRawTransaction': {
        const i = sends++;
        const raw = p[0] as unknown as string;
        if (o.refuse?.includes(i)) throw Object.assign(new Error('nonce too low'), { code: -32000 });
        sent.push(raw);
        byHash.set(keccak256(raw as Hex), raw);
        return keccak256(raw as Hex);
      }
      case 'eth_getTransactionReceipt': {
        const raw = byHash.get(p[0] as unknown as string);
        if (!raw) return null;
        const i = sent.indexOf(raw);
        return { status: o.statuses?.[i] ?? '0x1', blockNumber: '0x65', gasUsed: '0xea60', effectiveGasPrice: x(PRICE), transactionIndex: x(BigInt(i)) };
      }
    }
    throw new Error(`unexpected ${method}`);
  };
  return { req, sent };
}

let dir: string;
let statePath: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lk-quota-race-'));
  statePath = join(dir, 'proof-state.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const deps = (req: ProveDeps['req'], log: string[] = []): ProveDeps => ({ req, registry: REGISTRY, keys: KEYS, sleep: async () => {}, log: (s) => log.push(s) });

describe('quota race (per-sender quota under same-block contention)', () => {
  it('runs only two A cases in one race group, at the normal gas, with honest titles', () => {
    const list = cases(cfg());
    expect(list.map((c) => c.id)).toEqual(['race-a1', 'race-a2']);
    for (const c of list) {
      expect(c).toMatchObject({ who: 'A', group: 'race', boundary: 'C: concurrency (bonus)' });
      expect(c.title).toMatch(/per-sender quota under same-block contention: A has exactly one call left and sends two/i);
      expect(c.title).not.toMatch(/micro-pool/i);
      expect(c.spec(cfg(), REGISTRY).gas).toBeUndefined();
    }
  });

  it('refuses a config that sets both quotaRace and microPool', async () => {
    expect(() => cases(cfg({ microPool: true }))).toThrow(/quotaRace and microPool/);
    await expect(runProof(cfg({ microPool: true }), deps(chain(1).req), { execute: false, statePath })).rejects.toThrow(/quotaRace and microPool/);
  });

  it('sends both racers back-to-back from A with consecutive nonces when A has exactly one call left', async () => {
    const c = chain(1);
    const s = await runProof(cfg(), deps(c.req), { execute: true, statePath });
    expect(c.sent).toHaveLength(2);
    expect(c.sent.map((raw) => decodeSponsoredTx(raw as Hex).nonce)).toEqual([0n, 1n]);
    expect(s.results.every((r) => r.executed && !r.blocked)).toBe(true);
  });

  it('blocks the race when A does not have exactly one call left', async () => {
    const c = chain(2);
    const s = await runProof(cfg(), deps(c.req), { execute: true, statePath });
    expect(c.sent).toHaveLength(0);
    expect(s.results.map((r) => r.blocked)).toEqual([expect.stringMatching(/A has 2 calls left; the quota race needs exactly 1/), expect.stringMatching(/A has 2 calls left/)]);
  });

  it('blocks the race when no configured sponsor read returns callsLeft first', async () => {
    for (const sponsorReads of [undefined, ['function remainingBudgetWei(address) view returns (uint256)']]) {
      const c = chain(1);
      const s = await runProof(cfg({ sponsorReads }), deps(c.req), { execute: true, statePath: join(dir, `s${sponsorReads ? 1 : 0}.json`) });
      expect(c.sent).toHaveLength(0);
      expect(s.results[0].blocked).toMatch(/sponsorReads getter whose first output is callsLeft/);
    }
  });

  it('applies the race rule: one approved and one declined passes, two approved fails', async () => {
    const c = chain(1);
    const s = await runProof(cfg(), deps(c.req), { execute: true, statePath });
    // the fake chain approves both: the rule must fail them
    expect(s.results.map((r) => r.pass)).toEqual([false, false]);
    const one = { ...s, results: s.results.map((r) => ({ ...r, hash: undefined, outcome: (r.id === 'race-a1' ? 'success' : 'rejected') as 'success' | 'rejected' })) };
    const md = await renderProof(cfg(), one, async () => null, REGISTRY, 'https://e.x');
    expect(md).toMatch(/In-block execution order/);
    expect(md).toContain('race-a1 (A): block 101, index 0 → success');
    expect(md).toContain('race-a2 (A): block 101, index 1 → rejected');
    expect(md).toMatch(/Approved: 1 of 2.*holds/);
  });

  describe('same-sender, same-block judging', () => {
    it('passes the intended outcome: a1 approved, a2 declined in one block (A paid only a2\'s fee, callsLeft 1 -> 0)', async () => {
      const c = chain({ callsBefore: 1, callsAfter: 0, statuses: ['0x1', '0x0'], aPaid: FEE });
      const s = await runProof(cfg(), deps(c.req), { execute: true, statePath });
      const [a1, a2] = s.results;
      expect(a1).toMatchObject({ id: 'race-a1', outcome: 'success', pass: true });
      expect(a2).toMatchObject({ id: 'race-a2', outcome: 'rejected', pass: true, senderPaidWei: FEE.toString() });
      expect([a1.payerUnclear, a2.payerUnclear, a1.senderPaidWei]).toEqual([undefined, undefined, undefined]);
      expect(a2.quotaCheck).toMatch(/1 approved, 1 declined; quotas callsLeft 1 → 0: quota moved by the approved requests only/);
    });

    it('fails when both are approved in one block', async () => {
      const c = chain({ callsBefore: 1, callsAfter: 0, statuses: ['0x1', '0x1'], aPaid: 0n });
      const s = await runProof(cfg(), deps(c.req), { execute: true, statePath });
      expect(s.results.map((r) => r.pass)).toEqual([false, false]);
    });

    it("fails when A's balance change does not match the declined requests' fees", async () => {
      const c = chain({ callsBefore: 1, callsAfter: 0, statuses: ['0x1', '0x0'], aPaid: FEE / 2n });
      const s = await runProof(cfg(), deps(c.req), { execute: true, statePath });
      expect(s.results.map((r) => r.pass)).toEqual([false, false]);
      expect(s.results.every((r) => r.payerUnclear)).toBe(true);
    });

    it('fails when the quota change does not match the number approved', async () => {
      const c = chain({ callsBefore: 1, callsAfter: 1, statuses: ['0x1', '0x0'], aPaid: FEE });
      const s = await runProof(cfg(), deps(c.req), { execute: true, statePath });
      expect(s.results.map((r) => r.pass)).toEqual([false, false]);
    });
  });

  describe('node refusals', () => {
    it("does not broadcast A's second request when the node refused the first", async () => {
      const c = chain({ refuse: [0] });
      const s = await runProof(cfg(), deps(c.req), { execute: true, statePath });
      expect(c.sent).toHaveLength(0);
      const a2 = s.results.find((r) => r.id === 'race-a2')!;
      expect(a2).toMatchObject({ executed: false, raw: undefined });
      expect(a2.blocked).toMatch(/refused or did not confirm A's earlier request/);
      expect(s.results.find((r) => r.id === 'race-a1')!.pass).toBe(false);
    });

    it('needs exactly one approval and one mined decline: two node refusals do not pass', async () => {
      // a1 refused, so a2 is held back; with 0 approvals the race must not pass
      const c = chain({ refuse: [0, 1] });
      const s = await runProof(cfg(), deps(c.req), { execute: true, statePath });
      expect(s.results.some((r) => r.pass)).toBe(false);
    });

    it('needs a mined decline: one approval and nothing else does not pass', async () => {
      const c = chain({ callsBefore: 1, callsAfter: 0, refuse: [1] });
      const s = await runProof(cfg(), deps(c.req), { execute: true, statePath });
      expect(s.results.find((r) => r.id === 'race-a1')).toMatchObject({ outcome: 'success', pass: false });
    });
  });

  it("flips a follower's nonce failure only when the account nonce is the previous request's nonce", async () => {
    const c = chain({ pendingLater: 3n });
    const s = await runProof(cfg(), deps(c.req), { execute: false, statePath });
    const nonceCheck = (id: string) => s.results.find((r) => r.id === id)!.preflight.find((ch) => ch.id === 'nonce')?.status;
    expect(nonceCheck('race-a1')).toBe('fail');
    expect(nonceCheck('race-a2')).toBe('fail');
  });

  describe('re-runs never send half a group', () => {
    it('does not send a2 alone on a re-run after the node refused a1', async () => {
      const first = chain({ refuse: [0] });
      await runProof(cfg(), deps(first.req), { execute: true, statePath });
      const again = chain();
      const s = await runProof(cfg(), deps(again.req), { execute: true, statePath });
      expect(again.sent).toHaveLength(0);
      expect(s.results.find((r) => r.id === 'race-a2')).toMatchObject({ executed: false });
      expect(s.results.find((r) => r.id === 'race-a2')!.blocked).toMatch(/group partner is already settled; start a new state/);
    });

    it('on resume, does not re-broadcast A\'s later request when the node refuses the earlier one', async () => {
      // a run that signed and saved both, then stopped before broadcasting (simulated by clearing outcomes)
      await runProof(cfg(), deps(chain().req), { execute: true, statePath });
      const st = JSON.parse(readFileSync(statePath, 'utf8'));
      for (const r of st.results) for (const k of ['outcome', 'block', 'txIndex', 'gasUsed', 'pass', 'quota', 'quotaCheck', 'joint', 'feeWei', 'senderPaidWei', 'payerUnclear']) delete r[k];
      writeFileSync(statePath, JSON.stringify(st));
      const resume = chain({ refuse: [0] });
      const s = await runProof(cfg(), deps(resume.req), { execute: true, statePath });
      expect(resume.sent).toHaveLength(0);
      const a2 = s.results.find((r) => r.id === 'race-a2')!;
      expect(a2).toMatchObject({ executed: false, raw: undefined });
      expect(a2.blocked).toMatch(/not sent/);
    });
  });
});
