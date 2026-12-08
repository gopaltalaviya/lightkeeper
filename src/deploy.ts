/**
 * Deploys and configures a GuardedSponsor, step by step, recording every tx. Each step is skipped when
 * the chain already has the wanted state, so a failed run can simply be re-run with `guard` set.
 *
 * Order matters on Pharos: a new vault has max_gasprice P = 0 and the node admits a sponsored tx only if
 * max_fee_per_gas <= P, so P is set before funding; funding locks PHRS in the SponsorRegistry.
 */
import { readFileSync } from 'node:fs';
import {
  createPublicClient,
  createWalletClient,
  custom,
  parseAbi,
  toFunctionSelector,
  type Abi,
  type Address,
  type Chain,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { RawRequest } from './rpc.ts';

export interface GuardLimits {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  periodSeconds: number;
  maxCallsPerPeriod: number;
  maxWeiPerPeriod: bigint;
  cooldownBlocks: number;
  poolWeiPerPeriod: bigint;
}

export interface DeployPlan {
  registry: Address;
  /** Reuse an existing guard (resume) instead of deploying a new one. */
  guard?: Address;
  /** Allowed call: target and function signature, e.g. "function store(uint256 x)". */
  app: Address;
  call: string;
  maxGas: bigint;
  allow: Address[];
  limits: GuardLimits;
  /** Vault max_gasprice P; must be >= the base fee for anything to be admitted. */
  vaultMaxGasPrice: bigint;
  /** Wei to lock in the vault through fund(); 0 skips funding. */
  fund: bigint;
  voucherSigner?: Address;
}

export interface DeployResult {
  guard: Address;
  owner: Address;
  steps: { step: string; tx?: Hex; skipped?: boolean }[];
}

/** Sensible defaults: P = maxFee = 1 gwei (Pharos Atlantic's fixed base fee) keeps the vault floor low. */
export function defaultLimits(maxGas: bigint, maxFee = 1_000_000_000n): GuardLimits {
  const perSender = 20n * maxGas * maxFee;
  return {
    maxFeePerGas: maxFee,
    maxPriorityFeePerGas: 0n,
    periodSeconds: 86_400,
    maxCallsPerPeriod: 20,
    maxWeiPerPeriod: perSender,
    cooldownBlocks: 0,
    poolWeiPerPeriod: 5n * perSender,
  };
}

export function loadArtifact(root: string, file: string, name: string): { abi: Abi; bytecode: Hex } {
  const j = JSON.parse(readFileSync(`${root}/contracts/out/${file}/${name}.json`, 'utf8'));
  return { abi: j.abi as Abi, bytecode: j.bytecode.object as Hex };
}

export async function deployGuard(
  req: RawRequest,
  key: Hex,
  plan: DeployPlan,
  opts: { root?: string; log?: (s: string) => void; expectedChainId?: bigint } = {},
): Promise<DeployResult> {
  const log = opts.log ?? (() => {});
  const root = opts.root ?? '.';
  const transport = custom({ request: ({ method, params }) => req(method, params as unknown[]) });
  const chainId = BigInt((await req('eth_chainId', [])) as string);
  if (opts.expectedChainId !== undefined && chainId !== opts.expectedChainId) {
    throw new Error(`the RPC is on chain id ${chainId}, expected ${opts.expectedChainId}; refusing to deploy`);
  }
  if (plan.limits.maxWeiPerPeriod > plan.limits.poolWeiPerPeriod || plan.limits.maxPriorityFeePerGas > plan.limits.maxFeePerGas) {
    throw new Error('limits: per-sender budget must be <= pool budget, and tip cap <= fee cap');
  }
  if (plan.vaultMaxGasPrice < plan.limits.maxFeePerGas) {
    log(`note: vault max_gasprice ${plan.vaultMaxGasPrice} is below the guard's fee cap ${plan.limits.maxFeePerGas}; txs above it are refused by the node`);
  }
  const chain: Chain = { id: Number(chainId), name: `chain-${chainId}`, nativeCurrency: { name: 'PHRS', symbol: 'PHRS', decimals: 18 }, rpcUrls: { default: { http: [] } } };
  const account = privateKeyToAccount(key);
  const pub = createPublicClient({ chain, transport });
  const wallet = createWalletClient({ account, chain, transport });
  const guardArt = loadArtifact(root, 'GuardedSponsor.sol', 'GuardedSponsor');
  const steps: DeployResult['steps'] = [];

  const wait = async (step: string, hash: Hex) => {
    const rc = await pub.waitForTransactionReceipt({ hash });
    if (rc.status !== 'success') throw new Error(`${step}: tx ${hash} reverted`);
    steps.push({ step, tx: hash });
    log(`${step}: ${hash}`);
    return rc;
  };

  let guard = plan.guard;
  if (!guard) {
    const hash = await wallet.deployContract({ abi: guardArt.abi, bytecode: guardArt.bytecode, args: [plan.registry, account.address, plan.limits] });
    guard = (await wait('deploy GuardedSponsor', hash)).contractAddress as Address;
  } else {
    const code = await pub.getCode({ address: guard });
    if (!code || code === '0x') throw new Error(`no contract at ${guard}`);
    steps.push({ step: 'deploy GuardedSponsor', skipped: true });
  }
  const read = (functionName: string, args: unknown[] = []) => pub.readContract({ address: guard!, abi: guardArt.abi, functionName, args } as never) as Promise<unknown>;
  const owner = (await read('owner')) as Address;
  if (owner.toLowerCase() !== account.address.toLowerCase()) throw new Error(`the guard's owner is ${owner}, not the deployer key ${account.address}`);
  const write = async (step: string, functionName: string, args: unknown[], value = 0n) => {
    const hash = await wallet.writeContract({ address: guard!, abi: guardArt.abi, functionName, args, value } as never);
    await wait(step, hash);
  };
  const skip = (step: string) => {
    steps.push({ step, skipped: true });
    log(`${step}: already set`);
  };

  const selector = toFunctionSelector(plan.call);
  const rule = (await read('rules', [plan.app, selector])) as readonly [boolean, bigint, bigint];
  if (rule[0] && rule[1] === plan.maxGas && rule[2] === 0n) skip('setRule');
  else await write('setRule', 'setRule', [plan.app, selector, true, plan.maxGas, 0n]);

  for (const a of plan.allow) {
    if ((await read('allowlisted', [a])) as boolean) skip(`setAllowlisted ${a}`);
    else await write(`setAllowlisted ${a}`, 'setAllowlisted', [a, true]);
  }
  if (plan.voucherSigner) {
    if (((await read('voucherSigner')) as Address).toLowerCase() === plan.voucherSigner.toLowerCase()) skip('setVoucherSigner');
    else await write('setVoucherSigner', 'setVoucherSigner', [plan.voucherSigner]);
  }

  const registryAbi = parseAbi(['function maxGasPriceOf(address) view returns (uint256)', 'function lockedBalanceOf(address) view returns (uint256)']);
  const p = await pub.readContract({ address: plan.registry, abi: registryAbi, functionName: 'maxGasPriceOf', args: [guard] });
  if (p === plan.vaultMaxGasPrice) skip('setRegistryMaxGasPrice');
  else {
    await write('setRegistryMaxGasPrice', 'setRegistryMaxGasPrice', [plan.vaultMaxGasPrice]);
    const after = await pub.readContract({ address: plan.registry, abi: registryAbi, functionName: 'maxGasPriceOf', args: [guard] });
    if (after !== plan.vaultMaxGasPrice) throw new Error(`registry reports max_gasprice ${after} after setting ${plan.vaultMaxGasPrice}`);
  }

  if (plan.fund > 0n) {
    const locked = await pub.readContract({ address: plan.registry, abi: registryAbi, functionName: 'lockedBalanceOf', args: [guard] });
    if (locked >= plan.fund) skip(`fund (locked ${locked})`);
    else await write(`fund ${plan.fund - locked}`, 'fund', [], plan.fund - locked);
  }
  return { guard, owner: account.address, steps };
}
