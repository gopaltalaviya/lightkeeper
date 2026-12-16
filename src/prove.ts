/**
 * Boundary-verification runner for the Pharos gasless challenge.
 *
 * Runs the A/B/C cases against a sponsor, records preflight verdicts, node responses, receipts and
 * per-block fee attribution, and writes SUBMISSION_PROOF.md. Account quotas cannot be topped up, so:
 *   - the default is a dry run (preflight only, nothing is sent);
 *   - `execute` sends each case once and records it; a recorded case is never sent again (resume).
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { decodeFunctionResult, encodeAbiParameters, encodeFunctionData, keccak256, parseAbi, toFunctionSelector, type Abi, type AbiFunction, type Address, type Hex } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { reconcile, renderMarkdown } from './attribute.ts';
import { broadcast, buildTx, sizedPreflight, waitReceipt, type Receipt, type TxSpec } from './flow.ts';
import { rpcClient, type RawRequest } from './rpc.ts';
import { sponsorAbi } from './abi.ts';
import { paymentContext } from './preflight.ts';
import { decodeSponsoredTx, signSponsoredTx, type SponsoredTxFields } from './tx.ts';
import { replayDecision } from './why.ts';

export type Who = 'A' | 'B' | 'C';
export type Outcome = 'success' | 'reverted' | 'rejected' | 'not mined';
/** What a case expects: one outcome, or 'mined' for either success or reverted (self-paid probes). */
export type Expect = Outcome | 'mined';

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
  /** payer_data C sends while claiming A's authorisation (e.g. a voucher issued to A). Default: abi.encode(A). */
  spoofPayerData?: Hex;
  /**
   * maxFeePerGas for every sponsored case, in wei. Default: 2 x the latest base fee + tip. Set it to the
   * sponsor's fee cap when that cap is below 2 x base fee (a GuardedSponsor deployed with the defaults).
   */
  maxFee?: string;
  /** maxPriorityFeePerGas for every sponsored case, in wei. Default 0. */
  tip?: string;
  /**
   * gasLimit of both racing requests (micro-pool case). A GuardedSponsor pool counts wei, not calls, so the
   * race must be sent at the gas cap the pool is sized for. Default 200000.
   */
  raceGas?: string;
}

const wei = (v: string | undefined, name: string): bigint | undefined => {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !/^\d+$/.test(v)) throw new Error(`${name} must be a whole number ${name === 'raceGas' ? 'of gas' : 'of wei'} as a string, e.g. "${name === 'raceGas' ? '200000' : '1000000000'}"`);
  return BigInt(v);
};

/** The configured fees, checked against the chain's current base fee before anything is built or sent. */
async function configuredFees(cfg: ProofConfig, req: ProveDeps['req']): Promise<{ maxFee?: bigint; tip?: bigint }> {
  const maxFee = wei(cfg.maxFee, 'maxFee');
  const tip = wei(cfg.tip, 'tip');
  if (cfg.microPool && raceGas(cfg) === 0n) throw new Error('raceGas must be a whole number of gas above 0');
  if (maxFee !== undefined && tip !== undefined && tip > maxFee) throw new Error(`tip ${tip} is above maxFee ${maxFee}`);
  if (maxFee !== undefined) {
    const block = (await req('eth_getBlockByNumber', ['latest', false])) as { baseFeePerGas?: string };
    const base = BigInt(block.baseFeePerGas ?? '0x0');
    if (maxFee < base) throw new Error(`maxFee ${maxFee} is below the current base fee ${base}: no case could be included; raise maxFee (and the sponsor's fee cap)`);
  }
  return { maxFee, tip };
}

export interface CaseDef {
  id: string;
  boundary: 'control' | 'A: identity and call isolation' | 'B: fee attribution and quota' | 'C: concurrency (bonus)';
  title: string;
  who: Who;
  expect: Expect;
  /** A self-paid EIP-1559 call straight to the sponsor's willPay, built from `spec` as the call it would authorise. */
  direct?: boolean;
  spec: (cfg: ProofConfig, registry: Address) => Omit<TxSpec, 'payer'>;
  /** Cases in the same group are broadcast back-to-back without waiting (same block if possible). */
  group?: string;
}

const callData = (cfg: ProofConfig, arg: bigint): Hex => {
  const abi = parseAbi([cfg.call]) as Abi;
  const fn = (abi[0] as { name: string }).name;
  return encodeFunctionData({ abi, functionName: fn, args: [arg] });
};

/** A racer the sponsor approved: it paid, whether the app call then succeeded or reverted. */
const approved = (r: { outcome?: string }) => r.outcome === 'success' || r.outcome === 'reverted';
/** A racer with a final outcome (mined, or rejected); an unsettled one is not counted either way. */
const settled = (r: { outcome?: string }) => r.outcome === 'success' || r.outcome === 'reverted' || r.outcome === 'rejected';

const raceGas = (cfg: ProofConfig): bigint => wei(cfg.raceGas, 'raceGas') ?? 200_000n;

export function cases(cfg: ProofConfig): CaseDef[] {
  const list: CaseDef[] = [
    { id: 'b-control', boundary: 'control', title: 'B sends a valid sponsored call (control)', who: 'B', expect: 'success', spec: (c) => ({ to: c.app, data: callData(c, 1n) }) },
    { id: 'a-valid', boundary: 'control', title: 'A sends a valid sponsored call', who: 'A', expect: 'success', spec: (c) => ({ to: c.app, data: callData(c, 2n) }) },
    {
      id: 'c-spoofs-a', boundary: 'A: identity and call isolation', title: "C names A in payerData (spoofing A's authorisation)", who: 'C', expect: 'rejected',
      spec: (c) => ({ to: c.app, data: callData(c, 1n), payerData: c.spoofPayerData ?? encodeAbiParameters([{ type: 'address' }], [c.accounts.A]), gas: 200_000n }),
    },
    { id: 'c-unauthorised', boundary: 'A: identity and call isolation', title: 'C (zero quota) sends a plain sponsored call', who: 'C', expect: 'rejected', spec: (c) => ({ to: c.app, data: callData(c, 1n), gas: 200_000n }) },
    { id: 'a-wrong-target', boundary: 'A: identity and call isolation', title: 'A calls a different contract', who: 'A', expect: 'rejected', spec: (c, reg) => ({ to: c.wrongTarget ?? reg, data: callData(c, 1n), gas: 200_000n }) },
    {
      id: 'a-wrong-selector', boundary: 'A: identity and call isolation', title: 'A calls a different function on the app', who: 'A', expect: 'rejected',
      spec: (c) => ({ to: c.app, data: toFunctionSelector(c.wrongCall ?? 'function lightkeeperProbe()'), gas: 200_000n }),
    },
    { id: 'a-nonzero-value', boundary: 'A: identity and call isolation', title: 'A attaches 1 wei of value', who: 'A', expect: 'rejected', spec: (c) => ({ to: c.app, data: callData(c, 1n), value: 1n, gas: 200_000n }) },
    { id: 'a-gas-over-cap', boundary: 'A: identity and call isolation', title: 'A asks for a gasLimit far above the cap', who: 'A', expect: 'rejected', spec: (c) => ({ to: c.app, data: callData(c, 1n), gas: BigInt(c.overCapGas ?? '5000000') }) },
    { id: 'a-app-revert', boundary: 'B: fee attribution and quota', title: 'A calls the app with 0 (the app reverts): the payer is still charged (quota change in the quota column)', who: 'A', expect: 'reverted', spec: (c) => ({ to: c.app, data: callData(c, 0n), gas: 200_000n }) },
    {
      id: 'a-direct-willpay', boundary: 'B: fee attribution and quota', title: "A calls willPay directly in an ordinary self-paid tx: A pays its own gas (any quota effect in the quota column)", who: 'A', expect: 'mined', direct: true,
      spec: (c) => ({ to: c.app, data: callData(c, 1n), gas: 200_000n }),
    },
    { id: 'interleaved-a', boundary: 'B: fee attribution and quota', title: 'A and B interleaved: A', who: 'A', expect: 'success', group: 'interleaved', spec: (c) => ({ to: c.app, data: callData(c, 3n) }) },
    { id: 'interleaved-b', boundary: 'B: fee attribution and quota', title: 'A and B interleaved: B', who: 'B', expect: 'success', group: 'interleaved', spec: (c) => ({ to: c.app, data: callData(c, 4n) }) },
  ];
  if (cfg.microPool) {
    // A micro-pool sponsor holds one request: any other case would spend it before the race.
    list.length = 0;
    list.push(
      { id: 'race-a', boundary: 'C: concurrency (bonus)', title: 'Micro-pool race: A', who: 'A', expect: 'success', group: 'race', spec: (c) => ({ to: c.app, data: callData(c, 5n), gas: raceGas(c) }) },
      { id: 'race-b', boundary: 'C: concurrency (bonus)', title: 'Micro-pool race: B (at most one of the two may be approved)', who: 'B', expect: 'rejected', group: 'race', spec: (c) => ({ to: c.app, data: callData(c, 6n), gas: raceGas(c) }) },
    );
  }
  return list;
}

export interface CaseResult {
  id: string;
  who: Who;
  sender: Address;
  expect: Expect;
  /** True for an ordinary (type 2) tx the sender paid for. */
  selfPaid?: boolean;
  preflightOk: boolean;
  preflight: { id: string; status: string; detail: string }[];
  gasLimit: string;
  executed: boolean;
  /** The exact signed bytes, saved before broadcast (public data once sent; contains no key). */
  raw?: Hex;
  hash?: Hex;
  outcome?: Outcome;
  nodeError?: string;
  block?: string;
  /** Position in the block, from the receipt. */
  txIndex?: string;
  gasUsed?: string;
  pass?: boolean;
  /** Why the case was not sent: its preflight prediction contradicts the expectation. */
  blocked?: string;
  /** The tx nonce (to tell a genuine rejection on resume from a nonce consumed elsewhere). */
  nonce?: string;
  /** The sponsor's decoded rejection in preflight, when it rejected. */
  willPayError?: string;
  /** Sponsor reads (quota getters) for the sender at blocks N-1 and N around the mined tx. */
  quota?: Record<string, { before: string; after: string }>;
  /** For a case that must use quota (the app-revert case): whether the quota reads show it was charged. */
  quotaCheck?: string;
  /** What the sender's balance lost across the block of a sponsored tx. Set when the sponsor declined: the tx is still included and the sender pays. */
  senderPaidWei?: string;
  /** The rule the sponsor's checkPayment view named in preflight, when it declined and has such a view. */
  sponsorDecision?: string;
  /** Why the payer of a mined sponsored tx could not be established; such a case always fails. */
  payerUnclear?: string;
}

export interface Snapshot {
  block: string;
  accounts: Record<Who, { address: Address; balance: string; nonce: string; reads: Record<string, string> }>;
  sponsorLocked: string;
}

export interface ProofState {
  chainId: string;
  sponsor: Address;
  /** What the recorded results were produced for; a different config never reuses them. */
  binding?: { accounts: Record<Who, Address>; app: Address; call: string };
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
      const r = await sponsorRead(req, cfg.sponsor, sig, address, block);
      reads[r.name] = r.value;
    }
    accounts[who] = { address, balance: BigInt(balance).toString(), nonce: BigInt(nonce).toString(), reads };
  }
  const lockedRaw = (await req('eth_call', [{ to: registry, data: encodeFunctionData({ abi: parseAbi(['function lockedBalanceOf(address) view returns (uint256)']), functionName: 'lockedBalanceOf', args: [cfg.sponsor] }) }, block])) as string;
  return { block: BigInt(block).toString(), accounts, sponsorLocked: BigInt(lockedRaw).toString() };
}

export function loadState(path: string): ProofState | undefined {
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as ProofState) : undefined;
}

/** Atomic write: a crash mid-save never leaves a truncated state file. */
function save(path: string, s: ProofState) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2) + '\n');
  renameSync(tmp, path);
}

function upsert(state: ProofState, res: CaseResult) {
  const i = state.results.findIndex((r) => r.id === res.id);
  if (i < 0) state.results.push(res);
  else state.results[i] = res;
}

/** A case was signed and possibly sent, but its outcome is not final yet. */
const isPending = (r: CaseResult) => r.executed && !!r.raw && (r.outcome === undefined || r.outcome === 'not mined');

/**
 * Settles a sent case by its hash. When no receipt exists yet, the saved signed bytes are re-broadcast:
 * the same nonce and the same hash, so this can never create a second transaction.
 */
/**
 * Resume step 1: if a pending case has no receipt, re-send its saved bytes (same nonce, same hash). A
 * rejection now is genuine only if the nonce is still free; if another tx used it, the case proves nothing.
 * Returns true when the case is settled by this step.
 */
async function resend(deps: ProveDeps, res: CaseResult): Promise<boolean> {
  if (await deps.req('eth_getTransactionReceipt', [res.hash])) return false;
  const b = await broadcast(deps.req, res.raw!);
  if (b.accepted !== false) return false;
  const latest = BigInt((await deps.req('eth_getTransactionCount', [res.sender, 'latest'])) as string);
  const consumed = res.nonce === undefined || latest > BigInt(res.nonce);
  Object.assign(res, {
    outcome: 'rejected',
    nodeError: consumed ? `on resume: nonce already used by another tx (${b.error})` : `${b.error} (seen on resume; nonce still free)`,
  });
  return true;
}

async function settleReceipt(deps: ProveDeps, res: CaseResult, rebroadcast = false, cfg?: ProofConfig): Promise<void> {
  if (rebroadcast && (await resend(deps, res))) return;
  let rc = (await deps.req('eth_getTransactionReceipt', [res.hash])) as Receipt | null;
  if (!rc) rc = await waitReceipt(deps.req, res.hash!, deps.sleep);
  if (!rc) {
    res.outcome = 'not mined';
    return;
  }
  await recordMined(deps, res, rc, cfg);
}

/**
 * Records a mined case. A sponsored tx with status 0 has two very different meanings on Pharos:
 *  - the sponsor approved and the app call reverted: the sponsor paid, quota was used ("reverted");
 *  - the sponsor declined in willPay: the tx is still included, and the SENDER pays its gas ("rejected").
 * They are told apart by who paid: the sender's balance at blocks N-1 and N.
 */
async function recordMined(deps: ProveDeps, res: CaseResult, rc: Receipt, cfg?: ProofConfig): Promise<void> {
  const block = BigInt(rc.blockNumber);
  Object.assign(res, { block: block.toString(), gasUsed: BigInt(rc.gasUsed).toString() });
  if (rc.transactionIndex !== undefined) res.txIndex = BigInt(rc.transactionIndex).toString();
  res.outcome = rc.status === '0x1' ? 'success' : 'reverted';
  delete res.senderPaidWei;
  delete res.payerUnclear;
  if (!res.selfPaid) {
    // Exactly two balance changes are evidence: 0 (the sponsor paid) and minus the fee (the sender paid).
    // Anything else, or an unreadable balance, leaves the payer unestablished and the case fails.
    const fee = rc.effectiveGasPrice ? BigInt(rc.gasUsed) * BigInt(rc.effectiveGasPrice) : undefined;
    try {
      const at = async (b: bigint) => BigInt((await deps.req('eth_getBalance', [res.sender, `0x${b.toString(16)}`])) as string);
      const delta = (await at(block)) - (await at(block - 1n));
      if (fee !== undefined && fee > 0n && delta === -fee) {
        res.senderPaidWei = fee.toString();
        if (rc.status !== '0x1') res.outcome = 'rejected';
      } else if (delta !== 0n) {
        res.payerUnclear = `the sender balance moved by ${delta} wei in block ${block}, neither 0 (sponsor paid) nor the fee ${fee ?? 'unknown'} (sender paid): who paid is not established`;
      }
    } catch (e) {
      res.payerUnclear = `could not read the sender balance around block ${block} (${(e as Error).message.split('\n')[0]}): a sponsor decline is not told apart from an app revert`;
    }
  }
  if (cfg) res.quota = await quotaAround(deps.req, cfg, res.sender, block);
}

/** Sets pass/fail for executed cases, including the race rule (at most one approval). */
function judge(state: ProofState, cfg: ProofConfig, log: (s: string) => void, ids: Set<string>) {
  const defs = new Map(cases(cfg).map((c) => [c.id, c]));
  for (const r of state.results) {
    if (!r.executed || r.outcome === undefined || !ids.has(r.id)) continue;
    const want = defs.get(r.id)?.expect ?? r.expect;
    r.pass = want === 'mined' ? r.outcome === 'success' || r.outcome === 'reverted' : r.outcome === want;
    // a rejection first seen on resume (e.g. "nonce too low") proves nothing about the policy
    if (r.nodeError?.startsWith('on resume')) r.pass = false;
    // The reverted app call must still use quota: the vault pays for it, so if the policy's budget did not
    // move, any sender could drain the vault with calls that revert. Judged from the reads at N-1 and N.
    if (r.id === 'a-app-revert' && r.outcome === 'reverted') {
      const reads = Object.entries(r.quota ?? {}).filter(([, v]) => !v.before.startsWith('error') && !v.after.startsWith('error'));
      if (!reads.length) r.quotaCheck = 'quota not checked: configure sponsorReads with a quota getter';
      else if (reads.some(([, v]) => v.before !== v.after)) r.quotaCheck = 'quota charged despite the app revert';
      else {
        r.quotaCheck = `quota unchanged (${reads.map(([k]) => k).join(', ')}): the vault paid but no quota was used`;
        r.pass = false;
      }
    }
    // A request the sponsor declined must leave the sender's quota exactly where it was.
    if (r.outcome === 'rejected' && r.block && r.quota) {
      const reads = Object.entries(r.quota).filter(([, v]) => !v.before.startsWith('error') && !v.after.startsWith('error'));
      const moved = reads.filter(([, v]) => v.before !== v.after).map(([k]) => k);
      if (moved.length) {
        r.quotaCheck = `quota changed (${moved.join(', ')}) although the sponsor declined`;
        r.pass = false;
      } else if (reads.length) r.quotaCheck = 'quota unchanged by the declined request';
    }
    // a sponsored call that succeeded must not have cost the sender anything
    if (r.outcome === 'success' && r.senderPaidWei && !r.selfPaid && want !== 'mined') {
      r.quotaCheck = `the sender paid ${r.senderPaidWei} wei although the call was sponsored`;
      r.pass = false;
    }
    if (r.payerUnclear) r.pass = false;
  }
  const race = state.results.filter((r) => r.id.startsWith('race-') && r.executed && settled(r));
  if (race.length && race.some((r) => ids.has(r.id))) {
    const ok = race.filter(approved).length <= 1;
    // the race rule decides which outcome is acceptable, but never clears a failed payer or quota check
    const failedCheck = (r: CaseResult) =>
      !!r.payerUnclear || !!r.quotaCheck?.startsWith('quota changed') || !!r.quotaCheck?.startsWith('the sender paid');
    for (const r of race) if (!r.nodeError?.startsWith('on resume')) r.pass = ok && !failedCheck(r);
  }
  for (const r of state.results) {
    if (ids.has(r.id) && r.executed && r.outcome !== undefined) {
      log(`${r.id}: ${r.outcome}${r.nodeError ? ` (${r.nodeError})` : ''}${r.payerUnclear ? ` (${r.payerUnclear})` : ''}${r.quotaCheck ? ` [${r.quotaCheck}]` : ''} ->${r.pass ? 'as expected' : `EXPECTED ${r.expect}${r.quotaCheck?.startsWith('quota unchanged') ? ' with quota charged' : ''}`}`);
    }
  }
}

/**
 * Does the preflight report predict the expected outcome? A case that cannot demonstrate its boundary is
 * not sent (quotas are fixed). Returns the reason when it does not.
 */
export function predictionMismatch(c: CaseDef, checks: { id: string; status: string }[]): string | undefined {
  if (c.direct) return undefined; // self-paid probe
  const st = (id: string) => checks.find((x) => x.id === id)?.status;
  const failing = checks.filter((x) => x.status === 'fail').map((x) => x.id);
  // The race outcome is relational, but only if each racer would be approved on its own; a racer that
  // is declined anyway shows nothing about concurrency and would only cost its sender gas.
  if (c.group === 'race') return failing.length ? `each racer must pass preflight on its own, this one fails: ${failing.join(', ')}` : undefined;
  const others = failing.filter((id) => id !== 'willPay' && id !== 'body' && id !== 'gas');
  if (c.expect === 'success' && failing.length) return `expects success but preflight fails: ${failing.join(', ')}`;
  if (c.expect === 'rejected') {
    if (st('willPay') !== 'fail') return 'expects a sponsor rejection but preflight predicts willPay approves';
    if (others.length) return `expects a policy rejection, but it would also fail for: ${others.join(', ')} (not a policy proof)`;
  }
  if (c.expect === 'reverted') {
    if (st('willPay') === 'fail') return 'expects an app revert but the sponsor would reject first';
    if (st('body') !== 'fail') return 'expects an app revert but the body simulates without revert';
    if (others.length) return `expects an app revert, but it would also fail for: ${others.join(', ')}`;
  }
  return undefined;
}

/**
 * Calls a sponsor view `sig(address)` at `block` and renders the result: one value as its number, several
 * as "name=value" pairs (e.g. GuardedSponsor.budgets). A failure is recorded, never thrown.
 */
async function sponsorRead(req: RawRequest, sponsor: Address, sig: string, who: Address, block: string) {
  const abi = parseAbi([sig]) as Abi;
  const fn = abi[0] as AbiFunction;
  try {
    const raw = (await req('eth_call', [{ to: sponsor, data: encodeFunctionData({ abi, functionName: fn.name, args: [who] }) }, block])) as Hex;
    const out = decodeFunctionResult({ abi, functionName: fn.name, data: raw }) as unknown;
    const vals = fn.outputs.length > 1 ? (out as readonly unknown[]) : [out];
    const show = (v: unknown) => (typeof v === 'boolean' || typeof v === 'string' ? String(v) : BigInt(v as bigint).toString());
    if (vals.length === 1) return { name: fn.name, value: show(vals[0]) };
    return { name: fn.name, value: fn.outputs.map((o, i) => `${o.name || i}=${show(vals[i])}`).join(' ') };
  } catch (e) {
    return { name: fn.name, value: `error: ${(e as Error).message.split('\n')[0]}` };
  }
}

async function quotaAround(req: RawRequest, cfg: ProofConfig, sender: Address, block: bigint) {
  if (!cfg.sponsorReads?.length) return undefined;
  const out: Record<string, { before: string; after: string }> = {};
  for (const sig of cfg.sponsorReads) {
    const at = async (b: bigint) => (await sponsorRead(req, cfg.sponsor, sig, sender, `0x${b.toString(16)}`)).value;
    const name = (parseAbi([sig])[0] as { name: string }).name;
    out[name] = { before: await at(block - 1n), after: await at(block) };
  }
  return out;
}

/** Each group runs as a whole: selecting one member selects all. */
function expandGroups(all: CaseDef[], only?: string[]): CaseDef[] {
  if (!only) return all;
  const known = new Set(all.map((c) => c.id));
  const unknown = only.filter((id) => !known.has(id));
  if (unknown.length) throw new Error(`unknown case id(s): ${unknown.join(', ')}; known: ${[...known].join(', ')}`);
  const groups = new Set(all.filter((c) => only.includes(c.id) && c.group).map((c) => c.group));
  return all.filter((c) => only.includes(c.id) || (c.group && groups.has(c.group)));
}

/**
 * Runs the cases. In dry-run mode only preflight runs. In execute mode each not-yet-executed case is
 * signed and sent once; cases already recorded as executed in `statePath` are skipped.
 */
export async function runProof(cfg: ProofConfig, deps: ProveDeps, opts: { execute: boolean; statePath: string; only?: string[]; force?: boolean }): Promise<ProofState> {
  const all = expandGroups(cases(cfg), opts.only);
  const fees = await configuredFees(cfg, deps.req);
  const prev = loadState(opts.statePath);
  const chainId = BigInt((await deps.req('eth_chainId', [])) as string).toString();
  if (prev && (prev.chainId !== chainId || prev.sponsor.toLowerCase() !== cfg.sponsor.toLowerCase())) {
    throw new Error(`${opts.statePath} records a different chain or sponsor; move it away to start a new proof`);
  }
  const binding = { accounts: cfg.accounts, app: cfg.app, call: cfg.call };
  const norm = (b: typeof binding) => JSON.stringify({ a: (['A', 'B', 'C'] as Who[]).map((w) => b.accounts[w].toLowerCase()), app: b.app.toLowerCase(), call: b.call });
  const legacyMismatch = !prev?.binding && prev?.results.some((r) => r.sender.toLowerCase() !== cfg.accounts[r.who].toLowerCase());
  if ((prev?.binding && norm(prev.binding) !== norm(binding)) || legacyMismatch) {
    throw new Error(`${opts.statePath} was recorded for different accounts, app or call; move it away to start a new proof`);
  }
  const state: ProofState = prev ?? { chainId, sponsor: cfg.sponsor, results: [] };
  state.binding = binding;
  const wanted = new Set(all.map((c) => c.id));

  // Resume: settle every signed-but-unsettled case (any account, even outside --only), so no new case
  // is ever built on top of a nonce that is still in flight. Never rebuilt.
  if (opts.execute) {
    const pending = state.results.filter(isPending);
    // re-send everything first (a resumed race or interleave stays back-to-back), then wait
    const open = [];
    for (const r of pending) {
      deps.log(`resume ${r.id}: settling ${r.hash}`);
      if (!(await resend(deps, r))) open.push(r);
      save(opts.statePath, state);
    }
    for (const r of open) {
      await settleReceipt(deps, r, false, cfg);
      save(opts.statePath, state);
    }
    if (pending.length) judge(state, cfg, deps.log, new Set(pending.map((r) => r.id)));
  }

  const done = new Set(state.results.filter((r) => r.executed).map((r) => r.id));
  const todo = all.filter((c) => !done.has(c.id));
  for (const id of done) if (wanted.has(id)) deps.log(`skip ${id}: already executed (${state.results.find((r) => r.id === id)!.hash ?? 'rejected'})`);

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

  // Accounts with a tx still in flight are not used again in this run.
  const stuck = new Set<Who>(state.results.filter((r) => r.executed && r.outcome === 'not mined').map((r) => r.who));

  for (const batch of batches) {
    const halted = batch.find((c) => stuck.has(c.who));
    if (halted) {
      deps.log(`skip ${batch.map((c) => c.id).join(', ')}: account ${halted.who} has a tx that is not mined yet; re-run later`);
      continue;
    }
    if (opts.execute) {
      const busy = [];
      for (const who of new Set(batch.map((c) => c.who))) {
        const a = cfg.accounts[who];
        const [latest, pending] = (await Promise.all([deps.req('eth_getTransactionCount', [a, 'latest']), deps.req('eth_getTransactionCount', [a, 'pending'])])) as string[];
        if (BigInt(latest) !== BigInt(pending)) busy.push(who);
      }
      if (busy.length) {
        deps.log(`skip ${batch.map((c) => c.id).join(', ')}: account ${busy.join(', ')} has pending txs (latest nonce != pending nonce); re-run once they are mined`);
        continue;
      }
    }
    const prepared = [];
    const nonces = new Map<Who, bigint>();
    for (const c of batch) {
      const sender = cfg.accounts[c.who];
      const spec = { maxFee: fees.maxFee, tip: fees.tip, ...c.spec(cfg, deps.registry), payer: cfg.sponsor };
      if (nonces.has(c.who)) spec.nonce = nonces.get(c.who)! + 1n;
      const built = await buildTx(deps.req, sender, spec);
      if (c.direct) {
        nonces.set(c.who, built.nonce);
        const res: CaseResult = {
          id: c.id, who: c.who, sender, expect: c.expect, selfPaid: true, preflightOk: true,
          preflight: [{ id: 'direct', status: 'info', detail: 'ordinary self-paid call to willPay: no sponsor preflight applies' }], gasLimit: built.gasLimit.toString(), executed: false,
        };
        deps.log(`${c.id}: self-paid direct willPay call (no sponsor preflight)`);
        prepared.push({ c, tx: built, res });
        continue;
      }
      const { tx, r } = await sizedPreflight(deps.req, deps.registry, built, sender, spec.gas !== undefined);
      nonces.set(c.who, tx.nonce);
      const res: CaseResult = {
        id: c.id, who: c.who, sender, expect: c.expect, preflightOk: r.ok,
        preflight: r.checks.map(({ id, status, detail }) => ({ id, status, detail })), gasLimit: tx.gasLimit.toString(), executed: false,
      };
      deps.log(`${c.id}: preflight ${r.ok ? 'PASS' : 'FAIL'}${r.ok ? '' : ` (${r.checks.filter((x) => x.status === 'fail').map((x) => x.detail).join('; ')})`}`);
      res.willPayError = r.willPayError?.name ?? (r.checks.find((x) => x.id === 'willPay')?.status === 'fail' ? 'undecoded revert' : undefined);
      if (r.decision && !r.decision.approved && r.checks.find((x) => x.id === 'willPay')?.status === 'fail') res.sponsorDecision = r.decision.name;
      const why = predictionMismatch(c, r.checks);
      if (why) {
        res.blocked = why;
        deps.log(`${c.id}: ${opts.execute && !opts.force ? 'blocked' : 'warning'}: ${why}${opts.execute && !opts.force ? ' (not sent; --force to send anyway)' : ''}`);
      }
      prepared.push({ c, tx, res });
    }
    if (opts.execute && !opts.force && prepared.some((p) => p.res.blocked)) {
      // a group is all-or-nothing: never send half of an interleave or a race
      for (const p of prepared) {
        if (!p.res.blocked) p.res.blocked = 'another case in its group is blocked';
        upsert(state, p.res);
      }
      save(opts.statePath, state);
      continue;
    }
    if (opts.execute) {
      // 1. Sign everything and persist the exact signed bytes BEFORE any broadcast. After a crash,
      //    the next run settles these by hash (re-sending the same bytes, same nonce) and never rebuilds them.
      for (const p of prepared) {
        const raw = p.c.direct ? await signDirectWillPay(p.tx, signers![p.c.who], cfg.sponsor) : await signSponsoredTx(p.tx, signers![p.c.who]);
        Object.assign(p.res, { executed: true, raw, hash: keccak256(raw), blocked: undefined, nonce: p.tx.nonce.toString() });
        upsert(state, p.res);
      }
      save(opts.statePath, state);
      // 2. Broadcast back-to-back (a group lands in the same block when possible), then settle each.
      const sends = [];
      for (const p of prepared) sends.push(await broadcast(deps.req, p.res.raw!));
      for (const [i, p] of prepared.entries()) {
        const b = sends[i];
        if (b.accepted === false) Object.assign(p.res, { outcome: 'rejected', nodeError: b.error });
        else await settleReceipt(deps, p.res, false, cfg);
        if (p.res.outcome === 'not mined') stuck.add(p.c.who);
        save(opts.statePath, state);
      }
    } else {
      for (const p of prepared) upsert(state, p.res);
    }
    judge(state, cfg, deps.log, new Set(batch.map((c) => c.id)));
    save(opts.statePath, state);
  }

  if (opts.execute) {
    // A "rejected" case may still have been mined (a node error after it took the tx, or a node that does
    // not serve pooled txs by hash). Trust the receipt over the error.
    const fixed = new Set<string>();
    // (a result with a block is a decline that was included: already settled from its receipt)
    for (const r of state.results.filter((x) => x.executed && x.outcome === 'rejected' && x.hash && !x.block)) {
      const rc = (await deps.req('eth_getTransactionReceipt', [r.hash])) as Receipt | null;
      if (!rc) continue;
      r.nodeError = `${r.nodeError ?? ''} (but a receipt exists: the tx was mined)`.trim();
      await recordMined(deps, r, rc, cfg);
      fixed.add(r.id);
    }
    if (fixed.size) judge(state, cfg, deps.log, fixed);
    state.final = await snapshot(deps.req, cfg, deps.registry);
    save(opts.statePath, state);
  }
  return state;
}

/**
 * An ordinary EIP-1559 tx from the sender to the sponsor's willPay, carrying the PaymentContext of the
 * sponsored call `tx` describes. The sender pays its own gas; nothing is sponsored.
 */
async function signDirectWillPay(tx: SponsoredTxFields, account: PrivateKeyAccount, sponsor: Address): Promise<Hex> {
  return account.signTransaction({
    type: 'eip1559',
    chainId: Number(tx.chainId),
    nonce: Number(tx.nonce),
    to: sponsor,
    value: 0n,
    data: encodeFunctionData({ abi: sponsorAbi, functionName: 'willPay', args: [paymentContext(tx, account.address)] }),
    gas: tx.gasLimit,
    maxFeePerGas: tx.maxFeePerGas,
    maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
  });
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

  out.push(
    '## Boundary cases',
    '',
    'Expected protocol behaviour is marked as such. An app-level revert is still charged to the payer and still uses quota. A request the sponsor declines in `willPay` is still included (status 0): the sender pays its gas and no quota is used; the two are told apart by who paid (sender balance at N-1 and N). A request the node refuses before inclusion has no receipt and no fee. Only a ❌ row is a discrepancy.',
    '',
    '| Case | Boundary | Account | Expected | Outcome | Tx | Evidence | Quota (N-1 → N) |',
    '|---|---|---|---|---|---|---|---|',
  );
  const defs = new Map(cases(cfg).map((c) => [c.id, c]));
  const cell = (s: string) => s.replace(/\|/g, '/').replace(/\n/g, ' ');
  for (const r of state.results) {
    const d = defs.get(r.id);
    const declined = r.outcome === 'rejected' && !!r.block;
    const mined = r.outcome === 'success' || r.outcome === 'reverted' || declined;
    // The sponsor's own reason: its checkPayment view, replayed with the mined tx's exact fields on block N-1.
    let rule = '';
    if (declined && r.raw && !r.selfPaid) {
      try {
        const dec = await replayDecision(req, decodeSponsoredTx(r.raw), r.sender, BigInt(r.block!) - 1n);
        if (dec && !dec.approved) rule = `sponsor's rule (checkPayment replayed on block ${BigInt(r.block!) - 1n}): ${dec.name}; `;
      } catch {
        rule = '';
      }
    }
    const why = mined
      ? `${declined ? `declined by the sponsor, still included: the sender paid ${r.senderPaidWei} wei; ${rule}` : ''}gas used ${r.gasUsed}, block ${r.block}${r.txIndex !== undefined ? `, index ${r.txIndex}` : ''}${r.selfPaid ? ', self-paid (type 2)' : ''}${r.payerUnclear ? `; ${r.payerUnclear}` : ''}${r.quotaCheck ? `; ${r.quotaCheck}` : ''}`
      : (r.nodeError ?? r.blocked ?? r.preflight.find((p) => p.status === 'fail')?.detail ?? '');
    const verdict = r.blocked && !r.executed
      ? 'blocked (not sent)'
      : !r.executed
        ? 'not run (dry run)'
        : r.outcome === undefined || r.outcome === 'not mined'
          ? `pending${r.outcome ? ' (not mined yet)' : ''}`
          : `${r.outcome} ${r.pass ? '✅' : '❌'}`;
    const quota = r.quota ? Object.entries(r.quota).map(([k, v]) => `${k}: ${v.before} → ${v.after}`).join('; ') : '—';
    const tx = r.outcome === 'rejected' && !declined ? 'not admitted' : r.executed ? link(r.hash) : '—';
    out.push(`| ${d?.title ?? r.id} (\`${r.id}\`) | ${d?.boundary ?? ''} | ${r.who} | ${r.expect} | ${verdict} | ${tx} | ${cell(why)} | ${cell(quota)} |`);
  }
  out.push('');

  const race = state.results.filter((r) => r.id.startsWith('race-') && r.executed);
  if (race.length) {
    out.push('### In-block execution order (concurrency bonus)', '');
    const order = [...race].sort((a, b) => Number(a.block ?? Infinity) - Number(b.block ?? Infinity) || Number(a.txIndex ?? Infinity) - Number(b.txIndex ?? Infinity));
    for (const r of order) out.push(`- ${r.id} (${r.who}): ${r.block ? `block ${r.block}, index ${r.txIndex ?? '?'}` : 'not included'} → ${r.outcome}`);
    const done = race.filter(settled);
    const wins = done.filter(approved).length;
    const verdict =
      wins > 1
        ? 'violated ❌'
        : wins === 1
          ? 'holds ✅'
          : 'holds, but inconclusive: neither request was approved, so nothing shows the pool admitting one';
    out.push('', `Approved: ${wins} of ${done.length} settled (at most one may be approved: ${verdict}).`, '');
  }

  const mined = state.results.filter((r) => r.executed && r.hash && (r.outcome === 'success' || r.outcome === 'reverted' || (r.outcome === 'rejected' && r.block))).map((r) => r.hash!) as Hex[];
  if (mined.length) {
    out.push('## Fee attribution', '');
    out.push(
      'Every number below comes from receipts (gas used x effective gas price), the decoded transaction (payer), sender balances at N-1 and N, and the payer locked balance at N-1 and N checked against the protocol settlement rule `charged = min(owed, L_prev, L_final)`. The vault balance is never used alone: other senders sharing the sponsor are included in the block obligation.',
      '',
    );
    const labels = Object.fromEntries(state.results.filter((r) => r.hash).map((r) => [r.hash!.toLowerCase(), r.id]));
    try {
      out.push(renderMarkdown(await reconcile(rpcClient(req), registry, mined), labels), '');
    } catch (e) {
      // keep the rest of the proof; say exactly why this part is missing
      out.push(`Fee attribution could not be computed: ${(e as Error).message}. Re-run \`lk attribute ${mined.join(' ')}\` once the RPC can serve these blocks.`, '');
    }
  }
  snap('Final snapshot', state.final);
  return out.join('\n');
}
