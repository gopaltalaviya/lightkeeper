/**
 * npm run deploy:quota -- --app <addr> --call "function run(uint256 input)" --quota A:calls,B:calls
 *                         [--max-gas 300000] [--fee-cap 2000000000] [--fund <wei>] [--sponsor <addr>]
 *                         [--out quota.deployment.json]
 *
 * Deploys and configures a QuotaSponsor with LK_DEPLOYER_KEY (environment only), which becomes its owner.
 * Each sender's wei quota is its calls at the caps (calls x max-gas x fee-cap). The vault price is set to
 * the fee cap. Re-run with --sponsor <addr> to resume: steps already on-chain are skipped, and a quota
 * that was granted once is never granted again.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { isAddress, type Address, type Hex } from 'viem';
import { deployQuotaSponsor, keepHashes, requireSameSponsor, sentIn, type QuotaPlan, type QuotaResult } from '../src/quota-deploy.ts';
import { httpRequest, parseRateLimit } from '../src/rpc.ts';

const { values: o } = parseArgs({
  options: {
    app: { type: 'string' },
    call: { type: 'string' },
    quota: { type: 'string' },
    'max-gas': { type: 'string', default: '300000' },
    'fee-cap': { type: 'string', default: '2000000000' },
    fund: { type: 'string', default: '0' },
    sponsor: { type: 'string' },
    out: { type: 'string', default: 'quota.deployment.json' },
  },
  strict: true,
});
const fail = (m: string): never => {
  console.error(m);
  process.exit(1);
};
const whole = (s: string, what: string) => (/^\d+$/.test(s) ? BigInt(s) : fail(`${what} must be a whole number`));
const addr = (s: string | undefined, what: string) => (s && isAddress(s) ? (s as Address) : fail(`${what} must be an address`));

const key = process.env.LK_DEPLOYER_KEY as Hex | undefined;
if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) fail('LK_DEPLOYER_KEY is not set (or malformed); export it in your shell');
let sent: Hex | undefined;
let saved: unknown;
if (existsSync(o.out!)) {
  try {
    saved = JSON.parse(readFileSync(o.out!, 'utf8'));
    sent = sentIn(saved);
  } catch {
    fail(`${o.out} is not readable JSON; check what was deployed before running this again`);
  }
  if (!o.sponsor) fail(`${o.out} already exists: resume with --sponsor <addr>, or, for a separate deployment, choose another --out${sent ? ` (it was waiting for transaction ${sent}; if that was the deployment, its receipt has the sponsor address)` : ''}`);
}
const maxGas = whole(o['max-gas']!, '--max-gas');
const feeCap = whole(o['fee-cap']!, '--fee-cap');
const quotas = (o.quota ?? fail('--quota is required, e.g. --quota 0xA...:8,0xB...:4')).split(',').map((q) => {
  const [a, n] = q.trim().split(':');
  const calls = Number(whole(n ?? '', `calls for ${a}`));
  return { sender: addr(a, '--quota'), calls, wei: BigInt(calls) * maxGas * feeCap };
});
const env = process.env;
const plan: QuotaPlan = {
  registry: addr(env.LK_REGISTRY ?? '0x6971878d08a820dcd2ac83a879752788ade4f6c5', 'LK_REGISTRY'),
  sponsor: o.sponsor ? addr(o.sponsor, '--sponsor') : undefined,
  app: addr(o.app, '--app'),
  call: o.call ?? fail('--call is required, e.g. --call "function run(uint256 input)"'),
  maxGas,
  feeCap,
  quotas,
  fund: whole(o.fund!, '--fund'),
};
try {
  if (plan.sponsor) requireSameSponsor(saved, plan.sponsor);
} catch (e) {
  fail((e as Error).message);
}
// Atomic, so a crash mid-write never loses the record; a resume keeps the hashes recorded before.
const save = (r: Partial<QuotaResult> & { complete: boolean }) => {
  const tmp = `${o.out}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...r, steps: keepHashes(saved, r.steps ?? [], r.reverted) }, null, 2) + '\n');
  renameSync(tmp, o.out!);
};
try {
  const r = await deployQuotaSponsor(
    httpRequest(env.LK_RPC ?? 'https://atlantic.dplabs-internal.com', { timeoutMs: 30_000, limit: parseRateLimit(env.LK_RPC_LIMIT ?? '450/300') }),
    key!,
    plan,
    { log: (s) => console.log(s), expectedChainId: BigInt(env.LK_CHAIN_ID ?? '688689'), onProgress: (p) => save({ ...p, complete: false }), sent },
  );
  save({ ...r, complete: true });
  console.log(`QuotaSponsor ${r.sponsor} (owner ${r.owner}); details in ${o.out}`);
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
}
