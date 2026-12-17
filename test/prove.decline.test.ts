/**
 * On Pharos a sponsor that declines in willPay does not keep the transaction out of the block: it is
 * included with status 0 and the SENDER pays its gas. A reverted app call also has status 0, but there
 * the sponsor pays. The proof runner must tell the two apart by who paid.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeFunctionData, keccak256, parseAbi, toFunctionSelector, toHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { proofExit, renderProof, renderSavedProof, runProof, type ProofConfig, type ProveDeps, type Who } from '../src/prove.ts';

const key = (w: string) => keccak256(toHex(`decline test ${w}`));
const KEYS: Record<Who, Hex> = { A: key('A'), B: key('B'), C: key('C') };
const ADDR = Object.fromEntries((['A', 'B', 'C'] as Who[]).map((w) => [w, privateKeyToAccount(KEYS[w]).address])) as Record<Who, Address>;
const SPONSOR: Address = '0xfa219f1493d5ee63cebc266327e40f0a299d431b';
const REGISTRY: Address = '0x6971878d08a820dcd2ac83a879752788ade4f6c5';
const APP: Address = '0x00000000000000000000000000000000000000b2';
const TRUE = `0x${'0'.repeat(63)}1`;
const FALSE = `0x${'0'.repeat(64)}`;
const x = (n: bigint) => `0x${n.toString(16)}`;
const QUOTA = 'function remainingBudgetWei(address) view returns (uint256)';
const RUN0 = encodeFunctionData({ abi: parseAbi(['function run(uint256 input)']), functionName: 'run', args: [0n] });
const revert = () => Object.assign(new Error('execution reverted'), { code: 3, data: '0x' });

const cfg = (o: Partial<ProofConfig> = {}): ProofConfig => ({ sponsor: SPONSOR, app: APP, call: 'function run(uint256 input)', accounts: ADDR, sponsorReads: [QUOTA], ...o });

interface Opts {
  /** Senders the sponsor declines by returning false (as ChallengeSponsor does). */
  decline: Address[];
  /** Receipt status for every mined tx. */
  status: string;
  /** Whether a declined sender is charged gas in the block of its tx. */
  senderCharged: boolean;
  /** Quota read for a sender at a block. */
  quota: (block: string) => bigint;
  /** Whether the sponsor has a checkPayment view. */
  check?: boolean;
  /** Whether the sponsor has QuotaSponsor's explain view (declined senders: NoCallsLeft). */
  explain?: boolean;
}

function chain(o: Partial<Opts> = {}) {
  const opt: Opts = { decline: [], status: '0x0', senderCharged: true, quota: () => 1000n, ...o };
  const sent: string[] = [];
  const byHash = new Map<string, string>();
  const declined = (from?: string) => opt.decline.some((d) => d.toLowerCase() === from?.toLowerCase());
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
      case 'eth_getBalance': {
        const [who, block] = params as [string, string];
        // the block of every receipt is 0x65; a declined sender pays 50,000 gas at 1 gwei there
        return x(10n ** 18n - (block === '0x65' && opt.senderCharged && declined(who) ? 50_000n * 10n ** 9n : 0n));
      }
      case 'eth_getTransactionCount':
        return '0x0';
      case 'eth_call':
        if (p[0].to.toLowerCase() === SPONSOR) {
          if (p[0].data.startsWith('0xba6e0dc6')) {
            // checkPayment: (decision, reserveWei, remainingWei); a sponsor without the view reverts
            if (!opt.check) throw revert();
            const w = (n: bigint) => n.toString(16).padStart(64, '0');
            return declined(p[0].from) ? `0x${w(9n)}${w(128n)}${w(0n)}` : `0x${w(0n)}${w(128n)}${w(1000n)}`;
          }
          if (opt.explain && p[0].data.startsWith('0x16e887a5')) {
            const w = (n: bigint) => n.toString(16).padStart(64, '0');
            return declined(p[0].from) ? `0x${w(10n)}${w(600n)}` : `0x${w(0n)}${w(600n)}`;
          }
          if (p[0].data.startsWith(toFunctionSelector(QUOTA))) return `0x${opt.quota((params as string[])[1]).toString(16).padStart(64, '0')}`;
          return declined(p[0].from) ? FALSE : TRUE;
        }
        return p[0].data.startsWith('0x14bf9d2b') ? x(0n) : x(10n ** 21n);
      case 'eth_estimateGas':
        if (p[0].to?.toLowerCase() === APP && p[0].data === RUN0) throw revert();
        return x(60_000n);
      case 'eth_sendRawTransaction': {
        const raw = p[0] as unknown as string;
        sent.push(raw);
        byHash.set(keccak256(raw as Hex), raw);
        return keccak256(raw as Hex);
      }
      case 'eth_getTransactionReceipt': {
        const raw = byHash.get(p[0] as unknown as string);
        return raw ? { status: opt.status, blockNumber: '0x65', gasUsed: x(50_000n), effectiveGasPrice: x(10n ** 9n), transactionIndex: '0x0' } : null;
      }
    }
    throw new Error(`unexpected ${method}`);
  };
  return { req, sent };
}

let dir: string;
let statePath: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lk-decline-'));
  statePath = join(dir, 'proof-state.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const deps = (req: ProveDeps['req'], log: string[] = []): ProveDeps => ({ req, registry: REGISTRY, keys: KEYS, sleep: async () => {}, log: (s) => log.push(s) });

describe('a sponsor decline that is still included (status 0, the sender pays)', () => {
  it('is recorded as rejected with its receipt, what the sender paid, and the unchanged quota', async () => {
    const c = chain({ decline: [ADDR.C] });
    const s = await runProof(cfg(), deps(c.req), { execute: true, statePath, only: ['c-unauthorised'] });
    expect(c.sent).toHaveLength(1);
    const r = s.results[0];
    expect(r).toMatchObject({ outcome: 'rejected', pass: true, block: '101', senderPaidWei: (50_000n * 10n ** 9n).toString() });
    expect(r.quotaCheck).toMatch(/quota unchanged/);
    const md = await renderProof(cfg(), s, async () => null, REGISTRY, 'https://e.x');
    const row = md.split('\n').find((l) => l.includes('`c-unauthorised`'))!;
    expect(row).toContain(`https://e.x/tx/${r.hash}`);
    expect(row).toMatch(/rejected ✅/);
    expect(row).toMatch(/declined by the sponsor.*sender paid 50000000000000 wei/);
    expect(row).not.toMatch(/not admitted/);
  });

  it('an app revert stays "reverted": status 0 too, but the sender paid nothing', async () => {
    const c = chain({ quota: (b) => (b === '0x65' ? 600n : 1000n) });
    const s = await runProof(cfg(), deps(c.req), { execute: true, statePath, only: ['a-app-revert'] });
    expect(s.results[0]).toMatchObject({ outcome: 'reverted', pass: true });
    expect(s.results[0].senderPaidWei).toBeUndefined();
    expect(s.results[0].quotaCheck).toMatch(/charged despite/);
  });

  it('FAILS a declined request that still used quota', async () => {
    const c = chain({ decline: [ADDR.C], quota: (b) => (b === '0x65' ? 600n : 1000n) });
    const s = await runProof(cfg(), deps(c.req), { execute: true, statePath, only: ['c-unauthorised'] });
    expect(s.results[0]).toMatchObject({ outcome: 'rejected', pass: false });
    expect(s.results[0].quotaCheck).toMatch(/quota changed/);
  });

  const FEE = 50_000n * 10n ** 9n;
  /** The sender's balance at the receipt block is lower by `loss`, whatever the sponsor decided. */
  const losing = (real: ProveDeps['req'], loss: bigint): ProveDeps['req'] => async (m, p) =>
    m === 'eth_getBalance' && (p as string[])[1] === '0x65' ? x(10n ** 18n - loss) : real(m, p);

  it('FAILS a control call that succeeded but whose sender paid the fee', async () => {
    const c = chain({ status: '0x1' });
    const s = await runProof(cfg(), deps(losing(c.req, FEE)), { execute: true, statePath, only: ['b-control'] });
    expect(s.results[0]).toMatchObject({ outcome: 'success', pass: false, senderPaidWei: FEE.toString() });
  });

  it('does not call it a decline when the sender lost something other than exactly the fee', async () => {
    // e.g. the sponsor wrongly approved (app reverted, vault paid) and C's balance fell for another reason
    const c = chain();
    const s = await runProof(cfg(), deps(losing(c.req, 7n)), { execute: true, statePath, only: ['c-unauthorised'], force: true });
    const r = s.results[0];
    expect(r.outcome).not.toBe('rejected');
    expect(r.pass).toBe(false);
    expect(r.payerUnclear).toMatch(/neither 0 .* nor the fee/);
    const md = await renderProof(cfg(), s, async () => null, REGISTRY, 'https://e.x');
    expect(md.split('\n').find((l) => l.includes('`c-unauthorised`'))).toMatch(/neither 0/);
  });

  it('names the sponsor rule when the sponsor has a checkPayment view, and shows the quota a call reserves', async () => {
    const c = chain({ decline: [ADDR.C], check: true });
    const s = await runProof(cfg(), deps(c.req), { execute: false, statePath, only: ['c-unauthorised', 'b-control'] });
    const byId = Object.fromEntries(s.results.map((r) => [r.id, r]));
    expect(byId['c-unauthorised'].sponsorDecision).toBe('InsufficientBudget');
    expect(byId['c-unauthorised'].preflight.find((p) => p.id === 'willPay')!.detail).toMatch(/sponsor declines: InsufficientBudget/);
    expect(byId['b-control'].sponsorDecision).toBeUndefined();
    expect(byId['b-control'].preflight.find((p) => p.id === 'quota')).toMatchObject({ status: 'pass', detail: expect.stringMatching(/reserves 128 wei .* of 1000 wei: 7 such calls fit/) });
  });

  it('adds no quota line and keeps the plain wording for a sponsor without the view', async () => {
    const c = chain({ decline: [ADDR.C] });
    const s = await runProof(cfg(), deps(c.req), { execute: false, statePath, only: ['c-unauthorised', 'b-control'] });
    expect(s.results.flatMap((r) => r.preflight).some((p) => p.id === 'quota')).toBe(false);
    expect(s.results.find((r) => r.id === 'c-unauthorised')!.preflight.find((p) => p.id === 'willPay')!.detail).toMatch(/must be exactly true/);
  });

  it('the race rule never clears a failed check: a declined racer whose quota moved still fails', async () => {
    // B is declined (pays its own fee) but its quota moves anyway; A is approved and its call reverts.
    const c = chain({ decline: [ADDR.B], quota: (b) => (b === '0x65' ? 600n : 1000n) });
    // preflight predicts B's decline, so the race is blocked unless forced; forced here to test the judging
    const s = await runProof(cfg({ microPool: true }), deps(c.req), { execute: true, statePath, only: ['race-a'], force: true });
    const byId = Object.fromEntries(s.results.map((r) => [r.id, r]));
    expect(byId['race-b']).toMatchObject({ outcome: 'rejected', pass: false });
    expect(byId['race-b'].quotaCheck).toMatch(/quota changed/);
    expect(byId['race-a'].pass).toBe(true); // at most one approval: the race rule itself holds
  });

  it('FAILS a case whose sender balance could not be read: a decline was not ruled out', async () => {
    const c = chain({ quota: (b) => (b === '0x65' ? 600n : 1000n) });
    const req: ProveDeps['req'] = async (m, p) => {
      if (m === 'eth_getBalance' && (p as string[])[1] === '0x65') throw new Error('historical state unavailable');
      return c.req(m, p);
    };
    const s = await runProof(cfg(), deps(req), { execute: true, statePath, only: ['a-app-revert'] });
    expect(s.results[0]).toMatchObject({ outcome: 'reverted', pass: false });
    expect(s.results[0].payerUnclear).toMatch(/could not read/);
  });

  it('a declined request joins the fee attribution, where the sender is shown as the payer', async () => {
    const c = chain({ decline: [ADDR.C] });
    const s = await runProof(cfg(), deps(c.req), { execute: true, statePath, only: ['c-unauthorised'] });
    const asked: string[] = [];
    const md = await renderProof(cfg(), s, async (m, p) => {
      asked.push(`${m} ${JSON.stringify(p)}`);
      throw new Error('stop here');
    }, REGISTRY, 'https://e.x');
    expect(asked.join('\n')).toContain(s.results[0].hash);
    expect(md).toMatch(/## Fee attribution/);
  });
});

describe('render-only: the proof re-rendered from a saved state', () => {
  it('rewrites the markdown from the state file without signing or sending, naming the explain reason', async () => {
    const c = chain({ decline: [ADDR.C], explain: true });
    const s = await runProof(cfg(), deps(c.req), { execute: true, statePath, only: ['c-unauthorised'] });
    expect(c.sent).toHaveLength(1);
    const asked: string[] = [];
    const md = await renderSavedProof(cfg(), statePath, async (m, p) => {
      asked.push(m);
      return c.req(m, p);
    }, REGISTRY, 'https://e.x');
    expect(c.sent).toHaveLength(1); // nothing new was sent
    expect(asked.filter((m) => /^eth_send|^eth_sign/.test(m))).toEqual([]);
    const row = md.split('\n').find((l) => l.includes('`c-unauthorised`'))!;
    expect(row).toContain(`https://e.x/tx/${s.results[0].hash}`);
    expect(row).toMatch(/sponsor's rule \(explain replayed on block 100\): NoCallsLeft/);
  });

  it('refuses to print one config\'s accounts, app or call over results recorded for another', async () => {
    const c = chain({ decline: [ADDR.C] });
    await runProof(cfg(), deps(c.req), { execute: true, statePath, only: ['c-unauthorised'] });
    const render = (o: Partial<ProofConfig>) => renderSavedProof(cfg(o), statePath, c.req, REGISTRY, 'https://e.x');
    await expect(render({ accounts: { ...ADDR, B: SPONSOR } })).rejects.toThrow(/recorded for different accounts, app or call/);
    await expect(render({ app: SPONSOR })).rejects.toThrow(/recorded for different/);
    await expect(render({ call: 'function other(uint256 input)' })).rejects.toThrow(/recorded for different/);
    await expect(render({ sponsor: APP })).rejects.toThrow(/different chain or sponsor/);
    await expect(render({})).resolves.toContain('# Submission proof');
  });

  it('exit code: 2 for a failed case, 3 for one that is pending or was not sent, 0 only when all is well', () => {
    const r = (o: object) => ({ chainId: '1', sponsor: SPONSOR, results: [{ id: 'x', executed: true, outcome: 'success', pass: true, ...o }] }) as unknown as Parameters<typeof proofExit>[0];
    expect(proofExit(r({}), true).code).toBe(0);
    expect(proofExit(r({ pass: false }), true)).toMatchObject({ code: 2, failed: ['x'] });
    expect(proofExit(r({ outcome: 'not mined', pass: false }), true)).toMatchObject({ code: 3, pending: ['x'] });
    expect(proofExit(r({ outcome: undefined }), true).code).toBe(3);
    const blocked = r({ executed: false, outcome: undefined, blocked: 'no quota' });
    expect(proofExit(blocked, true).code).toBe(3);
    expect(proofExit(blocked, false).code).toBe(0); // a dry run reports it, and sends nothing anyway
    expect(proofExit(r({ pass: false }), false).code).toBe(2);
    expect(proofExit(r({ executed: false, outcome: undefined }), 'saved')).toMatchObject({ code: 3, blocked: [{ id: 'x' }] }); // a saved dry run proves nothing
  });

  it('a case skipped because its account has pending transactions is recorded as not sent: exit code 3', async () => {
    const c = chain({ decline: [ADDR.C] });
    const req: ProveDeps['req'] = async (m, p) => (m === 'eth_getTransactionCount' && (p as string[])[1] === 'pending' ? '0x1' : c.req(m, p));
    const s = await runProof(cfg(), deps(req), { execute: true, statePath, only: ['c-unauthorised'] });
    expect(c.sent).toHaveLength(0);
    expect(s.results[0]).toMatchObject({ id: 'c-unauthorised', executed: false, blocked: expect.stringMatching(/pending/) });
    expect(proofExit(s, true).code).toBe(3);
    const again = await runProof(cfg(), deps(c.req), { execute: true, statePath, only: ['c-unauthorised'] });
    expect(c.sent).toHaveLength(1);
    expect(again.results[0].blocked).toBeUndefined();
  });

  it('refuses a missing state file instead of running the proof', async () => {
    const c = chain();
    await expect(renderSavedProof(cfg(), join(dir, 'missing.json'), c.req, REGISTRY, 'https://e.x')).rejects.toThrow(/no proof state/);
    expect(c.sent).toHaveLength(0);
  });
});
