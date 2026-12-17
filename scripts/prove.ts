/**
 * npm run prove [-- --execute | --render-only] [--force] [--config proof.config.json] [--only id,id] [--state proof-state.json] [--out SUBMISSION_PROOF.md]
 *
 * Exit codes: 0 all as expected, 1 error, 2 a case did not behave as expected, 3 cases blocked or pending.
 *
 * Dry run by default: preflights every boundary case and sends nothing. With --execute, sends each case
 * that is not yet recorded in the state file, exactly once. Keys come only from LK_KEY_A/B/C.
 * With --render-only, re-writes --out from the saved state and the config: it reads the chain but never
 * signs or sends, and needs no keys.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import type { Address, Hex } from 'viem';
import { renderProof, renderSavedProof, runProof, type ProofConfig } from '../src/prove.ts';
import { httpRequest, parseRateLimit } from '../src/rpc.ts';

const { values: o } = parseArgs({
  options: {
    execute: { type: 'boolean', default: false },
    config: { type: 'string', default: 'proof.config.json' },
    state: { type: 'string', default: 'proof-state.json' },
    out: { type: 'string', default: 'SUBMISSION_PROOF.md' },
    only: { type: 'string' },
    force: { type: 'boolean', default: false },
    'render-only': { type: 'boolean', default: false },
  },
  strict: true,
});

const env = process.env;
const rpc = env.LK_RPC ?? 'https://atlantic.dplabs-internal.com';
const registry = (env.LK_REGISTRY ?? '0x6971878d08a820dcd2ac83a879752788ade4f6c5') as Address;
const explorer = env.LK_EXPLORER ?? 'https://atlantic.pharosscan.xyz';
const expectedChain = BigInt(env.LK_CHAIN_ID ?? '688689');

let cfg: ProofConfig;
try {
  cfg = JSON.parse(readFileSync(o.config!, 'utf8')) as ProofConfig;
} catch (e) {
  console.error(`cannot read ${o.config}: ${(e as Error).message}\ncopy proof.config.example.json to ${o.config} and fill in the addresses`);
  process.exit(1);
}

let limit;
try {
  limit = parseRateLimit(process.env.LK_RPC_LIMIT ?? '450/300');
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
const req = httpRequest(rpc, { timeoutMs: 20_000, limit });
const id = BigInt((await req('eth_chainId', [])) as string);
if (id !== expectedChain) {
  console.error(`the RPC is on chain id ${id}, expected ${expectedChain}; refusing to run`);
  process.exit(1);
}

if (o['render-only']) {
  if (o.execute || o.only || o.force) {
    console.error('--render-only sends nothing; it cannot be combined with --execute, --only or --force');
    process.exit(1);
  }
  try {
    // The state must be a run of this config's sponsor on this chain, or the report would mix them up.
    const saved = JSON.parse(readFileSync(o.state!, 'utf8')) as { chainId?: string; sponsor?: string };
    if (saved.sponsor?.toLowerCase() !== cfg.sponsor.toLowerCase() || saved.chainId !== expectedChain.toString())
      throw new Error(`${o.state} records sponsor ${saved.sponsor} on chain ${saved.chainId}, but ${o.config} is sponsor ${cfg.sponsor} on chain ${expectedChain}; refusing to render`);
    writeFileSync(o.out!, (await renderSavedProof(cfg, o.state!, req, registry, explorer)) + '\n');
    console.log(`render only: wrote ${o.out} from ${o.state}; nothing was signed or sent`);
    process.exit(0);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}

const keys = { A: env.LK_KEY_A as Hex | undefined, B: env.LK_KEY_B as Hex | undefined, C: env.LK_KEY_C as Hex | undefined };
console.log(o.execute ? 'EXECUTE: each unrecorded case is sent once; quotas are spent' : 'dry run: preflight only, nothing is sent (add --execute to send)');

try {
  const state = await runProof(
    cfg,
    { req, registry, keys, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), log: (s) => console.log(s) },
    { execute: o.execute!, statePath: o.state!, only: o.only?.split(',').map((s) => s.trim()), force: o.force! },
  );
  writeFileSync(o.out!, (await renderProof(cfg, state, req, registry, explorer)) + '\n');
  console.log(`wrote ${o.out} (state in ${o.state})`);
  const failed = state.results.filter((r) => r.executed && r.outcome !== undefined && r.outcome !== 'not mined' && !r.pass);
  const pending = state.results.filter((r) => r.executed && (r.outcome === undefined || r.outcome === 'not mined'));
  const blocked = state.results.filter((r) => !r.executed && r.blocked);
  if (pending.length) console.log(`pending (re-run later to settle; never re-sent as a new tx): ${pending.map((r) => r.id).join(', ')}`);
  if (blocked.length) console.log(`blocked, not sent (preflight contradicts the expectation): ${blocked.map((r) => `${r.id} (${r.blocked})`).join('; ')}`);
  if (failed.length) {
    console.log(`not as expected: ${failed.map((r) => r.id).join(', ')}`);
    process.exit(2);
  }
  if (o.execute && (blocked.length || pending.length)) process.exit(3);
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
