import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeErrorResult, keccak256, toHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { attributionExit, reportExit, seesDeclines, main, parseAmount, type CliDeps } from '../src/cli.ts';
import { appErrorsAbi, revertText } from '../src/preflight.ts';
import { guardErrorsAbi } from '../src/guard-abi.ts';
import { decodeSponsoredTx, recoverSender } from '../src/tx.ts';
import { decodePayerData } from '../src/voucher.ts';

const KEY = keccak256(toHex('cli test sender'));
const SENDER = privateKeyToAccount(KEY).address;
const SPONSOR: Address = '0x78e4f60a08118f57b63f063bac296cc38a4ada66';
const APP: Address = '0x00000000000000000000000000000000000000b2';
const TRUE = `0x${'0'.repeat(63)}1`;
const x = (n: bigint) => `0x${n.toString(16)}`;

interface World {
  chainId?: bigint;
  willPay?: 'true' | { error: Hex };
  bodyGas?: bigint;
  willPayExec?: bigint;
  sent: string[];
  receipt?: Record<string, string>;
  calls: string[];
  /** Per-address balance and nonce (lowercase keys); others get 1 ether and nonce 3. */
  accounts?: Record<string, { balance: bigint; nonce: bigint }>;
}

function calldataGas(h: string): bigint {
  let g = 0n;
  for (let i = 2; i < h.length; i += 2) g += h.slice(i, i + 2) === '00' ? 4n : 16n;
  return g;
}

function deps(w: World, env: Record<string, string> = {}): CliDeps & { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    env,
    print: (s) => out.push(s),
    printErr: (s) => err.push(s),
    sleep: async () => {},
    request: async (method, params) => {
      w.calls.push(method);
      const p = params as Record<string, string>[];
      switch (method) {
        case 'eth_chainId':
          return x(w.chainId ?? 688689n);
        case 'eth_getBlockByNumber':
          return { number: '0x64', timestamp: '0x1000', baseFeePerGas: x(1_000_000_000n), transactions: [] };
        case 'eth_blockNumber':
          return '0x64';
        case 'eth_getCode':
          return [SPONSOR, '0x6971878d08a820dcd2ac83a879752788ade4f6c5'].includes((p[0] as unknown as string).toLowerCase()) ? '0x6080' : '0x';
        case 'eth_getBalance':
          return x(w.accounts?.[(p[0] as unknown as string).toLowerCase()]?.balance ?? 10n ** 18n);
        case 'eth_getTransactionCount':
          return x(w.accounts?.[(p[0] as unknown as string).toLowerCase()]?.nonce ?? 3n);
        case 'eth_call': {
          const to = p[0].to.toLowerCase();
          if (to === SPONSOR) {
            if (w.willPay && w.willPay !== 'true') throw Object.assign(new Error('execution reverted'), { data: w.willPay.error });
            return TRUE;
          }
          return x(10n ** 21n); // registry: locked; withdrawalOf answers the same, so tests set it explicitly below
        }
        case 'eth_estimateGas': {
          const to = p[0].to?.toLowerCase();
          if (to === SPONSOR) return x(21_000n + calldataGas(p[0].data) + (w.willPayExec ?? 40_000n));
          return x(w.bodyGas ?? 30_000n);
        }
        case 'eth_sendRawTransaction':
          w.sent.push(p[0] as unknown as string);
          return keccak256(p[0] as unknown as Hex);
        case 'eth_getTransactionReceipt':
          return w.receipt ?? null;
      }
      throw new Error(`unexpected ${method}`);
    },
  };
}

const world = (o: Partial<World> = {}): World => ({ sent: [], calls: [], ...o });
// registry withdrawalOf must be 0: route it by selector
function withVault(d: ReturnType<typeof deps>): ReturnType<typeof deps> {
  const inner = d.request!;
  d.request = async (m, params) => {
    const p = params as Record<string, string>[];
    if (m === 'eth_call' && p[0].data?.startsWith('0x14bf9d2b')) return x(0n);
    return inner(m, params);
  };
  return d;
}

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'lk-cli-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('lk CLI', () => {
  it('explain: decodes a sponsor rejection into plain language', async () => {
    const d = deps(world());
    const data = encodeErrorResult({ abi: guardErrorsAbi, errorName: 'GasCapExceeded', args: [500_000n, 150_000n] });
    expect(await main(['explain', data], d)).toBe(0);
    expect(d.out.join('\n')).toMatch(/GasCapExceeded\(500000, 150000\)/);
    expect(d.out.join('\n')).toMatch(/above the cap/);
  });

  it('doctor: fails on the wrong chain, reports keys without printing them', async () => {
    const bad = deps(world({ chainId: 1n }), { LK_SENDER_KEY: KEY, LK_VOUCHER_KEY: '0x1234' });
    expect(await main(['doctor'], bad)).toBe(1);
    const text = bad.out.join('\n');
    expect(text).toMatch(/chain id 1/);
    expect(text).toContain(SENDER);
    expect(text).toMatch(/LK_VOUCHER_KEY.*malformed/);
    expect(text).not.toContain(KEY.slice(2));
    expect(await main(['doctor'], deps(world(), { LK_SENDER_KEY: KEY }))).toBe(0);
  });

  describe('doctor: testnet readiness of the proof accounts', () => {
    const k = (n: string) => keccak256(toHex(`doctor ${n}`));
    const a = (key: Hex) => privateKeyToAccount(key).address.toLowerCase();
    const env = { LK_DEPLOYER_KEY: k('deployer'), LK_KEY_A: k('A'), LK_KEY_B: k('B'), LK_KEY_C: k('C') };

    it('passes and shows balance and nonce for every key when all accounts are ready', async () => {
      const d = deps(world(), env);
      expect(await main(['doctor'], d)).toBe(0);
      const text = d.out.join('\n');
      expect(text).toMatch(/PASS\s+LK_KEY_C\s.*balance 1 PROS, nonce 3/);
      for (const key of Object.values(env)) expect(text).not.toContain(key.slice(2));
    });

    it('fails on an unactivated account (nonce 0, balance 0): the node would reject it with errcode 80004', async () => {
      const d = deps(world({ accounts: { [a(env.LK_KEY_C)]: { balance: 0n, nonce: 0n } } }), env);
      expect(await main(['doctor'], d)).toBe(1);
      expect(d.out.join('\n')).toMatch(/FAIL\s+LK_KEY_C\s.*not activated.*80004/);
    });

    it('fails when the deployer has no PROS to deploy and fund with', async () => {
      const d = deps(world({ accounts: { [a(env.LK_DEPLOYER_KEY)]: { balance: 0n, nonce: 5n } } }), env);
      expect(await main(['doctor'], d)).toBe(1);
      expect(d.out.join('\n')).toMatch(/FAIL\s+LK_DEPLOYER_KEY\s.*no PROS/);
    });

    it('never calls a local RPC (anvil) the live testnet, even with the same chain id', async () => {
      const local = deps(world(), { LK_RPC: 'http://127.0.0.1:18545' });
      await main(['doctor'], local);
      expect(local.out.join('\n')).toMatch(/chain id 688689 \(local chain, not the live testnet\)/);
      const live = deps(world(), { LK_RPC: 'https://rpc.example' });
      await main(['doctor'], live);
      expect(live.out.join('\n')).toMatch(/chain id 688689 \(Pharos Atlantic testnet\)/);
    });

    it('fails when A, B and C are not three different accounts (the proof would compare an account with itself)', async () => {
      const d = deps(world(), { ...env, LK_KEY_B: env.LK_KEY_A });
      expect(await main(['doctor'], d)).toBe(1);
      expect(d.out.join('\n')).toMatch(/FAIL\s+accounts\s.*LK_KEY_A and LK_KEY_B are the same account/);
    });
  });

  it('preflight: sizes gasLimit to body + envelope + willPay with a margin', async () => {
    const d = withVault(deps(world()));
    const code = await main(['preflight', '--sender', SENDER, '--to', APP, '--data', '0xabcd0001', '--payer', SPONSOR, '--json'], d);
    const r = JSON.parse(d.out.join(''));
    expect(code).toBe(0);
    expect(r.ok).toBe(true);
    expect(r.tx.gasLimit).toBe('84000'); // 70,000 required x 1.2
  });

  it('preflight: retries at the sponsor gas cap when the provisional limit is above it', async () => {
    const w = world();
    const d = withVault(deps(w));
    const inner = d.request!;
    d.request = async (m, params) => {
      const p = params as Record<string, string>[];
      // a sponsor whose cap is 150k: reject the provisional 300k limit, accept below the cap
      if (m === 'eth_call' && p[0].to.toLowerCase() === SPONSOR) {
        const gasWord = BigInt(`0x${p[0].data.slice(10 + 64 * 4, 10 + 64 * 5)}`);
        if (gasWord > 150_000n) throw Object.assign(new Error('reverted'), { data: encodeErrorResult({ abi: guardErrorsAbi, errorName: 'GasCapExceeded', args: [gasWord, 150_000n] }) });
      }
      return inner(m, params);
    };
    expect(await main(['preflight', '--sender', SENDER, '--to', APP, '--data', '0xabcd0001', '--payer', SPONSOR, '--json'], d)).toBe(0);
    expect(JSON.parse(d.out.join('')).tx.gasLimit).toBe('84000');
  });

  it('send: preflights, signs a 0x53 tx as the env-key sender, broadcasts and waits', async () => {
    const w = world({ receipt: { status: '0x1', blockNumber: '0x65', gasUsed: '0x1', effectiveGasPrice: '0x1', transactionIndex: '0x0' } });
    const d = withVault(deps(w, { LK_SENDER_KEY: KEY }));
    expect(await main(['send', '--to', APP, '--data', '0xabcd0001', '--payer', SPONSOR], d)).toBe(0);
    expect(w.sent).toHaveLength(1);
    const tx = decodeSponsoredTx(w.sent[0] as Hex);
    expect(tx.payer.toLowerCase()).toBe(SPONSOR);
    expect(tx.chainId).toBe(688689n);
    expect(tx.nonce).toBe(3n);
    expect(await recoverSender(tx)).toBe(SENDER);
    expect(d.out.join('\n')).toMatch(/success/);
  });

  it('send: refuses when preflight fails, unless --force', async () => {
    const reject = { error: encodeErrorResult({ abi: guardErrorsAbi, errorName: 'NotAuthorized' }) };
    const w = world({ willPay: reject });
    const d = withVault(deps(w, { LK_SENDER_KEY: KEY }));
    expect(await main(['send', '--to', APP, '--data', '0xabcd0001', '--payer', SPONSOR, '--gas', '100000'], d)).toBe(1);
    expect(w.sent).toHaveLength(0);
    expect(d.out.join('\n')).toMatch(/NotAuthorized/);
    const w2 = world({ willPay: reject, receipt: { status: '0x1', blockNumber: '0x65', gasUsed: '0x1', effectiveGasPrice: '0x1', transactionIndex: '0x0' } });
    const d2 = withVault(deps(w2, { LK_SENDER_KEY: KEY }));
    await main(['send', '--to', APP, '--data', '0xabcd0001', '--payer', SPONSOR, '--gas', '100000', '--force'], d2);
    expect(w2.sent).toHaveLength(1);
  });

  it('send: requires the sender key in the environment, never as a flag', async () => {
    const d = withVault(deps(world()));
    expect(await main(['send', '--to', APP, '--payer', SPONSOR], d)).toBe(1);
    expect(d.err.join('\n')).toMatch(/LK_SENDER_KEY/);
    expect(await main(['send', '--to', APP, '--payer', SPONSOR, '--key', KEY], d)).toBe(1);
  });

  it('keygen + voucher: post-quantum vouchers consume one-time keys durably', async () => {
    const seedFile = join(dir, 'pq.key');
    const state = join(dir, 'pq-state.json');
    const d = deps(world());
    expect(await main(['keygen', '--out', seedFile, '--height', '2'], d)).toBe(0);
    expect(existsSync(seedFile)).toBe(true);
    expect(d.out.join('\n')).toMatch(/setPqRoot\(0x[0-9a-f]{64}, 0x[0-9a-f]{64}, 2\)/);
    expect(await main(['keygen', '--out', seedFile], deps(world()))).toBe(1); // never overwrite a key

    const args = ['voucher', '--scheme', 'wots', '--seed-file', seedFile, '--height', '2', '--sponsor', SPONSOR,
      '--sender', SENDER, '--to', APP, '--data', '0xabcd0001', '--gas', '400000', '--max-fee', '2gwei', '--json'];
    const v1 = deps(world());
    expect(await main(args, v1)).toBe(0);
    const v2 = deps(world());
    expect(await main(args, v2)).toBe(0);
    const pd1 = decodePayerData(JSON.parse(v1.out.join('')).payerData);
    const pd2 = decodePayerData(JSON.parse(v2.out.join('')).payerData);
    expect([pd1.voucher.nonce, pd2.voucher.nonce]).toEqual([0n, 1n]);
    expect(JSON.parse(readFileSync(`${seedFile}.state.json`, 'utf8')).used).toEqual([0, 1]);
    // a missing state file is refused, never recreated at leaf 0
    const lost = deps(world());
    expect(await main([...args, '--state', state], lost)).toBe(1);
    expect(lost.err.join('\n')).toMatch(/missing/);
  });

  it('send and voucher refuse to sign for an unexpected chain', async () => {
    const w = world({ chainId: 1n });
    const d = withVault(deps(w, { LK_SENDER_KEY: KEY }));
    expect(await main(['send', '--to', APP, '--data', '0xabcd0001', '--payer', SPONSOR], d)).toBe(1);
    expect(w.sent).toHaveLength(0);
    expect(d.err.join('\n')).toMatch(/chain id 1.*688689/);
    const v = deps(world({ chainId: 1n }), { LK_VOUCHER_KEY: KEY });
    expect(await main(['voucher', '--scheme', 'ecdsa', '--sponsor', SPONSOR, '--sender', SENDER, '--to', APP, '--gas', '1', '--max-fee', '1'], v)).toBe(1);
  });

  it('rejects empty or malformed option values instead of falling back to defaults', async () => {
    const d = withVault(deps(world(), { LK_SENDER_KEY: KEY }));
    expect(await main(['preflight', '--to', APP, '--payer', SPONSOR, '--gas', ''], d)).toBe(1);
    expect(await main(['send', '--to', APP, '--payer', SPONSOR, '--timeout', 'abc'], d)).toBe(1);
    expect(await main(['voucher', '--scheme', 'ecdsa', '--sponsor', SPONSOR, '--sender', SENDER, '--to', APP, '--gas', '1', '--max-fee', '1', '--ttl', '-5'], d)).toBe(1);
    expect(await main(['preflight', '--to', APP, '--payer', SPONSOR, '--value', `${2n ** 256n}`], d)).toBe(1);
  });

  it('voucher: ECDSA scheme signs with LK_VOUCHER_KEY and needs an explicit gas limit', async () => {
    const vk = keccak256(toHex('cli voucher key'));
    const base = ['voucher', '--scheme', 'ecdsa', '--sponsor', SPONSOR, '--sender', SENDER, '--to', APP, '--data', '0xabcd0001', '--max-fee', '2gwei', '--json'];
    expect(await main(base, deps(world(), { LK_VOUCHER_KEY: vk }))).toBe(1); // no --gas
    const d = deps(world(), { LK_VOUCHER_KEY: vk });
    expect(await main([...base, '--gas', '300000', '--nonce', '9'], d)).toBe(0);
    const out = JSON.parse(d.out.join(''));
    expect(decodePayerData(out.payerData)).toMatchObject({ scheme: 1, voucher: { nonce: 9n } });
    expect(out.signer).toBe(privateKeyToAccount(vk).address);
  });

  it('monitor: exit code 2 when a sponsor is critical', async () => {
    const d = deps(world());
    const inner = d.request!;
    d.request = async (m, params) => {
      const p = params as Record<string, string>[];
      if (m === 'eth_call' && p[0].data?.startsWith('0x14bf9d2b')) return x(5n); // pending withdrawal
      if (m === 'eth_getLogs') return [];
      return inner(m, params);
    };
    expect(await main(['monitor', SPONSOR], d)).toBe(2);
    expect(d.out.join('\n')).toMatch(/critical/i);
  });

  it('report: exits 0 only when every block matches, and claims to see declines only when it looked for them', () => {
    const r = (...v: string[]) => ({ blocks: v.map((verdict) => ({ verdict })) }) as unknown as Parameters<typeof reportExit>[0];
    expect([reportExit(r('match')), reportExit(r('match', 'mismatch', 'shortfall')), reportExit(r('match', 'shortfall')), reportExit(r('vault-write-in-block'))]).toEqual([0, 1, 2, 2]);
    // an event search cannot see declines, whatever hashes are added to it; a scan or a plain hash list can
    expect([seesDeclines({ 'from-block': '1' }), seesDeclines({ 'from-block': '1', scan: true }), seesDeclines({})]).toEqual([false, true, true]);
  });

  it('attribute: only a full match exits 0', () => {
    const r = (block: string, sender = 'sender paid no gas') => ({ blocks: [{ verdict: 'match' }, { verdict: block }], senders: [{ verdict: sender }] }) as unknown as Parameters<typeof attributionExit>[0];
    expect(attributionExit(r('match'))).toBe(0);
    expect(attributionExit(r('mismatch'))).toBe(1);
    for (const v of ['shortfall', 'vault-write-in-block']) expect(attributionExit(r(v)), v).toBe(2);
    for (const v of ['sender paid gas (sponsorship not applied)', 'other activity']) expect(attributionExit(r('match', v)), v).toBe(2);
    expect(attributionExit(r('match', 'sender paid the gas of the declined request only'))).toBe(0); // the protocol's rule for a decline
  });

  it('preflight names the reference app\'s own revert', async () => {
    expect(revertText(Object.assign(new Error('execution reverted'), { code: 3, data: '0xaf458c07' }), [appErrorsAbi])).toBe('ZeroInput()');
  });

  it('monitor: refuses an alert limit that is not a number instead of turning the alert off', async () => {
    for (const bad of [['--warn-hours', 'abc'], ['--warn-hours', ''], ['--critical-hours', 'x'], ['--critical-hours=-1'], ['--min-txs', 'x'], ['--min-txs', '1.5'], ['--window', '0'], ['--window', 'x'], ['--window', '99999999999999999999'], ['--window', '200001']]) {
      const d = deps(world());
      const asked: string[] = [];
      const inner = d.request!;
      d.request = async (m, params) => (asked.push(m), inner(m, params));
      expect(await main(['monitor', SPONSOR, ...bad], d), bad.join(' ')).toBe(1);
      expect(asked, bad.join(' ')).toEqual([]); // refused before the chain is read
    }
  });

  it('verify-code: matches the QuotaSponsor artifact with immutables filled in, exit 1 when a byte differs', async () => {
    const art = JSON.parse(readFileSync(new URL('../contracts/out/QuotaSponsor.sol/QuotaSponsor.json', import.meta.url), 'utf8'));
    const code: string = art.deployedBytecode.object;
    const refs = Object.values(art.deployedBytecode.immutableReferences as Record<string, { start: number; length: number }[]>).flat();
    let filled = code;
    for (const r of refs) filled = filled.slice(0, 2 + r.start * 2) + 'ab'.repeat(r.length) + filled.slice(2 + (r.start + r.length) * 2);
    const run = async (onchain: string) => {
      const d = deps(world());
      d.request = async (m) => (m === 'eth_getCode' ? onchain : Promise.reject(new Error(m)));
      return { code: await main(['verify-code', SPONSOR, '--artifact', 'QuotaSponsor'], d), out: d.out.join('\n') };
    };
    const ok = await run(filled);
    expect(ok.code).toBe(0);
    expect(ok.out).toMatch(/match\s+yes/);
    expect(ok.out).toMatch(new RegExp(`size\\s+${(code.length - 2) / 2} bytes`));
    const bad = await run(filled.slice(0, 22) + (filled.slice(22, 24) === 'ff' ? '00' : 'ff') + filled.slice(24));
    expect(bad.code).toBe(1);
    expect(bad.out).toMatch(/match\s+no/);
    expect(bad.out).toMatch(/first difference\s+byte 10/);
  });

  it('verify-code: needs an address', async () => {
    const d = deps(world());
    expect(await main(['verify-code'], d)).toBe(1);
    expect(d.err.join('\n')).toMatch(/verify-code needs/);
  });

  it('prints usage and fails on an unknown command', async () => {
    const d = deps(world());
    expect(await main(['nope'], d)).toBe(1);
    expect(d.err.join('\n')).toMatch(/Usage/);
  });

  it('send under fault injection: failing any single RPC request never yields two different signed txs or a false success', async () => {
    const receipt = { status: '0x1', blockNumber: '0x65', gasUsed: '0x1', effectiveGasPrice: '0x1', transactionIndex: '0x0' };
    const run = async (failAt: number, coded: boolean) => {
      const w = world({ receipt });
      const d = withVault(deps(w, { LK_SENDER_KEY: KEY }));
      const inner = d.request!;
      let n = 0;
      d.request = async (m, p) => {
        if (n++ === failAt) throw coded ? Object.assign(new Error('injected node error'), { code: -32000 }) : new Error('injected transport failure');
        // a receipt exists only for a tx the node actually received
        if (m === 'eth_getTransactionReceipt' && w.sent.length === 0) return null;
        if (m === 'eth_getTransactionByHash') return w.sent.length ? { hash: '0x' } : null;
        return inner(m, p);
      };
      let code: number;
      try {
        code = await main(['send', '--to', APP, '--data', '0xabcd0001', '--payer', SPONSOR, '--timeout', '3'], d);
      } catch (e) {
        throw new Error(`main threw at failAt=${failAt}: ${(e as Error).message}`);
      }
      return { code, sent: w.sent, out: d.out.join('\n'), total: n };
    };
    const clean = await run(-1, false);
    expect(clean.code).toBe(0);
    for (const coded of [false, true]) {
      for (let k = 0; k < clean.total; k++) {
        const r = await run(k, coded);
        expect(new Set(r.sent).size, `failAt=${k} coded=${coded}`).toBeLessThanOrEqual(1);
        if (r.code === 0) {
          expect(r.sent, `false success at failAt=${k} coded=${coded}`).toHaveLength(1);
          expect(r.out).toMatch(/success/);
        }
      }
    }
  });
});


describe('lk report', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'lk-report-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  let w: World;
  const none = () => deps((w = { sent: [], calls: [] }));

  it('refuses bad arguments before reading the chain', async () => {
    for (const [args, msg] of [
      [['report'], /report needs the sponsor address/],
      [['report', SPONSOR], /give --from-block and --to-block, --proof-state, or tx hashes/],
      [['report', SPONSOR, '--from-block', '10'], /--from-block and --to-block go together/],
      [['report', SPONSOR, '--from-block', 'ten', '--to-block', '11'], /--from-block must be a whole number/],
      [['report', SPONSOR, '--scan'], /--scan needs --from-block and --to-block/],
      [['report', SPONSOR, '--csv', '--json', '--from-block', '1', '--to-block', '2'], /--csv and --json/],
      [['report', SPONSOR, '0x1234'], /not a tx hash: 0x1234/],
    ] as const) {
      const d = none();
      expect(await main([...args], d), args.join(' ')).toBe(1);
      expect(d.err.join('\n'), args.join(' ')).toMatch(msg);
      expect(w.calls, args.join(' ')).toEqual([]);
    }
  });

  it('refuses a proof-state file recorded for another sponsor', async () => {
    const f = join(dir, 'state.json');
    writeFileSync(f, JSON.stringify({ chainId: '688689', sponsor: APP, results: [] }));
    const d = none();
    expect(await main(['report', SPONSOR, '--proof-state', f], d)).toBe(1);
    expect(d.err.join('\n')).toMatch(/records sponsor .* not /);
  });

  it('scans a range with no sponsored txs and prints an empty CSV (exit 0)', async () => {
    const d = none();
    d.request = async (m) => {
      if (m === 'eth_getBlockByNumber') return { number: '0xa', transactions: [] };
      throw new Error(`unexpected ${m}`);
    };
    expect(await main(['report', SPONSOR, '--from-block', '10', '--to-block', '11', '--scan', '--csv'], d)).toBe(0);
    expect(d.out.join('\n').trim()).toBe('sender,sponsored,app_reverts,declined,sponsor_paid_wei,sender_paid_wei,reserved_wei');
  });

  it('an event search alone says it cannot see declines, instead of "senders paid 0 wei"', async () => {
    const d = none();
    d.request = async (m) => {
      if (m === 'eth_getLogs') return [];
      throw new Error(`unexpected ${m}`);
    };
    expect(await main(['report', SPONSOR, '--from-block', '10', '--to-block', '11'], d)).toBe(0);
    const out = d.out.join('\n');
    expect(out).toMatch(/declined requests emit no event/);
    expect(out).not.toMatch(/for declined requests/);
  });

  it('is listed in the usage text', async () => {
    const d = none();
    await main(['help'], d);
    expect(d.out.join('\n')).toMatch(/report <sponsor>/);
  });
});

describe('parseAmount', () => {
  it('reads wei, gwei and the native token PROS (phrs and eth are 18-decimal aliases)', () => {
    expect(parseAmount('7', 'x')).toBe(7n);
    expect(parseAmount('2gwei', 'x')).toBe(2_000_000_000n);
    expect(parseAmount('0.5pros', 'x')).toBe(500_000_000_000_000_000n);
    expect(parseAmount('0.5 PROS', 'x')).toBe(500_000_000_000_000_000n);
    expect(parseAmount('0.5phrs', 'x')).toBe(500_000_000_000_000_000n);
    expect(parseAmount('1eth', 'x')).toBe(1_000_000_000_000_000_000n);
  });
  it('refuses unknown units, wei fractions and too many decimals', () => {
    expect(() => parseAmount('1btc', 'x')).toThrow(/not an amount/);
    expect(() => parseAmount('1.5', 'x')).toThrow(/too many decimals for wei/);
    expect(() => parseAmount('0.0000000001gwei', 'x')).toThrow(/too many decimals/);
  });
});
