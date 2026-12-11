/**
 * Integration test on a real EVM (Foundry's anvil): deploys GuardedSponsor, a mock SponsorRegistry and
 * a demo app, then drives the real `lk` CLI over HTTP JSON-RPC. anvil cannot execute 0x53 transactions,
 * so this covers everything up to broadcast; sending is proven on Pharos Atlantic by `scripts/prove.ts`.
 *
 * Runs when anvil (Foundry) is installed and contracts/ is built; skipped otherwise, or with LK_ANVIL=0.
 * The keys below are anvil's public, well-known development accounts.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPublicClient, createWalletClient, encodeFunctionData, http, parseAbi, type Abi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { main, type CliDeps } from '../src/cli.ts';
import { voucherDigest } from '../src/voucher.ts';

const ANVIL = process.env.ANVIL_BIN ?? join(homedir(), '.foundry', 'bin', process.platform === 'win32' ? 'anvil.exe' : 'anvil');
const enabled = process.env.LK_ANVIL !== '0' && existsSync(ANVIL) && existsSync('contracts/out/GuardedSponsor.sol/GuardedSponsor.json');
const PORT = 18545 + Math.floor(Math.random() * 1000);
const RPC = `http://127.0.0.1:${PORT}`;
const CHAIN_ID = 688689;

const OWNER_KEY: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // anvil #0
const SENDER_KEY: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'; // anvil #1
const VOUCHER_KEY: Hex = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a'; // anvil #2
const STRANGER: Address = '0x90F79bf6EB2c4f870365E785982E1f101E93b906'; // anvil #3

const artifact = (file: string, name: string) => {
  const j = JSON.parse(readFileSync(`contracts/out/${file}/${name}.json`, 'utf8'));
  return { abi: j.abi as Abi, bytecode: j.bytecode.object as Hex };
};

let anvil: ChildProcess;
let dir: string;
let sponsor: Address;
let app: Address;
let registry: Address;
const appAbi = parseAbi(['function bump(uint256 x)']);
const bump = (x: bigint) => encodeFunctionData({ abi: appAbi, functionName: 'bump', args: [x] });

function cli(env: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const deps: CliDeps = {
    env: { LK_RPC: RPC, LK_REGISTRY: registry, ...env },
    print: (s) => out.push(s),
    printErr: (s) => err.push(s),
    sleep: async () => {},
  };
  return { deps, out, err, json: () => JSON.parse(out.join('')) };
}

describe.skipIf(!enabled)('lk on a real EVM (anvil)', () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lk-anvil-'));
    anvil = spawn(ANVIL, ['--port', String(PORT), '--chain-id', String(CHAIN_ID), '--silent'], { stdio: 'ignore' });
    const pub = createPublicClient({ transport: http(RPC) });
    for (let i = 0; i < 50; i++) {
      try {
        await pub.getChainId();
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    const owner = privateKeyToAccount(OWNER_KEY);
    const wallet = createWalletClient({ account: owner, transport: http(RPC), chain: { id: CHAIN_ID, name: 'anvil', nativeCurrency: { name: 'PROS', symbol: 'PROS', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } } });
    const deploy = async (a: { abi: Abi; bytecode: Hex }, args: unknown[] = []) => {
      const hash = await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode, args });
      return (await pub.waitForTransactionReceipt({ hash })).contractAddress as Address;
    };
    const guard = artifact('GuardedSponsor.sol', 'GuardedSponsor');
    registry = await deploy(artifact('LocalDev.sol', 'MockRegistry'));
    app = await deploy(artifact('LocalDev.sol', 'DemoApp'));
    const limits = { maxFeePerGas: 10_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, periodSeconds: 86_400, maxCallsPerPeriod: 50, maxWeiPerPeriod: 10n ** 17n, cooldownBlocks: 0, poolWeiPerPeriod: 10n ** 18n };
    sponsor = await deploy(guard, [registry, owner.address, limits]);
    const send = async (functionName: string, args: unknown[], value = 0n) => {
      const hash = await wallet.writeContract({ address: functionName === 'lockFor' ? registry : sponsor, abi: functionName === 'lockFor' ? parseAbi(['function lockFor(address) payable']) : guard.abi, functionName, args, value } as never);
      await pub.waitForTransactionReceipt({ hash });
    };
    await send('setRule', [app, '0xb20eb4c4', true, 400_000n, 0n]); // bump(uint256)
    await send('setAllowlisted', [privateKeyToAccount(SENDER_KEY).address, true]);
    await send('setVoucherSigner', [privateKeyToAccount(VOUCHER_KEY).address]);
    await send('lockFor', [sponsor], 10n ** 18n);
    await send('setRegistryMaxGasPrice', [10_000_000_000n]); // a new vault has P = 0: nothing is admitted until it is set
  }, 60_000);

  afterAll(() => {
    anvil?.kill();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('doctor passes against the local chain', async () => {
    const c = cli();
    expect(await main(['doctor'], c.deps)).toBe(0);
  });

  it('preflight: allowlisted sender passes, with willPay gas measured on a real EVM', async () => {
    const c = cli({ LK_SENDER_KEY: SENDER_KEY });
    const code = await main(['preflight', '--to', app, '--data', bump(1n), '--payer', sponsor, '--max-fee', '3gwei', '--json'], c.deps);
    const r = c.json();
    expect(code, JSON.stringify(r.checks)).toBe(0);
    const gas = r.checks.find((x: { id: string }) => x.id === 'gas').detail as string;
    const willPay = Number(/willPay (\d+)/.exec(gas)![1]);
    expect(willPay).toBeGreaterThan(30_000); // the policy's own cost is counted
  });

  it('preflight: an app revert is caught before it can cost the sponsor', async () => {
    const c = cli({ LK_SENDER_KEY: SENDER_KEY });
    expect(await main(['preflight', '--to', app, '--data', bump(0n), '--payer', sponsor, '--max-fee', '3gwei'], c.deps)).toBe(1);
    expect(c.out.join('\n')).toMatch(/would revert.*still charged/);
  });

  it('preflight: a stranger is rejected with the decoded reason', async () => {
    const c = cli();
    expect(await main(['preflight', '--sender', STRANGER, '--to', app, '--data', bump(1n), '--payer', sponsor, '--max-fee', '3gwei'], c.deps)).toBe(1);
    expect(c.out.join('\n')).toMatch(/NotAuthorized/);
  });

  it('voucher (ECDSA) issued by lk authorises the stranger for exactly that call', async () => {
    const v = cli({ LK_VOUCHER_KEY: VOUCHER_KEY });
    const common = ['--to', app, '--data', bump(1n), '--gas', '300000', '--max-fee', '3gwei'];
    expect(await main(['voucher', '--scheme', 'ecdsa', '--sponsor', sponsor, '--sender', STRANGER, ...common, '--json'], v.deps)).toBe(0);
    const pd = v.json().payerData as Hex;
    const ok = cli();
    expect(await main(['preflight', '--sender', STRANGER, '--payer', sponsor, '--payer-data', pd, ...common], ok.deps), ok.out.join('\n')).toBe(0);
    const other = cli();
    expect(await main(['preflight', '--sender', STRANGER, '--payer', sponsor, '--payer-data', pd, '--to', app, '--data', bump(2n), '--gas', '300000', '--max-fee', '3gwei'], other.deps)).toBe(1);
    expect(other.out.join('\n')).toMatch(/BadSignature/);
  });

  it('voucher (WOTS+, post-quantum) issued by lk is accepted after registering the root', async () => {
    const seed = join(dir, 'pq.key');
    const k = cli();
    expect(await main(['keygen', '--out', seed, '--height', '3'], k.deps)).toBe(0);
    const [, root, pubSeed] = /setPqRoot\((0x[0-9a-f]{64}), (0x[0-9a-f]{64}), 3\)/.exec(k.out.join('\n'))!;
    const owner = privateKeyToAccount(OWNER_KEY);
    const wallet = createWalletClient({ account: owner, transport: http(RPC), chain: { id: CHAIN_ID, name: 'anvil', nativeCurrency: { name: 'PROS', symbol: 'PROS', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } } });
    const hash = await wallet.writeContract({ address: sponsor, abi: parseAbi(['function setPqRoot(bytes32,bytes32,uint8)']), functionName: 'setPqRoot', args: [root as Hex, pubSeed as Hex, 3] });
    await createPublicClient({ transport: http(RPC) }).waitForTransactionReceipt({ hash });

    const common = ['--to', app, '--data', bump(1n), '--gas', '400000', '--max-fee', '3gwei'];
    const v = cli();
    expect(await main(['voucher', '--scheme', 'wots', '--seed-file', seed, '--sponsor', sponsor, '--sender', STRANGER, ...common, '--json'], v.deps)).toBe(0);
    const pd = v.json().payerData as Hex;
    const p = cli();
    const code = await main(['preflight', '--sender', STRANGER, '--payer', sponsor, '--payer-data', pd, ...common, '--json'], p.deps);
    const r = p.json();
    expect(code, JSON.stringify(r.checks)).toBe(0);
    expect(BigInt(r.requiredGas)).toBeLessThan(400_000n);
  });

  it('TS voucherDigest equals the deployed contract on 40 random and extreme inputs', async () => {
    const pub = createPublicClient({ transport: http(RPC) });
    const guard = artifact('GuardedSponsor.sol', 'GuardedSponsor');
    let state = 0x9e3779b97f4a7c15n;
    const rnd = (bits: number): bigint => {
      // xorshift64*, deterministic so failures reproduce
      let out = 0n;
      for (let i = 0; i < Math.ceil(bits / 64); i++) {
        state ^= state >> 12n;
        state ^= (state << 25n) & 0xffffffffffffffffn;
        state ^= state >> 27n;
        out = (out << 64n) | ((state * 0x2545f4914f6cdd1dn) & 0xffffffffffffffffn);
      }
      return out & ((1n << BigInt(bits)) - 1n);
    };
    const pick = (i: number, bits: number) => (i % 4 === 0 ? 0n : i % 4 === 1 ? (1n << BigInt(bits)) - 1n : rnd(bits)); // zero, max, random
    const addr = () => `0x${rnd(160).toString(16).padStart(40, '0')}` as Address;
    for (let i = 0; i < 40; i++) {
      const extreme = i < 20;
      const v = (bits: number) => (extreme ? pick(i + bits, bits) : rnd(bits));
      const dataLen = [0, 1, 4, 31, 32, 33, 200][i % 7];
      const data = `0x${Array.from({ length: dataLen }, () => Number(rnd(8)).toString(16).padStart(2, '0')).join('')}` as Hex;
      const tx = {
        chainId: BigInt(CHAIN_ID), nonce: v(64), maxPriorityFeePerGas: v(256), maxFeePerGas: v(256), gasLimit: v(64),
        to: i % 5 === 0 ? null : addr(), value: v(256), data, accessList: [], payer: sponsor, payerData: '0x' as Hex,
      };
      const sender = addr();
      const voucher = { kind: Number(rnd(1)) as 0 | 1, expiry: v(64), nonce: v(256), sessionUntil: v(64), sessionCalls: Number(v(32)), sessionWei: v(128) };
      const ts = voucherDigest({ chainId: BigInt(CHAIN_ID), verifyingContract: sponsor }, tx, sender, voucher);
      const ctx = { chainId: tx.chainId, sender, nonce: tx.nonce, gasLimit: tx.gasLimit, maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas, calls: [{ to: tx.to ?? '0x0000000000000000000000000000000000000000', value: tx.value, data }], payerData: '0x' as Hex };
      const sol = await pub.readContract({ address: sponsor, abi: guard.abi, functionName: 'voucherDigest', args: [ctx, ctx.calls[0], voucher] });
      expect(ts, `case ${i}: ${JSON.stringify({ tx, sender, voucher }, (_, x) => (typeof x === 'bigint' ? x.toString() : x))}`).toBe(sol);
    }
  });
});

