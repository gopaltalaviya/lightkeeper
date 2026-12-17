/**
 * Deploys and configures a QuotaSponsor: the sponsor that follows the Atlantic `willPay` rules (declines
 * with `false`, no block clock, writes only the sender's quota slot). Each step is skipped when the chain
 * already has the wanted state, so a failed run is resumed by passing `sponsor`.
 *
 * Steps: deploy; `setRule` for the app call; `setQuota` per sender (compare-and-set, so a re-run cannot
 * restore spent quota); `setRegistryMaxGasPrice`; optionally `fund`.
 */
import { createPublicClient, createWalletClient, custom, parseAbiItem, toFunctionSelector, type Address, type Chain, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadArtifact } from './deploy.ts';
import { checkResume, deploySend } from './deploy-record.ts';
import type { RawRequest } from './rpc.ts';

export { keepHashes, requireSameSponsor, sentIn } from './deploy-record.ts';

export interface QuotaPlan {
  registry: Address;
  /** Resume an earlier deployment. */
  sponsor?: Address;
  app: Address;
  /** e.g. "function run(uint256 input)" */
  call: string;
  maxGas: bigint;
  /** The sponsor's fee cap, and the vault max gas price (they are kept equal). */
  feeCap: bigint;
  quotas: { sender: Address; calls: number; wei: bigint }[];
  fund: bigint;
  /** Fees for the deployer's own transactions. Default: maxFee = feeCap, tip 0. */
  txMaxFee?: bigint;
  txTip?: bigint;
}

export interface QuotaResult {
  sponsor: Address;
  owner: Address;
  steps: { step: string; tx?: Hex; skipped?: true }[];
  /** Only while a step is under way: the transaction that was sent and has no receipt yet. */
  sent?: { step: string; tx: Hex };
  /** The transaction an interrupted run was waiting for, when it turned out to have reverted. */
  reverted?: Hex;
}

export async function deployQuotaSponsor(
  req: RawRequest,
  key: Hex,
  plan: QuotaPlan,
  opts: { root?: string; log?: (s: string) => void; expectedChainId?: bigint; onProgress?: (p: Partial<QuotaResult>) => void; /** From `sentIn`, when resuming. */ sent?: Hex } = {},
): Promise<QuotaResult> {
  const log = opts.log ?? (() => {});
  let current = 'deploy QuotaSponsor'; // the step being sent
  const send = deploySend(req, (tx) => opts.onProgress?.({ sponsor, owner: account.address, steps: [...steps], ...reverted, sent: { step: current, tx } }));
  const transport = custom({ request: ({ method, params }) => send(method, params as unknown[]) }, { retryCount: 0 });
  const chainId = BigInt((await req('eth_chainId', [])) as string);
  if (opts.expectedChainId !== undefined && chainId !== opts.expectedChainId) {
    throw new Error(`the RPC is on chain id ${chainId}, expected ${opts.expectedChainId}; refusing to deploy`);
  }
  // Everything that can be checked without sending is checked first.
  const item = parseAbiItem(plan.call);
  if (item.type !== 'function') throw new Error(`call must be a function signature, got "${plan.call}"`);
  const selector = toFunctionSelector(item);
  if (plan.maxGas <= 0n || plan.maxGas >= 2n ** 64n) throw new Error(`maxGas must be between 1 and 2^64-1, got ${plan.maxGas}`);
  if (plan.feeCap <= 0n || plan.feeCap >= 2n ** 64n) throw new Error(`feeCap must be between 1 and 2^64-1, got ${plan.feeCap}`);
  for (const q of plan.quotas) {
    if (!Number.isInteger(q.calls) || q.calls < 0 || q.calls >= 2 ** 32) throw new Error(`calls for ${q.sender} must fit uint32`);
    if (q.wei < 0n || q.wei >= 2n ** 128n) throw new Error(`wei for ${q.sender} must fit uint128`);
  }
  const senders = plan.quotas.map((q) => q.sender.toLowerCase());
  const twice = senders.find((s, i) => senders.indexOf(s) !== i);
  if (twice) throw new Error(`${twice} is listed twice in the quotas; give each sender once`);
  const chain: Chain = { id: Number(chainId), name: `chain-${chainId}`, nativeCurrency: { name: 'PROS', symbol: 'PROS', decimals: 18 }, rpcUrls: { default: { http: [] } } };
  const account = privateKeyToAccount(key);
  const pub = createPublicClient({ chain, transport });
  const wallet = createWalletClient({ account, chain, transport });
  const fees = { maxFeePerGas: plan.txMaxFee ?? plan.feeCap, maxPriorityFeePerGas: plan.txTip ?? 0n };
  const art = loadArtifact(opts.root ?? '.', 'QuotaSponsor.sol', 'QuotaSponsor');
  const appCode = await pub.getCode({ address: plan.app });
  if (!appCode || appCode === '0x') throw new Error(`no contract at ${plan.app} (the app)`);

  const old = await checkResume(req, account.address, { sent: opts.sent, sponsor: plan.sponsor, log });
  const reverted = old ? { reverted: old } : {};

  const steps: QuotaResult['steps'] = [];
  let sponsor = plan.sponsor;
  const progress = () => opts.onProgress?.({ sponsor, owner: account.address, steps: [...steps], ...reverted });
  const wait = async (step: string, hash: Hex) => {
    log(`${step}: sent ${hash}`);
    opts.onProgress?.({ sponsor, owner: account.address, steps: [...steps], ...reverted, sent: { step, tx: hash } }); // recorded even if the wait below fails
    const rc = await pub.waitForTransactionReceipt({ hash });
    if (rc.status !== 'success') throw new Error(`${step}: tx ${hash} reverted`);
    steps.push({ step, tx: hash });
    log(`${step}: ${hash} (gas ${rc.gasUsed})`);
    progress();
    return rc;
  };
  const skip = (step: string) => {
    steps.push({ step, skipped: true });
    log(`${step}: already set`);
    progress();
  };

  if (!sponsor) {
    const hash = await wallet.deployContract({ abi: art.abi, bytecode: art.bytecode, args: [plan.registry, account.address, plan.feeCap], ...fees });
    sponsor = (await wait('deploy QuotaSponsor', hash)).contractAddress as Address;
    log(`  sponsor ${sponsor}`);
  } else {
    const code = await pub.getCode({ address: sponsor });
    if (!code || code === '0x') throw new Error(`no contract at ${sponsor}`);
    skip('deploy QuotaSponsor');
  }
  const read = (functionName: string, args: unknown[] = []) => pub.readContract({ address: sponsor!, abi: art.abi, functionName, args } as never) as Promise<unknown>;
  const write = async (step: string, functionName: string, args: unknown[], value = 0n) => {
    current = step;
    return wait(step, await wallet.writeContract({ address: sponsor!, abi: art.abi, functionName, args, value, ...fees } as never));
  };

  const owner = (await read('owner')) as Address;
  if (owner.toLowerCase() !== account.address.toLowerCase()) throw new Error(`the sponsor's owner is ${owner}, not the deployer key ${account.address}`);
  if (((await read('registry')) as Address).toLowerCase() !== plan.registry.toLowerCase()) throw new Error('the sponsor points at another registry');
  if ((await read('maxFeePerGas')) as bigint !== plan.feeCap) {
    // Raise the cap before the vault price; lower it after (setMaxFeePerGas refuses a cap under the vault price).
    if ((await read('maxFeePerGas')) as bigint < plan.feeCap) await write('setMaxFeePerGas', 'setMaxFeePerGas', [plan.feeCap]);
  }

  const [enabled, maxGas] = (await read('rules', [plan.app, selector])) as [boolean, bigint];
  if (enabled && maxGas === plan.maxGas) skip(`setRule ${plan.app} ${selector}`);
  else await write(`setRule ${plan.app} ${selector}`, 'setRule', [plan.app, selector, true, plan.maxGas]);

  for (const q of plan.quotas) {
    const [calls, wei, version] = (await read('quotas', [q.sender])) as [number, bigint, bigint];
    // Skip once granted: re-running after the sender spent must not top the quota back up.
    if (version > 0n) skip(`setQuota ${q.sender} (granted; ${calls} calls, ${wei} wei left)`);
    else await write(`setQuota ${q.sender}`, 'setQuota', [q.sender, { callsLeft: calls, weiLeft: wei, version }, q.calls, q.wei]);
  }

  const registryAbi = [parseAbiItem('function maxGasPriceOf(address) view returns (uint256)')] as const;
  const vaultPrice = await pub.readContract({ address: plan.registry, abi: registryAbi, functionName: 'maxGasPriceOf', args: [sponsor] });
  if (vaultPrice === plan.feeCap) skip('setRegistryMaxGasPrice');
  else await write('setRegistryMaxGasPrice', 'setRegistryMaxGasPrice', [plan.feeCap]);
  if ((await read('maxFeePerGas')) as bigint > plan.feeCap) await write('setMaxFeePerGas', 'setMaxFeePerGas', [plan.feeCap]);

  if (plan.fund > 0n) {
    // A re-run must not lock the amount twice: fund only up to the planned balance.
    const lockedAbi = [parseAbiItem('function lockedBalanceOf(address) view returns (uint256)')] as const;
    const locked = await pub.readContract({ address: plan.registry, abi: lockedAbi, functionName: 'lockedBalanceOf', args: [sponsor] });
    if (locked >= plan.fund) skip('fund');
    else await write('fund', 'fund', [], plan.fund - locked);
  }
  return { sponsor, owner: account.address, steps, ...reverted };
}
