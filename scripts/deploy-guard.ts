/**
 * npm run deploy -- --app <addr|example> --call "function store(uint256 x)" [--allow a,b] [--max-gas 200000]
 *                   [--max-fee 1000000000] [--vault-max-gas-price <wei>] [--fund <wei>] [--guard <addr>]
 *                   [--voucher-signer <addr>] [--out deployment.json]
 *                   [--accounts A,B,C --proof-config proof.config.json] [--micro-pool]
 *
 * --app example deploys the StoreApp example (store(uint256), reverts on 0) and uses its store call.
 * --accounts A,B,C allowlists A and B (C gets no role) and, with --proof-config, writes the boundary-proof
 * config for this sponsor (refusing to overwrite an existing file).
 * --micro-pool sizes the shared pool for exactly one request at --max-gas and --max-fee, for 30 days (the
 * concurrency case); the proof config then runs the race at that gas.
 *
 * Deploys and configures a GuardedSponsor with LK_DEPLOYER_KEY (environment only). Re-run with
 * --guard <addr> to resume: steps already on-chain are skipped, and limits that differ are updated. Writes the addresses and tx hashes to --out
 * after every step ("complete": false until the last one), so a failed run always leaves its resume point.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isAddress, type Address, type Hex } from 'viem';
import { defaultLimits, deployGuard, microPoolLimits, proofConfigFor, type DeployPlan, type DeployResult } from '../src/deploy.ts';
import { keepHashes, requireSameSponsor, sentIn, type DeployRecord } from '../src/deploy-record.ts';
import { httpRequest, parseRateLimit } from '../src/rpc.ts';

const { values: o } = parseArgs({
  options: {
    app: { type: 'string' },
    call: { type: 'string' },
    allow: { type: 'string', default: '' },
    'max-gas': { type: 'string', default: '200000' },
    'max-fee': { type: 'string', default: '1000000000' },
    'vault-max-gas-price': { type: 'string' },
    fund: { type: 'string', default: '0' },
    guard: { type: 'string' },
    'voucher-signer': { type: 'string' },
    out: { type: 'string', default: 'deployment.json' },
    accounts: { type: 'string' },
    'proof-config': { type: 'string' },
    'micro-pool': { type: 'boolean', default: false },
  },
  strict: true,
});

const fail = (m: string): never => {
  console.error(m);
  process.exit(1);
};
const whole = (s: string, what: string) => (/^\d+$/.test(s) ? BigInt(s) : fail(`${what} must be a whole number of wei/gas`));
const addr = (s: string | undefined, what: string) => (s && isAddress(s) ? (s as Address) : fail(`${what} must be an address`));

const key = process.env.LK_DEPLOYER_KEY as Hex | undefined;
if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) fail('LK_DEPLOYER_KEY is not set (or malformed); export it in your shell');
const example = o.app === 'example';
if (example && o.call && o.call !== 'function store(uint256 x)') fail('--app example only has "function store(uint256 x)"');
if (example && o.guard) fail('--app example deploys a new app: on resume (--guard), pass the app address from the first run');
const call = o.call ?? (example ? 'function store(uint256 x)' : fail('--call is required, e.g. --call "function store(uint256 x)"'));
const roles = o.accounts ? o.accounts.split(',').map((a) => addr(a.trim(), '--accounts')) : undefined;
if (roles && roles.length !== 3) fail('--accounts takes exactly three addresses: A,B,C');
if (o['proof-config'] && !roles) fail('--proof-config needs --accounts A,B,C');
if (o['proof-config'] && existsSync(o['proof-config'])) fail(`${o['proof-config']} already exists; remove it or choose another path`);
if (o['proof-config'] && resolve(o['proof-config']) === resolve(o.out!)) fail('--out and --proof-config must be different files');
if (roles && o.allow) fail('--allow cannot be combined with --accounts: --accounts A,B,C allowlists exactly A and B');
// An earlier run's record: its hashes are kept, and a transaction it was still waiting for is checked first.
let saved: (Partial<DeployResult> & Pick<DeployRecord, 'sent'>) | undefined;
if (existsSync(o.out!)) {
  try {
    saved = JSON.parse(readFileSync(o.out!, 'utf8'));
  } catch {
    fail(`${o.out} is not readable JSON; check what was deployed before running this again`);
  }
  const sent = sentIn(saved);
  if (!o.guard) fail(`${o.out} already exists (an earlier deployment's record): resume it with --guard <addr>, or, for a separate deployment, choose another --out${sent ? ` (it was waiting for transaction ${sent}, step "${saved?.sent?.step}"; if that was the guard's deployment, its receipt has the guard address)` : ''}`);
}
if (!existsSync(dirname(resolve(o.out!)))) fail(`the folder for --out ${o.out} does not exist`);

const maxGas = whole(o['max-gas']!, '--max-gas');
const maxFee = whole(o['max-fee']!, '--max-fee');
// The pool is one reservation at --max-fee; a lower vault price makes the config's fee unusable, and sending
// below the cap would make each reservation smaller, so two racers could both fit.
if (o['micro-pool'] && o['vault-max-gas-price'] && whole(o['vault-max-gas-price'], '--vault-max-gas-price') !== maxFee) {
  fail('--micro-pool needs --vault-max-gas-price equal to --max-fee (the pool is sized for one request at that fee)');
}
const env = process.env;
const plan: DeployPlan = {
  registry: addr(env.LK_REGISTRY ?? '0x6971878d08a820dcd2ac83a879752788ade4f6c5', 'LK_REGISTRY'),
  guard: o.guard ? addr(o.guard, '--guard') : undefined,
  app: example ? 'example' : addr(o.app, '--app'),
  call,
  maxGas,
  allow: roles ? [roles[0], roles[1]] : o.allow ? o.allow.split(',').map((a) => addr(a.trim(), '--allow')) : [],
  limits: o['micro-pool'] ? microPoolLimits(maxGas, maxFee) : defaultLimits(maxGas, maxFee),
  vaultMaxGasPrice: o['vault-max-gas-price'] ? whole(o['vault-max-gas-price'], '--vault-max-gas-price') : maxFee,
  microPool: o['micro-pool'],
  fund: whole(o.fund!, '--fund'),
  voucherSigner: o['voucher-signer'] ? addr(o['voucher-signer'], '--voucher-signer') : undefined,
  noRole: roles ? [roles[2]] : undefined,
};
if (roles && plan.allow.some((a) => a.toLowerCase() === roles[2].toLowerCase())) fail('C must not be allowlisted: it is the zero-quota account');
try {
  if (plan.guard) requireSameSponsor({ sponsor: saved?.guard }, plan.guard);
} catch (e) {
  fail((e as Error).message);
}
// Atomic, so a crash mid-write never loses the record; a resume keeps the hashes recorded before.
const save = (r: Partial<DeployResult> & { complete: boolean }) => {
  const tmp = `${o.out}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...r, steps: keepHashes(saved, r.steps ?? [], r.reverted) }, null, 2) + '\n');
  renameSync(tmp, o.out!);
};
try {
  const r = await deployGuard(
    httpRequest(env.LK_RPC ?? 'https://atlantic.dplabs-internal.com', { timeoutMs: 30_000, limit: parseRateLimit(env.LK_RPC_LIMIT ?? '450/300') }),
    key!,
    plan,
    { log: (s) => console.log(s), expectedChainId: BigInt(env.LK_CHAIN_ID ?? '688689'), onProgress: (p) => save({ ...p, complete: false }), sent: sentIn(saved) ? saved!.sent : undefined },
  );
  save({ ...r, complete: true });
  console.log(`guard ${r.guard} (owner ${r.owner}), app ${r.app}; details in ${o.out}`);
  if (o['proof-config'] && roles) {
    const cfg = proofConfigFor(r, plan, { A: roles[0], B: roles[1], C: roles[2] }, { microPool: o['micro-pool'] });
    writeFileSync(o['proof-config'], JSON.stringify(cfg, null, 2) + '\n', { flag: 'wx' });
    console.log(`proof config for this sponsor written to ${o['proof-config']} (A, B allowlisted; C has no role${o['micro-pool'] ? '; micro-pool race: run with --only race-a' : ''})`);
  }
} catch (e) {
  // not process.exit: after network I/O, exiting while sockets close aborts Node on Windows
  // (libuv UV_HANDLE_CLOSING assertion, exit 0xC0000409) instead of returning 1
  console.error((e as Error).message);
  process.exitCode = 1;
}
