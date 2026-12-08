import { describe, expect, it } from 'vitest';
import { encodeErrorResult, parseAbi, type Address, type Hex } from 'viem';
import { intrinsicGas, preflight, type PreflightClient } from '../src/preflight.ts';
import type { SponsoredTxFields } from '../src/tx.ts';

const SENDER: Address = '0x00000000000000000000000000000000000000a1';
const SPONSOR: Address = '0x78e4F60a08118F57b63f063bAC296cC38a4adA66';
const REGISTRY: Address = '0x6971878d08a820dcd2ac83a879752788ade4f6c5';
const APP: Address = '0x00000000000000000000000000000000000000b2';
const TRUE = `0x${'0'.repeat(63)}1` as Hex;
const word = (n: bigint) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const errAbi = parseAbi(['error NotAuthorized()']);

function tx(over: Partial<SponsoredTxFields> = {}): SponsoredTxFields {
  return {
    chainId: 688689n, nonce: 3n, maxPriorityFeePerGas: 0n, maxFeePerGas: 2_000_000_000n, gasLimit: 90_000n,
    to: APP, value: 0n, data: '0xabcd0001', accessList: [], payer: SPONSOR, payerData: '0x', ...over,
  };
}

const calldataCost = (h: Hex) => {
  let g = 0n;
  for (let i = 2; i < h.length; i += 2) g += h.slice(i, i + 2) === '00' ? 4n : 16n;
  return g;
};

type Mock = { nonce: number; balance: bigint; locked: bigint; pending: bigint; maxGasPrice?: bigint; willPay: Hex | Error; estimate: bigint | Error; willPayExec: bigint };
const seen: { estimateTo: (Address | undefined)[] } = { estimateTo: [] };

function client(over: Partial<Mock> = {}): PreflightClient {
  const s: Mock = { nonce: 3, balance: 10n ** 16n, locked: 10n ** 21n, pending: 0n, willPay: TRUE, estimate: 30_000n, willPayExec: 40_000n, ...over };
  seen.estimateTo = [];
  return {
    getCode: async ({ address }) => (address === SPONSOR ? '0x6080' : '0x'),
    getBalance: async () => s.balance,
    getTransactionCount: async () => s.nonce,
    getBlock: async () => ({ baseFeePerGas: 1_000_000_000n }),
    call: async ({ to, data }) => {
      if (to === REGISTRY && data.startsWith('0xf96f3820')) {
        if (s.maxGasPrice === undefined) throw new Error('execution reverted');
        return { data: word(s.maxGasPrice) };
      }
      if (to === REGISTRY) return { data: word(data.startsWith('0x59355736') ? s.locked : s.pending) };
      if (s.willPay instanceof Error) throw s.willPay;
      return { data: s.willPay };
    },
    estimateGas: async ({ to, data }) => {
      seen.estimateTo.push(to);
      // eth_estimateGas of willPay = 21000 + its calldata + the sponsor's execution gas
      if (to === SPONSOR) return 21_000n + calldataCost(data) + s.willPayExec;
      if (s.estimate instanceof Error) throw s.estimate;
      return s.estimate;
    },
  };
}

const run = (c: PreflightClient, t = tx()) => preflight(c, t, SENDER, { registry: REGISTRY, errorAbis: [errAbi] });
const status = (r: Awaited<ReturnType<typeof run>>, id: string) => r.checks.find((c) => c.id === id)?.status;

describe('preflight', () => {
  it('passes a healthy sponsored call', async () => {
    const r = await run(client());
    expect(r.ok).toBe(true);
    expect(status(r, 'willPay')).toBe('pass');
  });

  it('flags an unactivated sender', async () => {
    const r = await run(client({ nonce: 0, balance: 0n }), tx({ nonce: 0n }));
    expect(status(r, 'activation')).toBe('fail');
  });

  it('decodes the sponsor revert reason', async () => {
    const e = Object.assign(new Error('execution reverted'), { data: encodeErrorResult({ abi: errAbi, errorName: 'NotAuthorized' }) });
    const r = await run(client({ willPay: e }));
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => c.id === 'willPay')?.detail).toContain('NotAuthorized');
  });

  it('rejects a non-canonical willPay return', async () => {
    const r = await run(client({ willPay: word(2n) }));
    expect(status(r, 'willPay')).toBe('fail');
  });

  it('warns that an app revert would still charge the sponsor', async () => {
    const r = await run(client({ estimate: new Error('execution reverted: zero') }));
    expect(status(r, 'body')).toBe('fail');
    expect(r.checks.find((c) => c.id === 'body')?.detail).toContain('still charged');
  });

  it('flags gas too low and gas inflated', async () => {
    expect(status(await run(client(), tx({ gasLimit: 69_999n })), 'gas')).toBe('fail');
    expect(status(await run(client(), tx({ gasLimit: 70_000n })), 'gas')).toBe('pass');
    expect(status(await run(client(), tx({ gasLimit: 70_000n, payerData: '0x01' })), 'gas')).toBe('fail');
    expect(status(await run(client(), tx({ gasLimit: 1_000_000n })), 'gas')).toBe('warn');
  });

  it('counts willPay execution gas, which the spec deducts from the tx gasLimit', async () => {
    // body 30k + willPay 40k: a 50k limit would pass a body-only check yet run out of gas on-chain
    const r = await run(client(), tx({ gasLimit: 50_000n }));
    expect(status(r, 'gas')).toBe('fail');
    expect(r.checks.find((c) => c.id === 'gas')?.detail).toContain('willPay 40000');
    // a heavy (post-quantum) policy needs a correspondingly larger limit
    expect(status(await run(client({ willPayExec: 300_000n }), tx({ gasLimit: 329_999n })), 'gas')).toBe('fail');
    expect(status(await run(client({ willPayExec: 300_000n }), tx({ gasLimit: 330_000n })), 'gas')).toBe('pass');
  });

  it('simulates contract creation instead of skipping it', async () => {
    const r = await run(client(), tx({ to: null, gasLimit: 200_000n }));
    expect(seen.estimateTo).toContain(undefined);
    expect(status(r, 'body')).toBe('pass');
    const bad = await run(client({ estimate: new Error('execution reverted') }), tx({ to: null, gasLimit: 200_000n }));
    expect(status(bad, 'body')).toBe('fail');
  });

  it('decodes revert data nested deep in the error cause chain', async () => {
    const data = encodeErrorResult({ abi: errAbi, errorName: 'NotAuthorized' });
    const e = new Error('outer', { cause: new Error('mid', { cause: new Error('inner', { cause: Object.assign(new Error('rpc'), { data }) }) }) });
    const r = await run(client({ willPay: e }));
    expect(r.checks.find((c) => c.id === 'willPay')?.detail).toContain('NotAuthorized');
  });

  it('flags empty vaults, pending withdrawals and nonce mismatch', async () => {
    expect(status(await run(client({ locked: 0n })), 'vault')).toBe('fail');
    expect(status(await run(client({ pending: 5n })), 'vault')).toBe('fail');
    expect(status(await run(client({ nonce: 9 })), 'nonce')).toBe('fail');
  });

  it("fails when max_fee_per_gas exceeds the vault's max_gasprice (P), and passes at or below it", async () => {
    // the tx under test uses maxFeePerGas = 2 gwei
    const over = await run(client({ maxGasPrice: 1_000_000_000n }));
    expect(status(over, 'vault-gasprice')).toBe('fail');
    expect(over.ok).toBe(false);
    expect(status(await run(client({ maxGasPrice: 2_000_000_000n })), 'vault-gasprice')).toBe('pass');
    expect(status(await run(client()), 'vault-gasprice')).toBe('warn'); // registry without the getter
  });

  it('warns about priority fees paid by the sponsor', async () => {
    expect(status(await run(client(), tx({ maxPriorityFeePerGas: 5n })), 'tip')).toBe('warn');
  });

  it('prices payer_data as calldata', () => {
    expect(intrinsicGas(tx({ data: '0x00ff', payerData: '0x01' }))).toBe(21_000n + 4n + 16n + 16n);
  });

  it('prices the access list and contract creation', () => {
    const accessList = [{ address: APP, storageKeys: [word(1n), word(2n)] }];
    expect(intrinsicGas(tx({ data: '0x', accessList }))).toBe(21_000n + 2_400n + 2n * 1_900n);
    // creation: +32000 and 2 gas per 32-byte initcode word (EIP-3860); 33 bytes = 2 words
    const initcode = `0x${'ff'.repeat(33)}` as Hex;
    expect(intrinsicGas(tx({ to: null, data: initcode }))).toBe(21_000n + 33n * 16n + 32_000n + 4n);
  });

  it('fails (not warns) when the willPay gas cannot be measured', async () => {
    const c = client();
    const est = c.estimateGas;
    c.estimateGas = async (a) => {
      if (a.to === SPONSOR) throw new Error('estimate failed');
      return est(a);
    };
    const r = await run(c);
    expect(status(r, 'gas')).toBe('fail');
    expect(r.ok).toBe(false);
  });

  it('says plainly which funding conditions it cannot verify', async () => {
    expect((await run(client())).checks.find((c) => c.id === 'vault')?.detail).toMatch(/water level.*not verified/);
  });

  it('a transport failure during the willPay or body simulation aborts preflight instead of reporting a policy result', async () => {
    const down = () => new Error('fetch failed: HTTP 429 after 4 retries');
    const c1 = client();
    c1.call = async () => {
      throw down();
    };
    await expect(run(c1)).rejects.toThrow(/429/);
    await expect(run(client({ estimate: down() }))).rejects.toThrow(/429/);
  });
});

