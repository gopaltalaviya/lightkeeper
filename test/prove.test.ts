import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { keccak256, toHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadState, renderProof, runProof, type ProofConfig, type ProveDeps, type Who } from '../src/prove.ts';

const key = (w: string) => keccak256(toHex(`prove test ${w}`));
const KEYS: Record<Who, Hex> = { A: key('A'), B: key('B'), C: key('C') };
const ADDR = Object.fromEntries((['A', 'B', 'C'] as Who[]).map((w) => [w, privateKeyToAccount(KEYS[w]).address])) as Record<Who, Address>;
const SPONSOR: Address = '0x78e4f60a08118f57b63f063bac296cc38a4ada66';
const REGISTRY: Address = '0x6971878d08a820dcd2ac83a879752788ade4f6c5';
const APP: Address = '0x00000000000000000000000000000000000000b2';
const TRUE = `0x${'0'.repeat(63)}1`;
const x = (n: bigint) => `0x${n.toString(16)}`;

const cfg = (o: Partial<ProofConfig> = {}): ProofConfig => ({ sponsor: SPONSOR, app: APP, call: 'function store(uint256 x)', accounts: ADDR, ...o });

function chain(receiptStatus: (raw: string) => string = () => '0x1') {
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
        if (p[0].to.toLowerCase() === SPONSOR) return TRUE;
        return p[0].data.startsWith('0x14bf9d2b') ? x(0n) : x(10n ** 21n);
      case 'eth_estimateGas':
        return x(60_000n);
      case 'eth_sendRawTransaction': {
        const raw = p[0] as unknown as string;
        sent.push(raw);
        byHash.set(keccak256(raw as Hex), raw);
        return keccak256(raw as Hex);
      }
      case 'eth_getTransactionReceipt': {
        const raw = byHash.get(p[0] as unknown as string);
        return raw ? { status: receiptStatus(raw), blockNumber: '0x65', gasUsed: '0xea60' } : null;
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
});
