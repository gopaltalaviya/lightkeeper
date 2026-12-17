/**
 * npm run prove [-- --execute | --render-only] [--force] [--config proof.config.json] [--only id,id] [--state proof-state.json] [--out SUBMISSION_PROOF.md]
 *
 * Exit codes: 0 all as expected, 1 error, 2 a case did not behave as expected, 3 cases blocked or pending
 * (with --execute or --render-only; a dry run lists blocked cases and still exits 0).
 *
 * Dry run by default: preflights every boundary case and sends nothing. With --execute, sends each case
 * that is not yet recorded in the state file, exactly once. Keys come only from LK_KEY_A/B/C.
 * With --render-only, re-writes --out from the saved state and the config: it reads the chain but never
 * signs or sends, and needs no keys.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import type { Address, Hex } from 'viem';
import { loadState, proofExit, renderProof, renderSavedProof, runProof, type ProofConfig } from '../src/prove.ts';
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
    help: { type: 'boolean', short: 'h', default: false },
  },
  strict: true,
});

if (o.help) {
  console.log(`npm run prove [-- options]
  (none)            dry run: preflight every boundary case, send nothing
  --execute         send each case that is not recorded yet, once (keys: LK_KEY_A, LK_KEY_B, LK_KEY_C)
  --render-only     re-write the report from the saved state; sends nothing, needs no keys
  --only <id,id>    run only these cases (a race or interleaved pair stays together)
  --force           with --execute, send a case even if its preflight contradicts the expectation
  --config <file>   default proof.config.json
  --state <file>    default proof-state.json
  --out <file>      default SUBMISSION_PROOF.md
Exit codes: 0 as expected, 1 error, 2 a case failed, 3 cases not sent or pending`);
  process.exit(0);
}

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
if (o['render-only'] && (o.execute || o.only || o.force)) {
  console.error('--render-only sends nothing; it cannot be combined with --execute, --only or --force');
  process.exit(1);
}
const req = httpRequest(rpc, { timeoutMs: 20_000, limit });

async function renderOnly(): Promise<number> {
  writeFileSync(o.out!, (await renderSavedProof(cfg, o.state!, req, registry, explorer)) + '\n');
  const end = proofExit(loadState(o.state!)!, 'saved');
  console.log(`render only: wrote ${o.out} from ${o.state}; nothing was signed or sent`);
  if (end.failed.length) console.log(`not as expected: ${end.failed.join(', ')}`);
  if (end.pending.length) console.log(`pending: ${end.pending.join(', ')}`);
  if (end.blocked.length) console.log(`not sent: ${end.blocked.map((r) => (r.blocked ? `${r.id} (${r.blocked})` : r.id)).join('; ')}`);
  return end.code;
}

async function prove(): Promise<number> {
  const keys = { A: env.LK_KEY_A as Hex | undefined, B: env.LK_KEY_B as Hex | undefined, C: env.LK_KEY_C as Hex | undefined };
  console.log(o.execute ? 'EXECUTE: each unrecorded case is sent once; quotas are spent' : 'dry run: preflight only, nothing is sent (add --execute to send)');
  const state = await runProof(
    cfg,
    { req, registry, keys, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), log: (s) => console.log(s) },
    { execute: o.execute!, statePath: o.state!, only: o.only?.split(',').map((s) => s.trim()), force: o.force! },
  );
  writeFileSync(o.out!, (await renderProof(cfg, state, req, registry, explorer)) + '\n');
  console.log(`wrote ${o.out} (state in ${o.state})`);
  const { code, failed, pending, blocked } = proofExit(state, o.execute!);
  if (pending.length) console.log(`pending (re-run later to settle; never re-sent as a new tx): ${pending.join(', ')}`);
  if (blocked.length) console.log(`blocked: ${blocked.map((r) => `${r.id} (${r.blocked})`).join('; ')}`);
  if (failed.length) console.log(`not as expected: ${failed.join(', ')}`);
  return code;
}

async function run(): Promise<number> {
  const id = BigInt((await req('eth_chainId', [])) as string);
  if (id !== expectedChain) throw new Error(`the RPC is on chain id ${id}, expected ${expectedChain}; refusing to run`);
  return o['render-only'] ? renderOnly() : prove();
}

// not process.exit: after network I/O, exiting while sockets close aborts Node on Windows
// (libuv UV_HANDLE_CLOSING assertion), which would hide the real exit code
try {
  process.exitCode = await run();
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
}
