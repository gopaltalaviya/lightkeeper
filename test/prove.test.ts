import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeFunctionData, keccak256, parseAbi, toFunctionSelector, toHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { cases, loadState, renderProof, runProof, type ProofConfig, type ProveDeps, type Who } from '../src/prove.ts';
import { decodeSponsoredTx } from '../src/tx.ts';

const key = (w: string) => keccak256(toHex(`prove test ${w}`));
const KEYS: Record<Who, Hex> = { A: key('A'), B: key('B'), C: key('C') };
const ADDR = Object.fromEntries((['A', 'B', 'C'] as Who[]).map((w) => [w, privateKeyToAccount(KEYS[w]).address])) as Record<Who, Address>;
const SPONSOR: Address = '0x78e4f60a08118f57b63f063bac296cc38a4ada66';
const REGISTRY: Address = '0x6971878d08a820dcd2ac83a879752788ade4f6c5';
const APP: Address = '0x00000000000000000000000000000000000000b2';
const TRUE = `0x${'0'.repeat(63)}1`;
const x = (n: bigint) => `0x${n.toString(16)}`;

const cfg = (o: Partial<ProofConfig> = {}): ProofConfig => ({ sponsor: SPONSOR, app: APP, call: 'function store(uint256 x)', accounts: ADDR, ...o });

const STORE0 = encodeFunctionData({ abi: parseAbi(['function store(uint256 x)']), functionName: 'store', args: [0n] });
const revert = () => Object.assign(new Error('execution reverted'), { code: 3, data: '0x' });

/** A fake chain. The sponsor rejects senders in `deny`; the app reverts on store(0), like the reference app. */
function chain(receiptStatus: (raw: string) => string = () => '0x1', deny: Address[] = []) {
  const sent: string[] = [];
  const byHash = new Map<string, string>();
  const req: ProveDeps['req'] = async (method, params) => {
    const p = params as Record<string, string>[];
    switch (method) {
      case 'eth_chainId':
        return x(688689n);
      case 'eth_getBlockByNumber':
        return { number: '0x64', timestamp: '0x1000', baseFeePerGas: x(1_000_000_000n), transactions: [] };
      case 'eth_blockNumber':
        return '0x64';
      case 'eth_getCode':
        return '0x6080';
      case 'eth_getBalance':
        return x(10n ** 18n);
      case 'eth_getTransactionCount':
        return '0x0';
      case 'eth_call':
        if (p[0].to.toLowerCase() === SPONSOR) {
          if (deny.some((d) => d.toLowerCase() === p[0].from?.toLowerCase())) throw revert();
          return TRUE;
        }
        return p[0].data.startsWith('0x14bf9d2b') ? x(0n) : x(10n ** 21n);
      case 'eth_estimateGas':
        if (p[0].to?.toLowerCase() === SPONSOR && deny.some((d) => d.toLowerCase() === p[0].from?.toLowerCase())) throw revert();
        if (p[0].to?.toLowerCase() === APP && p[0].data === STORE0) throw revert();
        return x(60_000n);
      case 'eth_sendRawTransaction': {
        const raw = p[0] as unknown as string;
        sent.push(raw);
        byHash.set(keccak256(raw as Hex), raw);
        return keccak256(raw as Hex);
      }
      case 'eth_getTransactionReceipt': {
        const raw = byHash.get(p[0] as unknown as string);
        return raw ? { status: receiptStatus(raw), blockNumber: '0x65', gasUsed: '0xea60', transactionIndex: x(BigInt(sent.indexOf(raw))) } : null;
      }
    }
    throw new Error(`unexpected ${method}`);
  };
  return { req, sent };
}

let dir: string;
let statePath: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lk-prove-'));
  statePath = join(dir, 'proof-state.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const deps = (req: ProveDeps['req'], keys: ProveDeps['keys'] = KEYS, log: string[] = []): ProveDeps => ({ req, registry: REGISTRY, keys, sleep: async () => {}, log: (s) => log.push(s) });

describe('proof runner', () => {
  it('dry run preflights every case and sends nothing, without needing keys', async () => {
    const c = chain();
    const s = await runProof(cfg(), deps(c.req, {}), { execute: false, statePath });
    expect(c.sent).toHaveLength(0);
    expect(s.results.map((r) => r.id)).toContain('b-control');
    expect(s.results.every((r) => !r.executed)).toBe(true);
    expect(loadState(statePath)?.results).toHaveLength(s.results.length);
  });

  it('sends each case once, and a re-run never re-sends a recorded case', async () => {
    const c = chain();
    const only = ['b-control', 'a-valid'];
    const first = await runProof(cfg(), deps(c.req), { execute: true, statePath, only });
    expect(c.sent).toHaveLength(2);
    expect(first.results.filter((r) => r.executed).map((r) => [r.id, r.outcome, r.pass])).toEqual([
      ['b-control', 'success', true],
      ['a-valid', 'success', true],
    ]);
    expect(first.initial?.accounts.B.address).toBe(ADDR.B);
    const log: string[] = [];
    await runProof(cfg(), deps(c.req, KEYS, log), { execute: true, statePath, only });
    expect(c.sent).toHaveLength(2);
    expect(log.filter((l) => l.startsWith('skip'))).toHaveLength(2);
  });

  it('refuses a key that does not belong to the configured account, before sending anything', async () => {
    const c = chain();
    await expect(runProof(cfg(), deps(c.req, { ...KEYS, B: KEYS.A }), { execute: true, statePath, only: ['b-control'] })).rejects.toThrow(/LK_KEY_B is for/);
    expect(c.sent).toHaveLength(0);
  });

  it('broadcasts a group back-to-back with consecutive nonces for the same account', async () => {
    const c = chain();
    await runProof(cfg(), deps(c.req), { execute: true, statePath, only: ['interleaved-a', 'interleaved-b', 'a-valid'] });
    expect(c.sent).toHaveLength(3);
  });

  it('fails the concurrency bonus when both racing requests are approved', async () => {
    const c = chain();
    const s = await runProof(cfg({ microPool: true }), deps(c.req), { execute: true, statePath, only: ['race-a', 'race-b'] });
    expect(s.results.map((r) => r.pass)).toEqual([false, false]);
  });

  it('sends a self-paid direct willPay call as an ordinary EIP-1559 tx (not sponsored) and accepts either outcome', async () => {
    const c = chain(() => '0x0');
    const s = await runProof(cfg(), deps(c.req), { execute: true, statePath, only: ['a-direct-willpay'] });
    expect(c.sent).toHaveLength(1);
    expect(c.sent[0].startsWith('0x02')).toBe(true);
    expect(s.results[0]).toMatchObject({ who: 'A', outcome: 'reverted', pass: true, selfPaid: true });
  });

  it('records the in-block position of each racing request and renders the execution order', async () => {
    const c = chain();
    const s = await runProof(cfg({ microPool: true }), deps(c.req), { execute: true, statePath, only: ['race-a', 'race-b'] });
    expect(s.results.map((r) => r.txIndex)).toEqual(['0', '1']);
    const md = await renderProof(cfg({ microPool: true }), { ...s, results: s.results.map((r) => ({ ...r, hash: undefined, outcome: r.id === 'race-a' ? 'success' : 'rejected' })) }, async () => null, REGISTRY, 'https://e.x');
    expect(md).toMatch(/In-block execution order/);
    expect(md).toContain('race-a (A): block 101, index 0 → success');
    expect(md).toMatch(/Approved: 1 of 2.*holds/);
  });

  it('records a reverted body as reverted (the sponsor is still charged)', async () => {
    const c = chain(() => '0x0');
    const s = await runProof(cfg(), deps(c.req), { execute: true, statePath, only: ['a-app-revert'] });
    expect(s.results[0]).toMatchObject({ outcome: 'reverted', pass: true });
  });

  it('refuses a state file recorded for another sponsor', async () => {
    const c = chain();
    await runProof(cfg(), deps(c.req, {}), { execute: false, statePath, only: ['b-control'] });
    await expect(runProof(cfg({ sponsor: APP }), deps(c.req, {}), { execute: false, statePath })).rejects.toThrow(/different chain or sponsor/);
  });

  it('renders a proof that marks unexecuted cases and lists the accounts', async () => {
    const c = chain();
    const s = await runProof(cfg(), deps(c.req, {}), { execute: false, statePath, only: ['b-control'] });
    const md = await renderProof(cfg(), s, c.req, REGISTRY, 'https://explorer.example');
    expect(md).toContain('not run (dry run)');
    expect(md).toContain(ADDR.B);
  });

  describe('crash safety (quotas cannot be topped up)', () => {
    it('persists the signed tx before broadcasting, so a crash never leads to a second tx with a new nonce', async () => {
      const c = chain();
      let crash = true;
      const flaky: ProveDeps['req'] = async (m, p) => {
        if (m === 'eth_getTransactionReceipt' && crash) throw new Error('process killed');
        return c.req(m, p);
      };
      await expect(runProof(cfg(), deps(flaky), { execute: true, statePath, only: ['b-control'] })).rejects.toThrow(/killed/);
      const saved = loadState(statePath)!.results.find((r) => r.id === 'b-control')!;
      expect(saved.hash).toBe(keccak256(c.sent[0] as Hex));
      expect(saved.raw).toBe(c.sent[0]);
      crash = false;
      const log: string[] = [];
      const s = await runProof(cfg(), deps(flaky, KEYS, log), { execute: true, statePath, only: ['b-control'] });
      expect(new Set(c.sent.map((r) => keccak256(r as Hex))).size).toBe(1); // only ever the same signed bytes
      expect(s.results[0]).toMatchObject({ outcome: 'success', pass: true, hash: saved.hash });
    });

    it('never records "rejected" when the send errored but the node may have the tx (lookup also failed)', async () => {
      const c = chain();
      let first = true;
      const flaky: ProveDeps['req'] = async (m, p) => {
        if (m === 'eth_sendRawTransaction' && first) {
          first = false;
          await c.req(m, p); // the node got it...
          throw new Error('connection reset'); // ...but the reply was lost
        }
        if (m === 'eth_getTransactionByHash') throw new Error('rpc unavailable');
        return c.req(m, p);
      };
      const s = await runProof(cfg(), deps(flaky), { execute: true, statePath, only: ['a-valid'] });
      expect(s.results[0]).toMatchObject({ outcome: 'success', pass: true });
      expect(c.sent).toHaveLength(1);
    });
    it('re-checks a case left "not mined" on the next run instead of skipping it forever', async () => {
      const c = chain();
      let mined = false;
      const slow: ProveDeps['req'] = async (m, p) => (m === 'eth_getTransactionReceipt' && !mined ? null : c.req(m, p));
      const first = await runProof(cfg(), deps(slow), { execute: true, statePath, only: ['b-control'] });
      expect(first.results[0].outcome).toBe('not mined');
      mined = true;
      const second = await runProof(cfg(), deps(slow), { execute: true, statePath, only: ['b-control'] });
      expect(second.results[0]).toMatchObject({ outcome: 'success', pass: true, hash: first.results[0].hash });
      expect(new Set(c.sent).size).toBe(1);
    });

    it('writes the state file atomically (no partial file is ever visible)', async () => {
      const c = chain();
      await runProof(cfg(), deps(c.req, {}), { execute: false, statePath, only: ['b-control'] });
      expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
      expect(() => JSON.parse(readFileSync(statePath, 'utf8'))).not.toThrow();
    });
  });

  describe('review fixes: never waste quota, never claim more than the evidence shows', () => {
    it('blocks a case whose preflight prediction contradicts its expectation (no tx is sent)', async () => {
      const c = chain(); // this sponsor would approve C: "c-unauthorised" cannot demonstrate a rejection
      const log: string[] = [];
      const s = await runProof(cfg(), deps(c.req, KEYS, log), { execute: true, statePath, only: ['c-unauthorised'] });
      expect(c.sent).toHaveLength(0);
      expect(s.results[0]).toMatchObject({ executed: false });
      expect(s.results[0].blocked).toMatch(/predicts/);
      expect(log.join('\n')).toMatch(/blocked/);
    });

    it('sends a case whose prediction matches: a policy rejection, and an app revert', async () => {
      const c = chain(() => '0x0', [ADDR.C]);
      const s = await runProof(cfg(), deps(c.req), { execute: true, statePath, only: ['c-unauthorised', 'a-app-revert'] });
      expect(c.sent).toHaveLength(2);
      expect(s.results.every((r) => !r.blocked)).toBe(true);
    });

    it('--force sends a case despite a contradicting prediction', async () => {
      const c = chain();
      await runProof(cfg(), deps(c.req), { execute: true, statePath, only: ['c-unauthorised'], force: true });
      expect(c.sent).toHaveLength(1);
    });

    it('a rejection on resume fails the case when the nonce was used by another tx', async () => {
      const c = chain(() => '0x1', [ADDR.C]);
      let phase = 1;
      const req: ProveDeps['req'] = async (m, p) => {
        if (m === 'eth_getTransactionReceipt') return null; // never mined
        if (m === 'eth_sendRawTransaction' && phase === 2) throw Object.assign(new Error('nonce too low'), { code: -32000 });
        if (m === 'eth_getTransactionByHash' && phase === 2) return null;
        if (m === 'eth_getTransactionCount' && phase === 2 && (p as string[])[1] === 'latest') return '0x1'; // nonce 0 is gone
        return c.req(m, p);
      };
      await runProof(cfg(), deps(req), { execute: true, statePath, only: ['c-unauthorised'] });
      phase = 2;
      const s = await runProof(cfg(), deps(req), { execute: true, statePath, only: ['c-unauthorised'] });
      expect(s.results[0]).toMatchObject({ outcome: 'rejected', pass: false });
      expect(s.results[0].nodeError).toMatch(/on resume/);
    });

    it('a genuine policy rejection first seen on resume (nonce still free) is judged normally', async () => {
      const c = chain(() => '0x1', [ADDR.C]);
      let phase = 1;
      const req: ProveDeps['req'] = async (m, p) => {
        if (m === 'eth_sendRawTransaction' && phase === 1) throw new Error('socket hang up'); // unknown
        if (m === 'eth_getTransactionByHash') {
          if (phase === 1) throw new Error('rpc down');
          return null; // phase 2: the node answers, and does not have it
        }
        if (m === 'eth_getTransactionReceipt') return null;
        if (m === 'eth_sendRawTransaction') throw Object.assign(new Error('sponsor rejected: NotAuthorized'), { code: -32000 });
        return c.req(m, p);
      };
      const first = await runProof(cfg(), deps(req), { execute: true, statePath, only: ['c-unauthorised'] });
      expect(first.results[0].outcome).toBe('not mined');
      phase = 2;
      const s = await runProof(cfg(), deps(req), { execute: true, statePath, only: ['c-unauthorised'] });
      expect(s.results[0]).toMatchObject({ outcome: 'rejected', pass: true });
    });

    it('re-checks "rejected" cases for a receipt at the end of the run and corrects them', async () => {
      const c = chain();
      const req: ProveDeps['req'] = async (m, p) => {
        if (m === 'eth_sendRawTransaction') {
          await c.req(m, p); // the node took it...
          throw Object.assign(new Error('some node error'), { code: -32000 }); // ...but answered with an error
        }
        if (m === 'eth_getTransactionByHash') return null; // and does not serve pooled txs by hash
        return c.req(m, p);
      };
      const s = await runProof(cfg(), deps(req), { execute: true, statePath, only: ['b-control'] });
      expect(s.results[0]).toMatchObject({ outcome: 'success', pass: true });
    });

    it('refuses an older state file (no binding) whose senders differ from the config', async () => {
      const c = chain();
      await runProof(cfg(), deps(c.req, {}), { execute: false, statePath, only: ['b-control'] });
      const st = JSON.parse(readFileSync(statePath, 'utf8'));
      delete st.binding;
      writeFileSync(statePath, JSON.stringify(st));
      await expect(runProof(cfg({ accounts: { ...ADDR, B: APP } }), deps(c.req, {}), { execute: false, statePath })).rejects.toThrow(/different accounts/);
    });

    it('records the decoded sponsor error as evidence for a rejected case', async () => {
      const c = chain(() => '0x1', [ADDR.C]);
      const s = await runProof(cfg(), deps(c.req, {}), { execute: false, statePath, only: ['c-unauthorised'] });
      expect(s.results[0].preflight.find((p) => p.id === 'willPay')?.status).toBe('fail');
      expect('willPayError' in s.results[0]).toBe(true);
    });

    it('stops an account after a tx that is not mined, so later cases do not queue behind a stuck nonce', async () => {
      const c = chain();
      const req: ProveDeps['req'] = async (m, p) => (m === 'eth_getTransactionReceipt' ? null : c.req(m, p));
      const s = await runProof(cfg(), deps(req), { execute: true, statePath, only: ['a-valid', 'interleaved-a', 'interleaved-b'] });
      expect(s.results.find((r) => r.id === 'a-valid')!.outcome).toBe('not mined');
      expect(s.results.find((r) => r.id === 'interleaved-a')?.executed ?? false).toBe(false);
    });

    it('refuses to build a case while the account has a pending (unmined) nonce', async () => {
      const c = chain();
      const req: ProveDeps['req'] = async (m, p) => {
        if (m === 'eth_getTransactionCount') return (p as string[])[1] === 'pending' ? '0x1' : '0x0';
        return c.req(m, p);
      };
      const log: string[] = [];
      const s = await runProof(cfg(), deps(req, KEYS, log), { execute: true, statePath, only: ['b-control'] });
      expect(c.sent).toHaveLength(0);
      expect(s.results[0]?.executed ?? false).toBe(false);
      expect(log.join('\n')).toMatch(/pending/);
    });

    it('settles pending cases of every account on resume, even outside --only', async () => {
      const c = chain();
      let mined = false;
      const req: ProveDeps['req'] = async (m, p) => (m === 'eth_getTransactionReceipt' && !mined ? null : c.req(m, p));
      await runProof(cfg(), deps(req), { execute: true, statePath, only: ['a-valid'] });
      mined = true;
      const s = await runProof(cfg(), deps(req), { execute: true, statePath, only: ['b-control'] });
      expect(s.results.find((r) => r.id === 'a-valid')!.outcome).toBe('success');
    });

    it('binds the state file to the accounts, app and call', async () => {
      const c = chain();
      await runProof(cfg(), deps(c.req, {}), { execute: false, statePath, only: ['b-control'] });
      await expect(runProof(cfg({ accounts: { ...ADDR, A: APP } }), deps(c.req, {}), { execute: false, statePath })).rejects.toThrow(/different accounts, app or call/);
    });

    it('expands --only to the whole group (a race or an interleave is never split)', async () => {
      const c = chain();
      const s = await runProof(cfg({ microPool: true }), deps(c.req), { execute: true, statePath, only: ['race-b'] });
      expect(s.results.map((r) => r.id).sort()).toEqual(['race-a', 'race-b']);
    });

    it('rejects unknown case ids', async () => {
      const c = chain();
      await expect(runProof(cfg(), deps(c.req, {}), { execute: false, statePath, only: ['b-contrl'] })).rejects.toThrow(/unknown case/);
    });

    it('decodes a quota getter that returns several values (e.g. GuardedSponsor.budgets) instead of one huge number', async () => {
      const c = chain();
      const sig = 'function budgets(address) view returns (uint64 periodStart, uint32 calls, uint128 spent, uint64 lastBlock)';
      const sel = toFunctionSelector(sig);
      const word = (n: bigint) => n.toString(16).padStart(64, '0');
      const req: ProveDeps['req'] = async (m, p) => {
        const q = (p as { to?: string; data?: string }[])[0];
        if (m === 'eth_call' && q?.data?.startsWith(sel)) return `0x${word(1700000000n)}${word(2n)}${word(3000n)}${word(42n)}`;
        return c.req(m, p);
      };
      const s = await runProof(cfg({ sponsorReads: [sig] }), deps(req), { execute: true, statePath, only: ['a-valid'] });
      expect(s.results[0].quota).toEqual({ budgets: { before: 'periodStart=1700000000 calls=2 spent=3000 lastBlock=42', after: 'periodStart=1700000000 calls=2 spent=3000 lastBlock=42' } });
      expect(s.initial?.accounts.A.reads.budgets).toBe('periodStart=1700000000 calls=2 spent=3000 lastBlock=42');
    });

    it('records quota reads at N-1 and N around each mined case', async () => {
      const c = chain();
      const s = await runProof(cfg({ sponsorReads: ['function quotaOf(address) view returns (uint256)'] }), deps(c.req), { execute: true, statePath, only: ['a-valid'] });
      expect(s.results[0].quota).toEqual({ quotaOf: { before: '1', after: '1' } });
    });

    describe('the app-revert case must show the quota was still charged', () => {
      const sig = 'function budgets(address) view returns (uint64 periodStart, uint32 calls, uint128 spent, uint64 lastBlock)';
      const sel = toFunctionSelector(sig);
      const word = (n: bigint) => n.toString(16).padStart(64, '0');
      const withBudgets = (callsAt: (block: string) => bigint) => {
        const c = chain(() => '0x0');
        const req: ProveDeps['req'] = async (m, p) => {
          const q = p as [{ data?: string }, string];
          if (m === 'eth_call' && q[0]?.data?.startsWith(sel)) return `0x${word(1700000000n)}${word(callsAt(q[1]))}${word(callsAt(q[1]) * 1000n)}${word(42n)}`;
          return c.req(m, p);
        };
        return req;
      };

      it('passes when the sender budget grows across the reverted tx (blocks N-1 -> N)', async () => {
        const req = withBudgets((b) => (b === '0x65' ? 1n : 0n));
        const s = await runProof(cfg({ sponsorReads: [sig] }), deps(req), { execute: true, statePath, only: ['a-app-revert'] });
        expect(s.results[0].outcome).toBe('reverted');
        expect(s.results[0].pass).toBe(true);
        expect(s.results[0].quotaCheck).toMatch(/charged/);
      });

      it('FAILS when the budget is unchanged: the vault paid but no quota was used (the guard would be unsafe)', async () => {
        const req = withBudgets(() => 0n);
        const s = await runProof(cfg({ sponsorReads: [sig] }), deps(req), { execute: true, statePath, only: ['a-app-revert'] });
        expect(s.results[0].outcome).toBe('reverted');
        expect(s.results[0].pass).toBe(false);
        expect(s.results[0].quotaCheck).toMatch(/unchanged/);
        const md = await renderProof(cfg({ sponsorReads: [sig] }), s, async () => null, REGISTRY, 'https://e.x');
        expect(md).toMatch(/quota unchanged/);
      });

      it('says so, without failing, when no quota getter is configured', async () => {
        const c = chain(() => '0x0');
        const s = await runProof(cfg(), deps(c.req), { execute: true, statePath, only: ['a-app-revert'] });
        expect(s.results[0].pass).toBe(true);
        expect(s.results[0].quotaCheck).toMatch(/not checked/);
      });
    });

    it('uses a configured spoof payload for the C-spoofs-A case', () => {
      const c2 = cfg({ spoofPayerData: '0x1234' });
      const spec = cases(c2).find((x) => x.id === 'c-spoofs-a')!.spec(c2, REGISTRY);
      expect(spec.payerData).toBe('0x1234');
    });

    it('still writes the proof when fee attribution fails (e.g. an unreadable tx in the block)', async () => {
      const c = chain();
      const s = await runProof(cfg(), deps(c.req), { execute: true, statePath, only: ['b-control'] });
      const md = await renderProof(cfg(), s, async () => null, REGISTRY, 'https://e.x');
      expect(md).toMatch(/Fee attribution could not be computed/);
      expect(md).toContain('B sends a valid sponsored call');
    });
  });

  describe('fees from the config (a sponsor with a fee cap below 2 x base fee)', () => {
    it('sends every sponsored case at the configured maxFee and tip', async () => {
      const c = chain();
      await runProof(cfg({ maxFee: '1000000000', tip: '0' }), deps(c.req), { execute: true, statePath, only: ['b-control', 'a-app-revert'] });
      expect(c.sent).toHaveLength(2);
      for (const raw of c.sent) expect(decodeSponsoredTx(raw as Hex)).toMatchObject({ maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 0n });
    });

    it('keeps the default fee (2 x base + tip) when the config sets none', async () => {
      const c = chain();
      await runProof(cfg(), deps(c.req), { execute: true, statePath, only: ['b-control'] });
      expect(decodeSponsoredTx(c.sent[0] as Hex).maxFeePerGas).toBe(2_000_000_000n);
    });

    it('refuses a maxFee below the current base fee before anything is sent, also in a dry run', async () => {
      const c = chain();
      await expect(runProof(cfg({ maxFee: '999999999' }), deps(c.req), { execute: false, statePath })).rejects.toThrow(/maxFee 999999999 is below the current base fee 1000000000/);
      await expect(runProof(cfg({ maxFee: '999999999' }), deps(c.req), { execute: true, statePath })).rejects.toThrow(/below the current base fee/);
      expect(c.sent).toHaveLength(0);
    });

    it('refuses malformed fee settings and a tip above maxFee', async () => {
      const c = chain();
      await expect(runProof(cfg({ maxFee: '1e9' }), deps(c.req), { execute: false, statePath })).rejects.toThrow(/maxFee must be a whole number of wei/);
      await expect(runProof(cfg({ maxFee: '1000000000', tip: '-1' }), deps(c.req), { execute: false, statePath })).rejects.toThrow(/tip must be a whole number of wei/);
      await expect(runProof(cfg({ maxFee: '1000000000', tip: '1000000001' }), deps(c.req), { execute: false, statePath })).rejects.toThrow(/tip .* is above maxFee/);
    });
  });

  describe('micro-pool race settings', () => {
    it('sends both racing requests with the configured race gas (the pool is sized for one request at the cap)', async () => {
      const c = chain();
      await runProof(cfg({ microPool: true, raceGas: '150000' }), deps(c.req), { execute: true, statePath, only: ['race-a', 'race-b'] });
      expect(c.sent.map((raw) => decodeSponsoredTx(raw as Hex).gasLimit)).toEqual([150_000n, 150_000n]);
    });

    it('defaults the race gas to 200000', async () => {
      const c = chain();
      await runProof(cfg({ microPool: true }), deps(c.req), { execute: true, statePath, only: ['race-a', 'race-b'] });
      expect(c.sent.map((raw) => decodeSponsoredTx(raw as Hex).gasLimit)).toEqual([200_000n, 200_000n]);
    });

    it('refuses a malformed race gas', async () => {
      const c = chain();
      await expect(runProof(cfg({ microPool: true, raceGas: '0x30d40' }), deps(c.req), { execute: false, statePath })).rejects.toThrow(/raceGas must be a whole number/);
    });

    it('calls 0 of 2 approved inconclusive in the report: the rule holds, but nothing shows the pool admitted one', async () => {
      const c = chain();
      const s = await runProof(cfg({ microPool: true }), deps(c.req), { execute: true, statePath, only: ['race-a', 'race-b'] });
      const none = { ...s, results: s.results.map((r) => ({ ...r, hash: undefined, outcome: 'rejected' as const })) };
      const md = await renderProof(cfg({ microPool: true }), none, async () => null, REGISTRY, 'https://e.x');
      expect(md).toMatch(/Approved: 0 of 2/);
      expect(md).toMatch(/inconclusive/);
      expect(md).not.toMatch(/Approved: 0 of 2[^\n]*holds ✅/);
    });
  });

  describe('race review fixes', () => {
    it('a micro-pool config runs only the race (other cases would spend the one-request pool first)', () => {
      expect(cases(cfg({ microPool: true })).map((c) => c.id)).toEqual(['race-a', 'race-b']);
    });

    it('does not send the race when either racer would be declined on its own (nothing to race for)', async () => {
      const c = chain(() => '0x1', [ADDR.B]);
      const s = await runProof(cfg({ microPool: true }), deps(c.req), { execute: true, statePath, only: ['race-a'] });
      expect(c.sent).toHaveLength(0);
      expect(s.results.find((r) => r.id === 'race-b')!.blocked).toMatch(/each racer must pass preflight on its own/);
      expect(s.results.every((r) => !r.executed)).toBe(true);
    });

    it('counts a sponsor-approved call whose app reverted as approved: two approvals violate the rule', async () => {
      const c = chain();
      const s = await runProof(cfg({ microPool: true }), deps(c.req), { execute: true, statePath, only: ['race-a'] });
      const both = { ...s, results: s.results.map((r) => ({ ...r, hash: undefined, outcome: (r.id === 'race-a' ? 'success' : 'reverted') as 'success' | 'reverted' })) };
      const md = await renderProof(cfg({ microPool: true }), both, async () => null, REGISTRY, 'https://e.x');
      expect(md).toMatch(/Approved: 2 of 2.*violated/);
    });

    it('only settled racers count in "of N"', async () => {
      const c = chain();
      const s = await runProof(cfg({ microPool: true }), deps(c.req), { execute: true, statePath, only: ['race-a'] });
      const half = { ...s, results: s.results.map((r) => ({ ...r, hash: undefined, outcome: (r.id === 'race-a' ? 'success' : 'not mined') as 'success' | 'not mined' })) };
      const md = await renderProof(cfg({ microPool: true }), half, async () => null, REGISTRY, 'https://e.x');
      expect(md).toMatch(/Approved: 1 of 1 settled/);
    });
  });
});
