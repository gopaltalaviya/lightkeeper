/**
 * Sponsor pool monitor: how long a sponsor's SponsorRegistry vault will last at the current burn rate.
 *
 * The burn rate is the vault's locked-balance drop over a window of blocks. A deposit inside the window
 * hides the real spend, so in that case the runway is reported as unknown instead of guessed. For a
 * GuardedSponsor, `Sponsored` events give the transaction count and so a per-transaction runway.
 * A pending withdrawal halts all sponsorship (the spec requires withdraw_pending_amount = 0).
 * `withdrawalOf` answers (amount, readyBlock) on Atlantic; an older one-word reply still gives the amount.
 */
import { encodeFunctionData, keccak256, toHex, type Address } from 'viem';
import { registryAbi } from './abi.ts';
import { lockedAt, type RpcClient } from './attribute.ts';

export const SPONSORED_TOPIC = keccak256(toHex('Sponsored(address,address,bytes4,uint8,uint256)'));

export type Health = 'ok' | 'warn' | 'critical';

export interface Thresholds {
  /** Warn below this many hours of runway. */
  warnHours?: number;
  /** Critical below this many hours of runway. */
  criticalHours?: number;
  /** Critical below this many sponsored transactions of runway (needs a tx count). */
  minTxs?: number;
}

export interface AssessInput extends Thresholds {
  locked: bigint;
  pending: bigint;
  /** First block the pending exit can be claimed in; null when the registry does not say. */
  readyBlock?: bigint | null;
  lockedThen: bigint;
  seconds: number;
  txCount?: number;
}

export interface Assessment {
  status: Health;
  reasons: string[];
  burned: bigint | null;
  burnPerHour: bigint | null;
  runwayHours: number | null;
  avgFee: bigint | null;
  runwayTxs: bigint | null;
}

const worst = (a: Health, b: Health): Health => (a === 'critical' || b === 'critical' ? 'critical' : a === 'warn' || b === 'warn' ? 'warn' : 'ok');

export function assess(i: AssessInput): Assessment {
  const warnHours = i.warnHours ?? 24;
  const criticalHours = i.criticalHours ?? 2;
  const minTxs = i.minTxs ?? 10;
  const reasons: string[] = [];
  let status: Health = 'ok';
  const flag = (s: Health, why: string) => {
    status = worst(status, s);
    reasons.push(why);
  };

  if (i.locked === 0n) flag('critical', 'vault is empty: no sponsored tx can be admitted');
  if (i.pending !== 0n) {
    flag('critical', `exit pending: ${i.pending} wei, claimable from block ${i.readyBlock ?? 'unknown'}; sponsorship is halted until the withdrawal is claimed`);
  }

  let burned: bigint | null = null;
  let burnPerHour: bigint | null = null;
  let runwayHours: number | null = null;
  let avgFee: bigint | null = null;
  let runwayTxs: bigint | null = null;

  if (i.lockedThen < i.locked) {
    reasons.push('a deposit landed in the window, so the burn rate cannot be isolated from the balance; runway unknown');
  } else if (i.seconds > 0) {
    burned = i.lockedThen - i.locked;
    burnPerHour = (burned * 3600n) / BigInt(i.seconds);
    if (burned === 0n) reasons.push('no spend in the window');
    else if (burnPerHour > 0n) {
      runwayHours = Number((i.locked * 1000n) / burnPerHour) / 1000;
      if (runwayHours < criticalHours) flag('critical', `runway ${runwayHours} h is under ${criticalHours} h`);
      else if (runwayHours < warnHours) flag('warn', `runway ${runwayHours} h is under ${warnHours} h`);
    }
    if (i.txCount && burned > 0n) {
      avgFee = burned / BigInt(i.txCount);
      if (avgFee > 0n) {
        runwayTxs = i.locked / avgFee;
        if (runwayTxs < BigInt(minTxs)) flag('critical', `only ~${runwayTxs} sponsored txs left (minimum ${minTxs})`);
      }
    }
  }
  return { status, reasons, burned, burnPerHour, runwayHours, avgFee, runwayTxs };
}

export interface SponsorHealth extends Assessment {
  sponsor: Address;
  fromBlock: bigint;
  toBlock: bigint;
  locked: bigint;
  pending: bigint;
  /** First block the pending exit can be claimed in; null if none is pending or the registry does not say. */
  readyBlock: bigint | null;
  txCount?: number;
}

/**
 * Decodes a `withdrawalOf` reply: two words (amount, readyBlock), or one word (amount only) from an
 * older registry. A short or empty reply is read as a quantity (empty means nothing pending).
 */
export function decodeWithdrawal(raw: string): { amount: bigint; readyBlock: bigint | null } {
  const hex = (raw || '0x').replace(/^0x/i, '');
  if (!/^[0-9a-f]*$/i.test(hex)) throw new Error(`withdrawalOf: not hex: ${raw}`);
  if (hex.length >= 128) return { amount: BigInt(`0x${hex.slice(0, 64)}`), readyBlock: BigInt(`0x${hex.slice(64, 128)}`) };
  return { amount: hex ? BigInt(`0x${hex.slice(0, 64)}`) : 0n, readyBlock: null };
}

/** Max block span per eth_getLogs request accepted by the Pharos Atlantic RPC. */
export const LOG_RANGE = 1000n;

/** Counts `Sponsored` events in [from, to], in RPC-sized chunks. Null if any chunk fails (never partial). */
async function countSponsored(rpc: RpcClient, sponsor: Address, from: bigint, to: bigint): Promise<number | null> {
  const hex = (n: bigint) => `0x${n.toString(16)}`;
  let n = 0;
  for (let a = from; a <= to; a += LOG_RANGE) {
    const b = a + LOG_RANGE - 1n < to ? a + LOG_RANGE - 1n : to;
    try {
      const logs = (await rpc.request({ method: 'eth_getLogs', params: [{ address: sponsor, topics: [SPONSORED_TOPIC], fromBlock: hex(a), toBlock: hex(b) }] })) as unknown[];
      n += logs.length;
    } catch {
      return null;
    }
  }
  return n;
}

export async function checkSponsor(
  rpc: RpcClient,
  registry: Address,
  sponsor: Address,
  opts: Thresholds & { windowBlocks?: number } = {},
): Promise<SponsorHealth> {
  const hex = (n: bigint) => `0x${n.toString(16)}`;
  const toBlock = BigInt((await rpc.request({ method: 'eth_blockNumber', params: [] })) as string);
  const span = BigInt(opts.windowBlocks ?? 600);
  const fromBlock = toBlock > span ? toBlock - span : 0n;
  const pendingCall = encodeFunctionData({ abi: registryAbi, functionName: 'withdrawalOf', args: [sponsor] });
  const [locked, lockedThen, pendingRaw, tTo, tFrom, logs] = await Promise.all([
    lockedAt(rpc, registry, sponsor, toBlock),
    lockedAt(rpc, registry, sponsor, fromBlock),
    rpc.request({ method: 'eth_call', params: [{ to: registry, data: pendingCall }, hex(toBlock)] }),
    rpc.request({ method: 'eth_getBlockByNumber', params: [hex(toBlock), false] }),
    rpc.request({ method: 'eth_getBlockByNumber', params: [hex(fromBlock), false] }),
    countSponsored(rpc, sponsor, fromBlock + 1n, toBlock),
  ]);
  const w = decodeWithdrawal(pendingRaw as string);
  const pending = w.amount;
  const readyBlock = pending === 0n ? null : w.readyBlock;
  const seconds = Number(BigInt((tTo as { timestamp: string }).timestamp) - BigInt((tFrom as { timestamp: string }).timestamp));
  const txCount = logs !== null && logs > 0 ? logs : undefined;
  return {
    sponsor,
    fromBlock,
    toBlock,
    locked,
    pending,
    readyBlock,
    txCount,
    ...assess({ locked, pending, readyBlock, lockedThen, seconds, txCount, ...opts }),
  };
}
