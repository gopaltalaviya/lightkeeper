/**
 * Deep local tests on anvil, in two parts:
 *
 * 1. Real processes: the `lk` CLI and the `deploy` and `prove` scripts run as child processes exactly as
 *    a user runs them (exit codes, files written, argument errors, chain pinning, keys never echoed).
 * 2. The spending policy executed for real: willPay is called directly by each sender (msg.sender =
 *    ctx.sender, as the protocol calls it), so every budget, cooldown, period reset, pause, denylist and a
 *    same-block race run on a real EVM with real state, and every refusal is checked by its error name.
 *
 * Keys are anvil's public dev keys. LK_ANVIL=0 skips the file.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  http,
  parseAbi,
  type Abi,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { defaultLimits, deployGuard, loadArtifact, microPoolLimits, type GuardLimits } from '../src/deploy.ts';
import { httpRequest } from '../src/rpc.ts';

const ANVIL = process.env.ANVIL_BIN ?? join(homedir(), '.foundry', 'bin', process.platform === 'win32' ? 'anvil.exe' : 'anvil');
const TSX = join('node_modules', 'tsx', 'dist', 'cli.mjs');
const enabled = process.env.LK_ANVIL !== '0' && existsSync(ANVIL) && existsSync(TSX) && existsSync('contracts/out/GuardedSponsor.sol/GuardedSponsor.json');
const PORT = 21545 + Math.floor(Math.random() * 1000);
const RPC = `http://127.0.0.1:${PORT}`;
const CHAIN_ID = 688689;
const FEE = 10_000_000_000n; // 10 gwei
const GAS = 100_000n;
const WORST = GAS * FEE; // what one call can cost the sponsor: 1e15 wei

const K = {
  D: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', // anvil #0, deployer
  A: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d', // anvil #1
  B: '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a', // anvil #2
  C: '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6', // anvil #3
  E: '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a', // anvil #4, a stranger
} as const satisfies Record<string, Hex>;
const ADDR = Object.fromEntries(Object.entries(K).map(([n, k]) => [n, privateKeyToAccount(k).address])) as Record<keyof typeof K, Address>;

const chain = { id: CHAIN_ID, name: 'anvil', nativeCurrency: { name: 'PROS', symbol: 'PROS', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) });
const wallet = (k: Hex) => createWalletClient({ account: privateKeyToAccount(k), chain, transport: http(RPC) });
const rpc = (method: string, params: unknown[] = []) => httpRequest(RPC, { timeoutMs: 10_000 })(method, params);

let anvil: ChildProcess;
let dir: string;
let registry: Address;
let app: Address;
let guardAbi: Abi;

/** Runs a project script as a real child process, with only the env given (no LK_* leaks from the shell). */
function run(script: string, args: string[], env: Record<string, string> = {}) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LK_')));
  const r = spawnSync(process.execPath, [TSX, script, ...args], { env: { ...base, ...env }, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const deployEnv = () => ({ LK_RPC: RPC, LK_REGISTRY: registry, LK_CHAIN_ID: String(CHAIN_ID) });

// each test spawns real tsx processes; run() lets a process take up to 60 s, so the test may too (the 5 s default flaked under load)
describe.skipIf(!enabled)('deep local tests (anvil)', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lk-deep-'));
    anvil = spawn(ANVIL, ['--port', String(PORT), '--chain-id', String(CHAIN_ID), '--silent'], { stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
      try {
        await pub.getChainId();
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    const deploy = async (name: string) => {
      const a = loadArtifact('.', 'LocalDev.sol', name);
      const hash = await wallet(K.D).deployContract({ abi: a.abi, bytecode: a.bytecode });
      return (await pub.waitForTransactionReceipt({ hash })).contractAddress as Address;
    };
    registry = await deploy('MockRegistry');
    app = await deploy('DemoApp');
    guardAbi = loadArtifact('.', 'GuardedSponsor.sol', 'GuardedSponsor').abi;
  }, 60_000);

  afterAll(() => {
    anvil?.kill();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  // ================================================================ 1. real processes
  describe('lk CLI as a real process', () => {
    it('doctor passes, and a sender key in the environment is never printed', () => {
      const r = run('src/cli.ts', ['doctor'], { ...deployEnv(), LK_SENDER_KEY: K.A });
      expect(r.code, r.out).toBe(0);
      expect(r.out.toLowerCase()).not.toContain(K.A.slice(2).toLowerCase());
    });

    it('refuses to sign on a chain other than LK_CHAIN_ID', () => {
      const data = encodeFunctionData({ abi: parseAbi(['function bump(uint256)']), functionName: 'bump', args: [1n] });
      const r = run('src/cli.ts', ['send', '--to', app, '--data', data, '--payer', ADDR.D], { ...deployEnv(), LK_CHAIN_ID: '1', LK_SENDER_KEY: K.A });
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/chain id 688689, expected 1; refusing to sign/);
    });

    it('rejects malformed input with a usage error, not a stack trace', () => {
      for (const args of [['preflight', '--to', 'nope', '--data', '0x', '--payer', ADDR.D], ['preflight', '--timeout', '5s'], ['no-such-command']]) {
        const r = run('src/cli.ts', args, deployEnv());
        expect(r.code, `${args.join(' ')}\n${r.out}`).not.toBe(0);
        expect(r.out, args.join(' ')).not.toMatch(/\n\s+at .+\(.+:\d+:\d+\)/); // no stack frames
      }
    });
  });

  let guard: Address;
  describe('npm run deploy as a real process', () => {
    const args = () => ['--app', app, '--call', 'function bump(uint256 x)', '--allow', `${ADDR.A},${ADDR.B}`, '--max-fee', String(FEE), '--fund', '1000000000000000000', '--out', join(dir, 'deployment.json')];

    it('without LK_DEPLOYER_KEY: exits 1 and says why', () => {
      const r = run('scripts/deploy-guard.ts', args(), deployEnv());
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/LK_DEPLOYER_KEY is not set/);
    });

    it('with a bad address or amount: exits 1 before sending anything', async () => {
      const before = await pub.getTransactionCount({ address: ADDR.D });
      const bad = run('scripts/deploy-guard.ts', [...args().slice(0, 1), '0x1234', ...args().slice(2)], { ...deployEnv(), LK_DEPLOYER_KEY: K.D });
      expect(bad.code).toBe(1);
      expect(bad.out).toMatch(/--app must be an address/);
      const amt = run('scripts/deploy-guard.ts', [...args(), '--fund', '1.5'], { ...deployEnv(), LK_DEPLOYER_KEY: K.D });
      expect(amt.code).toBe(1);
      expect(await pub.getTransactionCount({ address: ADDR.D })).toBe(before);
    });

    it('on the wrong chain: exits 1 and sends nothing', async () => {
      const before = await pub.getTransactionCount({ address: ADDR.D });
      const r = run('scripts/deploy-guard.ts', args(), { ...deployEnv(), LK_CHAIN_ID: '1', LK_DEPLOYER_KEY: K.D });
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/expected 1; refusing to deploy/);
      expect(await pub.getTransactionCount({ address: ADDR.D })).toBe(before);
    });

    it('deploys, writes deployment.json with every tx, and never prints the key', async () => {
      const r = run('scripts/deploy-guard.ts', args(), { ...deployEnv(), LK_DEPLOYER_KEY: K.D });
      expect(r.code, r.out).toBe(0);
      expect(r.out.toLowerCase()).not.toContain(K.D.slice(2).toLowerCase());
      const d = JSON.parse(readFileSync(join(dir, 'deployment.json'), 'utf8')) as { guard: Address; steps: { step: string; tx?: Hex }[] };
      guard = d.guard;
      expect(d.steps.map((s) => s.step)).toEqual(['deploy GuardedSponsor', 'setRule', `setAllowlisted ${ADDR.A}`, `setAllowlisted ${ADDR.B}`, 'setRegistryMaxGasPrice', 'fund 1000000000000000000']);
      for (const s of d.steps) expect((await pub.getTransactionReceipt({ hash: s.tx! })).status, s.step).toBe('success');
    });

    it('resume with --guard sends nothing new', async () => {
      const before = await pub.getTransactionCount({ address: ADDR.D });
      const r = run('scripts/deploy-guard.ts', [...args(), '--guard', guard], { ...deployEnv(), LK_DEPLOYER_KEY: K.D });
      expect(r.code, r.out).toBe(0);
      expect(r.out.match(/already set/g)?.length).toBe(6); // setLimits, setRule, 2 x setAllowlisted, max gas price, fund
      const rule = (await pub.readContract({ address: guard, abi: guardAbi, functionName: 'rules', args: [app, '0xb20eb4c4'] })) as readonly [boolean, bigint, bigint];
      expect(rule[1]).toBe(200_000n); // the script's default cap
      expect(await pub.getTransactionCount({ address: ADDR.D })).toBe(before);
    });

    it('resume with a key that does not own the guard: exits 1 and sends nothing', async () => {
      const before = await pub.getTransactionCount({ address: ADDR.E });
      const r = run('scripts/deploy-guard.ts', [...args(), '--guard', guard], { ...deployEnv(), LK_DEPLOYER_KEY: K.E });
      expect(r.code, r.out).toBe(1);
      expect(r.out).toMatch(/owner is .* not the deployer key/);
      expect(await pub.getTransactionCount({ address: ADDR.E })).toBe(before);
    });

    it('a top-up only adds the difference', async () => {
      const r = run('scripts/deploy-guard.ts', [...args().slice(0, -4), '--fund', '1500000000000000000', '--out', join(dir, 'd2.json'), '--guard', guard], { ...deployEnv(), LK_DEPLOYER_KEY: K.D });
      expect(r.code, r.out).toBe(0);
      expect(r.out).toMatch(/fund 500000000000000000:/);
      const locked = await pub.readContract({ address: registry, abi: parseAbi(['function lockedBalanceOf(address) view returns (uint256)']), functionName: 'lockedBalanceOf', args: [guard] });
      expect(locked).toBe(1_500_000_000_000_000_000n);
    });
  });

  describe('fallback flow: own sponsor + own A/B/C roles, end to end as real processes', () => {
    it('deploy --app example --accounts A,B,C writes a proof config; prove (dry run) then predicts every case with decoded quota', async () => {
      const cfgPath = join(dir, 'fallback.config.json');
      const r = run(
        'scripts/deploy-guard.ts',
        ['--app', 'example', '--accounts', `${ADDR.A},${ADDR.B},${ADDR.C}`, '--proof-config', cfgPath, '--max-fee', String(FEE), '--fund', '1000000000000000000', '--out', join(dir, 'fallback.deployment.json')],
        { ...deployEnv(), LK_DEPLOYER_KEY: K.D },
      );
      expect(r.code, r.out).toBe(0);
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
      expect(cfg).toMatchObject({ call: 'function store(uint256 x)', accounts: { A: ADDR.A, B: ADDR.B, C: ADDR.C } });
      const g = cfg.sponsor as Address;
      const allow = parseAbi(['function allowlisted(address) view returns (bool)']);
      // A and B get the role, C (the zero-quota account) does not
      expect(await Promise.all([ADDR.A, ADDR.B, ADDR.C].map((a) => pub.readContract({ address: g, abi: allow, functionName: 'allowlisted', args: [a] })))).toEqual([true, true, false]);
      expect(await pub.readContract({ address: cfg.app, abi: parseAbi(['function value() view returns (uint256)']), functionName: 'value' })).toBe(0n);

      const out = join(dir, 'FALLBACK.md');
      const p = run('scripts/prove.ts', ['--config', cfgPath, '--state', join(dir, 'fallback.state.json'), '--out', out], deployEnv());
      expect(p.code, p.out).toBe(0);
      const md = readFileSync(out, 'utf8');
      expect(md.split('\n').filter((l) => l.includes('blocked (not sent)')).join('\n')).toBe('');
      // the config's quota getter matches the deployed sponsor exactly (a wrong signature would read garbage)
      const [sig] = cfg.sponsorReads as string[];
      const b = await pub.readContract({ address: g, abi: parseAbi([sig]), functionName: 'budgets', args: [ADDR.A] });
      expect(b).toEqual([0n, 0, 0n, 0n]);
      expect(BigInt(cfg.overCapGas)).toBeGreaterThan(200_000n); // the over-cap case really is over the rule's cap
    });

    it('refuses to overwrite an existing proof config, before sending anything', async () => {
      const cfgPath = join(dir, 'fallback.config.json'); // written by the previous test
      const before = await pub.getTransactionCount({ address: ADDR.D });
      const r = run('scripts/deploy-guard.ts', ['--app', 'example', '--accounts', `${ADDR.A},${ADDR.B},${ADDR.C}`, '--proof-config', cfgPath, '--out', join(dir, 'x.json')], { ...deployEnv(), LK_DEPLOYER_KEY: K.D });
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/already exists/);
      expect(await pub.getTransactionCount({ address: ADDR.D })).toBe(before);
    });

    it('--allow cannot be combined with --accounts, and --out cannot be the proof config (checked before sending)', async () => {
      const before = await pub.getTransactionCount({ address: ADDR.D });
      const acc = ['--accounts', `${ADDR.A},${ADDR.B},${ADDR.C}`];
      const a = run('scripts/deploy-guard.ts', ['--app', 'example', ...acc, '--allow', ADDR.E, '--out', join(dir, 'y.json')], { ...deployEnv(), LK_DEPLOYER_KEY: K.D });
      expect(a.code).toBe(1);
      expect(a.out).toMatch(/--allow .*--accounts/);
      const same = join(dir, 'same.json');
      const b = run('scripts/deploy-guard.ts', ['--app', 'example', ...acc, '--proof-config', same, '--out', same], { ...deployEnv(), LK_DEPLOYER_KEY: K.D });
      expect(b.code).toBe(1);
      expect(b.out).toMatch(/--out and --proof-config/);
      expect(await pub.getTransactionCount({ address: ADDR.D })).toBe(before);
    });

    it('--app example cannot be combined with --guard (the rule points at the app deployed the first time)', () => {
      const r = run('scripts/deploy-guard.ts', ['--app', 'example', '--guard', ADDR.D, '--call', 'function store(uint256 x)'], { ...deployEnv(), LK_DEPLOYER_KEY: K.D });
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/--app example/);
    });
  });

  describe('micro-pool (bonus boundary C): deploy --micro-pool and the race config, as real processes', () => {
    const limitsOf = async (g: Address) => {
      const l = (await pub.readContract({ address: g, abi: guardAbi, functionName: 'limits' })) as readonly [bigint, bigint, number, number, bigint, number, bigint];
      return { maxFeePerGas: l[0], maxPriorityFeePerGas: l[1], periodSeconds: l[2], maxCallsPerPeriod: l[3], maxWeiPerPeriod: l[4], cooldownBlocks: l[5], poolWeiPerPeriod: l[6] };
    };
    // the race must fit willPay and the app call at the cap; preflight refuses a racer that does not
    const RACE_GAS = 300_000n;
    let g: Address;
    let exampleApp: Address;
    const out = () => join(dir, 'micro.deployment.json');

    it('deploys a guard whose pool fits one request at the cap, and writes a race proof config', async () => {
      const cfgPath = join(dir, 'race.config.json');
      const r = run(
        'scripts/deploy-guard.ts',
        ['--app', 'example', '--accounts', `${ADDR.A},${ADDR.B},${ADDR.C}`, '--micro-pool', '--proof-config', cfgPath, '--max-gas', String(RACE_GAS), '--max-fee', String(FEE), '--fund', '1000000000000000000', '--out', out()],
        { ...deployEnv(), LK_DEPLOYER_KEY: K.D },
      );
      expect(r.code, r.out).toBe(0);
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
      expect(cfg).toMatchObject({ microPool: true, raceGas: String(RACE_GAS), maxFee: String(FEE), tip: '0' });
      g = cfg.sponsor;
      exampleApp = cfg.app;
      expect(await limitsOf(g)).toEqual({ ...microPoolLimits(RACE_GAS, FEE), maxCallsPerPeriod: 1, periodSeconds: 30 * 86_400, cooldownBlocks: 0 });

      const md = join(dir, 'RACE.md');
      const p = run('scripts/prove.ts', ['--config', cfgPath, '--state', join(dir, 'race.state.json'), '--out', md, '--only', 'race-a'], deployEnv());
      expect(p.code, p.out).toBe(0);
      const text = readFileSync(md, 'utf8');
      for (const id of ['race-a', 'race-b']) expect(text, id).toContain(`(\`${id}\`)`);
      expect(text.split('\n').filter((l) => l.includes('blocked (not sent)')).join('\n')).toBe('');
    });

    it('on resume (--guard), changed limits are applied with setLimits; a second run finds them already set', async () => {
      const resume = (extra: string[]) =>
        run('scripts/deploy-guard.ts', ['--guard', g, '--app', exampleApp, '--call', 'function store(uint256 x)', '--allow', `${ADDR.A},${ADDR.B}`, '--max-gas', String(RACE_GAS), '--max-fee', String(FEE), '--out', out(), ...extra], { ...deployEnv(), LK_DEPLOYER_KEY: K.D });
      const normal = resume([]);
      expect(normal.code, normal.out).toBe(0);
      expect(normal.out).toMatch(/setLimits: 0x[0-9a-f]{64}/);
      expect(await limitsOf(g)).toEqual(defaultLimits(RACE_GAS, FEE));
      const back = resume(['--micro-pool']);
      expect(back.code, back.out).toBe(0);
      expect(await limitsOf(g)).toEqual(microPoolLimits(RACE_GAS, FEE));
      const again = resume(['--micro-pool']);
      expect(again.code, again.out).toBe(0);
      expect(again.out).toMatch(/setLimits: already set/);
    });

    it('refuses --micro-pool when the vault price differs from the fee cap, before sending anything', async () => {
      const before = await pub.getTransactionCount({ address: ADDR.D });
      const r = run('scripts/deploy-guard.ts', ['--app', 'example', '--micro-pool', '--max-fee', String(FEE), '--vault-max-gas-price', String(FEE / 2n), '--out', join(dir, 'm2.json')], { ...deployEnv(), LK_DEPLOYER_KEY: K.D });
      expect(r.code, r.out).toBe(1);
      expect(r.out).toMatch(/--micro-pool needs --vault-max-gas-price equal to --max-fee/);
      expect(await pub.getTransactionCount({ address: ADDR.D })).toBe(before);
    });

    it('lowering the fee cap on resume sets the vault price first (the guard would decline what the node still admits)', () => {
      const r = run('scripts/deploy-guard.ts', ['--guard', g, '--app', exampleApp, '--call', 'function store(uint256 x)', '--allow', `${ADDR.A},${ADDR.B}`, '--micro-pool', '--max-gas', String(RACE_GAS), '--max-fee', String(FEE / 2n), '--out', out()], { ...deployEnv(), LK_DEPLOYER_KEY: K.D });
      expect(r.code, r.out).toBe(0);
      const at = (s: string) => r.out.search(new RegExp(`${s}: 0x`));
      expect(at('setRegistryMaxGasPrice')).toBeGreaterThan(-1);
      expect(at('setLimits')).toBeGreaterThan(at('setRegistryMaxGasPrice'));
    });

    it('refuses --micro-pool on resume once a racer has spent in the current period (no winner would be possible)', async () => {
      const store = encodeFunctionData({ abi: parseAbi(['function store(uint256 x)']), functionName: 'store', args: [1n] });
      const c = { chainId: BigInt(CHAIN_ID), sender: ADDR.A, nonce: 0n, gasLimit: RACE_GAS / 2n, maxFeePerGas: FEE / 2n, maxPriorityFeePerGas: 0n, calls: [{ to: exampleApp, value: 0n, data: store }], payerData: '0x' as Hex };
      const hash = await wallet(K.A).writeContract({ address: g, abi: guardAbi, functionName: 'willPay', args: [c], gas: 400_000n });
      expect((await pub.waitForTransactionReceipt({ hash })).status).toBe('success');
      const before = await pub.getTransactionCount({ address: ADDR.D });
      const r = run('scripts/deploy-guard.ts', ['--guard', g, '--app', exampleApp, '--call', 'function store(uint256 x)', '--allow', `${ADDR.A},${ADDR.B}`, '--micro-pool', '--max-gas', String(RACE_GAS), '--max-fee', String(FEE / 2n), '--out', out()], { ...deployEnv(), LK_DEPLOYER_KEY: K.D });
      expect(r.code, r.out).toBe(1);
      expect(r.out).toMatch(/micro-pool needs an unused pool/);
      expect(await pub.getTransactionCount({ address: ADDR.D })).toBe(before);
    });
  });

  describe('npm run prove (dry run) as a real process', () => {
    // With the default 200k cap, every sponsored case must fit body + payer_data + willPay (willPay's gas
    // comes out of the tx's gasLimit, which the rule caps): no case may be blocked by the gas check.
    it('writes a proof file listing every case, changes nothing on chain, and is repeatable', async () => {
      const cfgPath = join(dir, 'proof.config.json');
      writeFileSync(cfgPath, JSON.stringify({ sponsor: guard, app, call: 'function bump(uint256 x)', accounts: { A: ADDR.A, B: ADDR.B, C: ADDR.C }, wrongTarget: registry, overCapGas: '5000000' }));
      const nonces = await Promise.all([ADDR.A, ADDR.B, ADDR.C].map((a) => pub.getTransactionCount({ address: a })));
      const out = join(dir, 'PROOF.md');
      const argv = ['--config', cfgPath, '--state', join(dir, 'proof-state.json'), '--out', out];
      for (let i = 0; i < 2; i++) {
        const r = run('scripts/prove.ts', argv, deployEnv());
        expect(r.code, r.out).toBe(0);
        const md = readFileSync(out, 'utf8');
        for (const id of ['b-control', 'a-valid', 'c-spoofs-a', 'c-unauthorised', 'a-wrong-target', 'a-wrong-selector', 'a-nonzero-value', 'a-gas-over-cap', 'a-app-revert', 'a-direct-willpay']) expect(md, id).toContain(`(\`${id}\`)`);
        expect(md).toContain('not run (dry run)');
        expect(md.split('\n').filter((l) => l.includes('blocked (not sent)')).join('\n')).toBe('');
      }
      expect(await Promise.all([ADDR.A, ADDR.B, ADDR.C].map((a) => pub.getTransactionCount({ address: a })))).toEqual(nonces);
    });

    it('an unknown --only case id exits non-zero', () => {
      const r = run('scripts/prove.ts', ['--config', join(dir, 'proof.config.json'), '--state', join(dir, 'other.json'), '--out', join(dir, 'x.md'), '--only', 'no-such-case'], deployEnv());
      // exactly 1: a crash on exit (e.g. Windows libuv abort, 0xC0000409) must not pass as "non-zero"
      expect(r.code, r.out).toBe(1);
      expect(r.out).toMatch(/no-such-case/);
    });

    it('an RPC on another chain id exits 1 after reading it, not with a crash', () => {
      const r = run('scripts/prove.ts', ['--config', join(dir, 'proof.config.json'), '--state', join(dir, 'other2.json'), '--out', join(dir, 'y.md')], { ...deployEnv(), LK_CHAIN_ID: '1' });
      expect(r.code, r.out).toBe(1);
      expect(r.out).toMatch(/on chain id 688689, expected 1; refusing to run/);
    });

    it('a missing config file exits 1 with a hint', () => {
      const r = run('scripts/prove.ts', ['--config', join(dir, 'missing.json')], deployEnv());
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/copy proof.config.example.json/);
    });
  });

  // ================================================================ 2. spending policy on a real EVM
  describe('spending policy, executed (direct willPay)', () => {
    let g: Address; // a dedicated guard with tight limits
    const lim: GuardLimits = { ...defaultLimits(GAS, FEE), maxCallsPerPeriod: 3, maxWeiPerPeriod: 3n * WORST, poolWeiPerPeriod: 5n * WORST, periodSeconds: 3600 };
    const bump = encodeFunctionData({ abi: parseAbi(['function bump(uint256)']), functionName: 'bump', args: [1n] });

    const ctx = (sender: Address, o: Partial<{ gasLimit: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; chainId: bigint; calls: { to: Address; value: bigint; data: Hex }[] }> = {}) => ({
      chainId: o.chainId ?? BigInt(CHAIN_ID),
      sender,
      nonce: 0n,
      gasLimit: o.gasLimit ?? GAS,
      maxFeePerGas: o.maxFeePerGas ?? FEE,
      maxPriorityFeePerGas: o.maxPriorityFeePerGas ?? 0n,
      calls: o.calls ?? [{ to: app, value: 0n, data: bump }],
      payerData: '0x' as Hex,
    });
    /** The sponsor's decision for `who` sending ctx `c`: 'ok' or the custom error's name. */
    const decide = async (who: keyof typeof K, c = ctx(ADDR[who])) => {
      try {
        await pub.simulateContract({ account: ADDR[who], address: g, abi: guardAbi, functionName: 'willPay', args: [c] });
        return 'ok';
      } catch (e) {
        const r = (e as BaseError).walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
        return r?.data?.errorName ?? `undecoded: ${(e as Error).message.slice(0, 80)}`;
      }
    };
    /** Sends willPay as a real tx (fixed gas, so a refusal is mined as a revert) and returns the receipt. */
    const pay = async (who: keyof typeof K, c = ctx(ADDR[who])) => {
      const hash = await wallet(K[who]).writeContract({ address: g, abi: guardAbi, functionName: 'willPay', args: [c], gas: 400_000n });
      return pub.waitForTransactionReceipt({ hash });
    };
    const admin = async (functionName: string, args: unknown[], key: Hex = K.D) => {
      const hash = await wallet(key).writeContract({ address: g, abi: guardAbi, functionName, args, gas: 400_000n } as never);
      return pub.waitForTransactionReceipt({ hash });
    };
    const budget = async (a: Address) => {
      const b = (await pub.readContract({ address: g, abi: guardAbi, functionName: 'budgets', args: [a] })) as readonly [bigint, number, bigint, bigint];
      return { calls: Number(b[1]), spent: b[2] };
    };
    const poolUsed = async () => (await pub.readContract({ address: g, abi: guardAbi, functionName: 'poolWeiUsed' })) as bigint;
    const nextPeriod = async () => {
      await rpc('evm_increaseTime', [3600]);
      await rpc('evm_mine', []);
    };

    beforeAll(async () => {
      const r = await deployGuard(httpRequest(RPC, { timeoutMs: 10_000 }), K.D, { registry, app, call: 'function bump(uint256 x)', maxGas: GAS, allow: [ADDR.A, ADDR.B], limits: lim, vaultMaxGasPrice: FEE, fund: 10n ** 18n });
      g = r.guard;
    }, 60_000);

    it('a sender gets exactly maxCallsPerPeriod calls, then SenderBudgetExceeded; each call charges gasLimit x maxFee', async () => {
      for (let i = 1; i <= 3; i++) {
        expect((await pay('A')).status).toBe('success');
        expect(await budget(ADDR.A)).toEqual({ calls: i, spent: BigInt(i) * WORST });
      }
      expect(await decide('A')).toBe('SenderBudgetExceeded');
      const rc = await pay('A');
      expect(rc.status).toBe('reverted');
      expect(await budget(ADDR.A)).toEqual({ calls: 3, spent: 3n * WORST }); // a refusal changes nothing
    });

    it('the pool is shared: B is stopped by the pool (PoolBudgetExceeded) while under its own cap', async () => {
      expect((await pay('B')).status).toBe('success');
      expect((await pay('B')).status).toBe('success');
      expect(await poolUsed()).toBe(5n * WORST);
      expect(await budget(ADDR.B)).toEqual({ calls: 2, spent: 2n * WORST });
      expect(await decide('B')).toBe('PoolBudgetExceeded');
    });

    it('a new period restores both the sender budget and the pool', async () => {
      await nextPeriod();
      expect(await decide('A')).toBe('ok');
      expect((await pay('A')).status).toBe('success');
      expect(await budget(ADDR.A)).toEqual({ calls: 1, spent: WORST });
      expect(await poolUsed()).toBe(WORST);
    });

    it('the call-count cap binds on its own (small calls, wei budget far from used up)', async () => {
      await nextPeriod();
      const small = ctx(ADDR.A, { gasLimit: GAS / 4n });
      for (let i = 0; i < 3; i++) expect((await pay('A', small)).status).toBe('success');
      expect(await budget(ADDR.A)).toEqual({ calls: 3, spent: (3n * WORST) / 4n }); // 25% of the wei cap left
      expect(await decide('A', small)).toBe('SenderBudgetExceeded');
    });

    it('a smaller gasLimit is charged proportionally less', async () => {
      const before = (await budget(ADDR.B)).spent;
      await nextPeriod();
      expect((await pay('B', ctx(ADDR.B, { gasLimit: GAS / 4n }))).status).toBe('success');
      expect((await budget(ADDR.B)).spent).toBe(WORST / 4n);
      expect(before).toBeGreaterThan(0n);
    });

    it('refuses: an unauthorised sender, a spoofed sender, wrong chain, fee caps, gas cap, wrong target, two calls, value', async () => {
      await nextPeriod();
      const pool0 = await poolUsed(); // the pool resets lazily, on the first charge of a new period
      const other = { to: registry, value: 0n, data: bump };
      expect(await decide('C')).toBe('NotAuthorized');
      expect(await decide('C', ctx(ADDR.A))).toBe('NotSender'); // C cannot spend A's budget directly
      expect(await decide('A', ctx(ADDR.A, { chainId: 1n }))).toBe('WrongChain');
      expect(await decide('A', ctx(ADDR.A, { maxFeePerGas: FEE + 1n }))).toBe('FeeCapExceeded');
      expect(await decide('A', ctx(ADDR.A, { maxPriorityFeePerGas: 1n }))).toBe('FeeCapExceeded');
      expect(await decide('A', ctx(ADDR.A, { gasLimit: GAS + 1n }))).toBe('GasCapExceeded');
      expect(await decide('A', ctx(ADDR.A, { calls: [other] }))).toBe('TargetNotAllowed');
      expect(await decide('A', ctx(ADDR.A, { calls: [{ to: app, value: 0n, data: '0x12345678' }] }))).toBe('TargetNotAllowed');
      expect(await decide('A', ctx(ADDR.A, { calls: [{ to: app, value: 1n, data: bump }] }))).toBe('ValueCapExceeded');
      expect(await decide('A', ctx(ADDR.A, { calls: [{ to: app, value: 0n, data: bump }, { to: app, value: 0n, data: bump }] }))).toBe('OneCallOnly');
      expect(await decide('A', ctx(ADDR.A, { calls: [{ to: app, value: 0n, data: '0x' }] }))).toBe('TargetNotAllowed'); // no selector
      expect(await poolUsed()).toBe(pool0); // only simulations above: nothing was charged
    });

    it('cooldown: the next call must wait cooldownBlocks', async () => {
      await admin('setLimits', [{ ...lim, cooldownBlocks: 3 }]);
      await nextPeriod();
      expect((await pay('A')).status).toBe('success');
      const height = async () => BigInt((await rpc('eth_blockNumber')) as string); // uncached
      const at = await height();
      expect(await decide('A')).toBe('Cooldown');
      await rpc('anvil_mine', ['0x2']);
      expect(await height()).toBe(at + 2n);
      // eth_call runs in the context of the latest block (at+2), one block before a real tx would land:
      // a simulation right at the boundary still says Cooldown (conservative, never optimistic) ...
      expect(await decide('A')).toBe('Cooldown');
      // ... while a real tx, mined in block at+3, is exactly on time
      const rc = await pay('A');
      expect(rc.blockNumber).toBe(at + 3n);
      expect(rc.status).toBe('success');
      expect(await decide('A')).toBe('Cooldown'); // and the clock restarts
      await admin('setLimits', [lim]);
    });

    it('pause stops every sender; unpause restores; only the admin can pause', async () => {
      expect((await admin('setPaused', [true], K.A)).status).toBe('reverted');
      expect((await admin('setPaused', [true])).status).toBe('success');
      expect(await decide('A')).toBe('SponsorshipPaused');
      expect(await decide('B')).toBe('SponsorshipPaused');
      expect((await admin('setPaused', [false])).status).toBe('success');
      expect(await decide('B')).toBe('ok');
    });

    it('the denylist overrides the allowlist', async () => {
      expect((await admin('setBlocked', [ADDR.B, true])).status).toBe('success');
      expect(await decide('B')).toBe('SenderBlocked');
      expect((await admin('setBlocked', [ADDR.B, false])).status).toBe('success');
      expect(await decide('B')).toBe('ok');
    });

    it('non-owners cannot change limits, rules, the allowlist or the vault max gas price', async () => {
      for (const [fn, args] of [
        ['setLimits', [{ ...lim, poolWeiPerPeriod: 10n ** 30n, maxWeiPerPeriod: 10n ** 30n }]],
        ['setRule', [registry, '0x12345678', true, 1_000_000n, 0n]],
        ['setAllowlisted', [ADDR.C, true]],
        ['setRegistryMaxGasPrice', [1n]],
      ] as const) {
        expect((await admin(fn, [...args], K.C)).status, fn).toBe('reverted');
      }
      expect(await decide('C')).toBe('NotAuthorized');
      const p = await pub.readContract({ address: registry, abi: parseAbi(['function maxGasPriceOf(address) view returns (uint256)']), functionName: 'maxGasPriceOf', args: [g] });
      expect(p).toBe(FEE);
    });

    it('same-block race for the last slot of the pool: exactly one wins, the first in block order', async () => {
      const one: GuardLimits = { ...lim, maxWeiPerPeriod: WORST, poolWeiPerPeriod: WORST };
      await admin('setLimits', [one]);
      await nextPeriod();
      await rpc('evm_setAutomine', [false]);
      try {
        const ha = await wallet(K.A).writeContract({ address: g, abi: guardAbi, functionName: 'willPay', args: [ctx(ADDR.A)], gas: 400_000n });
        const hb = await wallet(K.B).writeContract({ address: g, abi: guardAbi, functionName: 'willPay', args: [ctx(ADDR.B)], gas: 400_000n });
        await rpc('evm_mine', []);
        const [ra, rb] = await Promise.all([pub.getTransactionReceipt({ hash: ha }), pub.getTransactionReceipt({ hash: hb })]);
        expect(ra.blockNumber).toBe(rb.blockNumber);
        const ordered = [ra, rb].sort((x, y) => x.transactionIndex - y.transactionIndex);
        expect(ordered.map((r) => r.status)).toEqual(['success', 'reverted']);
        expect(await poolUsed()).toBe(WORST);
      } finally {
        await rpc('evm_setAutomine', [true]);
        await admin('setLimits', [lim]);
      }
    });

    it('setLimits refuses unsafe limits (zero period, tip above fee cap, sender cap above pool)', async () => {
      for (const bad of [{ ...lim, periodSeconds: 0 }, { ...lim, maxPriorityFeePerGas: FEE + 1n }, { ...lim, maxWeiPerPeriod: lim.poolWeiPerPeriod + 1n }]) {
        expect((await admin('setLimits', [bad])).status).toBe('reverted');
      }
    });
  });
});
