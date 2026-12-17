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
import { createPublicClient, createWalletClient, encodeFunctionData, http, keccak256, parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { defaultLimits, deployGuard, loadArtifact, type DeployPlan, type DeployResult } from '../src/deploy.ts';
import { buildTx, sizedPreflight } from '../src/flow.ts';
import { deploySend } from '../src/deploy-record.ts';
import { deployQuotaSponsor, keepHashes, requireSameSponsor, sentIn, type QuotaPlan, type QuotaResult } from '../src/quota-deploy.ts';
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

describe('QuotaSponsor deploy record', () => {
  it('a resume keeps the transaction hashes of the steps that were done before', () => {
    const before = { steps: [{ step: 'deploy QuotaSponsor', tx: '0x01' }, { step: `setQuota ${A}`, tx: '0x02' }, { step: 'fund', tx: '0x03' }] };
    const now: QuotaResult['steps'] = [{ step: 'deploy QuotaSponsor', skipped: true }, { step: `setQuota ${A} (granted; 1 calls, 5 wei left)`, skipped: true }, { step: 'fund', tx: '0x04' }, { step: 'setRule x', skipped: true }];
    expect(keepHashes(before, now)).toEqual([{ step: 'deploy QuotaSponsor', tx: '0x01', skipped: true }, { step: now[1].step, tx: '0x02', skipped: true }, { step: 'fund', tx: '0x04' }, { step: 'setRule x', skipped: true }, { step: 'fund', tx: '0x03' }]);
    for (const none of [undefined, null, {}, { steps: 'x' }, { steps: [null] }]) expect(keepHashes(none, now)).toEqual(now);
  });

  it('keeps the hash of the step that was interrupted, and of steps the resumed run has not reached', () => {
    const before = { steps: [{ step: 'fund', tx: '0x03' }], sent: { step: 'deploy QuotaSponsor', tx: '0x01' } };
    expect(keepHashes(before, [{ step: 'deploy QuotaSponsor', skipped: true }])).toEqual([{ step: 'deploy QuotaSponsor', tx: '0x01', skipped: true }, { step: 'fund', tx: '0x03' }]);
    expect(keepHashes({ sent: before.sent }, [])).toEqual([{ step: 'deploy QuotaSponsor', tx: '0x01' }]);
    // the interrupted transaction reverted and the step was sent again: only the new one did the work
    expect(keepHashes({ sent: { step: 'setRule x', tx: '0x05' } }, [{ step: 'setRule x', tx: '0x06' }])).toEqual([{ step: 'setRule x', tx: '0x06' }]);
  });

  it('a transaction that reverted is never recorded as the one that did the step', () => {
    const before = { steps: [], sent: { step: 'fund', tx: '0x05' } };
    expect(keepHashes(before, [{ step: 'fund', skipped: true }], '0x05')).toEqual([{ step: 'fund', skipped: true }]);
  });

  it('matches the steps of a GuardedSponsor, whose fund step names its amount', () => {
    const before = { steps: [{ step: 'deploy StoreApp (example app)', tx: '0x01' }], sent: { step: 'fund 5', tx: '0x02' } };
    expect(keepHashes(before, [{ step: 'fund (locked 5)', skipped: true }])).toEqual([{ step: 'fund (locked 5)', tx: '0x02', skipped: true }, { step: 'deploy StoreApp (example app)', tx: '0x01' }]);
  });

  it('records the hash when the node refuses a send but cannot say whether it has the transaction', async () => {
    const lost: string[] = [];
    const coded = Object.assign(new Error('already known'), { code: -32000 });
    const node = (lookup: () => unknown) => deploySend(async (m) => { if (m === 'eth_sendRawTransaction') throw coded; return lookup(); }, (tx) => lost.push(tx));
    await expect(node(() => { throw new Error('timeout'); })('eth_sendRawTransaction', ['0x1234'])).rejects.toThrow(/may have been sent/);
    expect(lost).toEqual([keccak256('0x1234')]);
    await expect(node(() => null)('eth_sendRawTransaction', ['0x1234'])).rejects.toBe(coded); // a plain refusal
    expect(lost).toHaveLength(1);
  });

  it('a record is only resumed for its own sponsor', () => {
    expect(() => requireSameSponsor({ sponsor: A }, C)).toThrow(/records sponsor/);
    for (const saved of [{ sponsor: A.toLowerCase() }, {}, null]) expect(() => requireSameSponsor(saved, A)).not.toThrow();
  });
});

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

  it('refuses a sender listed twice before sending anything: only its first quota would be granted', async () => {
    let sent = 0;
    const counted: typeof req = (m, p) => (m === 'eth_sendRawTransaction' && sent++, req(m, p));
    const twice = { ...plan, quotas: [{ sender: A, calls: 8, wei: 1n }, { sender: A.toLowerCase() as Address, calls: 4, wei: 1n }] };
    await expect(deployQuotaSponsor(counted, DEPLOYER, twice, {})).rejects.toThrow(/listed twice/);
    expect(sent).toBe(0);
  }, 30_000);

  it('names the transaction when the node took it but its answer was lost', async () => {
    const lossy: typeof req = async (m, p) => {
      if (m === 'eth_getTransactionByHash') throw new Error('connection lost');
      if (m !== 'eth_sendRawTransaction') return req(m, p);
      await req(m, p);
      throw new Error('connection lost');
    };
    await expect(deployQuotaSponsor(lossy, DEPLOYER, plan, {})).rejects.toThrow(/0x[0-9a-f]{64}.*may have been sent/);
  }, 30_000);

  it('refuses a resume against a sponsor owned by another key', async () => {
    const other: Hex = '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a'; // anvil #4
    await expect(deployQuotaSponsor(req, other, { ...plan, sponsor }, {})).rejects.toThrow(/owner is/);
  }, 30_000);

  it('reports a sent transaction before waiting for it, so a run that dies here leaves a record', async () => {
    const seen: Partial<QuotaResult>[] = [];
    await req('evm_setAutomine', [false]);
    const run = deployQuotaSponsor(req, DEPLOYER, plan, { onProgress: (p) => seen.push(p) });
    run.catch(() => {});
    try {
      for (let i = 0; i < 50 && !seen.length; i++) await new Promise((r) => setTimeout(r, 100));
      expect(seen[0]).toMatchObject({ steps: [], sent: { step: 'deploy QuotaSponsor', tx: expect.stringMatching(/^0x[0-9a-f]{64}$/) } });
      expect(sentIn(JSON.parse(JSON.stringify(seen[0])))).toBe(seen[0].sent!.tx);
      expect(await req('eth_getTransactionReceipt', [seen[0].sent!.tx])).toBeNull(); // reported while unmined
    } finally {
      await req('evm_setAutomine', [true]);
      await req('evm_mine', []);
    }
    const done = await run;
    expect(seen.at(-1)!.sent).toBeUndefined();
    expect(sentIn({ ...done, complete: true })).toBeUndefined();
  }, 60_000);

  it('refuses to resume while the recorded transaction has no receipt, whatever the node says about pending ones', async () => {
    let sent = 0;
    const counted: typeof req = (m, p) => (m === 'eth_sendRawTransaction' && sent++, req(m, p));
    const more = { ...plan, sponsor, fund: 2n * 10n ** 18n };
    await expect(deployQuotaSponsor(counted, DEPLOYER, more, { sent: `0x${'11'.repeat(32)}` })).rejects.toThrow(/unconfirmed/);
    expect(sent).toBe(0);
  }, 30_000);

  it('a lost answer on a resumed run still names the earlier reverted transaction in the record', async () => {
    const chain = { id: CHAIN_ID, name: 'anvil', nativeCurrency: { name: 'PROS', symbol: 'PROS', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
    const wallet = createWalletClient({ account: privateKeyToAccount(DEPLOYER), transport: http(RPC), chain });
    const tx = await wallet.sendTransaction({ to: sponsor, data: '0xdeadbeef', gas: 100_000n });
    await pub.waitForTransactionReceipt({ hash: tx });
    const lost: typeof req = async (m, p) => {
      if (m === 'eth_sendRawTransaction' || m === 'eth_getTransactionByHash') throw new Error('connection lost'); // never reaches the node
      return req(m, p);
    };
    const seen: Partial<QuotaResult>[] = [];
    await expect(deployQuotaSponsor(lost, DEPLOYER, { ...plan, sponsor, fund: 5n * 10n ** 18n }, { sent: tx, onProgress: (p) => seen.push(p) })).rejects.toThrow(/may have been sent/);
    expect(seen.at(-1)).toMatchObject({ reverted: tx, sent: { step: 'fund' } });
  }, 30_000);

  it('preflight sizes the gas limit within the rule cap and the quota left, instead of failing at its first guess', async () => {
    const abi = art().abi;
    const chain = { id: CHAIN_ID, name: 'anvil', nativeCurrency: { name: 'PROS', symbol: 'PROS', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
    const wallet = createWalletClient({ account: privateKeyToAccount(DEPLOYER), transport: http(RPC), chain });
    const write = async (functionName: string, args: unknown[]) => pub.waitForTransactionReceipt({ hash: await wallet.writeContract({ address: sponsor, abi, functionName, args } as never) });
    const data = encodeFunctionData({ abi: parseAbi(['function bump(uint256 x)']), args: [1n] });
    const sized = async (sender: Address) => sizedPreflight(req, registry, await buildTx(req, sender, { to: app, data, payer: sponsor, maxFee: FEE_CAP }), sender, false);
    const selector = data.slice(0, 10) as Hex;
    await write('setRule', [app, selector, true, 120_000n]);
    const capped = await sized(A);
    expect(capped.r.checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(capped.tx.gasLimit).toBeLessThanOrEqual(120_000n);
    await write('setRule', [app, selector, true, MAX_GAS]);
    // C may spend 120,000 gas worth: less than the 300,000 gas first guess, enough for the call
    await write('setQuota', [C, { callsLeft: 0, weiLeft: 0n, version: 0n }, 1, 120_000n * FEE_CAP]);
    const little = await sized(C);
    expect(little.r.checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(little.tx.gasLimit).toBeLessThanOrEqual(120_000n);
    // just enough for the estimate, with no margin: refused, since running out of gas is still charged
    const exact = (little.r.requiredGas! + 1n) * FEE_CAP;
    await write('setQuota', [C, { callsLeft: 1, weiLeft: 120_000n * FEE_CAP, version: 1n }, 1, exact]);
    const tight = await sized(C);
    expect(tight.r.ok).toBe(false);
    expect(tight.r.decision?.name).toBe('NoWeiLeft');
    // not enough for the call at all: the sponsor's own reason is reported
    await write('setQuota', [C, { callsLeft: 1, weiLeft: exact, version: 2n }, 1, 30_000n * FEE_CAP]);
    const none = await sized(C);
    expect(none.r.ok).toBe(false);
    expect(none.r.decision?.name).toBe('NoWeiLeft');
  }, 30_000);

  it('GuardedSponsor: records a transaction before waiting for it, and never funds twice on resume', async () => {
    const guardPlan: DeployPlan = { registry, app, call: 'function bump(uint256 x)', maxGas: MAX_GAS, allow: [A], limits: defaultLimits(MAX_GAS, FEE_CAP), vaultMaxGasPrice: FEE_CAP, fund: 10n ** 18n };
    const lockedAbi = parseAbi(['function lockedBalanceOf(address) view returns (uint256)']);
    const seen: (Partial<DeployResult> & { sent?: { step: string; tx: Hex } })[] = [];
    const r = await deployGuard(req, DEPLOYER, guardPlan, { onProgress: (p) => seen.push(p) });
    expect(seen[0]).toMatchObject({ steps: [], sent: { step: 'deploy GuardedSponsor', tx: expect.stringMatching(/^0x[0-9a-f]{64}$/) } });
    expect(seen.at(-1)!.sent).toBeUndefined();

    const more = { ...guardPlan, guard: r.guard, fund: 3n * 10n ** 18n };
    let sent = 0;
    const counted: typeof req = (m, p) => (m === 'eth_sendRawTransaction' && sent++, req(m, p));
    await expect(deployGuard(counted, DEPLOYER, more, { sent: { step: 'fund 2000000000000000000', tx: `0x${'11'.repeat(32)}` } })).rejects.toThrow(/unconfirmed/);
    const chain = { id: CHAIN_ID, name: 'anvil', nativeCurrency: { name: 'PROS', symbol: 'PROS', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
    const wallet = createWalletClient({ account: privateKeyToAccount(DEPLOYER), transport: http(RPC), chain });
    await req('evm_setAutomine', [false]);
    try {
      await wallet.writeContract({ address: r.guard, abi: loadArtifact('.', 'GuardedSponsor.sol', 'GuardedSponsor').abi, functionName: 'fund', value: 2n * 10n ** 18n } as never);
      const rerun = deployGuard(counted, DEPLOYER, more, {});
      rerun.catch(() => {});
      const end = await Promise.race([rerun.then(() => 'finished', (e: Error) => e.message), new Promise((ok) => setTimeout(() => ok('still waiting'), 5_000))]);
      expect({ sent, end }).toEqual({ sent: 0, end: expect.stringMatching(/unconfirmed/) });
      await req('evm_mine', []);
    } finally {
      await req('evm_setAutomine', [true]);
    }
    const after = await deployGuard(req, DEPLOYER, more, {});
    expect(after.steps.every((s) => s.skipped)).toBe(true);
    expect(await pub.readContract({ address: registry, abi: lockedAbi, functionName: 'lockedBalanceOf', args: [r.guard] })).toBe(3n * 10n ** 18n);
    // a recorded deployment of another guard is not mixed into this one
    const other = (seen[0] as { sent: { step: string; tx: Hex } }).sent;
    await expect(deployGuard(counted, DEPLOYER, { ...more, guard: sponsor }, { sent: other })).rejects.toThrow(/records sponsor/);
  }, 60_000);

  it('resuming after the interrupted transaction reverted: says so, and names it in the record', async () => {
    const chain = { id: CHAIN_ID, name: 'anvil', nativeCurrency: { name: 'PROS', symbol: 'PROS', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
    const wallet = createWalletClient({ account: privateKeyToAccount(DEPLOYER), transport: http(RPC), chain });
    const tx = await wallet.sendTransaction({ to: sponsor, data: '0xdeadbeef', gas: 100_000n });
    expect((await pub.waitForTransactionReceipt({ hash: tx })).status).toBe('reverted');
    const log: string[] = [];
    const seen: Partial<QuotaResult>[] = [];
    const r = await deployQuotaSponsor(req, DEPLOYER, { ...plan, sponsor }, { sent: tx, log: (s) => log.push(s), onProgress: (p) => seen.push(p) });
    expect(r.reverted).toBe(tx);
    expect(seen.every((p) => p.reverted === tx)).toBe(true);
    expect(log.join('\n')).toMatch(new RegExp(`${tx}.*reverted`));
  }, 30_000);

  it('never funds twice: refuses to run while an earlier transaction of the deployer is unconfirmed', async () => {
    const lockedAbi = parseAbi(['function lockedBalanceOf(address) view returns (uint256)']);
    const locked = () => pub.readContract({ address: registry, abi: lockedAbi, functionName: 'lockedBalanceOf', args: [sponsor] });
    const chain = { id: CHAIN_ID, name: 'anvil', nativeCurrency: { name: 'PROS', symbol: 'PROS', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
    const wallet = createWalletClient({ account: privateKeyToAccount(DEPLOYER), transport: http(RPC), chain });
    const more = { ...plan, sponsor, fund: 3n * 10n ** 18n };
    await req('evm_setAutomine', [false]);
    let sent = 0;
    try {
      // an earlier run sent this top-up (1 to 3 PROS) and died before its receipt
      const hash = await wallet.writeContract({ address: sponsor, abi: art().abi, functionName: 'fund', value: 2n * 10n ** 18n } as never);
      const counted: typeof req = (m, p) => (m === 'eth_sendRawTransaction' && sent++, req(m, p));
      const rerun = deployQuotaSponsor(counted, DEPLOYER, more, {});
      rerun.catch(() => {});
      const end = await Promise.race([rerun.then(() => 'finished', (e: Error) => e.message), new Promise((ok) => setTimeout(() => ok('still waiting for its own transaction'), 5_000))]);
      expect({ sent, end }).toEqual({ sent: 0, end: expect.stringMatching(/unconfirmed/) });
      await req('evm_mine', []);
      expect((await pub.getTransactionReceipt({ hash })).status).toBe('success');
    } finally {
      await req('evm_setAutomine', [true]);
    }
    expect(await locked()).toBe(3n * 10n ** 18n);
    const after = await deployQuotaSponsor(req, DEPLOYER, more, {});
    expect(after.steps.every((s) => s.skipped)).toBe(true);
    expect(await locked()).toBe(3n * 10n ** 18n);
  }, 30_000);
});
