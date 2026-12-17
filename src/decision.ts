/**
 * A sponsor's own explanation of its decision. `willPay` answers only true or false; a sponsor that
 * also exposes a read-only preview says which rule decided. Two previews are understood:
 * - `checkPayment(PaymentContext)` (the challenge's ChallengeSponsor): the decision, how much budget the
 *   call reserves and how much the sender has left;
 * - `explain(PaymentContext)` (QuotaSponsor): the reason and the worst-case cost of the call.
 * A sponsor without either is simply not explained: nothing here is guessed.
 */
import { decodeFunctionResult, encodeFunctionData, parseAbi, type Hex } from 'viem';

export const decisionAbi = parseAbi([
  'struct Call { address to; uint256 value; bytes data; }',
  'struct PaymentContext { uint256 chainId; address sender; uint64 nonce; uint64 gasLimit; uint256 maxFeePerGas; uint256 maxPriorityFeePerGas; Call[] calls; bytes payerData; }',
  'function checkPayment(PaymentContext ctx) view returns (uint8 decision, uint256 reserveWei, uint256 remainingWei)',
  'function explain(PaymentContext ctx) view returns (uint8 reason, uint256 worstCaseWei)',
]);

type Label = { name: string; help: string };

/**
 * Decision codes of ChallengeSponsor, in enum order. Code 0 is the only approval. Another sponsor that
 * exposes the same view with a different enum would be named by these labels; only "approved or not"
 * (code 0) and the two amounts are independent of the enum.
 */
export const DECISIONS: readonly Label[] = [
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

/** QuotaSponsor's `Reason` enum, in enum order. Code 0 (Ok) is the only approval. */
export const QUOTA_REASONS: readonly Label[] = [
  { name: 'Ok', help: 'the sponsor pays for this call' },
  { name: 'Paused', help: 'the sponsor is paused' },
  { name: 'NotSender', help: 'the caller is not the sender named in the request' },
  { name: 'WrongChain', help: 'the chain id is not the one the sponsor serves' },
  { name: 'NotOneCall', help: 'the request must contain exactly one call' },
  { name: 'ValueNotZero', help: 'the call attaches value; the sponsor only pays for calls with value 0' },
  { name: 'NoSelector', help: 'the call data is shorter than a function selector' },
  { name: 'TargetNotAllowed', help: 'the sponsor does not pay for this target and function' },
  { name: 'GasCapExceeded', help: "the gas limit is above the sponsor's cap for this function" },
  { name: 'FeeCapExceeded', help: "the max fee per gas is above the sponsor's cap" },
  { name: 'NoCallsLeft', help: 'the sender has no sponsored calls left' },
  { name: 'NoWeiLeft', help: "the sender's remaining gas allowance is below this call's worst-case cost" },
];

export type DecisionSource = 'checkPayment' | 'explain';

export interface SponsorDecision {
  code: number;
  name: string;
  approved: boolean;
  help: string;
  /** Which sponsor view gave this decision. */
  source: DecisionSource;
  /** What this call reserves (checkPayment) or costs at worst (explain); 0 when the decision came before the budget rule. */
  reserveWei: bigint;
  /** The sender's budget before this call; only checkPayment reports it. */
  remainingWei?: bigint;
}

type Ctx = Parameters<typeof encodeFunctionData<typeof decisionAbi, 'checkPayment'>>[0]['args'][0];

export const encodeCheckPayment = (ctx: Ctx): Hex => encodeFunctionData({ abi: decisionAbi, functionName: 'checkPayment', args: [ctx] });
export const encodeExplain = (ctx: Ctx): Hex => encodeFunctionData({ abi: decisionAbi, functionName: 'explain', args: [ctx] });

const label = (labels: readonly Label[], code: number) => {
  const known = labels[code];
  return { code, name: known?.name ?? `decision ${code}`, approved: code === 0, help: known?.help ?? 'not a known decision code' };
};

/** Reads a `checkPayment` reply. Anything that is not exactly (uint8, uint256, uint256) is not a decision. */
export function decodeCheckPayment(data: Hex | undefined): SponsorDecision | undefined {
  if (!data || data.length !== 2 + 3 * 64) return undefined;
  try {
    const [code, reserveWei, remainingWei] = decodeFunctionResult({ abi: decisionAbi, functionName: 'checkPayment', data });
    return { ...label(DECISIONS, code), source: 'checkPayment', reserveWei, remainingWei };
  } catch {
    return undefined;
  }
}

/** Reads an `explain` reply. Anything that is not exactly (uint8, uint256) is not a decision. */
export function decodeExplain(data: Hex | undefined): SponsorDecision | undefined {
  if (!data || data.length !== 2 + 2 * 64) return undefined;
  try {
    const [code, worstCaseWei] = decodeFunctionResult({ abi: decisionAbi, functionName: 'explain', data });
    return { ...label(QUOTA_REASONS, code), source: 'explain', reserveWei: worstCaseWei };
  } catch {
    return undefined;
  }
}

/**
 * The sponsor's decision preview for `ctx`: `checkPayment` first, then `explain` only when checkPayment
 * gives no decision. `call` performs the eth_call to the sponsor and returns its data; a call that throws
 * (no such view, a revert) counts as no answer. Undefined when neither view answers.
 */
export async function previewDecision(ctx: Ctx, call: (data: Hex) => Promise<Hex | undefined>): Promise<SponsorDecision | undefined> {
  const ask = async (data: Hex, decode: (d: Hex | undefined) => SponsorDecision | undefined) => {
    try {
      return decode(await call(data));
    } catch {
      return undefined;
    }
  };
  return (await ask(encodeCheckPayment(ctx), decodeCheckPayment)) ?? (await ask(encodeExplain(ctx), decodeExplain));
}

export const decisionText = (d: SponsorDecision): string => `${d.name}: ${d.help}`;
