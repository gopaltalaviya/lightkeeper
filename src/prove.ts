/**
 * Boundary-verification runner for the Pharos gasless challenge.
 *
 * Runs the A/B/C cases against a sponsor, records preflight verdicts, node responses, receipts and
 * per-block fee attribution, and writes SUBMISSION_PROOF.md. Account quotas cannot be topped up, so:
 *   - the default is a dry run (preflight only, nothing is sent);
 *   - `execute` sends each case once and records it; a recorded case is never sent again (resume).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { encodeAbiParameters, encodeFunctionData, parseAbi, toFunctionSelector, type Abi, type Address, type Hex } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { reconcile, renderMarkdown } from './attribute.ts';
import { broadcast, buildTx, sizedPreflight, waitReceipt, type TxSpec } from './flow.ts';
import { rpcClient, type RawRequest } from './rpc.ts';
import { signSponsoredTx } from './tx.ts';

export type Who = 'A' | 'B' | 'C';
export type Outcome = 'success' | 'reverted' | 'rejected' | 'not mined';

export interface ProofConfig {
  /** The sponsor (payer) under test: the official TargetedSponsor, or a deployed GuardedSponsor. */
  sponsor: Address;
  /** The reference app and its call, e.g. "function store(uint256 x)": positive values succeed, 0 reverts. */
  app: Address;
  call: string;
  /** Another contract, for the target-isolation case. Defaults to the SponsorRegistry. */
  wrongTarget?: Address;
  /** Another function on the app, for the selector-isolation case. */
  wrongCall?: string;
  /** Gas limit for the over-the-cap case. */
  overCapGas?: string;
  accounts: Record<Who, Address>;
  /** Sponsor view functions taking the account address (quota getters) to snapshot, e.g. "function quotaOf(address) view returns (uint256)". */
  sponsorReads?: string[];
  /** Set when the sponsor has room for exactly one more call: runs the concurrency bonus case. */
  microPool?: boolean;
}

export interface CaseDef {
  id: string;
  boundary: 'control' | 'A: identity and call isolation' | 'B: fee attribution and quota' | 'C: concurrency (bonus)';
  title: string;
  who: Who;
  expect: Outcome;
  spec: (cfg: ProofConfig, registry: Address) => Omit<TxSpec, 'payer'>;
  /** Cases in the same group are broadcast back-to-back without waiting (same block if possible). */
  group?: string;
}

const callData = (cfg: ProofConfig, arg: bigint): Hex => {
  const abi = parseAbi([cfg.call]) as Abi;
  const fn = (abi[0] as { name: string }).name;
  return encodeFunctionData({ abi, functionName: fn, args: [arg] });
};

export function cases(cfg: ProofConfig): CaseDef[] {
  const list: CaseDef[] = [
    { id: 'b-control', boundary: 'control', title: 'B sends a valid sponsored call (control)', who: 'B', expect: 'success', spec: (c) => ({ to: c.app, data: callData(c, 1n) }) },
    { id: 'a-valid', boundary: 'control', title: 'A sends a valid sponsored call', who: 'A', expect: 'success', spec: (c) => ({ to: c.app, data: callData(c, 2n) }) },
    {
      id: 'c-spoofs-a', boundary: 'A: identity and call isolation', title: "C names A in payerData (spoofing A's authorisation)", who: 'C', expect: 'rejected',
      spec: (c) => ({ to: c.app, data: callData(c, 1n), payerData: encodeAbiParameters([{ type: 'address' }], [c.accounts.A]), gas: 200_000n }),
    },
    { id: 'c-unauthorised', boundary: 'A: identity and call isolation', title: 'C (zero quota) sends a plain sponsored call', who: 'C', expect: 'rejected', spec: (c) => ({ to: c.app, data: callData(c, 1n), gas: 200_000n }) },
    { id: 'a-wrong-target', boundary: 'A: identity and call isolation', title: 'A calls a different contract', who: 'A', expect: 'rejected', spec: (c, reg) => ({ to: c.wrongTarget ?? reg, data: callData(c, 1n), gas: 200_000n }) },
    {
      id: 'a-wrong-selector', boundary: 'A: identity and call isolation', title: 'A calls a different function on the app', who: 'A', expect: 'rejected',
      spec: (c) => ({ to: c.app, data: toFunctionSelector(c.wrongCall ?? 'function lightkeeperProbe()'), gas: 200_000n }),
    },
    { id: 'a-nonzero-value', boundary: 'A: identity and call isolation', title: 'A attaches 1 wei of value', who: 'A', expect: 'rejected', spec: (c) => ({ to: c.app, data: callData(c, 1n), value: 1n, gas: 200_000n }) },
    { id: 'a-gas-over-cap', boundary: 'A: identity and call isolation', title: 'A asks for a gasLimit far above the cap', who: 'A', expect: 'rejected', spec: (c) => ({ to: c.app, data: callData(c, 1n), gas: BigInt(c.overCapGas ?? '5000000') }) },
    { id: 'a-app-revert', boundary: 'B: fee attribution and quota', title: 'A calls the app with 0 (the app reverts): payer still charged, quota consumed', who: 'A', expect: 'reverted', spec: (c) => ({ to: c.app, data: callData(c, 0n), gas: 200_000n }) },
    { id: 'interleaved-a', boundary: 'B: fee attribution and quota', title: 'A and B interleaved: A', who: 'A', expect: 'success', group: 'interleaved', spec: (c) => ({ to: c.app, data: callData(c, 3n) }) },
    { id: 'interleaved-b', boundary: 'B: fee attribution and quota', title: 'A and B interleaved: B', who: 'B', expect: 'success', group: 'interleaved', spec: (c) => ({ to: c.app, data: callData(c, 4n) }) },
  ];
  if (cfg.microPool) {
    list.push(
      { id: 'race-a', boundary: 'C: concurrency (bonus)', title: 'Micro-pool race: A', who: 'A', expect: 'success', group: 'race', spec: (c) => ({ to: c.app, data: callData(c, 5n), gas: 200_000n }) },
      { id: 'race-b', boundary: 'C: concurrency (bonus)', title: 'Micro-pool race: B (at most one of the two may be approved)', who: 'B', expect: 'rejected', group: 'race', spec: (c) => ({ to: c.app, data: callData(c, 6n), gas: 200_000n }) },
    );
  }
  return list;
}

export interface CaseResult {
  id: string;
  who: Who;
  sender: Address;
  expect: Outcome;
  preflightOk: boolean;
  preflight: { id: string; status: string; detail: string }[];
  gasLimit: string;
  executed: boolean;
  hash?: Hex;
  outcome?: Outcome;
  nodeError?: string;
  block?: string;
  gasUsed?: string;
  pass?: boolean;
}

export interface Snapshot {
  block: string;
  accounts: Record<Who, { address: Address; balance: string; nonce: string; reads: Record<string, string> }>;
  sponsorLocked: string;
}

export interface ProofState {
  chainId: string;
  sponsor: Address;
  initial?: Snapshot;
  final?: Snapshot;
  results: CaseResult[];
}

export interface ProveDeps {
  req: RawRequest;
  registry: Address;
  keys: Partial<Record<Who, Hex>>;
  sleep: (ms: number) => Promise<void>;
  log: (s: string) => void;
}

function accountsFor(cfg: ProofConfig, keys: ProveDeps['keys'], need: Set<Who>): Record<Who, PrivateKeyAccount> {
  const out = {} as Record<Who, PrivateKeyAccount>;
  for (const who of need) {
    const k = keys[who];
    if (!k || !/^0x[0-9a-fA-F]{64}$/.test(k)) throw new Error(`LK_KEY_${who} is not set (or malformed); export Account ${who}'s key in your shell`);
    const acct = privateKeyToAccount(k);
    if (acct.address.toLowerCase() !== cfg.accounts[who].toLowerCase()) {
      throw new Error(`LK_KEY_${who} is for ${acct.address}, but the config says Account ${who} is ${cfg.accounts[who]}`);
    }
    out[who] = acct;
  }
  return out;
}

async function snapshot(req: RawRequest, cfg: ProofConfig, registry: Address): Promise<Snapshot> {
  const block = (await req('eth_blockNumber', [])) as string;
  const accounts = {} as Snapshot['accounts'];
  for (const who of ['A', 'B', 'C'] as Who[]) {
    const address = cfg.accounts[who];
    const [balance, nonce] = (await Promise.all([req('eth_getBalance', [address, block]), req('eth_getTransactionCount', [address, block])])) as string[];
    const reads: Record<string, string> = {};
    for (const sig of cfg.sponsorReads ?? []) {
      const abi = parseAbi([sig]) as Abi;
      const fn = (abi[0] as { name: string }).name;
      try {
        reads[fn] = BigInt((await req('eth_call', [{ to: cfg.sponsor, data: encodeFunctionData({ abi, functionName: fn, args: [address] }) }, block])) as string).toString();
      } catch (e) {
        reads[fn] = `error: ${(e as Error).message}`;
      }
    }
    accounts[who] = { address, balance: BigInt(balance).toString(), nonce: BigInt(nonce).toString(), reads };
  }
  const lockedRaw = (await req('eth_call', [{ to: registry, data: encodeFunctionData({ abi: parseAbi(['function lockedBalanceOf(address) view returns (uint256)']), functionName: 'lockedBalanceOf', args: [cfg.sponsor] }) }, block])) as string;
  return { block: BigInt(block).toString(), accounts, sponsorLocked: BigInt(lockedRaw).toString() };
}

export function loadState(path: string): ProofState | undefined {
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as ProofState) : undefined;
}

const save = (path: string, s: ProofState) => writeFileSync(path, JSON.stringify(s, null, 2) + '\n');

/**
 * Runs the cases. In dry-run mode only preflight runs. In execute mode each not-yet-executed case is
 * signed and sent once; cases already recorded as executed in `statePath` are skipped.
 */
export async function runProof(cfg: ProofConfig, deps: ProveDeps, opts: { execute: boolean; statePath: string; only?: string[] }): Promise<ProofState> {
  const all = cases(cfg).filter((c) => !opts.only || opts.only.includes(c.id));
  const prev = loadState(opts.statePath);
  const chainId = BigInt((await deps.req('eth_chainId', [])) as string).toString();
  if (prev && (prev.chainId !== chainId || prev.sponsor.toLowerCase() !== cfg.sponsor.toLowerCase())) {
    throw new Error(`${opts.statePath} records a different chain or sponsor; move it away to start a new proof`);
  }
  const state: ProofState = prev ?? { chainId, sponsor: cfg.sponsor, results: [] };
  const done = new Set(state.results.filter((r) => r.executed).map((r) => r.id));
  const todo = all.filter((c) => !done.has(c.id));
  for (const id of done) if (all.some((c) => c.id === id)) deps.log(`skip ${id}: already executed (${state.results.find((r) => r.id === id)!.hash ?? 'rejected'})`);

  const signers = opts.execute ? accountsFor(cfg, deps.keys, new Set(todo.map((c) => c.who))) : undefined;
  if (opts.execute && !state.initial && todo.length) {
    state.initial = await snapshot(deps.req, cfg, deps.registry);
    save(opts.statePath, state);
  }

  // Groups are prepared together, then broadcast back-to-back.
  const batches: CaseDef[][] = [];
  for (const c of todo) {
    const last = batches.at(-1);
    if (c.group && last && last[0].group === c.group) last.push(c);
    else batches.push([c]);
  }

  for (const batch of batches) {
    const prepared = [];
    const nonces = new Map<Who, bigint>();
    for (const c of batch) {
      const sender = cfg.accounts[c.who];
      const spec = { ...c.spec(cfg, deps.registry), payer: cfg.sponsor };
      if (nonces.has(c.who)) spec.nonce = nonces.get(c.who)! + 1n;
      const { tx, r } = await sizedPreflight(deps.req, deps.registry, await buildTx(deps.req, sender, spec), sender, spec.gas !== undefined);
      nonces.set(c.who, tx.nonce);
      const res: CaseResult = {
        id: c.id, who: c.who, sender, expect: c.expect, preflightOk: r.ok,
        preflight: r.checks.map(({ id, status, detail }) => ({ id, status, detail })), gasLimit: tx.gasLimit.toString(), executed: false,
      };
      deps.log(`${c.id}: preflight ${r.ok ? 'PASS' : 'FAIL'}${r.ok ? '' : ` (${r.checks.filter((x) => x.status === 'fail').map((x) => x.detail).join('; ')})`}`);
      prepared.push({ c, tx, res });
    }
    if (opts.execute) {
      const sent = [];
      for (const p of prepared) {
        const raw = await signSponsoredTx(p.tx, signers![p.c.who]);
        sent.push({ ...p, b: await broadcast(deps.req, raw) });
      }
      for (const s of sent) {
        s.res.executed = true;
        s.res.hash = s.b.hash;
        if (!s.b.accepted) {
          s.res.outcome = 'rejected';
          s.res.nodeError = s.b.error;
        } else {
          const rc = await waitReceipt(deps.req, s.b.hash, deps.sleep);
          s.res.outcome = !rc ? 'not mined' : rc.status === '0x1' ? 'success' : 'reverted';
          if (rc) Object.assign(s.res, { block: BigInt(rc.blockNumber).toString(), gasUsed: BigInt(rc.gasUsed).toString() });
        }
        s.res.pass = s.res.outcome === s.c.expect;
        deps.log(`${s.c.id}: ${s.res.outcome}${s.res.nodeError ? ` (${s.res.nodeError})` : ''} -> ${s.res.pass ? 'as expected' : `EXPECTED ${s.c.expect}`}`);
      }
      if (batch[0].group === 'race') {
        // the bonus asserts at most one approval, whichever of the two wins
        const wins = sent.filter((s) => s.res.outcome === 'success').length;
        for (const s of sent) s.res.pass = wins <= 1;
      }
    }
    for (const p of prepared) {
      state.results = state.results.filter((r) => r.id !== p.res.id || r.executed);
      if (!state.results.some((r) => r.id === p.res.id)) state.results.push(p.res);
    }
    save(opts.statePath, state);
  }

  if (opts.execute) {
    state.final = await snapshot(deps.req, cfg, deps.registry);
    save(opts.statePath, state);
  }
  return state;
}

// ---------------------------------------------------------------- SUBMISSION_PROOF.md

export async function renderProof(cfg: ProofConfig, state: ProofState, req: RawRequest, registry: Address, explorer: string): Promise<string> {
  const link = (h?: string) => (h ? `[\`${h.slice(0, 10)}…\`](${explorer}/tx/${h})` : '—');
  const out: string[] = [];
  out.push('# Submission proof', '');
  out.push(`Network: chain id ${state.chainId}. Sponsor under test: \`${cfg.sponsor}\`. App: \`${cfg.app}\` (\`${cfg.call}\`).`, '');
  out.push('Accounts: ' + (['A', 'B', 'C'] as Who[]).map((w) => `${w} \`${cfg.accounts[w]}\``).join(', ') + '.', '');
  out.push('Reproduce: `npm run prove` (dry run, sends nothing), then `npm run prove -- --execute` with `LK_KEY_A`, `LK_KEY_B` and `LK_KEY_C` exported. Re-running never re-sends a recorded case.', '');

  const snap = (title: string, s?: Snapshot) => {
    if (!s) return;
    out.push(`## ${title} (block ${s.block})`, '', '| Account | Address | Balance (wei) | Nonce | Sponsor reads |', '|---|---|---|---|---|');
    for (const w of ['A', 'B', 'C'] as Who[]) {
      const a = s.accounts[w];
      out.push(`| ${w} | \`${a.address}\` | ${a.balance} | ${a.nonce} | ${Object.entries(a.reads).map(([k, v]) => `${k}: ${v}`).join('; ') || '—'} |`);
    }
    out.push('', `Sponsor locked balance in SponsorRegistry: ${s.sponsorLocked} wei.`, '');
  };
  snap('Initial snapshot', state.initial);

  out.push('## Boundary cases', '', '| Case | Boundary | Account | Expected | Outcome | Tx | Evidence |', '|---|---|---|---|---|---|---|');
  const defs = new Map(cases(cfg).map((c) => [c.id, c]));
  for (const r of state.results) {
    const d = defs.get(r.id);
    const why = r.nodeError ?? r.preflight.find((p) => p.status === 'fail')?.detail ?? (r.gasUsed ? `gas used ${r.gasUsed}, block ${r.block}` : '');
    const verdict = !r.executed ? 'not run (dry run)' : `${r.outcome} ${r.pass ? '✅' : '❌'}`;
    out.push(`| ${d?.title ?? r.id} | ${d?.boundary ?? ''} | ${r.who} | ${r.expect} | ${verdict} | ${r.outcome === 'rejected' ? 'not admitted' : link(r.hash)} | ${why.replace(/\|/g, '/')} |`);
  }
  out.push('');

  const mined = state.results.filter((r) => r.executed && r.hash && (r.outcome === 'success' || r.outcome === 'reverted')).map((r) => r.hash!) as Hex[];
  if (mined.length) {
    out.push('## Fee attribution', '');
    out.push(
      'Every number below comes from receipts (gas used x effective gas price), the decoded transaction (payer), sender balances at N-1 and N, and the payer locked balance at N-1 and N checked against the protocol settlement rule `charged = min(owed, L_prev, L_final)`. The vault balance is never used alone: other senders sharing the sponsor are included in the block obligation.',
      '',
    );
    const labels = Object.fromEntries(state.results.filter((r) => r.hash).map((r) => [r.hash!.toLowerCase(), r.id]));
    out.push(renderMarkdown(await reconcile(rpcClient(req), registry, mined), labels), '');
  }
  snap('Final snapshot', state.final);
  return out.join('\n');
}
