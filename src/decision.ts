/**
 * A sponsor's own explanation of its decision. `willPay` answers only true or false; a sponsor that
 * also exposes the read-only `checkPayment(PaymentContext)` (as the challenge's ChallengeSponsor does)
 * says which rule decided, how much budget the call reserves and how much the sender has left.
 * A sponsor without it is simply not explained: nothing here is guessed.
 */
import { decodeFunctionResult, encodeFunctionData, parseAbi, type Hex } from 'viem';

export const decisionAbi = parseAbi([
  'struct Call { address to; uint256 value; bytes data; }',
  'struct PaymentContext { uint256 chainId; address sender; uint64 nonce; uint64 gasLimit; uint256 maxFeePerGas; uint256 maxPriorityFeePerGas; Call[] calls; bytes payerData; }',
  'function checkPayment(PaymentContext ctx) view returns (uint8 decision, uint256 reserveWei, uint256 remainingWei)',
]);

/**
 * Decision codes of ChallengeSponsor, in enum order. Code 0 is the only approval. Another sponsor that
 * exposes the same view with a different enum would be named by these labels; only "approved or not"
 * (code 0) and the two amounts are independent of the enum.
 */
export const DECISIONS: readonly { name: string; help: string }[] = [
  { name: 'Approved', help: 'the sponsor pays for this call' },
  { name: 'Paused', help: 'the sponsor is paused' },
  { name: 'WrongChain', help: 'the chain id is not the one the sponsor serves' },
  { name: 'SenderMismatch', help: 'the caller is not the sender named in the request' },
  { name: 'NotSingleCall', help: 'the request must contain exactly one call' },
  { name: 'WrongTarget', help: "the call target is not the sponsor's allowed contract" },
  { name: 'NonZeroValue', help: 'the call attaches value; the sponsor only pays for calls with value 0' },
  { name: 'WrongSelector', help: "the function called is not the sponsor's allowed function" },
  { name: 'GasLimitTooHigh', help: "the gas limit is above the sponsor's per-transaction cap" },
  { name: 'InsufficientBudget', help: 'the sender has no budget, or less than gasLimit x maxFeePerGas' },
];

export interface SponsorDecision {
  code: number;
  name: string;
  approved: boolean;
  help: string;
  /** What this call reserves from the sender's budget (0 when the decision came before the budget rule). */
  reserveWei: bigint;
  /** The sender's budget before this call. */
  remainingWei: bigint;
}

type Ctx = Parameters<typeof encodeFunctionData<typeof decisionAbi, 'checkPayment'>>[0]['args'][0];

export const encodeCheckPayment = (ctx: Ctx): Hex => encodeFunctionData({ abi: decisionAbi, functionName: 'checkPayment', args: [ctx] });

/** Reads a `checkPayment` reply. Anything that is not exactly (uint8, uint256, uint256) is not a decision. */
export function decodeCheckPayment(data: Hex | undefined): SponsorDecision | undefined {
  if (!data || data.length !== 2 + 3 * 64) return undefined;
  try {
    const [code, reserveWei, remainingWei] = decodeFunctionResult({ abi: decisionAbi, functionName: 'checkPayment', data });
    const known = DECISIONS[code];
    return { code, name: known?.name ?? `decision ${code}`, approved: code === 0, help: known?.help ?? 'not a known decision code', reserveWei, remainingWei };
  } catch {
    return undefined;
  }
}

export const decisionText = (d: SponsorDecision): string => `${d.name}: ${d.help}`;
