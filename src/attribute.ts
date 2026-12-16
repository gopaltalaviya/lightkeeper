/**
 * Fee attribution and settlement reconciliation for sponsored transactions.
 *
 * Per the spec, a 0x53 receipt carries no payer field and the fee is settled per block from the
 * payer's SponsorRegistry locked balance: charged = min(owed, L_prev, L_final). This module rebuilds
 * the fee obligation of every tx from receipts and the raw tx body, then reconciles it against
 * sender balances and payer locked balances at block N-1 and N. Vault balance alone is not used as
 * evidence; every number comes from receipts, balances and the decoded tx.
 */
import { encodeFunctionData, type Address, type Hex } from 'viem';
import { registryAbi } from './abi.ts';
import { decodeSponsoredTx, recoverSender } from './tx.ts';

export interface RpcClient {
  request(args: { method: string; params: unknown[] }): Promise<unknown>;
}

export interface TxAttribution {
  hash: Hex;
  block: bigint;
  index: number;
  type: string;
  sender: Address;
  payer: Address;
  sponsored: boolean;
  status: 'success' | 'reverted';
  gasUsed: bigint;
  effectiveGasPrice: bigint;
  fee: bigint;
  value: bigint;
  /** Set by reconcile: the sponsor declined in willPay, so the tx was included with status 0 and the sender paid. */
  declined?: boolean;
}

export interface BlockReconciliation {
  block: bigint;
  payer: Address;
  /** The caller's transactions for this payer in this block. */
  txs: Hex[];
  /** Other senders' sponsored transactions charged to the same payer in this block. */
  otherTxs: Hex[];
  /** Total obligation of the payer in the block (all its sponsored txs, not just the caller's). */
  owed: bigint;
  ownOwed: bigint;
  lockedBefore: bigint;
  lockedAfter: bigint;
  /** lockedBefore - min(owed, lockedBefore): the post-settlement balance if the vault had no other write. */
  expectedPost: bigint;
  observedDebit: bigint;
  verdict: 'match' | 'shortfall' | 'vault-write-in-block' | 'mismatch';
}

export interface SenderCheck {
  sender: Address;
  block: bigint;
  balanceDelta: bigint;
  /** What the sender should have lost if the sponsor paid all gas: only `value` of successful txs. */
  expectedDelta: bigint;
  verdict: 'sender paid no gas' | 'sender paid gas' | 'sender paid gas (sponsorship not applied)' | 'sender paid the gas of the declined request only' | 'other activity';
}

const big = (h: unknown) => BigInt(h as string);
const hex = (n: bigint) => `0x${n.toString(16)}`;

export async function lockedAt(rpc: RpcClient, registry: Address, payer: Address, block: bigint): Promise<bigint> {
  const data = encodeFunctionData({ abi: registryAbi, functionName: 'lockedBalanceOf', args: [payer] });
  const r = await rpc.request({ method: 'eth_call', params: [{ to: registry, data }, hex(block)] });
  // "0x": no code at the registry address at that block (e.g. a window older than the deployment)
  return r === '0x' ? 0n : big(r);
}

type Json = Record<string, string | undefined>;

/** Sender and payer of a tx JSON object; decodes the raw 0x53 body when the RPC omits `payer`. */
async function parties(rpc: RpcClient, txj: Json): Promise<{ sender: Address; payer: Address; sponsored: boolean }> {
  const sender = txj.from as Address;
  if ((txj.type ?? '0x0') !== '0x53') return { sender, payer: sender, sponsored: false };
  if (txj.payer) return { sender, payer: txj.payer as Address, sponsored: true };
  let raw: Hex;
  try {
    raw = (await rpc.request({ method: 'eth_getRawTransactionByHash', params: [txj.hash] })) as Hex;
  } catch (e) {
    throw new Error(`${txj.hash}: the RPC returns no payer field and no raw transaction, so the payer cannot be read (${(e as Error).message})`);
  }
  const d = decodeSponsoredTx(raw);
  return { sender: sender ?? (await recoverSender(d)), payer: d.payer, sponsored: true };
}

function fromReceipt(hash: Hex, txj: Json, rc: Json, p: { sender: Address; payer: Address; sponsored: boolean }): TxAttribution {
  const gasUsed = big(rc.gasUsed);
  const effectiveGasPrice = big(rc.effectiveGasPrice);
  return {
    hash,
    block: big(rc.blockNumber),
    index: Number(big(rc.transactionIndex)),
    type: txj.type ?? '0x0',
    ...p,
    status: rc.status === '0x1' ? 'success' : 'reverted',
    gasUsed,
    effectiveGasPrice,
    fee: gasUsed * effectiveGasPrice,
    value: big(txj.value ?? '0x0'),
  };
}

export async function attributeTx(rpc: RpcClient, hash: Hex): Promise<TxAttribution> {
  const [txj, rc] = (await Promise.all([
    rpc.request({ method: 'eth_getTransactionByHash', params: [hash] }),
    rpc.request({ method: 'eth_getTransactionReceipt', params: [hash] }),
  ])) as [Json | null, Json | null];
  if (!txj || !rc) throw new Error(`${hash}: not included (a rejected sponsored tx has no receipt)`);
  return fromReceipt(hash, { hash, ...txj }, rc, await parties(rpc, { hash, ...txj }));
}

/** Every transaction of a block with its fee and parties (block receipts, or per-tx as a fallback). */
async function loadBlock(rpc: RpcClient, block: bigint): Promise<(TxAttribution & { to: Address | null })[]> {
  const blk = (await rpc.request({ method: 'eth_getBlockByNumber', params: [hex(block), true] })) as { transactions: Json[] } | null;
  if (!blk) throw new Error(`block ${block} not found`);
  let receipts: Json[] | null = null;
  try {
    receipts = (await rpc.request({ method: 'eth_getBlockReceipts', params: [hex(block)] })) as Json[] | null;
  } catch {
    receipts = null;
  }
  const byHash = new Map((receipts ?? []).map((r) => [String(r.transactionHash).toLowerCase(), r]));
  return Promise.all(
    blk.transactions.map(async (txj) => {
      const hash = txj.hash as Hex;
      const rc =
        byHash.get(hash.toLowerCase()) ??
        ((await rpc.request({ method: 'eth_getTransactionReceipt', params: [hash] })) as Json);
      return { ...fromReceipt(hash, txj, rc, await parties(rpc, txj)), to: (txj.to as Address | undefined) ?? null };
    }),
  );
}

/**
 * Hashes of the sponsored (0x53) transactions in `block` that name `payer`, in block order. Reads only the
 * block (and a raw tx where the RPC omits the payer field), no receipts: used to scan a range for a sponsor
 * that emits no events of its own.
 */
export async function sponsoredInBlock(rpc: RpcClient, block: bigint, payer: Address): Promise<Hex[]> {
  const blk = (await rpc.request({ method: 'eth_getBlockByNumber', params: [hex(block), true] })) as { transactions: Json[] } | null;
  if (!blk) throw new Error(`block ${block} not found`);
  const out: Hex[] = [];
  for (const txj of blk.transactions) {
    if ((txj.type ?? '0x0') !== '0x53') continue;
    const p = await parties(rpc, txj);
    if (p.payer.toLowerCase() === payer.toLowerCase()) out.push(txj.hash as Hex);
  }
  return out;
}

/** True when a SponsorRegistry log in `block` names `payer` (a lock, withdrawal or claim touched the vault). */
async function vaultWritten(rpc: RpcClient, registry: Address, payer: Address, block: bigint): Promise<boolean> {
  const logs = (await rpc.request({
    method: 'eth_getLogs',
    params: [{ address: registry, fromBlock: hex(block), toBlock: hex(block) }],
  })) as { topics?: string[]; data?: string }[];
  const needle = payer.slice(2).toLowerCase();
  return logs.some((l) => [...(l.topics ?? []), l.data ?? ''].some((t) => t.toLowerCase().includes(needle)));
}

export async function reconcile(
  rpc: RpcClient,
  registry: Address,
  hashes: Hex[],
): Promise<{ txs: TxAttribution[]; blocks: BlockReconciliation[]; senders: SenderCheck[] }> {
  const txs = (await Promise.all(hashes.map((h) => attributeTx(rpc, h)))).sort((a, b) =>
    a.block === b.block ? a.index - b.index : a.block < b.block ? -1 : 1,
  );
  const mine = new Set(txs.map((t) => t.hash.toLowerCase()));
  const blockCache = new Map<bigint, Promise<Awaited<ReturnType<typeof loadBlock>>>>();
  const blockTxs = (n: bigint) => {
    if (!blockCache.has(n)) blockCache.set(n, loadBlock(rpc, n));
    return blockCache.get(n)!;
  };
  const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const balCache = new Map<string, Promise<bigint>>();
  const balanceAt = (who: Address, n: bigint) => {
    const k = `${who.toLowerCase()}:${n}`;
    if (!balCache.has(k)) balCache.set(k, rpc.request({ method: 'eth_getBalance', params: [who, hex(n)] }).then(big));
    return balCache.get(k)!;
  };
  /** What a sender's balance moves by in a block if every sponsored tx is paid by its sponsor. */
  const baseDelta = (inBlock: Awaited<ReturnType<typeof loadBlock>>, sender: Address) =>
    inBlock.filter((t) => t.to && eq(t.to, sender) && t.status === 'success').reduce((a, t) => a + t.value, 0n) -
    inBlock.filter((t) => eq(t.sender, sender)).reduce((a, t) => a + (t.status === 'success' ? t.value : 0n) + (t.sponsored ? 0n : t.fee), 0n);
  /**
   * Sponsored txs of a block that the sponsor declined in willPay. Such a tx is still included with
   * status 0 and its SENDER pays the gas, so the payer owes nothing for it. Recognised when the
   * sender's balance fell by exactly the fees of its status-0 sponsored txs.
   */
  const declinedCache = new Map<bigint, Promise<Set<string>>>();
  const declinedIn = (n: bigint) => {
    if (!declinedCache.has(n)) {
      declinedCache.set(n, (async () => {
        const inBlock = await blockTxs(n);
        const out = new Set<string>();
        const failed = inBlock.filter((t) => t.sponsored && t.status === 'reverted');
        for (const sender of new Set(failed.map((t) => t.sender.toLowerCase() as Address))) {
          const own = failed.filter((t) => eq(t.sender, sender));
          const delta = (await balanceAt(sender, n)) - (await balanceAt(sender, n - 1n));
          // What the sender lost beyond its self-paid txs and transfers: the fees of the declined ones.
          const paid = baseDelta(inBlock, sender) - delta;
          if (paid <= 0n) continue;
          if (own.length > 12) {
            // too many to search: only the plain case, every failed tx declined
            if (own.reduce((a, t) => a + t.fee, 0n) === paid) for (const t of own) out.add(t.hash.toLowerCase());
            continue;
          }
          // (A balance change the block's transactions do not show, such as an internal transfer, could
          // make an unrelated set add up; the per-block payer settlement check then reports a mismatch.)
          // A sender can have both a decline and an app revert in one block. Accept a split only when
          // exactly one set of its failed txs adds up to what it paid; an ambiguous block marks none.
          const fits: number[] = [];
          for (let mask = 1; mask < 1 << own.length && fits.length < 2; mask++) {
            let sum = 0n;
            for (let i = 0; i < own.length; i++) if (mask & (1 << i)) sum += own[i].fee;
            if (sum === paid) fits.push(mask);
          }
          if (fits.length === 1) own.forEach((t, i) => { if (fits[0] & (1 << i)) out.add(t.hash.toLowerCase()); });
        }
        return out;
      })());
    }
    return declinedCache.get(n)!;
  };
  for (const t of txs) if ((await declinedIn(t.block)).has(t.hash.toLowerCase())) t.declined = true;

  // Payer settlement: the whole block's obligation for that payer, not just the caller's txs.
  const blocks: BlockReconciliation[] = [];
  const payerBlocks = new Map<string, { block: bigint; payer: Address }>();
  for (const t of txs.filter((t) => t.sponsored)) payerBlocks.set(`${t.block}:${t.payer.toLowerCase()}`, { block: t.block, payer: t.payer });
  for (const { block, payer } of payerBlocks.values()) {
    const declined = await declinedIn(block);
    const all = (await blockTxs(block)).filter((t) => t.sponsored && eq(t.payer, payer) && !declined.has(t.hash.toLowerCase()));
    const own = all.filter((t) => mine.has(t.hash.toLowerCase()));
    const [before, after, written] = await Promise.all([
      lockedAt(rpc, registry, payer, block - 1n),
      lockedAt(rpc, registry, payer, block),
      vaultWritten(rpc, registry, payer, block),
    ]);
    const owed = all.reduce((a, t) => a + t.fee, 0n);
    const charged = owed < before ? owed : before;
    const expectedPost = before - charged;
    const verdict: BlockReconciliation['verdict'] = written
      ? 'vault-write-in-block'
      : after === expectedPost
        ? charged === owed
          ? 'match'
          : 'shortfall'
        : 'mismatch';
    blocks.push({
      block,
      payer,
      txs: own.map((t) => t.hash),
      otherTxs: all.filter((t) => !mine.has(t.hash.toLowerCase())).map((t) => t.hash),
      owed,
      ownOwed: own.reduce((a, t) => a + t.fee, 0n),
      lockedBefore: before,
      lockedAfter: after,
      expectedPost,
      observedDebit: before - after,
      verdict,
    });
  }

  // Sender balances: every tx in the block that moves the sender's balance, not just the caller's.
  const senders: SenderCheck[] = [];
  const senderBlocks = new Map<string, { block: bigint; sender: Address }>();
  for (const t of txs) senderBlocks.set(`${t.block}:${t.sender.toLowerCase()}`, { block: t.block, sender: t.sender });
  for (const { block, sender } of senderBlocks.values()) {
    const inBlock = await blockTxs(block);
    const outgoing = inBlock.filter((t) => eq(t.sender, sender));
    const incoming = inBlock.filter((t) => t.to && eq(t.to, sender) && t.status === 'success');
    const [b0, b1] = await Promise.all([balanceAt(sender, block - 1n), balanceAt(sender, block)]);
    const balanceDelta = b1 - b0;
    const declined = await declinedIn(block);
    const declinedFees = outgoing.filter((t) => declined.has(t.hash.toLowerCase())).reduce((a, t) => a + t.fee, 0n);
    const expectedDelta = baseDelta(inBlock, sender) - declinedFees;
    if (declinedFees > 0n) {
      // "only" holds when every tx of the sender in the block is sponsored; with a self-paid tx too, it paid more
      senders.push({ sender, block, balanceDelta, expectedDelta, verdict: outgoing.every((t) => t.sponsored) ? 'sender paid the gas of the declined request only' : 'sender paid gas' });
      continue;
    }
    const allSponsored = outgoing.every((t) => t.sponsored);
    // If the sender also paid the gas of its sponsored-type txs, the sponsorship was not applied.
    const ifSenderPaidAll =
      incoming.reduce((a, t) => a + t.value, 0n) -
      outgoing.reduce((a, t) => a + (t.status === 'success' ? t.value : 0n) + t.fee, 0n);
    const verdict: SenderCheck['verdict'] =
      balanceDelta === expectedDelta
        ? allSponsored
          ? 'sender paid no gas'
          : 'sender paid gas'
        : outgoing.some((t) => t.sponsored) && balanceDelta === ifSenderPaidAll
          ? 'sender paid gas (sponsorship not applied)'
          : 'other activity';
    senders.push({ sender, block, balanceDelta, expectedDelta, verdict });
  }
  return { txs, blocks, senders };
}

const fmt = (wei: bigint) => `${wei} wei`;

export function renderMarkdown(r: Awaited<ReturnType<typeof reconcile>>, labels: Record<string, string> = {}): string {
  const L = (h: string) => labels[h.toLowerCase()] ?? '';
  const out: string[] = [];
  out.push('| Case | Tx | Block/idx | Type | Sender | Payer | Status | Gas used | Price | Fee |', '|---|---|---|---|---|---|---|---|---|---|');
  for (const t of r.txs) {
    out.push(
      `| ${L(t.hash)} | \`${t.hash}\` | ${t.block}/${t.index} | ${t.type} | \`${t.sender}\` | \`${t.payer}\` | ${t.declined ? 'declined: sender paid' : t.status} | ${t.gasUsed} | ${t.effectiveGasPrice} | ${fmt(t.fee)} |`,
    );
  }
  out.push('', '**Payer settlement per block** (locked balance at N-1 vs N, against Σ gasUsed × effectiveGasPrice)', '');
  out.push('| Block | Payer | Owed (ours + others) | Locked N-1 | Expected N | Locked N | Debit | Verdict |', '|---|---|---|---|---|---|---|---|');
  for (const b of r.blocks) {
    const others = b.otherTxs.length ? ` (${fmt(b.ownOwed)} ours + ${b.otherTxs.length} other sponsored tx${b.otherTxs.length > 1 ? 's' : ''})` : '';
    out.push(
      `| ${b.block} | \`${b.payer}\` | ${fmt(b.owed)}${others} | ${b.lockedBefore} | ${b.expectedPost} | ${b.lockedAfter} | ${fmt(b.observedDebit)} | ${b.verdict} |`,
    );
  }
  out.push('', '**Sender balances** (balance at N-1 vs N)', '');
  out.push('| Block | Sender | Δ balance | Expected Δ | Verdict |', '|---|---|---|---|---|');
  for (const s of r.senders) out.push(`| ${s.block} | \`${s.sender}\` | ${s.balanceDelta} | ${s.expectedDelta} | ${s.verdict} |`);
  return out.join('\n');
}
