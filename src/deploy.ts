/**
 * Deploys and configures a GuardedSponsor, step by step, recording every tx. Each step is skipped when
 * the chain already has the wanted state, so a failed run can simply be re-run with `guard` set.
 *
 * Order matters on Pharos: a new vault has max_gasprice P = 0 and the node admits a sponsored tx only if
 * max_fee_per_gas <= P, so P is set before funding; funding locks PROS in the SponsorRegistry.
 */
import { readFileSync } from 'node:fs';
import {
  createPublicClient,
  createWalletClient,
  custom,
  parseAbi,
  parseAbiItem,
  toFunctionSelector,
  type Abi,
  type Address,
  type Chain,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { checkResume, deploySend, type DeployRecord, type DeployStep } from './deploy-record.ts';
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
  /** Allowed call: target and function signature, e.g. "function store(uint256 x)". "example" deploys StoreApp. */
  app: Address | 'example';
  call: string;
  maxGas: bigint;
  allow: Address[];
  limits: GuardLimits;
  /** Vault max_gasprice P; must be >= the base fee for anything to be admitted. */
  vaultMaxGasPrice: bigint;
  /** Wei to lock in the vault through fund(); 0 skips funding. */
  fund: bigint;
  voucherSigner?: Address;
  /** Accounts that must end with no role (the zero-quota account C): checked on-chain, also on resume. */
  noRole?: Address[];
  /** Micro-pool mode (limits from microPoolLimits): on resume, the pool and the allowlisted senders must be unused. */
  microPool?: boolean;
}

export interface DeployResult {
  guard: Address;
  app: Address;
  owner: Address;
  steps: DeployStep[];
  /** The transaction an interrupted run was waiting for, when it turned out to have reverted. */
  reverted?: Hex;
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

/**
 * Micro-pool mode, for the concurrency case (bonus boundary C): the shared pool holds exactly one reservation
 * at the gas cap and fee cap, for 30 days. Of two requests sent at the cap, at most one can be approved. The
 * pool counts wei, not calls: two requests that each reserve half the cap would both fit, so the race is sent
 * at the cap (proof config raceGas).
 */
export function microPoolLimits(maxGas: bigint, maxFee = 1_000_000_000n): GuardLimits {
  const one = maxGas * maxFee;
  return {
    maxFeePerGas: maxFee,
    maxPriorityFeePerGas: 0n,
    periodSeconds: 30 * 86_400,
    maxCallsPerPeriod: 1,
    maxWeiPerPeriod: one,
    cooldownBlocks: 0,
    poolWeiPerPeriod: one,
  };
}

export function loadArtifact(root: string, file: string, name: string): { abi: Abi; bytecode: Hex } {
  const j = JSON.parse(readFileSync(`${root}/contracts/out/${file}/${name}.json`, 'utf8'));
  return { abi: j.abi as Abi, bytecode: j.bytecode.object as Hex };
}

const DEPLOY_STEP = 'deploy GuardedSponsor';

export async function deployGuard(
  req: RawRequest,
  key: Hex,
  plan: DeployPlan,
  opts: {
    root?: string;
    log?: (s: string) => void;
    expectedChainId?: bigint;
    /** Called when a transaction is sent and after every step, with what exists so far, so a caller can save resume state as it goes. */
    onProgress?: (p: Partial<DeployResult> & Pick<DeployResult, 'owner' | 'steps'> & Pick<DeployRecord, 'sent'>) => void;
    /** The `sent` entry of the record, when resuming. */
    sent?: DeployRecord['sent'];
  } = {},
): Promise<DeployResult> {
  const log = opts.log ?? (() => {});
  const root = opts.root ?? '.';
  let current = ''; // the step being sent
  const send = deploySend(req, (tx) => opts.onProgress?.({ guard, app, owner: account.address, steps: [...steps], ...reverted, sent: { step: current, tx } }));
  const transport = custom({ request: ({ method, params }) => send(method, params as unknown[]) }, { retryCount: 0 });
  const chainId = BigInt((await req('eth_chainId', [])) as string);
  if (opts.expectedChainId !== undefined && chainId !== opts.expectedChainId) {
    throw new Error(`the RPC is on chain id ${chainId}, expected ${opts.expectedChainId}; refusing to deploy`);
  }
  if (plan.limits.maxWeiPerPeriod > plan.limits.poolWeiPerPeriod || plan.limits.maxPriorityFeePerGas > plan.limits.maxFeePerGas) {
    throw new Error('limits: per-sender budget must be <= pool budget, and tip cap <= fee cap');
  }
  // Everything that can be checked without sending is checked first, so a typo never costs a deployment.
  const item = parseAbiItem(plan.call);
  if (item.type !== 'function') throw new Error(`call must be a function signature, got "${plan.call}"`);
  const selector = toFunctionSelector(item);
  const lc = (a: Address) => a.toLowerCase();
  const clash = plan.allow.find((a) => (plan.noRole ?? []).some((n) => lc(n) === lc(a)));
  if (clash) throw new Error(`${clash} is both to be allowlisted and to have no role`);
  if (plan.maxGas <= 0n || plan.maxGas >= 2n ** 64n) throw new Error(`maxGas must be between 1 and 2^64-1, got ${plan.maxGas}`);
  if (plan.vaultMaxGasPrice > plan.limits.maxFeePerGas) {
    throw new Error(`vault max_gasprice ${plan.vaultMaxGasPrice} is above the guard's fee cap ${plan.limits.maxFeePerGas}; the guard refuses it`);
  }
  if (plan.vaultMaxGasPrice < plan.limits.maxFeePerGas) {
    log(`note: vault max_gasprice ${plan.vaultMaxGasPrice} is below the guard's fee cap ${plan.limits.maxFeePerGas}; txs above it are refused by the node`);
  }
  const chain: Chain = { id: Number(chainId), name: `chain-${chainId}`, nativeCurrency: { name: 'PROS', symbol: 'PROS', decimals: 18 }, rpcUrls: { default: { http: [] } } };
  const account = privateKeyToAccount(key);
  const pub = createPublicClient({ chain, transport });
  const wallet = createWalletClient({ account, chain, transport });
  const guardArt = loadArtifact(root, 'GuardedSponsor.sol', 'GuardedSponsor');
  const steps: DeployResult['steps'] = [];
  if (plan.app === 'example' && plan.guard) throw new Error('--app example deploys a new app: on resume (--guard), pass the app address from the first run');
  if (plan.app !== 'example') {
    const code = await pub.getCode({ address: plan.app });
    if (!code || code === '0x') throw new Error(`no contract at ${plan.app} (the app)`);
  }
  const old = await checkResume(req, account.address, { sent: opts.sent?.tx, sponsor: opts.sent?.step === DEPLOY_STEP ? plan.guard : undefined, log });
  const reverted = old ? { reverted: old } : {};
  let app: Address | undefined = plan.app === 'example' ? undefined : plan.app;
  let guard = plan.guard;
  const progress = () => opts.onProgress?.({ guard, app, owner: account.address, steps: [...steps], ...reverted });

  const wait = async (step: string, hash: Hex) => {
    log(`${step}: sent ${hash}`);
    opts.onProgress?.({ guard, app, owner: account.address, steps: [...steps], ...reverted, sent: { step, tx: hash } }); // recorded even if the wait below fails
    const rc = await pub.waitForTransactionReceipt({ hash });
    if (rc.status !== 'success') throw new Error(`${step}: tx ${hash} reverted`);
    steps.push({ step, tx: hash });
    log(`${step}: ${hash}`);
    if (rc.contractAddress) log(`  created ${rc.contractAddress}`);
    return rc;
  };

  if (!app) {
    const a = loadArtifact(root, 'StoreApp.sol', 'StoreApp');
    current = 'deploy StoreApp (example app)';
    app = (await wait(current, await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode }))).contractAddress as Address;
    progress();
  }

  if (!guard) {
    current = DEPLOY_STEP;
    const hash = await wallet.deployContract({ abi: guardArt.abi, bytecode: guardArt.bytecode, args: [plan.registry, account.address, plan.limits] });
    guard = (await wait(DEPLOY_STEP, hash)).contractAddress as Address;
  } else {
    const code = await pub.getCode({ address: guard });
    if (!code || code === '0x') throw new Error(`no contract at ${guard}`);
    steps.push({ step: DEPLOY_STEP, skipped: true });
  }
  progress();
  const read = (functionName: string, args: unknown[] = []) => pub.readContract({ address: guard!, abi: guardArt.abi, functionName, args } as never) as Promise<unknown>;
  const owner = (await read('owner')) as Address;
  if (owner.toLowerCase() !== account.address.toLowerCase()) throw new Error(`the guard's owner is ${owner}, not the deployer key ${account.address}`);
  const write = async (step: string, functionName: string, args: unknown[], value = 0n) => {
    current = step;
    const hash = await wallet.writeContract({ address: guard!, abi: guardArt.abi, functionName, args, value } as never);
    await wait(step, hash);
    progress();
  };
  const skip = (step: string) => {
    steps.push({ step, skipped: true });
    log(`${step}: already set`);
    progress();
  };

  // A micro-pool race needs a pool nobody has drawn on in the period: setLimits keeps budgets, pool use
  // and period starts, so a used pool or a racer that already called could not produce a winner.
  if (plan.guard && plan.microPool) {
    const now = (await pub.getBlock()).timestamp;
    const period = BigInt(plan.limits.periodSeconds);
    const [used, start] = (await Promise.all([read('poolWeiUsed'), read('poolPeriodStart')])) as [bigint, bigint];
    const busy: string[] = [];
    if (used > 0n && now < start + period) busy.push(`the pool has ${used} wei reserved`);
    for (const a of plan.allow) {
      const b = (await read('budgets', [a])) as readonly [bigint, number, bigint, bigint];
      if (b[1] > 0 && now < b[0] + period) busy.push(`${a} already made ${b[1]} call(s)`);
    }
    if (busy.length) throw new Error(`a micro-pool needs an unused pool for the whole period, but ${busy.join('; ')}: deploy a new guard for the race`);
  }

  // A new guard gets its limits in the constructor. On resume they may differ from the plan (e.g. --micro-pool).
  // Raising the fee cap goes first (the vault price must not exceed it); lowering it goes after the vault price,
  // so the node never admits a fee the guard would decline.
  let lowerLimitsLast = false;
  if (plan.guard) {
    const lim = (await read('limits')) as readonly [bigint, bigint, number, number, bigint, number, bigint];
    const want = plan.limits;
    const same =
      lim[0] === want.maxFeePerGas && lim[1] === want.maxPriorityFeePerGas && lim[2] === want.periodSeconds && lim[3] === want.maxCallsPerPeriod &&
      lim[4] === want.maxWeiPerPeriod && lim[5] === want.cooldownBlocks && lim[6] === want.poolWeiPerPeriod;
    if (same) skip('setLimits');
    else if (want.maxFeePerGas < lim[0]) lowerLimitsLast = true;
    else await write('setLimits', 'setLimits', [want]);
  }

  const rule = (await read('rules', [app, selector])) as readonly [boolean, bigint, bigint];
  if (rule[0] && rule[1] === plan.maxGas && rule[2] === 0n) skip('setRule');
  else await write('setRule', 'setRule', [app, selector, true, plan.maxGas, 0n]);

  for (const a of plan.allow) {
    if ((await read('allowlisted', [a])) as boolean) skip(`setAllowlisted ${a}`);
    else await write(`setAllowlisted ${a}`, 'setAllowlisted', [a, true]);
  }
  for (const a of plan.noRole ?? []) {
    if ((await read('allowlisted', [a])) as boolean) throw new Error(`${a} must have no role but is allowlisted on the guard; remove it (setAllowlisted false) first`);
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
  if (lowerLimitsLast) await write('setLimits', 'setLimits', [plan.limits]);

  if (plan.fund > 0n) {
    const locked = await pub.readContract({ address: plan.registry, abi: registryAbi, functionName: 'lockedBalanceOf', args: [guard] });
    if (locked >= plan.fund) skip(`fund (locked ${locked})`);
    else await write(`fund ${plan.fund - locked}`, 'fund', [], plan.fund - locked);
  }
  return { guard, app: app!, owner: account.address, steps, ...reverted };
}

/**
 * The boundary-proof config for a sponsor deployed here (the fallback: a self-deployed sponsor with
 * equivalent test roles). A and B are allowlisted, C has no role (zero quota); quotas are read from
 * GuardedSponsor.budgets.
 */
export function proofConfigFor(r: DeployResult, plan: DeployPlan, accounts: { A: Address; B: Address; C: Address }, opts: { microPool?: boolean } = {}) {
  const over = plan.maxGas * 4n > 5_000_000n ? plan.maxGas * 4n : 5_000_000n;
  return {
    sponsor: r.guard,
    app: r.app,
    call: plan.call,
    wrongCall: 'function lightkeeperProbe()',
    overCapGas: over.toString(),
    accounts,
    sponsorReads: ['function budgets(address) view returns (uint64 periodStart, uint32 calls, uint128 spent, uint64 lastBlock)'],
    microPool: !!opts.microPool,
    ...(opts.microPool ? { raceGas: plan.maxGas.toString() } : {}),
    // The default fee (2 x base fee) would exceed a cap at the base fee (Atlantic: 1 gwei), so send at the cap.
    maxFee: plan.limits.maxFeePerGas.toString(),
    tip: '0',
  };
}
