/**
 * End-to-end on a local EVM (anvil): deploy and configure a GuardedSponsor with the deploy module, then
 * drive the CLI and the boundary-proof runner against it with three local A/B/C accounts. anvil cannot
 * execute 0x53 transactions, so the proof runs as a dry run: every case's preflight prediction must
 * match what the boundary expects, and the sponsor's rejection reasons must be the right ones.
 *
 * Runs when anvil and the contract artifacts exist; LK_ANVIL=0 skips it. Keys are anvil's public dev keys.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPublicClient, createWalletClient, http, parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { main, type CliDeps } from '../src/cli.ts';
import { defaultLimits, deployGuard, loadArtifact, proofConfigFor, type DeployPlan } from '../src/deploy.ts';
import { runProof, type ProofConfig } from '../src/prove.ts';
import { httpRequest } from '../src/rpc.ts';

const ANVIL = process.env.ANVIL_BIN ?? join(homedir(), '.foundry', 'bin', process.platform === 'win32' ? 'anvil.exe' : 'anvil');
const enabled = process.env.LK_ANVIL !== '0' && existsSync(ANVIL) && existsSync('contracts/out/GuardedSponsor.sol/GuardedSponsor.json');
const PORT = 19545 + Math.floor(Math.random() * 1000);
const RPC = `http://127.0.0.1:${PORT}`;
const CHAIN_ID = 688689;

const DEPLOYER: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // anvil #0
const KEYS = {
  A: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d', // anvil #1
  B: '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a', // anvil #2
  C: '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6', // anvil #3
} as const satisfies Record<string, Hex>;
const ADDR = { A: privateKeyToAccount(KEYS.A).address, B: privateKeyToAccount(KEYS.B).address, C: privateKeyToAccount(KEYS.C).address };
const FEE_CAP = 10_000_000_000n; // anvil's base fee floats; Atlantic's is a fixed 1 gwei

let anvil: ChildProcess;
let dir: string;
let registry: Address;
let app: Address;
let plan: DeployPlan;
let guard: Address;
const req = httpRequest(RPC, { timeoutMs: 10_000 });

function cli(env: Record<string, string> = {}) {
  const out: string[] = [];
  const deps: CliDeps = { env: { LK_RPC: RPC, LK_REGISTRY: registry, LK_CHAIN_ID: String(CHAIN_ID), ...env }, print: (s) => out.push(s), printErr: (s) => out.push(s), sleep: async () => {} };
  return { deps, out };
}

describe.skipIf(!enabled)('local end-to-end: deploy, configure, check, prove (dry run)', () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lk-e2e-'));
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
    const chain = { id: CHAIN_ID, name: 'anvil', nativeCurrency: { name: 'PROS', symbol: 'PROS', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
    const wallet = createWalletClient({ account: privateKeyToAccount(DEPLOYER), transport: http(RPC), chain });
    const deploy = async (name: string) => {
      const a = loadArtifact('.', 'LocalDev.sol', name);
      const hash = await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode });
      return (await pub.waitForTransactionReceipt({ hash })).contractAddress as Address;
    };
    registry = await deploy('MockRegistry');
    app = await deploy('DemoApp');
    plan = {
      registry,
      app,
      call: 'function bump(uint256 x)',
      maxGas: 300_000n,
      allow: [ADDR.A, ADDR.B],
      limits: defaultLimits(300_000n, FEE_CAP),
      vaultMaxGasPrice: FEE_CAP,
      fund: 10n ** 18n,
    };
  }, 60_000);

  afterAll(() => {
    anvil?.kill();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('deploys and configures the guard; every setting is on-chain', async () => {
    const log: string[] = [];
    const r = await deployGuard(req, DEPLOYER, plan, { log: (s) => log.push(s), expectedChainId: BigInt(CHAIN_ID) });
    guard = r.guard;
    expect(r.steps.filter((s) => s.tx).map((s) => s.step)).toEqual([
      'deploy GuardedSponsor',
      'setRule',
      `setAllowlisted ${ADDR.A}`,
      `setAllowlisted ${ADDR.B}`,
      'setRegistryMaxGasPrice',
      `fund ${10n ** 18n}`,
    ]);
    const pub = createPublicClient({ transport: http(RPC) });
    const reg = parseAbi(['function maxGasPriceOf(address) view returns (uint256)', 'function lockedBalanceOf(address) view returns (uint256)']);
    expect(await pub.readContract({ address: registry, abi: reg, functionName: 'maxGasPriceOf', args: [guard] })).toBe(FEE_CAP);
    expect(await pub.readContract({ address: registry, abi: reg, functionName: 'lockedBalanceOf', args: [guard] })).toBe(10n ** 18n);
    const g = parseAbi(['function allowlisted(address) view returns (bool)', 'function owner() view returns (address)']);
    expect(await pub.readContract({ address: guard, abi: g, functionName: 'allowlisted', args: [ADDR.C] })).toBe(false);
    expect(await pub.readContract({ address: guard, abi: g, functionName: 'owner' })).toBe(privateKeyToAccount(DEPLOYER).address);
  });

  it('re-running against the deployed guard changes nothing (resume is idempotent)', async () => {
    const r = await deployGuard(req, DEPLOYER, { ...plan, guard }, { expectedChainId: BigInt(CHAIN_ID) });
    expect(r.steps.every((s) => s.skipped)).toBe(true);
  });

  it('reports progress as it goes: the guard address is known before funding finishes', async () => {
    const snaps: { guard?: string; steps: number }[] = [];
    const r = await deployGuard(req, DEPLOYER, { ...plan, guard }, { onProgress: (p) => snaps.push({ guard: p.guard, steps: p.steps.length }) });
    expect(snaps.length).toBeGreaterThan(0);
    expect(snaps.every((s) => s.guard === guard)).toBe(true);
    expect(snaps.at(-1)!.steps).toBe(r.steps.length);
  });

  it('refuses when an account that must have no role is allowlisted on-chain (resume)', async () => {
    const chain = { id: CHAIN_ID, name: 'anvil', nativeCurrency: { name: 'PROS', symbol: 'PROS', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
    const w = createWalletClient({ account: privateKeyToAccount(DEPLOYER), transport: http(RPC), chain });
    const pub = createPublicClient({ transport: http(RPC) });
    const g = parseAbi(['function setAllowlisted(address,bool)']);
    await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: guard, abi: g, functionName: 'setAllowlisted', args: [ADDR.C, true] }) });
    try {
      await expect(deployGuard(req, DEPLOYER, { ...plan, guard, noRole: [ADDR.C] })).rejects.toThrow(/must have no role/);
    } finally {
      await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: guard, abi: g, functionName: 'setAllowlisted', args: [ADDR.C, false] }) });
    }
    const r = await deployGuard(req, DEPLOYER, { ...plan, guard, noRole: [ADDR.C] });
    expect(r.steps.every((s) => s.skipped)).toBe(true);
  });

  it('validates the call, gas cap and app before sending anything', async () => {
    let sends = 0;
    const counting = (m: string, p: unknown[]) => (m === 'eth_sendRawTransaction' && sends++, req(m, p));
    await expect(deployGuard(counting, DEPLOYER, { ...plan, call: 'not a signature' })).rejects.toThrow();
    await expect(deployGuard(counting, DEPLOYER, { ...plan, maxGas: 2n ** 64n })).rejects.toThrow(/maxGas/);
    await expect(deployGuard(counting, DEPLOYER, { ...plan, app: ADDR.C })).rejects.toThrow(/no contract at/);
    await expect(deployGuard(counting, DEPLOYER, { ...plan, vaultMaxGasPrice: plan.limits.maxFeePerGas + 1n })).rejects.toThrow(/above the guard's fee cap/);
    expect(sends).toBe(0);
  });

  it('a send whose response was lost (the node already has the tx) still completes, without a second deploy', async () => {
    const pub = createPublicClient({ transport: http(RPC) });
    const from = privateKeyToAccount(DEPLOYER).address;
    const before = await pub.getTransactionCount({ address: from });
    const lossy = async (m: string, p: unknown[]) => {
      const out = await req(m, p);
      if (m === 'eth_sendRawTransaction') throw Object.assign(new Error('eth_sendRawTransaction: already known'), { code: -32000 });
      return out;
    };
    const r = await deployGuard(lossy, DEPLOYER, { ...plan, fund: 0n });
    expect(r.steps.filter((s) => s.tx).length).toBe(5); // deploy, rule, A, B, P: one tx each
    expect(await pub.getTransactionCount({ address: from })).toBe(before + 5);
    expect(await pub.getCode({ address: r.guard })).not.toBe('0x');
  });

  it('refuses to deploy to an unexpected chain', async () => {
    await expect(deployGuard(req, DEPLOYER, plan, { expectedChainId: 1n })).rejects.toThrow(/expected 1/);
  });

  it('lk doctor and lk monitor see the funded guard', async () => {
    const d = cli();
    expect(await main(['doctor'], d.deps), d.out.join('\n')).toBe(0);
    const m = cli();
    const code = await main(['monitor', guard, '--json'], m.deps);
    expect(code, m.out.join('\n')).toBeLessThan(2);
    expect(m.out.join('')).toContain('1000000000000000000');
  });

  it('lk preflight: A passes every check (including the vault max_gasprice); C is refused with NotAuthorized', async () => {
    const a = cli({ LK_SENDER_KEY: KEYS.A });
    const data = '0xb20eb4c40000000000000000000000000000000000000000000000000000000000000001';
    expect(await main(['preflight', '--to', app, '--data', data, '--payer', guard], a.deps), a.out.join('\n')).toBe(0);
    expect(a.out.join('\n')).toMatch(/PASS\s+vault-gasprice/);
    const c = cli();
    expect(await main(['preflight', '--sender', ADDR.C, '--to', app, '--data', data, '--payer', guard], c.deps)).toBe(1);
    expect(c.out.join('\n')).toMatch(/NotAuthorized/);

    // the console's hero terminal claims to be a local run: every output line it shows must be one this
    // CLI really prints (numbers masked, since fees and gas differ per chain), so it cannot drift or be invented
    const mask = (s: string) => s.replace(/0x[0-9a-fA-F]+/g, 'H').replace(/\d+/g, 'N').trim();
    const real = new Set([...a.out, ...c.out].flatMap((s) => s.split('\n')).map(mask));
    const page = readFileSync('web/index.html', 'utf8');
    const term = page.slice(page.indexOf('const TERM = ['), page.indexOf('];', page.indexOf('const TERM = [')));
    const shown = [...term.matchAll(/\['(pass|fail|mute|out)', '((?:[^'\\]|\\.)*)'\]/g)].map((m) => m[2]);
    expect(shown.length).toBeGreaterThan(8);
    for (const line of shown) expect(real.has(mask(line)), `page line not printed by lk preflight: ${line}`).toBe(true);
  });

  it('boundary proof (dry run): every case is predicted exactly as its boundary expects, with the right reason', async () => {
    const cfg: ProofConfig = { sponsor: guard, app, call: 'function bump(uint256 x)', accounts: ADDR, wrongTarget: registry, overCapGas: '5000000' };
    const s = await runProof(cfg, { req, registry, keys: {}, sleep: async () => {}, log: () => {} }, { execute: false, statePath: join(dir, 'state.json') });
    const blocked = s.results.filter((r) => r.blocked).map((r) => `${r.id}: ${r.blocked}`);
    expect(blocked, blocked.join('\n')).toEqual([]);
    const reason = Object.fromEntries(s.results.map((r) => [r.id, r.willPayError]));
    expect(reason).toMatchObject({
      'b-control': undefined,
      'a-valid': undefined,
      'c-unauthorised': 'NotAuthorized',
      'c-spoofs-a': 'MalformedPayerData', // abi.encode(A) is not a voucher: the guard ignores the claim
      'a-wrong-target': 'TargetNotAllowed',
      'a-wrong-selector': 'TargetNotAllowed',
      'a-nonzero-value': 'ValueCapExceeded',
      'a-gas-over-cap': 'GasCapExceeded',
      'a-app-revert': undefined,
    });
    expect(s.results.find((r) => r.id === 'a-app-revert')!.preflight.find((p) => p.id === 'body')?.status).toBe('fail');
  });

  it('the proof config written by deploy sends at the guard fee cap, and its dry run predicts every case', async () => {
    const written = proofConfigFor({ guard, app, owner: privateKeyToAccount(DEPLOYER).address, steps: [] }, plan, ADDR);
    expect(written.maxFee).toBe(FEE_CAP.toString());
    const cfg: ProofConfig = { ...written, wrongTarget: registry };
    const s = await runProof(cfg, { req, registry, keys: {}, sleep: async () => {}, log: () => {} }, { execute: false, statePath: join(dir, 'state-written.json') });
    const blocked = s.results.filter((r) => r.blocked).map((r) => `${r.id}: ${r.blocked}`);
    expect(blocked, blocked.join('\n')).toEqual([]);
    expect(s.results.find((r) => r.id === 'b-control')).toMatchObject({ preflightOk: true, willPayError: undefined });
  });
});
