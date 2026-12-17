/**
 * The send flow shared by the CLI and the proof runner: build a 0x53 tx, preflight it (sizing gasLimit
 * when not fixed), broadcast it once, and wait for the receipt.
 */
import { encodeFunctionData, parseAbi, type Address, type Hex } from 'viem';
import { guardErrorsAbi } from './guard-abi.ts';
import { preflight, type PreflightReport } from './preflight.ts';
import { isRateLimitError, preflightClient, type RawRequest } from './rpc.ts';
import { sponsoredTxHash, type SponsoredTxFields } from './tx.ts';

export interface TxSpec {
  to: Address;
  data?: Hex;
  value?: bigint;
  payer: Address;
  payerData?: Hex;
  /** Fixed gasLimit (required when payerData carries a voucher, which binds it). */
  gas?: bigint;
  maxFee?: bigint;
  tip?: bigint;
  nonce?: bigint;
}

export async function buildTx(req: RawRequest, sender: Address, spec: TxSpec): Promise<SponsoredTxFields> {
  const [chain, block, nonce] = await Promise.all([
    req('eth_chainId', []),
    req('eth_getBlockByNumber', ['latest', false]),
    spec.nonce === undefined ? req('eth_getTransactionCount', [sender, 'pending']) : Promise.resolve(null),
  ]);
  const base = BigInt((block as { baseFeePerGas?: string }).baseFeePerGas ?? '0x0');
  const tip = spec.tip ?? 0n;
  return {
    chainId: BigInt(chain as string),
    nonce: spec.nonce ?? BigInt(nonce as string),
    maxPriorityFeePerGas: tip,
    maxFeePerGas: spec.maxFee ?? 2n * base + tip,
    gasLimit: spec.gas ?? 300_000n,
    to: spec.to,
    value: spec.value ?? 0n,
    data: spec.data ?? '0x',
    accessList: [],
    payer: spec.payer,
    payerData: spec.payerData ?? '0x',
  };
}

const quotaAbi = parseAbi(['function rules(address, bytes4) view returns (bool, uint64)', 'function quotas(address) view returns (uint32, uint128, uint64)']);

/**
 * The largest gasLimit a sponsor that declined over gas or budget would accept: the rule's gas cap, or what the
 * sender's remaining budget covers at this fee. Undefined for another reason, or when it cannot be read.
 */
async function gasAllowed(req: RawRequest, tx: SponsoredTxFields, sender: Address, d: PreflightReport['decision']): Promise<bigint | undefined> {
  if (!d || d.approved || tx.maxFeePerGas === 0n) return undefined;
  const word = async (data: Hex, i: number) => {
    const r = (await req('eth_call', [{ to: tx.payer, data }, 'latest']).catch(() => '0x')) as string;
    return r.length === 2 + 64 * (i + 1) || r.length > 2 + 64 * (i + 1) ? BigInt(`0x${r.slice(2 + 64 * i, 66 + 64 * i)}`) : undefined;
  };
  if (d.name === 'InsufficientBudget') return d.remainingWei === undefined ? undefined : d.remainingWei / tx.maxFeePerGas;
  if (d.source !== 'explain') return undefined;
  if (d.name === 'GasCapExceeded' && tx.to) return word(encodeFunctionData({ abi: quotaAbi, functionName: 'rules', args: [tx.to, tx.data.slice(0, 10) as Hex] }), 1);
  if (d.name === 'NoWeiLeft') {
    const wei = await word(encodeFunctionData({ abi: quotaAbi, functionName: 'quotas', args: [sender] }), 1);
    return wei === undefined ? undefined : wei / tx.maxFeePerGas;
  }
  return undefined;
}

/**
 * Preflight. Unless `fixedGas`, size gasLimit to required x 1.2 (rounded up to 1,000), staying within a
 * sponsor gas cap, and within the sender's remaining budget, when the first guess exceeds either.
 */
export async function sizedPreflight(
  req: RawRequest,
  registry: Address,
  tx: SponsoredTxFields,
  sender: Address,
  fixedGas: boolean,
): Promise<{ tx: SponsoredTxFields; r: PreflightReport }> {
  const client = preflightClient(req);
  const run = (t: SponsoredTxFields) => preflight(client, t, sender, { registry, errorAbis: [guardErrorsAbi] });
  let r = await run(tx);
  if (fixedGas) return { tx, r };
  let cap: bigint | undefined;
  if (r.willPayError?.name === 'GasCapExceeded') {
    cap = BigInt(r.willPayError.args[1] as bigint);
    tx = { ...tx, gasLimit: cap };
    r = await run(tx);
  }
  // A sponsor that declines by returning false: try again at what it would accept (the cap first, then the budget).
  const first = { tx, r };
  for (let i = 0; i < 2 && r.decision && !r.decision.approved; i++) {
    const max = await gasAllowed(req, tx, sender, r.decision);
    if (max === undefined || max <= 21_000n || max >= tx.gasLimit) break;
    cap = max;
    tx = { ...tx, gasLimit: max };
    r = await run(tx);
  }
  // Too little for this call with a margin: a call that runs out of gas is still charged, so report the decline.
  if (first.r.decision && !first.r.decision.approved && (r.requiredGas === undefined || (cap !== undefined && (r.requiredGas * 11n) / 10n > cap))) return first;
  if (r.requiredGas === undefined) return { tx, r };
  let gas = (((r.requiredGas * 12n) / 10n + 999n) / 1000n) * 1000n;
  if (cap !== undefined && gas > cap) gas = cap;
  tx = { ...tx, gasLimit: gas };
  return { tx, r: await run(tx) };
}

export interface BroadcastResult {
  /** keccak256 of the raw envelope: known before sending. */
  hash: Hex;
  /** True when the node accepted the tx (or already has it); 'unknown' when the send and the lookup both failed. */
  accepted: boolean | 'unknown';
  /** The node's rejection, e.g. an admission error for an unauthorised sponsored tx. */
  error?: string;
}

/**
 * Broadcasts once. If the RPC reports an error (including after transport retries, when the first
 * attempt may in fact have landed), the node is asked for the tx by its hash before calling it rejected.
 */
export async function broadcast(req: RawRequest, raw: Hex): Promise<BroadcastResult> {
  const hash = sponsoredTxHash(raw);
  try {
    await req('eth_sendRawTransaction', [raw]);
    return { hash, accepted: true };
  } catch (e) {
    const error = (e as Error).message;
    let known: unknown;
    try {
      known = await req('eth_getTransactionByHash', [hash]);
    } catch {
      // cannot tell whether the node has it: never report a rejection that may be false
      return { hash, accepted: 'unknown', error };
    }
    if (known) return { hash, accepted: true };
    // "already known": an earlier attempt (e.g. before a timeout) reached the node
    if (/already known|known transaction|already imported/i.test(error)) return { hash, accepted: true };
    // a rate limit answered as a JSON-RPC error says nothing about the tx
    if (isRateLimitError(e as { code?: unknown; message?: string })) return { hash, accepted: 'unknown', error };
    // Only a JSON-RPC error (the node answered, with a code) is a rejection. A transport failure
    // (timeout, 429, 5xx after retries) says nothing about whether the node has the tx.
    if ((e as { code?: unknown }).code === undefined) return { hash, accepted: 'unknown', error };
    return { hash, accepted: false, error };
  }
}

export interface Receipt {
  status: string;
  blockNumber: string;
  gasUsed: string;
  effectiveGasPrice?: string;
  transactionIndex?: string;
}

export async function waitReceipt(req: RawRequest, hash: Hex, sleep: (ms: number) => Promise<void>, timeoutSeconds = 90): Promise<Receipt | null> {
  const tries = Math.max(1, Math.ceil(timeoutSeconds / 1.5));
  for (let i = 0; i < tries; i++) {
    const rc = (await req('eth_getTransactionReceipt', [hash])) as Receipt | null;
    if (rc) return rc;
    await sleep(1500);
  }
  return null;
}
