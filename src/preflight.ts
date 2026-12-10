/**
 * Preflight guard for 0x53 sponsored transactions: run before broadcast to catch the failures that
 * either get the tx rejected (no receipt) or, worse, get it included and burn sponsor quota.
 */
import {
  decodeErrorResult,
  encodeFunctionData,
  type Abi,
  type Address,
  type Hex,
} from 'viem';
import { registryAbi, sponsorAbi } from './abi.ts';
import { decodeCheckPayment, decisionText, encodeCheckPayment, type SponsorDecision } from './decision.ts';
import { recoverPayer, type SponsoredTxFields } from './tx.ts';

export type Status = 'pass' | 'warn' | 'fail';
export interface Check {
  id: string;
  status: Status;
  detail: string;
}
export interface PreflightReport {
  ok: boolean;
  checks: Check[];
  estimatedBodyGas?: bigint;
  /** Execution gas of the payer's willPay call; the spec deducts it from the tx gasLimit. */
  estimatedWillPayGas?: bigint;
  /** body + payer_data/access-list intrinsic + willPay: the minimum gasLimit that can succeed. */
  requiredGas?: bigint;
  /** The payer's decoded rejection, when willPay reverted with a known custom error. */
  willPayError?: { name: string; args: readonly unknown[] };
  /** The sponsor's own checkPayment answer (rule, reservation, remaining budget), when it exposes one. */
  decision?: SponsorDecision;
}

/** The read-only RPC surface preflight needs (a viem PublicClient satisfies it). */
export interface PreflightClient {
  getCode(a: { address: Address }): Promise<Hex | undefined>;
  getBalance(a: { address: Address }): Promise<bigint>;
  getTransactionCount(a: { address: Address }): Promise<number>;
  getBlock(): Promise<{ baseFeePerGas: bigint | null }>;
  call(a: { account: Address; to: Address; data: Hex; value?: bigint }): Promise<{ data?: Hex }>;
  estimateGas(a: { account: Address; to?: Address; data: Hex; value: bigint }): Promise<bigint>;
}

export interface PreflightOptions {
  registry: Address;
  /** Extra ABIs used to decode sponsor revert reasons (e.g. GuardedSponsor errors). */
  errorAbis?: Abi[];
  /** Warn when gasLimit exceeds this multiple of the estimate (inflated reservations drain quota). */
  maxGasHeadroom?: number;
}

const U64 = (1n << 64n) - 1n;

export function paymentContext(tx: SponsoredTxFields, sender: Address) {
  return {
    chainId: tx.chainId,
    sender,
    nonce: tx.nonce,
    gasLimit: tx.gasLimit,
    maxFeePerGas: tx.maxFeePerGas,
    maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
    calls: [{ to: tx.to ?? '0x0000000000000000000000000000000000000000', value: tx.value, data: tx.data }],
    payerData: tx.payerData,
  } as const;
}

/** Calldata pricing: 4 gas per zero byte, 16 per non-zero byte. */
export function calldataGas(h: Hex): bigint {
  let g = 0n;
  for (let i = 2; i < h.length; i += 2) g += h.slice(i, i + 2) === '00' ? 4n : 16n;
  return g;
}

/**
 * Intrinsic gas of the envelope: 21000, calldata pricing over `data` and `payer_data`, the access
 * list (2400 per address, 1900 per storage key) and, for creation, 32000 plus 2 per initcode word.
 */
export function intrinsicGas(tx: SponsoredTxFields): bigint {
  let g = 21_000n + calldataGas(tx.data) + calldataGas(tx.payerData);
  for (const e of tx.accessList ?? []) g += 2_400n + 1_900n * BigInt(e.storageKeys.length);
  if (tx.to === null) {
    const bytes = BigInt((tx.data.length - 2) / 2);
    g += 32_000n + 2n * ((bytes + 31n) / 32n);
  }
  return g;
}

/** Finds the first hex revert payload anywhere along an error's `cause` chain (viem nests it). */
function revertData(e: unknown): Hex | undefined {
  let cur = e as { data?: unknown; cause?: unknown } | undefined;
  for (let depth = 0; cur && depth < 16; depth++) {
    const d = cur.data;
    if (typeof d === 'string' && d.startsWith('0x')) return d as Hex;
    if (d && typeof d === 'object' && typeof (d as { data?: unknown }).data === 'string') return (d as { data: Hex }).data;
    cur = cur.cause as typeof cur;
  }
  return undefined;
}

/**
 * True when the node answered (a revert, or any JSON-RPC error with a code). False for a transport
 * failure (timeout, 429, connection reset), which says nothing about what the chain would do.
 */
export function nodeAnswered(e: unknown): boolean {
  let cur = e as { code?: unknown; data?: unknown; message?: unknown; cause?: unknown } | undefined;
  for (let depth = 0; cur && depth < 16; depth++) {
    if (typeof cur.code === 'number') return true;
    if (typeof cur.data === 'string' && cur.data.startsWith('0x')) return true;
    if (typeof cur.message === 'string' && /revert|invalid opcode|out of gas|insufficient funds/i.test(cur.message)) return true;
    cur = cur.cause as typeof cur;
  }
  return false;
}

/** Decodes the revert as a custom error of one of `abis`, if it is one. */
export function decodeRevert(e: unknown, abis: Abi[]): { name: string; args: readonly unknown[] } | undefined {
  const data = revertData(e);
  if (!data || data.length < 10) return undefined;
  for (const abi of abis) {
    try {
      const d = decodeErrorResult({ abi, data });
      return { name: d.errorName, args: d.args ?? [] };
    } catch {
      /* try next */
    }
  }
  return undefined;
}

export function revertText(e: unknown, abis: Abi[]): string {
  const err = e as { shortMessage?: string; message?: string };
  const data = revertData(e);
  if (data && data.length >= 10) {
    for (const abi of abis) {
      try {
        const d = decodeErrorResult({ abi, data });
        return `${d.errorName}(${(d.args ?? []).map(String).join(', ')})`;
      } catch {
        /* try next */
      }
    }
    return `revert data ${data.slice(0, 10)}`;
  }
  return (err.shortMessage ?? err.message ?? String(e)).split('\n')[0];
}

export async function preflight(
  client: PreflightClient,
  tx: SponsoredTxFields,
  sender: Address,
  opts: PreflightOptions,
): Promise<PreflightReport> {
  const checks: Check[] = [];
  const add = (id: string, status: Status, detail: string) => checks.push({ id, status, detail });
  const abis = [...(opts.errorAbis ?? []), sponsorAbi as Abi];

  // 1. field bounds and fees
  const bad = (['chainId', 'nonce', 'maxPriorityFeePerGas', 'maxFeePerGas', 'gasLimit'] as const).filter((k) => tx[k] > U64);
  if (bad.length) add('fields', 'fail', `must fit uint64: ${bad.join(', ')}`);
  const block = await client.getBlock();
  const base = block.baseFeePerGas ?? 0n;
  if (tx.maxFeePerGas < tx.maxPriorityFeePerGas) add('fees', 'fail', 'maxFeePerGas < maxPriorityFeePerGas');
  else if (tx.maxFeePerGas < base) add('fees', 'fail', `maxFeePerGas ${tx.maxFeePerGas} below base fee ${base}`);
  else add('fees', 'pass', `base fee ${base}, effective price <= ${tx.maxFeePerGas}`);
  if (tx.maxPriorityFeePerGas > 0n)
    add('tip', 'warn', `priority fee ${tx.maxPriorityFeePerGas}/gas is paid by the sponsor to the block author`);

  // 2. sender activation and nonce
  const [nonce, bal] = await Promise.all([
    client.getTransactionCount({ address: sender }),
    client.getBalance({ address: sender }),
  ]);
  if (nonce === 0 && bal === 0n)
    add('activation', 'fail', 'sender has no on-chain footprint; Pharos rejects it (errcode 80004 INVALID_ACCOUNT_ADDRESS). Activate it once first.');
  else add('activation', 'pass', `nonce ${nonce}, balance ${bal}`);
  if (BigInt(nonce) !== tx.nonce) add('nonce', 'fail', `tx nonce ${tx.nonce} but account nonce is ${nonce}`);
  if (bal < tx.value) add('value', 'fail', `sender balance ${bal} cannot cover value ${tx.value} (value is never sponsored)`);

  // 3. payer vault funding
  const vaultCall = async (fn: 'lockedBalanceOf' | 'withdrawalOf' | 'maxGasPriceOf') => {
    const r = await client.call({
      account: sender,
      to: opts.registry,
      data: encodeFunctionData({ abi: registryAbi, functionName: fn, args: [tx.payer] }),
    });
    return r.data && r.data !== '0x' ? BigInt(r.data.slice(0, 66)) : 0n;
  };
  const [locked, pending] = await Promise.all([vaultCall('lockedBalanceOf'), vaultCall('withdrawalOf')]);
  if (locked === 0n) add('vault', 'fail', `payer ${tx.payer} has no locked balance in SponsorRegistry`);
  else if (pending !== 0n) add('vault', 'fail', `payer has a pending withdrawal (${pending}); spec requires 0`);
  else
    add(
      'vault',
      'pass',
      `locked ${locked} wei, no pending withdrawal (water level W = M*G*P is not verified: M and G are not exposed on-chain)`,
    );
  // admission requires max_fee_per_gas <= P, the vault's max_gasprice
  const maxGasPrice = await vaultCall('maxGasPriceOf').catch(() => undefined);
  if (maxGasPrice === undefined) add('vault-gasprice', 'warn', "could not read the vault's max_gasprice (maxGasPriceOf); not verified");
  else if (tx.maxFeePerGas > maxGasPrice)
    add('vault-gasprice', 'fail', `max_fee_per_gas ${tx.maxFeePerGas} is above the vault's max_gasprice ${maxGasPrice}; the node rejects it`);
  else add('vault-gasprice', 'pass', `max_fee_per_gas ${tx.maxFeePerGas} <= vault max_gasprice ${maxGasPrice}`);

  // 4. payer authorisation
  const code = await client.getCode({ address: tx.payer });
  const isContract = !!code && code !== '0x';
  let estimatedWillPayGas: bigint | undefined = isContract ? undefined : 0n;
  let willPayError: PreflightReport['willPayError'];
  let decision: SponsorDecision | undefined;
  if (!isContract) {
    try {
      const rec = await recoverPayer(tx, sender);
      add('payerAuth', rec.toLowerCase() === tx.payer.toLowerCase() ? 'pass' : 'fail', `EOA payer signature recovers ${rec}`);
    } catch (e) {
      add('payerAuth', 'fail', (e as Error).message);
    }
  } else {
    const wpData = encodeFunctionData({ abi: sponsorAbi, functionName: 'willPay', args: [paymentContext(tx, sender)] });
    let yes = false;
    // The sponsor's own explanation, when it has a checkPayment view. Optional: never a verdict by itself.
    try {
      decision = decodeCheckPayment((await client.call({ account: sender, to: tx.payer, data: encodeCheckPayment(paymentContext(tx, sender)) })).data);
    } catch {
      decision = undefined;
    }
    try {
      const r = await client.call({ account: sender, to: tx.payer, data: wpData });
      yes = r.data === `0x${'0'.repeat(63)}1`;
      const why = decision && !decision.approved ? `sponsor declines: ${decisionText(decision)}` : `sponsor returned ${r.data ?? '0x'} (must be exactly true)`;
      add('willPay', yes ? 'pass' : 'fail', yes ? 'sponsor would pay' : why);
      if (yes && decision?.approved && decision.reserveWei > 0n && decision.remainingWei >= decision.reserveWei) {
        const fits = decision.remainingWei / decision.reserveWei;
        add(
          'quota',
          fits <= 1n ? 'warn' : 'pass',
          `reserves ${decision.reserveWei} wei (gasLimit x maxFeePerGas) of the sender's budget of ${decision.remainingWei} wei: ${fits === 1n ? 'this is the last such call the budget allows' : `${fits} such calls fit`}; a lower gasLimit or maxFeePerGas reserves less`,
        );
      }
    } catch (e) {
      if (!nodeAnswered(e)) throw e; // a transport failure is not a policy verdict
      add('willPay', 'fail', `sponsor rejects: ${revertText(e, abis)}`);
      willPayError = decodeRevert(e, abis);
    }
    if (yes) {
      // The authorization call runs inside the tx and its gas comes out of gasLimit (spec, "Contract
      // payer authorization"). Measure it as a top-level call minus that call's own intrinsic gas.
      try {
        const est = await client.estimateGas({ account: sender, to: tx.payer, data: wpData, value: 0n });
        const exec = est - 21_000n - calldataGas(wpData);
        estimatedWillPayGas = exec > 0n ? exec : 0n;
      } catch {
        /* reported by the gas check below */
      }
    }
  }

  // 5. body simulation: an included revert still costs the payer and consumes quota
  let estimatedBodyGas: bigint | undefined;
  let requiredGas: bigint | undefined;
  const what = tx.to ? 'call' : 'contract creation';
  try {
    estimatedBodyGas = await client.estimateGas({ account: sender, ...(tx.to ? { to: tx.to } : {}), data: tx.data, value: tx.value });
    add('body', 'pass', `${what} simulates without revert`);
  } catch (e) {
    if (!nodeAnswered(e)) throw e;
    add('body', 'fail', `${what} would revert (${revertText(e, abis)}); if included, the sponsor is still charged`);
  }

  // 6. gas: eth_estimateGas already covers 21000, `data` and creation costs; the 0x53 envelope adds
  //    payer_data and access-list intrinsic gas, and the payer's willPay execution.
  if (estimatedBodyGas !== undefined) {
    const extra = intrinsicGas(tx) - intrinsicGas({ ...tx, payerData: '0x', accessList: [] });
    if (estimatedWillPayGas === undefined) {
      // Without the willPay cost the gasLimit cannot be shown to suffice; an out-of-gas body is still paid.
      add('gas', 'fail', `could not measure willPay gas; body ${estimatedBodyGas} + envelope ${extra} is only a lower bound`);
    } else {
      const need = estimatedBodyGas + extra + estimatedWillPayGas;
      requiredGas = need;
      const parts = `body ${estimatedBodyGas} + payer_data/access list ${extra} + willPay ${estimatedWillPayGas}`;
      if (tx.gasLimit < need) add('gas', 'fail', `gasLimit ${tx.gasLimit} below required ${need} (${parts}); it would run out of gas and the sponsor still pays`);
      else if (tx.gasLimit > need * BigInt(opts.maxGasHeadroom ?? 3))
        add('gas', 'warn', `gasLimit ${tx.gasLimit} is far above required ${need} (${parts}); reserves more sponsor budget than needed`);
      else add('gas', 'pass', `required ${need} (${parts}), limit ${tx.gasLimit}`);
    }
  }

  return { ok: !checks.some((c) => c.status === 'fail'), checks, estimatedBodyGas, estimatedWillPayGas, requiredGas, willPayError, ...(decision ? { decision } : {}) };
}
