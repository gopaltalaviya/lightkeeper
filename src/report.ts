/**
 * Spend report for one sponsor: what it paid, for whom, and whether its vault moved by exactly that.
 *
 * The transactions come from GuardedSponsor's `Sponsored` events (cheap over any range), from a bounded
 * block scan (any sponsor), or from a list of hashes (e.g. a proof-state file). Every number is then
 * rebuilt from receipts and balances by `reconcile`, never from the events: an event says what the
 * sponsor approved and reserved, the receipts say what was paid and by whom.
 */
import { decodeAbiParameters, type Address, type Hex } from 'viem';
import { reconcile, sponsoredInBlock, type RpcClient } from './attribute.ts';
import { LOG_RANGE, SPONSORED_TOPIC } from './monitor.ts';

/** A scan reads every block: at about one block a second, 2,000 blocks is half an hour of chain. */
export const MAX_SCAN_BLOCKS = 2000n;
/** Events are read 1,000 blocks per query: 200,000 blocks (about two days) is 200 queries. */
export const MAX_EVENT_BLOCKS = 200_000n;

export interface Found {
  hashes: Hex[];
  /** Reservation (gasLimit x maxFeePerGas) per approved tx, by lower-case hash; only from events. */
  reserved: Map<string, bigint>;
}

export async function findSponsoredTxs(
  rpc: RpcClient,
  sponsor: Address,
  o: { from: bigint; to: bigint; source: 'events' | 'scan'; maxScanBlocks?: bigint },
): Promise<Found> {
  if (o.from > o.to) throw new Error(`--from-block ${o.from} is after --to-block ${o.to}`);
  const hex = (n: bigint) => `0x${n.toString(16)}`;
  const reserved = new Map<string, bigint>();
  if (o.source === 'scan') {
    const span = o.to - o.from + 1n;
    const cap = o.maxScanBlocks ?? MAX_SCAN_BLOCKS;
    if (span > cap) throw new Error(`a scan of ${span} blocks is above the cap of ${cap}: narrow --from-block/--to-block, or use events (GuardedSponsor)`);
    const hashes: Hex[] = [];
    for (let b = o.from; b <= o.to; b++) hashes.push(...(await sponsoredInBlock(rpc, b, sponsor)));
    return { hashes, reserved };
  }
  const events = o.to - o.from + 1n;
  if (events > MAX_EVENT_BLOCKS) throw new Error(`an event search of ${events} blocks is above the cap of ${MAX_EVENT_BLOCKS}: narrow --from-block/--to-block`);
  const hashes: Hex[] = [];
  for (let a = o.from; a <= o.to; a += LOG_RANGE) {
    const b = a + LOG_RANGE - 1n < o.to ? a + LOG_RANGE - 1n : o.to;
    const logs = (await rpc.request({
      method: 'eth_getLogs',
      params: [{ address: sponsor, topics: [SPONSORED_TOPIC], fromBlock: hex(a), toBlock: hex(b) }],
    })) as { transactionHash: Hex; data: Hex }[];
    for (const l of logs) {
      const [, , worst] = decodeAbiParameters([{ type: 'bytes4' }, { type: 'uint8' }, { type: 'uint256' }], l.data);
      const k = l.transactionHash.toLowerCase();
      if (!reserved.has(k)) hashes.push(l.transactionHash);
      reserved.set(k, (reserved.get(k) ?? 0n) + worst);
    }
  }
  return { hashes, reserved };
}

export interface SenderSpend {
  sender: Address;
  /** Approved and executed: the sponsor paid. */
  sponsored: number;
  /** Approved, but the app call reverted: the sponsor still paid. */
  appReverts: number;
  /** Declined in willPay: included with status 0, the sender paid. */
  declined: number;
  sponsorPaid: bigint;
  senderPaid: bigint;
  /** What the sponsor's approvals reserved against its budgets (events only; null when unknown). */
  reserved: bigint | null;
}

export interface SpendReport {
  sponsor: Address;
  senders: SenderSpend[];
  blocks: { block: bigint; owed: bigint; observedDebit: bigint; verdict: string }[];
  totals: { txs: number; sponsorPaid: bigint; senderPaid: bigint; mismatches: number };
  /** Hashes given that this sponsor did not pay for (another payer, or not sponsored). */
  ignored: Hex[];
  /** False when the hashes came from Sponsored events: a decline emits none, so declines were not looked at. */
  declinesVisible: boolean;
}

export async function spendReport(rpc: RpcClient, registry: Address, sponsor: Address, hashes: Hex[], reserved?: Map<string, bigint>, opts: { declinesVisible?: boolean } = {}): Promise<SpendReport> {
  const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const unique = [...new Map(hashes.map((x) => [x.toLowerCase(), x])).values()];
  const r = unique.length ? await reconcile(rpc, registry, unique) : { txs: [], blocks: [], senders: [] };
  const mine = r.txs.filter((t) => t.sponsored && eq(t.payer, sponsor));
  const ignored = r.txs.filter((t) => !(t.sponsored && eq(t.payer, sponsor))).map((t) => t.hash);
  const by = new Map<string, SenderSpend>();
  for (const t of mine) {
    const k = t.sender.toLowerCase();
    if (!by.has(k)) by.set(k, { sender: t.sender, sponsored: 0, appReverts: 0, declined: 0, sponsorPaid: 0n, senderPaid: 0n, reserved: null });
    const s = by.get(k)!;
    if (t.declined) {
      s.declined++;
      s.senderPaid += t.fee;
    } else {
      if (t.status === 'success') s.sponsored++;
      else s.appReverts++;
      s.sponsorPaid += t.fee;
    }
    const res = reserved?.get(t.hash.toLowerCase());
    if (res !== undefined) s.reserved = (s.reserved ?? 0n) + res;
  }
  const blocks = r.blocks
    .filter((b) => eq(b.payer, sponsor))
    .map((b) => ({ block: b.block, owed: b.owed, observedDebit: b.observedDebit, verdict: b.verdict }));
  const senders = [...by.values()];
  return {
    sponsor,
    senders,
    blocks,
    totals: {
      txs: mine.length,
      sponsorPaid: senders.reduce((a, s) => a + s.sponsorPaid, 0n),
      senderPaid: senders.reduce((a, s) => a + s.senderPaid, 0n),
      mismatches: blocks.filter((b) => b.verdict === 'mismatch').length,
    },
    ignored,
    declinesVisible: opts.declinesVisible ?? true,
  };
}

export function renderReport(r: SpendReport, format: 'table' | 'json' | 'csv'): string {
  if (format === 'json') return JSON.stringify(r, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2);
  if (format === 'csv') {
    const rows = ['sender,sponsored,app_reverts,declined,sponsor_paid_wei,sender_paid_wei,reserved_wei'];
    for (const s of r.senders) rows.push([s.sender, s.sponsored, s.appReverts, s.declined, s.sponsorPaid, s.senderPaid, s.reserved ?? ''].join(','));
    return rows.join('\n') + '\n';
  }
  const declines = r.declinesVisible
    ? `senders paid ${r.totals.senderPaid} wei for declined requests.`
    : 'declined requests emit no event, so this event search does not see them: use --scan or pass their hashes.';
  const out = [`Spend report for sponsor ${r.sponsor}: ${r.totals.txs} transactions, sponsor paid ${r.totals.sponsorPaid} wei; ${declines}`, ''];
  for (const s of r.senders) {
    out.push(
      `${s.sender}: ${s.sponsored} sponsored, ${s.appReverts} app reverts (charged to the sponsor), ${s.declined} declined (sender paid); ` +
        `sponsor paid ${s.sponsorPaid} wei, sender paid ${s.senderPaid} wei${s.reserved !== null ? `, reserved ${s.reserved} wei` : ''}`,
    );
  }
  if (r.blocks.length) out.push('', 'Vault settlement per block:');
  for (const b of r.blocks) out.push(`  block ${b.block}: owed ${b.owed} wei, vault debit ${b.observedDebit} wei, ${b.verdict}`);
  if (r.ignored.length) out.push('', `Not paid by this sponsor (ignored): ${r.ignored.join(', ')}`);
  return out.join('\n');
}
