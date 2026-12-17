/**
 * Explains a mined sponsored transaction after the fact: did the sponsor pay, did it decline, and if
 * it declined, which of its rules decided.
 *
 * Who paid is read from the chain (the sender's balance at blocks N-1 and N against the receipt fee).
 * The reason is the sponsor's own `checkPayment` (or, failing that, `explain`) view, replayed with the transaction's exact fields on
 * the state before its block. An earlier transaction in the same block can change that state, so the
 * reason is labelled as a replay, never as a receipt field.
 */
import type { Address, Hex } from 'viem';
import { decisionText, previewDecision, type SponsorDecision } from './decision.ts';
import { paymentContext } from './preflight.ts';
import type { RawRequest } from './rpc.ts';
import { decodeSponsoredTx, recoverSender, type SponsoredTxFields } from './tx.ts';

export interface WhyReport {
  hash: Hex;
  block: bigint;
  status: 'success' | 'reverted';
  sponsored: boolean;
  sender: Address;
  payer?: Address;
  fee: bigint;
  /** Sender balance at N minus at N-1. */
  senderDelta: bigint;
  paidBy: 'sponsor' | 'sender' | 'unclear';
  verdict: 'sponsored' | 'app-reverted' | 'declined' | 'sender-paid' | 'self-paid' | 'unclear';
  /** Value the call moved (0 when it did not succeed). */
  value: bigint;
  /** The sponsor's checkPayment or explain answer for this transaction, replayed on the state of `decisionBlock`. */
  decision?: SponsorDecision;
  /** The block whose state the replay used: the one before the transaction's block. */
  decisionBlock?: bigint;
  /** Whether the replay matches what happened on-chain; false when an earlier tx in the block changed the state. */
  replayAgrees?: boolean;
}

const hex = (n: bigint) => `0x${n.toString(16)}`;
type Json = Record<string, string | undefined>;

/** The sponsor's `checkPayment` (else `explain`) answer for `tx` at `block`; undefined when it has neither or it cannot be read. */
export async function replayDecision(req: RawRequest, tx: SponsoredTxFields, sender: Address, block: bigint | 'latest'): Promise<SponsorDecision | undefined> {
  try {
    const tag = block === 'latest' ? 'latest' : hex(block);
    return await previewDecision(paymentContext(tx, sender), async (data) => (await req('eth_call', [{ from: sender, to: tx.payer, data }, tag])) as Hex);
  } catch {
    return undefined;
  }
}

/** The sponsored fields of a transaction as the node's JSON gives them; undefined unless every one is present. */
function fromJson(t: Record<string, unknown>): SponsoredTxFields | undefined {
  const need = ['chainId', 'nonce', 'gas', 'maxFeePerGas', 'maxPriorityFeePerGas', 'value', 'input', 'payer', 'payerData'];
  if (need.some((k) => typeof t[k] !== 'string')) return undefined;
  try {
    const s = t as Record<string, string>;
    return {
      chainId: BigInt(s.chainId), nonce: BigInt(s.nonce), maxPriorityFeePerGas: BigInt(s.maxPriorityFeePerGas), maxFeePerGas: BigInt(s.maxFeePerGas),
      gasLimit: BigInt(s.gas), to: (s.to as Address | undefined) ?? null, value: BigInt(s.value), data: s.input as Hex,
      accessList: (Array.isArray(t.accessList) ? t.accessList : []) as SponsoredTxFields['accessList'], payer: s.payer as Address, payerData: s.payerData as Hex,
    };
  } catch {
    return undefined;
  }
}

export async function whyTx(req: RawRequest, hash: Hex): Promise<WhyReport> {
  const rc = (await req('eth_getTransactionReceipt', [hash])) as Json | null;
  const txj = (await req('eth_getTransactionByHash', [hash])) as Json | null;
  if (!rc || !txj) throw new Error(`${hash}: not mined (a request the node refused before inclusion has no receipt)`);
  const block = BigInt(rc.blockNumber!);
  const status = rc.status === '0x1' ? 'success' : 'reverted';
  const fee = BigInt(rc.gasUsed!) * BigInt(rc.effectiveGasPrice ?? '0x0');
  const sponsored = (txj.type ?? '0x0') === '0x53';

  let tx: SponsoredTxFields | undefined;
  let sender = txj.from as Address | undefined;
  if (sponsored) {
    tx = fromJson(txj);
    if (!tx) {
      // a node that omits the sponsored fields from the JSON: decode the signed bytes instead
      try {
        const d = decodeSponsoredTx((await req('eth_getRawTransactionByHash', [hash])) as Hex);
        tx = d;
        sender ??= await recoverSender(d);
      } catch {
        tx = undefined; // without the exact fields the reason cannot be replayed; who paid still can
      }
    }
  }
  if (!sender) throw new Error(`${hash}: the RPC returns neither the sender nor the raw transaction`);

  const at = async (b: bigint) => BigInt((await req('eth_getBalance', [sender, hex(b)])) as string);
  const senderDelta = (await at(block)) - (await at(block - 1n));
  // Value moves only when the call succeeds, and it is always the sender's own money, never gas.
  const value = status === 'success' ? BigInt(txj.value ?? '0x0') : 0n;
  // Without a positive fee the two payers cannot be told apart.
  const paidBy: WhyReport['paidBy'] = !sponsored
    ? 'sender'
    : fee === 0n
      ? 'unclear'
      : senderDelta === -value
        ? 'sponsor'
        : senderDelta === -(value + fee)
          ? 'sender'
          : 'unclear';
  const verdict: WhyReport['verdict'] = !sponsored
    ? 'self-paid'
    : paidBy === 'unclear'
      ? 'unclear'
      : paidBy === 'sponsor'
        ? status === 'success' ? 'sponsored' : 'app-reverted'
        : status === 'success' ? 'sender-paid' : 'declined';

  const decision = tx ? await replayDecision(req, tx, sender, block - 1n) : undefined;
  const report: WhyReport = { hash, block, status, sponsored, sender, payer: tx?.payer ?? (txj.payer as Address | undefined), fee, value, senderDelta, paidBy, verdict };
  if (decision) {
    // a replay on the state before the block: it can differ from what the sponsor saw inside the block
    const agrees = replayMatches(verdict, paidBy, decision.approved);
    Object.assign(report, { decision, decisionBlock: block - 1n, ...(agrees === undefined ? {} : { replayAgrees: agrees }) });
  }
  return report;
}

/** Whether the replayed decision fits who paid: an approving sponsor pays, a declining one leaves it to the sender. */
export function replayMatches(verdict: WhyReport['verdict'], paidBy: WhyReport['paidBy'], approved: boolean): boolean | undefined {
  return verdict === 'unclear' ? undefined : (paidBy === 'sponsor') === approved;
}

const VERDICT: Record<WhyReport['verdict'], (r: WhyReport) => string> = {
  sponsored: (r) => `sponsored: the call succeeded and the sponsor paid ${r.fee} wei; the sender paid nothing`,
  'app-reverted': (r) => `the sponsor approved and the app call reverted: the sponsor paid ${r.fee} wei and the sender's quota was still used`,
  declined: (r) => `declined by the sponsor: the transaction was still included, and the sender paid ${r.fee} wei; no quota was used`,
  'sender-paid': (r) => `the call succeeded but the sender paid ${r.fee} wei: the sponsorship was not applied`,
  'self-paid': (r) => `an ordinary transaction (not sponsored): the sender paid ${r.fee} wei`,
  unclear: (r) => `who paid is not established: the sender balance moved by ${r.senderDelta} wei, which matches neither the sponsor paying nor the sender paying the fee of ${r.fee} wei`,
};

export function renderWhy(r: WhyReport): string {
  const out = [
    `${r.hash}`,
    `  block ${r.block}, ${r.status}, ${r.sponsored ? 'sponsored (0x53)' : 'not sponsored'}`,
    `  sender ${r.sender}${r.payer ? `, sponsor ${r.payer}` : ''}`,
    `  ${VERDICT[r.verdict](r)}`,
  ];
  if (r.sponsored) {
    if (r.decision) {
      const d = r.decision;
      const reserve = d.source === 'explain' ? 'costs at most' : 'reserves';
      const budget = d.remainingWei === undefined
        ? d.reserveWei > 0n ? `; ${reserve} ${d.reserveWei} wei` : ''
        : d.reserveWei > 0n ? `; ${reserve} ${d.reserveWei} wei of a budget of ${d.remainingWei} wei` : `; sender budget ${d.remainingWei} wei`;
      out.push(`  sponsor's rule (${d.source} replayed on block ${r.decisionBlock}): ${decisionText(d)}${budget}`);
      if (r.replayAgrees === false) out.push('  note: the replay disagrees with what happened on-chain; an earlier transaction in the same block may have changed the state');
    } else out.push('  the sponsor exposes no decision preview (checkPayment or explain) (or the raw transaction is unavailable): its reason is not known');
  }
  return out.join('\n');
}
