/**
 * The send flow shared by the CLI and the proof runner: build a 0x53 tx, preflight it (sizing gasLimit
 * when not fixed), broadcast it once, and wait for the receipt.
 */
import type { Address, Hex } from 'viem';
import { guardErrorsAbi } from './guard-abi.ts';
import { preflight, type PreflightReport } from './preflight.ts';
import { preflightClient, type RawRequest } from './rpc.ts';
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

/**
 * Preflight. Unless `fixedGas`, size gasLimit to required x 1.2 (rounded up to 1,000), staying within a
 * sponsor gas cap reported as GasCapExceeded.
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
    const code = (e as { code?: unknown }).code;
    if (code === -32005 || code === 429 || /rate.?limit|limit exceeded|too many requests/i.test(error)) return { hash, accepted: 'unknown', error };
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
