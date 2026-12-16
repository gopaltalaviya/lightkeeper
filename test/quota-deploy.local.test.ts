/**
 * QuotaSponsor on a local EVM (anvil): deploy and configure it with the deploy module, check a re-run
 * changes nothing, and check its decisions through the same eth_call previews the CLI uses. anvil cannot
 * execute type 0x53, so willPay is called the way the node calls it: from the sender.
 * Runs when anvil and the contract artifacts exist; LK_ANVIL=0 skips it. Keys are anvil's public dev keys.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPublicClient, createWalletClient, encodeFunctionData, http, parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadArtifact } from '../src/deploy.ts';
import { deployQuotaSponsor, type QuotaPlan } from '../src/quota-deploy.ts';
import { httpRequest } from '../src/rpc.ts';

const ANVIL = process.env.ANVIL_BIN ?? join(homedir(), '.foundry', 'bin', process.platform === 'win32' ? 'anvil.exe' : 'anvil');
const enabled = process.env.LK_ANVIL !== '0' && existsSync(ANVIL) && existsSync('contracts/out/QuotaSponsor.sol/QuotaSponsor.json');
const PORT = 8561;
const RPC = `http://127.0.0.1:${PORT}`;
const CHAIN_ID = 688689;
const DEPLOYER: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // anvil #0
const A = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d').address; // anvil #1
const C = privateKeyToAccount('0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6').address; // anvil #3
const FEE_CAP = 10_000_000_000n; // anvil's base fee floats; on Atlantic it is 2 gwei
const MAX_GAS = 300_000n;

let anvil: ChildProcess;
let registry: Address;
let app: Address;
let plan: QuotaPlan;
let sponsor: Address;
const req = httpRequest(RPC, { timeoutMs: 10_000 });
const pub = createPublicClient({ transport: http(RPC) });
const art = () => loadArtifact('.', 'QuotaSponsor.sol', 'QuotaSponsor');

describe.skipIf(!enabled)('QuotaSponsor on a local chain: deploy, configure, decide', () => {
  beforeAll(async () => {
    anvil = spawn(ANVIL, ['--port', String(PORT), '--chain-id', String(CHAIN_ID), '--silent'], { stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
      try {
        await pub.getChainId();
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    const chain = { id: CHAIN_ID, name: 'anvil', nativeCurrency: { name: 'PROS', symbol: 'PROS', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
    const wallet = createWalletClient({ account: privateKeyToAccount(DEPLOYER), transport: http(RPC), chain });
    const deploy = async (name: string) => {
      const a = loadArtifact('.', 'LocalDev.sol', name);
      return (await pub.waitForTransactionReceipt({ hash: await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode }) })).contractAddress as Address;
    };
    registry = await deploy('MockRegistry');
    app = await deploy('DemoApp');
    plan = {
      registry,
      app,
      call: 'function bump(uint256 x)',
      maxGas: MAX_GAS,
      feeCap: FEE_CAP,
      quotas: [{ sender: A, calls: 2, wei: 2n * MAX_GAS * FEE_CAP }],
      fund: 10n ** 18n,
      txMaxFee: 50_000_000_000n,
      txTip: 1_000_000_000n,
    };
  }, 30_000);
  afterAll(() => anvil?.kill());

  it('deploys and configures every step, then a re-run sends nothing', async () => {
    const r = await deployQuotaSponsor(req, DEPLOYER, plan, { expectedChainId: BigInt(CHAIN_ID) });
    sponsor = r.sponsor;
    expect(r.steps.map((s) => s.step.split(' ')[0])).toEqual(['deploy', 'setRule', 'setQuota', 'setRegistryMaxGasPrice', 'fund']);
    expect(r.steps.every((s) => s.tx && !s.skipped)).toBe(true);
    const reg = parseAbi(['function maxGasPriceOf(address) view returns (uint256)', 'function lockedBalanceOf(address) view returns (uint256)']);
    expect(await pub.readContract({ address: registry, abi: reg, functionName: 'maxGasPriceOf', args: [sponsor] })).toBe(FEE_CAP);
    expect(await pub.readContract({ address: registry, abi: reg, functionName: 'lockedBalanceOf', args: [sponsor] })).toBe(10n ** 18n);

    const again = await deployQuotaSponsor(req, DEPLOYER, { ...plan, sponsor }, { expectedChainId: BigInt(CHAIN_ID) });
    expect(again.steps.every((s) => s.skipped)).toBe(true);
  }, 60_000);

  it('approves A and declines C (no quota) and an over-cap gas limit, each with its reason', async () => {
    const abi = art().abi;
    const ctx = (sender: Address, gasLimit: bigint) => ({
      chainId: BigInt(CHAIN_ID), sender, nonce: 0n, gasLimit, maxFeePerGas: FEE_CAP, maxPriorityFeePerGas: 0n,
      calls: [{ to: app, value: 0n, data: encodeFunctionData({ abi: parseAbi(['function bump(uint256 x)']), args: [1n] }) }],
      payerData: '0x' as Hex,
    });
    const ask = async (sender: Address, gas: bigint) => [
      await pub.readContract({ address: sponsor, abi, functionName: 'willPay', args: [ctx(sender, gas)], account: sender } as never),
      ((await pub.readContract({ address: sponsor, abi, functionName: 'explain', args: [ctx(sender, gas)], account: sender } as never)) as [number, bigint])[0],
    ];
    expect(await ask(A, MAX_GAS)).toEqual([true, 0]); // Reason.Ok
    expect(await ask(C, MAX_GAS)).toEqual([false, 10]); // Reason.NoCallsLeft
    expect(await ask(A, MAX_GAS + 1n)).toEqual([false, 8]); // Reason.GasCapExceeded
  }, 30_000);

  it('refuses a resume against a sponsor owned by another key', async () => {
    const other: Hex = '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a'; // anvil #4
    await expect(deployQuotaSponsor(req, other, { ...plan, sponsor }, {})).rejects.toThrow(/owner is/);
  }, 30_000);
});
