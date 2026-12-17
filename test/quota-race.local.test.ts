/**
 * Per-sender quota under same-block contention, on a local EVM (anvil): A has exactly one sponsored call
 * left on a QuotaSponsor and asks twice in the same block. anvil cannot execute type 0x53, so willPay is
 * called the way the node calls it: from the sender, in two ordinary txs mined into one block. Exactly one
 * may be approved; the other is declined with NoCallsLeft, and A ends with 0 calls.
 * Runs when anvil and the contract artifacts exist; LK_ANVIL=0 skips it. Keys are anvil's public dev keys.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPublicClient, createWalletClient, encodeFunctionData, http, parseAbi, parseEventLogs, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadArtifact } from '../src/deploy.ts';
import { previewDecision } from '../src/decision.ts';
import { deployQuotaSponsor } from '../src/quota-deploy.ts';
import { httpRequest } from '../src/rpc.ts';

const ANVIL = process.env.ANVIL_BIN ?? join(homedir(), '.foundry', 'bin', process.platform === 'win32' ? 'anvil.exe' : 'anvil');
const enabled = process.env.LK_ANVIL !== '0' && existsSync(ANVIL) && existsSync('contracts/out/QuotaSponsor.sol/QuotaSponsor.json');
const PORT = 22545 + Math.floor(Math.random() * 1000);
const RPC = `http://127.0.0.1:${PORT}`;
const CHAIN_ID = 688689;
const DEPLOYER: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // anvil #0
const A_KEY: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'; // anvil #1
const A = privateKeyToAccount(A_KEY).address;
const FEE_CAP = 10_000_000_000n;
const MAX_GAS = 300_000n;
const chain = { id: CHAIN_ID, name: 'anvil', nativeCurrency: { name: 'PROS', symbol: 'PROS', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };

let anvil: ChildProcess;
let sponsor: Address;
let app: Address;
const req = httpRequest(RPC, { timeoutMs: 10_000 });
const pub = createPublicClient({ chain, transport: http(RPC) });
const art = () => loadArtifact('.', 'QuotaSponsor.sol', 'QuotaSponsor');

const ctx = (arg: bigint) => ({
  chainId: BigInt(CHAIN_ID), sender: A, nonce: 0n, gasLimit: MAX_GAS, maxFeePerGas: FEE_CAP, maxPriorityFeePerGas: 0n,
  calls: [{ to: app, value: 0n, data: encodeFunctionData({ abi: parseAbi(['function bump(uint256 x)']), args: [arg] }) }],
  payerData: '0x' as Hex,
});
const callsLeft = async () => ((await pub.readContract({ address: sponsor, abi: art().abi, functionName: 'quotas', args: [A] } as never)) as [number, bigint, bigint])[0];

describe.skipIf(!enabled)('QuotaSponsor: one call left, two requests in one block', () => {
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
    const wallet = createWalletClient({ account: privateKeyToAccount(DEPLOYER), transport: http(RPC), chain });
    const deploy = async (name: string) => {
      const a = loadArtifact('.', 'LocalDev.sol', name);
      return (await pub.waitForTransactionReceipt({ hash: await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode }) })).contractAddress as Address;
    };
    const registry = await deploy('MockRegistry');
    app = await deploy('DemoApp');
    // exactly one call; wei for two, so only the call count can decide
    const r = await deployQuotaSponsor(req, DEPLOYER, {
      registry, app, call: 'function bump(uint256 x)', maxGas: MAX_GAS, feeCap: FEE_CAP,
      quotas: [{ sender: A, calls: 1, wei: 2n * MAX_GAS * FEE_CAP }], fund: 10n ** 18n, txMaxFee: 50_000_000_000n, txTip: 1_000_000_000n,
    }, { expectedChainId: BigInt(CHAIN_ID) });
    sponsor = r.sponsor;
  }, 60_000);
  afterAll(() => anvil?.kill());

  it('approves exactly one of two same-block requests; the other is declined with NoCallsLeft', async () => {
    expect(await callsLeft()).toBe(1);
    const abi = art().abi;
    const call = (data: Hex) => pub.call({ account: A, to: sponsor, data }).then((r) => r.data);
    // each request alone would be approved
    expect((await previewDecision(ctx(1n), call))?.name).toBe('Ok');
    expect((await previewDecision(ctx(2n), call))?.name).toBe('Ok');

    await req('evm_setAutomine', [false]);
    const wallet = createWalletClient({ account: privateKeyToAccount(A_KEY), transport: http(RPC), chain });
    const nonce = await pub.getTransactionCount({ address: A });
    const fees = { gas: 200_000n, maxFeePerGas: 50_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n };
    const hashes: Hex[] = [];
    for (const [i, arg] of [1n, 2n].entries()) {
      hashes.push(await wallet.sendTransaction({ to: sponsor, data: encodeFunctionData({ abi, functionName: 'willPay', args: [ctx(arg)] } as never), nonce: nonce + i, ...fees }));
    }
    await req('evm_mine', []);
    await req('evm_setAutomine', [true]);
    const rcs = await Promise.all(hashes.map((hash) => pub.getTransactionReceipt({ hash })));

    expect(rcs.map((r) => r.status)).toEqual(['success', 'success']); // willPay declines with false, never reverts
    expect(rcs[0].blockNumber).toBe(rcs[1].blockNumber);
    const approvals = rcs.map((r) => parseEventLogs({ abi, eventName: 'Sponsored', logs: r.logs } as never).length);
    expect(approvals).toEqual([1, 0]); // the first in block order is approved, the second declined
    expect(await callsLeft()).toBe(0);
    // the second request saw the state the first left: the sponsor's own reason for declining it
    const after = await previewDecision(ctx(2n), call);
    expect(after).toMatchObject({ name: 'NoCallsLeft', approved: false, source: 'explain' });
  }, 60_000);
});
