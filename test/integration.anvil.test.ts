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
    const wallet = createWalletClient({ account: owner, transport: http(RPC), chain: { id: CHAIN_ID, name: 'anvil', nativeCurrency: { name: 'PHRS', symbol: 'PHRS', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } } });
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
    const wallet = createWalletClient({ account: owner, transport: http(RPC), chain: { id: CHAIN_ID, name: 'anvil', nativeCurrency: { name: 'PHRS', symbol: 'PHRS', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } } });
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
});
