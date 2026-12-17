#!/usr/bin/env node
/**
 * lk: the Lightkeeper command line for Pharos gasless (0x53 sponsored) transactions.
 * Private keys are read from environment variables only, never from flags or files on the command line.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { bytesToHex, decodeErrorResult, isAddress, isHex, type Address, type Hex, formatEther } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { reconcile, renderMarkdown } from './attribute.ts';
import { guardErrorHelp, guardErrorsAbi } from './guard-abi.ts';
import { isMain } from './is-main.ts';
import { checkSponsor, type Health } from './monitor.ts';
import type { PreflightReport } from './preflight.ts';
import { broadcast, buildTx as flowBuildTx, sizedPreflight as flowSized, waitReceipt } from './flow.ts';
import { WotsKeystore } from './pq/keystore.ts';
import { httpRequest, parseRateLimit, rpcClient, type RawRequest } from './rpc.ts';
import { signSponsoredTx, sponsoredTxHash, type SponsoredTxFields } from './tx.ts';
import { decisionText } from './decision.ts';
import { renderWhy, whyTx } from './why.ts';
import { findSponsoredTxs, renderReport, spendReport, type SpendReport } from './report.ts';
import { buildEcdsaPayerData, voucherDigest, type GuardDomain, type Voucher } from './voucher.ts';
import { loadArtifact, verifyCode, type FoundryArtifact } from './verify-code.ts';

export const ATLANTIC = {
  name: 'Pharos Atlantic testnet',
  chainId: 688689n,
  rpc: 'https://atlantic.dplabs-internal.com',
  registry: '0x6971878d08a820dcd2ac83a879752788ade4f6c5' as Address,
  explorer: 'https://atlantic.pharosscan.xyz',
};

export interface CliDeps {
  env: Record<string, string | undefined>;
  print: (s: string) => void;
  printErr: (s: string) => void;
  sleep: (ms: number) => Promise<void>;
  /** JSON-RPC transport; defaults to HTTP against --rpc / LK_RPC / the Atlantic endpoint. */
  request?: RawRequest;
}

const USAGE = `Usage: lk <command> [options]

Commands
  doctor                         check RPC, chain id, SponsorRegistry, and each key's account (activated, funded, A/B/C distinct)
  preflight                      simulate a sponsored tx: every check the protocol and sponsor will apply
  send                           preflight, then sign (LK_SENDER_KEY) and broadcast; refuses on failure
  attribute <txhash...>          who paid each fee: receipts, payer settlement per block, sender balances
                                 (exit 0 all match, 1 mismatch, 2 not a plain match)
  why <txhash...>                explain a mined sponsored tx: sponsored, app revert, or declined and by which sponsor rule
  monitor <sponsor...>           vault balance, pending withdrawal, burn rate and runway (exit 0/1/2)
  report <sponsor>               what the sponsor paid, per sender and per block, reconciled with its vault (exit 0 all match, 1 mismatch,
                                 2 not a plain match): --from-block <n> --to-block <n> (Sponsored events; add --scan for any sponsor, up to 2,000 blocks),
                                 --proof-state <file>, or <txhash...>; output as a table, --json or --csv
  voucher                        issue a GuardedSponsor voucher (--scheme ecdsa | wots) as payer_data
  verify-code <address>          compare the code at an address with a Foundry artifact, immutables masked (exit 1 on mismatch):
                                 --artifact <Name> (contracts/out/<Name>.sol/<Name>.json, default QuotaSponsor) or a .json path
  keygen --out <file>            create a post-quantum (WOTS+) voucher key and print its Merkle root
  explain <revertdata>           decode a sponsor rejection

Transaction options (preflight, send, voucher)
  --to <addr> --data <hex> --value <amt> --payer <sponsor> --payer-data <hex>
  --gas <n> --max-fee <amt> --tip <amt> --nonce <n> --sender <addr>
  --max-cost <amt> (send): refuse when gasLimit x maxFeePerGas is above it
  amounts accept wei, or a suffix: 2gwei, 0.5pros

Common options
  --rpc <url> (LK_RPC)  --registry <addr> (LK_REGISTRY)  --json

Keys (environment only): LK_SENDER_KEY, LK_VOUCHER_KEY; WOTS seed: --seed-file`;

const OPTIONS = {
  rpc: { type: 'string' },
  registry: { type: 'string' },
  json: { type: 'boolean' },
  sender: { type: 'string' },
  to: { type: 'string' },
  data: { type: 'string' },
  value: { type: 'string' },
  payer: { type: 'string' },
  'payer-data': { type: 'string' },
  gas: { type: 'string' },
  'max-fee': { type: 'string' },
  'max-cost': { type: 'string' },
  tip: { type: 'string' },
  nonce: { type: 'string' },
  force: { type: 'boolean' },
  window: { type: 'string' },
  'warn-hours': { type: 'string' },
  'critical-hours': { type: 'string' },
  'min-txs': { type: 'string' },
  scheme: { type: 'string' },
  sponsor: { type: 'string' },
  kind: { type: 'string' },
  ttl: { type: 'string' },
  'session-calls': { type: 'string' },
  'session-ttl': { type: 'string' },
  'session-wei': { type: 'string' },
  'seed-file': { type: 'string' },
  state: { type: 'string' },
  height: { type: 'string' },
  out: { type: 'string' },
  timeout: { type: 'string' },
  'from-block': { type: 'string' },
  'to-block': { type: 'string' },
  scan: { type: 'boolean' },
  csv: { type: 'boolean' },
  'proof-state': { type: 'string' },
  artifact: { type: 'string' },
} as const;

type Opts = { [K in keyof typeof OPTIONS]?: (typeof OPTIONS)[K]['type'] extends 'boolean' ? boolean : string };

class UsageError extends Error {}

const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x), 2);

/** wei, or a decimal with a gwei / pros suffix (phrs and eth: 18-decimal aliases). */
export function parseAmount(s: string, what: string): bigint {
  const m = /^(\d+(?:\.\d+)?)\s*(wei|gwei|pros|phrs|eth)?$/i.exec(s.trim());
  if (!m) throw new UsageError(`${what}: not an amount: ${s}`);
  const decimals = { wei: 0, gwei: 9, pros: 18, phrs: 18, eth: 18 }[(m[2] ?? 'wei').toLowerCase() as 'wei'];
  const [int, frac = ''] = m[1].split('.');
  if (frac.length > decimals) throw new UsageError(`${what}: too many decimals for ${m[2] ?? 'wei'}`);
  const v = BigInt(int + frac.padEnd(decimals, '0'));
  if (v > U256) throw new UsageError(`${what}: above uint256`);
  return v;
}

const parseInt64 = (s: string, what: string) => {
  if (!/^\d+$/.test(s)) throw new UsageError(`${what} must be a whole number`);
  return BigInt(s);
};

const U256 = (1n << 256n) - 1n;

function address(s: string | undefined, what: string): Address {
  if (!s) throw new UsageError(`--${what} is required`);
  if (!isAddress(s, { strict: false })) throw new UsageError(`--${what}: not an address: ${s}`);
  return s as Address;
}

function hexArg(s: string | undefined, what: string, dflt: Hex = '0x'): Hex {
  if (s === undefined) return dflt;
  if (!isHex(s) || s.length % 2) throw new UsageError(`--${what}: not even-length hex`);
  return s as Hex;
}

function envKey(env: CliDeps['env'], name: string): PrivateKeyAccount {
  const k = env[name];
  if (!k) throw new UsageError(`${name} is not set; export the private key in your shell environment (never pass it as a flag)`);
  if (!/^0x[0-9a-fA-F]{64}$/.test(k)) throw new UsageError(`${name} is malformed (expected 0x + 64 hex characters)`);
  return privateKeyToAccount(k as Hex);
}

// ---------------------------------------------------------------- tx building and auto gas

interface Ctx {
  deps: CliDeps;
  req: RawRequest;
  o: Opts;
  registry: Address;
  expectedChain: bigint;
}

async function chainId(req: RawRequest): Promise<bigint> {
  return BigInt((await req('eth_chainId', [])) as string);
}

/** Refuses to sign for any chain but the expected one (LK_CHAIN_ID, default Pharos Atlantic). */
async function pinnedChain(c: Ctx): Promise<bigint> {
  const id = await chainId(c.req);
  if (id !== c.expectedChain) {
    throw new UsageError(`the RPC is on chain id ${id}, expected ${c.expectedChain}; refusing to sign (set LK_CHAIN_ID to change it)`);
  }
  return id;
}

async function buildTx(c: Ctx, sender: Address): Promise<SponsoredTxFields> {
  const { o } = c;
  await pinnedChain(c);
  const payerData = hexArg(o['payer-data'], 'payer-data');
  if (payerData !== '0x' && (!o.gas || !o['max-fee'])) {
    throw new UsageError('a voucher binds gasLimit and fees: pass the same --gas, --max-fee (and --tip) used to issue it');
  }
  return flowBuildTx(c.req, sender, {
    to: address(o.to, 'to'),
    data: hexArg(o.data, 'data'),
    value: o.value ? parseAmount(o.value, '--value') : undefined,
    payer: address(o.payer, 'payer'),
    payerData,
    gas: o.gas ? parseInt64(o.gas, '--gas') : undefined,
    maxFee: o['max-fee'] ? parseAmount(o['max-fee'], '--max-fee') : undefined,
    tip: o.tip ? parseAmount(o.tip, '--tip') : undefined,
    nonce: o.nonce ? parseInt64(o.nonce, '--nonce') : undefined,
  });
}

const sizedPreflight = (c: Ctx, tx: SponsoredTxFields, sender: Address) => flowSized(c.req, c.registry, tx, sender, !!c.o.gas);

function printReport(c: Ctx, tx: SponsoredTxFields, r: PreflightReport, extra: Record<string, unknown> = {}) {
  if (c.o.json) {
    c.deps.print(json({ ok: r.ok, checks: r.checks, requiredGas: r.requiredGas, tx, ...extra }));
    return;
  }
  const mark = { pass: 'PASS', warn: 'WARN', fail: 'FAIL' } as const;
  for (const ch of r.checks) c.deps.print(`${mark[ch.status]}  ${ch.id.padEnd(10)} ${ch.detail}`);
  c.deps.print(`gasLimit ${tx.gasLimit}, maxFeePerGas ${tx.maxFeePerGas}, tip ${tx.maxPriorityFeePerGas}, nonce ${tx.nonce}`);
  c.deps.print(r.ok ? 'OK: safe to send' : 'NOT SAFE TO SEND: fix the FAIL checks above');
}

// ---------------------------------------------------------------- commands

/** A loopback RPC (e.g. anvil) is a local test chain, whatever chain id it reports. */
function isLoopback(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const h = new URL(url).hostname.replace(/^\[|\]$/g, '');
    return h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
  } catch {
    return false;
  }
}

async function cmdDoctor(c: Ctx, expected: bigint): Promise<number> {
  let fails = 0;
  const line = (ok: boolean | 'info', id: string, msg: string) => {
    if (ok === false) fails++;
    c.deps.print(`${ok === 'info' ? 'INFO' : ok ? 'PASS' : 'FAIL'}  ${id.padEnd(16)} ${msg}`);
  };
  let rpcOk = false;
  try {
    const id = await chainId(c.req);
    const local = isLoopback(c.o.rpc ?? c.deps.env.LK_RPC);
    const label = local ? 'local chain, not the live testnet' : ATLANTIC.name;
    line(id === expected, 'chain', id === expected ? `chain id ${id} (${label})` : `chain id ${id}, expected ${expected}`);
    const b = (await c.req('eth_getBlockByNumber', ['latest', false])) as { number: string; baseFeePerGas?: string };
    line(true, 'rpc', `latest block ${BigInt(b.number)}, base fee ${BigInt(b.baseFeePerGas ?? '0x0')} wei`);
    const code = (await c.req('eth_getCode', [c.registry, 'latest'])) as string;
    line(code !== '0x', 'registry', code !== '0x' ? `SponsorRegistry ${c.registry} deployed` : `no contract at ${c.registry}`);
    rpcOk = true;
  } catch (e) {
    line(false, 'rpc', (e as Error).message);
  }
  const seen = new Map<string, string>();
  for (const name of ['LK_SENDER_KEY', 'LK_VOUCHER_KEY', 'LK_DEPLOYER_KEY', 'LK_KEY_A', 'LK_KEY_B', 'LK_KEY_C']) {
    const k = c.deps.env[name];
    if (!k) { line('info', name, 'not set'); continue; }
    if (!/^0x[0-9a-fA-F]{64}$/.test(k)) { line(false, name, 'malformed (expected 0x + 64 hex characters)'); continue; }
    const addr = privateKeyToAccount(k as Hex).address;
    if (/^LK_KEY_[ABC]$/.test(name)) seen.set(name, addr);
    // the voucher key only signs off-chain: it needs no balance or activation
    if (!rpcOk || name === 'LK_VOUCHER_KEY') { line(true, name, `set, address ${addr}`); continue; }
    try {
      const bal = BigInt((await c.req('eth_getBalance', [addr, 'latest'])) as string);
      const nonce = BigInt((await c.req('eth_getTransactionCount', [addr, 'latest'])) as string);
      const state = `address ${addr}, balance ${formatEther(bal)} PROS, nonce ${nonce}`;
      if (bal === 0n && nonce === 0n) line(false, name, `${state}: not activated; the node rejects it (errcode 80004). Send it a little PROS or one ordinary tx first.`);
      else if (name === 'LK_DEPLOYER_KEY' && bal === 0n) line(false, name, `${state}: no PROS to deploy and fund the guard`);
      else line(true, name, state);
    } catch (e) {
      line(false, name, `address ${addr}: could not read its balance (${(e as Error).message.split('\n')[0]})`);
    }
  }
  const names = [...seen.keys()];
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      if (seen.get(names[i]) === seen.get(names[j])) line(false, 'accounts', `${names[i]} and ${names[j]} are the same account; A, B and C must differ`);
    }
  }
  return fails ? 1 : 0;
}

function cmdExplain(c: Ctx, data: string | undefined): number {
  if (!data || !isHex(data)) throw new UsageError('explain needs the revert data (0x...)');
  try {
    const d = decodeErrorResult({ abi: guardErrorsAbi, data: data as Hex });
    const args = (d.args ?? []).map(String).join(', ');
    c.deps.print(`${d.errorName}(${args}): ${guardErrorHelp[d.errorName] ?? ''}`);
    return 0;
  } catch {
    c.deps.print(`unknown error selector ${data.slice(0, 10)} (not a GuardedSponsor error)`);
    return 1;
  }
}

async function cmdPreflight(c: Ctx): Promise<number> {
  const keySender = c.deps.env.LK_SENDER_KEY && /^0x[0-9a-fA-F]{64}$/.test(c.deps.env.LK_SENDER_KEY)
    ? privateKeyToAccount(c.deps.env.LK_SENDER_KEY as Hex).address
    : undefined;
  const sender = c.o.sender ? address(c.o.sender, 'sender') : keySender;
  if (!sender) throw new UsageError('--sender is required (or set LK_SENDER_KEY)');
  const { tx, r } = await sizedPreflight(c, await buildTx(c, sender), sender);
  printReport(c, tx, r, { sender });
  return r.ok ? 0 : 1;
}

async function cmdSend(c: Ctx): Promise<number> {
  const account = envKey(c.deps.env, 'LK_SENDER_KEY');
  if (c.o.sender && c.o.sender.toLowerCase() !== account.address.toLowerCase()) {
    throw new UsageError('--sender does not match LK_SENDER_KEY');
  }
  const maxCost = c.o['max-cost'] === undefined ? undefined : parseAmount(c.o['max-cost'], '--max-cost'); // read before anything is asked or signed
  const { tx, r } = await sizedPreflight(c, await buildTx(c, account.address), account.address);
  printReport(c, tx, r, { sender: account.address });
  if (!r.ok && !c.o.force) {
    c.deps.print('refusing to send (use --force to send anyway, e.g. to record a rejection)');
    return 1;
  }
  const cost = tx.gasLimit * tx.maxFeePerGas;
  if (maxCost !== undefined && cost > maxCost) {
    c.deps.print(`refusing to send: it could cost up to ${cost} wei in gas, above the limit of ${maxCost} wei`);
    return 1;
  }
  const raw = await signSponsoredTx(tx, account);
  c.deps.print(`sending ${sponsoredTxHash(raw)}`); // known before broadcast, so it is never lost
  const sent = await broadcast(c.req, raw);
  if (sent.accepted === false && /nonce too low/i.test(sent.error ?? '')) {
    // The nonce may have been used by this very transaction, if an earlier attempt landed and was mined:
    // then it has a receipt. A few seconds cover a node that lags behind the one that mined it.
    try {
      if (await waitReceipt(c.req, sent.hash, c.deps.sleep, 6)) sent.accepted = true;
    } catch {
      sent.accepted = 'unknown';
    }
  }
  if (!sent.accepted) {
    c.deps.print(`rejected by the node: ${sent.error}`);
    c.deps.print(`(tx ${sent.hash} was not admitted; a rejected sponsored tx gets no receipt)`);
    return 5;
  }
  if (sent.accepted === 'unknown') {
    c.deps.print(`the send errored (${sent.error}) and may or may not have reached the chain; waiting for ${sent.hash} anyway. Do NOT re-run send: check with lk attribute ${sent.hash}`);
  } else c.deps.print(`sent ${sent.hash}`);
  let rc: Awaited<ReturnType<typeof waitReceipt>>;
  try {
    rc = await waitReceipt(c.req, sent.hash, c.deps.sleep, Number(c.o.timeout ?? '90'));
  } catch (e) {
    // the tx is out: a failed receipt read must never look like a failed send
    c.deps.print(`sent, but the receipt could not be read (${(e as Error).message.split('\n')[0]}). Do not resend: check it with lk attribute ${sent.hash}`);
    return 4;
  }
  if (!rc) {
    c.deps.print(`not mined after ${c.o.timeout ?? '90'} s; check later with: lk attribute ${sent.hash}`);
    return 4;
  }
  const ok = rc.status === '0x1';
  if (!ok) {
    // Status 0 is either an app revert (the sponsor paid) or a sponsor decline (the sender paid).
    let why: Awaited<ReturnType<typeof whyTx>> | undefined;
    try {
      why = await whyTx(c.req, sent.hash);
    } catch {
      why = undefined;
    }
    if (why?.verdict === 'declined') {
      c.deps.print(`declined by the sponsor in block ${why.block}: the transaction was still included and the sender paid ${why.fee} wei`);
      if (why.decision && !why.decision.approved) c.deps.print(`sponsor's rule (${why.decision.source} replayed on block ${why.decisionBlock}): ${decisionText(why.decision)}`);
      return 6;
    }
    if (why?.verdict !== 'app-reverted') {
      // never call it sponsor-charged without evidence: the sender may have paid
      c.deps.print(`mined with status 0 in block ${BigInt(rc.blockNumber)}, gas used ${BigInt(rc.gasUsed)}; who paid is not established: lk why ${sent.hash}`);
      return 7;
    }
  }
  c.deps.print(`${ok ? 'success' : 'reverted (the sponsor was still charged)'} in block ${BigInt(rc.blockNumber)}, gas used ${BigInt(rc.gasUsed)}`);
  c.deps.print(`who paid: lk attribute ${sent.hash}`);
  return ok ? 0 : 3;
}

async function cmdWhy(c: Ctx, hashes: string[]): Promise<number> {
  if (!hashes.length || hashes.some((h) => !/^0x[0-9a-fA-F]{64}$/.test(h))) throw new UsageError('why needs tx hashes');
  const reports = [];
  for (const h of hashes) reports.push(await whyTx(c.req, h as Hex));
  c.deps.print(c.o.json ? json(reports) : reports.map(renderWhy).join('\n\n'));
  return reports.some((r) => r.verdict === 'unclear') ? 1 : 0;
}

/** 0: every block matches and no sponsorship failed to apply; 1: a mismatch; 2: not established or not a plain match. */
export function attributionExit(r: Pick<Awaited<ReturnType<typeof reconcile>>, 'blocks' | 'senders'>): 0 | 1 | 2 {
  if (r.blocks.some((b) => b.verdict === 'mismatch')) return 1;
  return r.blocks.some((b) => b.verdict !== 'match') || r.senders.some((s) => s.verdict === 'sender paid gas (sponsorship not applied)' || s.verdict === 'other activity') ? 2 : 0;
}

async function cmdAttribute(c: Ctx, hashes: string[]): Promise<number> {
  if (!hashes.length || hashes.some((h) => !/^0x[0-9a-fA-F]{64}$/.test(h))) throw new UsageError('attribute needs tx hashes');
  const r = await reconcile(rpcClient(c.req), c.registry, hashes as Hex[]);
  c.deps.print(c.o.json ? json(r) : renderMarkdown(r));
  return attributionExit(r);
}

/** 0: every block matches; 1: a mismatch; 2: a block that could not be fully reconciled. */
export const reportExit = (r: Pick<SpendReport, 'blocks'>): 0 | 1 | 2 =>
  r.blocks.some((b) => b.verdict === 'mismatch') ? 1 : r.blocks.some((b) => b.verdict !== 'match') ? 2 : 0;

/** Declines emit no Sponsored event: an event search cannot see them, a scan or a plain hash list can. */
export const seesDeclines = (o: { 'from-block'?: string; scan?: boolean }): boolean => !!o.scan || o['from-block'] === undefined;

async function cmdReport(c: Ctx, args: string[]): Promise<number> {
  const [who, ...hashes] = args;
  if (!who) throw new UsageError('report needs the sponsor address');
  const sponsor = address(who, 'sponsor');
  const o = c.o;
  if (o.csv && o.json) throw new UsageError('choose one of --csv and --json');
  if ((o['from-block'] === undefined) !== (o['to-block'] === undefined)) throw new UsageError('--from-block and --to-block go together');
  if (o.scan && o['from-block'] === undefined) throw new UsageError('--scan needs --from-block and --to-block');
  const bad = hashes.find((h) => !/^0x[0-9a-fA-F]{64}$/.test(h));
  if (bad) throw new UsageError(`not a tx hash: ${bad}`);
  if (o['from-block'] === undefined && !o['proof-state'] && !hashes.length) throw new UsageError('give --from-block and --to-block, --proof-state, or tx hashes');
  const list: Hex[] = hashes as Hex[];
  if (o['proof-state']) {
    let st: { sponsor?: string; results?: { hash?: string; executed?: boolean }[] };
    try {
      st = JSON.parse(readFileSync(o['proof-state'], 'utf8'));
    } catch (e) {
      throw new UsageError(`cannot read ${o['proof-state']}: ${(e as Error).message}`);
    }
    if (!st.sponsor || st.sponsor.toLowerCase() !== sponsor.toLowerCase()) throw new UsageError(`${o['proof-state']} records sponsor ${st.sponsor}, not ${sponsor}`);
    for (const r of st.results ?? []) if (r.executed && r.hash && /^0x[0-9a-fA-F]{64}$/.test(r.hash)) list.push(r.hash as Hex);
  }
  const rpc = rpcClient(c.req);
  let reserved: Map<string, bigint> | undefined;
  if (o['from-block'] !== undefined) {
    const found = await findSponsoredTxs(rpc, sponsor, { from: parseInt64(o['from-block'], '--from-block'), to: parseInt64(o['to-block']!, '--to-block'), source: o.scan ? 'scan' : 'events' });
    list.push(...found.hashes);
    reserved = found.reserved;
  }
  const r = await spendReport(rpc, c.registry, sponsor, list, reserved, { declinesVisible: seesDeclines(o) });
  c.deps.print(renderReport(r, o.csv ? 'csv' : o.json ? 'json' : 'table'));
  return reportExit(r);
}

async function cmdMonitor(c: Ctx, sponsors: string[]): Promise<number> {
  if (!sponsors.length) throw new UsageError('monitor needs at least one sponsor address');
  // a limit that is not a number would compare false with everything and switch its alert off
  const limit = (name: 'window' | 'warn-hours' | 'critical-hours' | 'min-txs', re: RegExp, what: string, min = 0, max = Number.MAX_SAFE_INTEGER) => {
    const v = c.o[name];
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!re.test(v) || n < min || n > max) throw new UsageError(`--${name} must be ${what}, got "${v}"`);
    return n;
  };
  const whole = /^\d+$/, decimal = /^\d+(\.\d+)?$/;
  const limits = {
    windowBlocks: limit('window', whole, 'a whole number of blocks, 1 to 200000', 1, 200_000),
    warnHours: limit('warn-hours', decimal, 'a number of hours'),
    criticalHours: limit('critical-hours', decimal, 'a number of hours'),
    minTxs: limit('min-txs', whole, 'a whole number'),
  };
  const rank: Record<Health, number> = { ok: 0, warn: 1, critical: 2 };
  let code = 0;
  const all = [];
  for (const s of sponsors) {
    const h = await checkSponsor(rpcClient(c.req), c.registry, address(s, 'sponsor'), limits);
    code = Math.max(code, rank[h.status]);
    all.push(h);
    if (!c.o.json) {
      const runway = h.runwayHours === null ? 'runway unknown' : `runway ${h.runwayHours} h`;
      const txs = h.runwayTxs === null ? '' : `, ~${h.runwayTxs} txs`;
      c.deps.print(`${h.status.toUpperCase().padEnd(8)} ${h.sponsor} locked ${h.locked} wei, ${runway}${txs}`);
      for (const why of h.reasons) c.deps.print(`         - ${why}`);
    }
  }
  if (c.o.json) c.deps.print(json(all));
  return code;
}

async function cmdVerifyCode(c: Ctx, target: string | undefined): Promise<number> {
  if (!target) throw new UsageError('verify-code needs an address');
  const addr = address(target, 'address');
  const name = c.o.artifact ?? 'QuotaSponsor';
  let artifact: FoundryArtifact;
  if (/\.json$/i.test(name)) {
    if (!existsSync(name)) throw new UsageError(`artifact not found: ${name}`);
    artifact = JSON.parse(readFileSync(name, 'utf8')) as FoundryArtifact;
  } else {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new UsageError(`--artifact: not a contract name: ${name}`);
    artifact = loadArtifact(name, fileURLToPath(new URL('../contracts/out', import.meta.url)));
  }
  const code = (await c.req('eth_getCode', [addr, 'latest'])) as string;
  const r = verifyCode(code || '0x', artifact);
  if (c.o.json) c.deps.print(json({ address: addr, artifact: name, ...r }));
  else {
    const row = (k: string, v: string) => c.deps.print(`${k.padEnd(18)} ${v}`);
    row('address', addr);
    row('artifact', name);
    row('match', r.match ? 'yes' : 'no');
    row('size', `${r.size} bytes${r.size === r.expectedSize ? '' : ` (artifact ${r.expectedSize} bytes)`}`);
    row('code hash', r.codeHash);
    row('masked hash', `${r.maskedHash} (${r.immutableBytes} immutable bytes zeroed)`);
    for (const im of r.immutables) row(`immutable ${im.id}`, `${im.value}${im.consistent ? '' : ' (its references differ)'}`);
    if (r.firstDiff !== null) row('first difference', r.size === 0 ? 'no code at this address' : `byte ${r.firstDiff}`);
  }
  return r.match ? 0 : 1;
}

interface SeedFile {
  version: 1;
  seed: Hex;
  height: number;
}

function cmdKeygen(c: Ctx): number {
  if (!c.o.out) throw new UsageError('keygen needs --out <file> (keep it out of version control)');
  const height = Number(c.o.height ?? '10');
  if (!Number.isInteger(height) || height < 1 || height > 16) throw new UsageError('--height must be 1..16');
  const seed = bytesToHex(randomBytes(32));
  const statePath = c.o.state ?? `${c.o.out}.state.json`;
  if (existsSync(statePath)) throw new UsageError(`${statePath} already exists; refusing to reuse another key's state`);
  try {
    writeFileSync(c.o.out, json({ version: 1, seed, height } satisfies SeedFile) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new UsageError(`${c.o.out} already exists; refusing to overwrite a key`);
    throw new UsageError(`cannot write ${c.o.out}: ${(e as NodeJS.ErrnoException).code ?? 'error'}`);
  }
  const tree = WotsKeystore.create(statePath, seed, height);
  c.deps.print(`post-quantum voucher key written to ${c.o.out}, one-time key state to ${statePath} (${2 ** height} keys).`);
  c.deps.print('Back up BOTH files together and never commit them; signing with an old copy of the state would reuse keys.');
  c.deps.print(`root    ${tree.root}`);
  c.deps.print(`pubSeed ${tree.pubSeed}`);
  c.deps.print(`register it on the sponsor (owner): setPqRoot(${tree.root}, ${tree.pubSeed}, ${height})`);
  return 0;
}

async function cmdVoucher(c: Ctx): Promise<number> {
  const { o, req } = c;
  const scheme = o.scheme;
  if (scheme !== 'ecdsa' && scheme !== 'wots') throw new UsageError('--scheme must be ecdsa or wots');
  if (!o.gas || !o['max-fee']) throw new UsageError('a voucher binds gasLimit and fees: --gas and --max-fee are required');
  const sponsor = address(o.sponsor, 'sponsor');
  const sender = address(o.sender, 'sender');
  const domain: GuardDomain = { chainId: await pinnedChain(c), verifyingContract: sponsor };
  const tx: SponsoredTxFields = {
    chainId: domain.chainId,
    nonce: 0n, // not part of the voucher
    maxPriorityFeePerGas: o.tip ? parseAmount(o.tip, '--tip') : 0n,
    maxFeePerGas: parseAmount(o['max-fee'], '--max-fee'),
    gasLimit: parseInt64(o.gas, '--gas'),
    to: address(o.to, 'to'),
    value: o.value ? parseAmount(o.value, '--value') : 0n,
    data: hexArg(o.data, 'data'),
    accessList: [],
    payer: sponsor,
    payerData: '0x',
  };
  const now = BigInt(((await req('eth_getBlockByNumber', ['latest', false])) as { timestamp: string }).timestamp);
  const kind = Number(o.kind ?? '0');
  if (kind !== 0 && kind !== 1) throw new UsageError('--kind must be 0 (single call) or 1 (open a session)');
  if (kind === 1 && (!o['session-calls'] || !o['session-wei'])) throw new UsageError('a session voucher needs --session-calls and --session-wei');
  const v: Voucher = {
    kind,
    expiry: now + parseInt64(o.ttl ?? '600', '--ttl'),
    nonce: o.nonce ? parseInt64(o.nonce, '--nonce') : BigInt(bytesToHex(randomBytes(8))),
    sessionUntil: kind === 1 ? now + parseInt64(o['session-ttl'] ?? '3600', '--session-ttl') : 0n,
    sessionCalls: kind === 1 ? Number(parseInt64(o['session-calls']!, '--session-calls')) : 0,
    sessionWei: kind === 1 ? parseAmount(o['session-wei']!, '--session-wei') : 0n,
  };

  let payerData: Hex;
  const out: Record<string, unknown> = { scheme, sponsor, sender };
  if (scheme === 'ecdsa') {
    const signer = envKey(c.deps.env, 'LK_VOUCHER_KEY');
    payerData = await buildEcdsaPayerData(domain, tx, sender, v, signer);
    Object.assign(out, { signer: signer.address, voucher: v, digest: voucherDigest(domain, tx, sender, v) });
  } else {
    if (!o['seed-file']) throw new UsageError('--seed-file is required for wots (create one with lk keygen)');
    let seedFile: SeedFile;
    try {
      seedFile = JSON.parse(readFileSync(o['seed-file'], 'utf8')) as SeedFile;
    } catch {
      // the message never includes file contents (they hold the seed)
      throw new UsageError(`cannot read the key file ${o['seed-file']} (expected the JSON written by lk keygen)`);
    }
    if (o.height && Number(o.height) !== seedFile.height) throw new UsageError(`--height ${o.height} does not match the key (${seedFile.height})`);
    const ks = WotsKeystore.open(o.state ?? `${o['seed-file']}.state.json`, seedFile.seed, seedFile.height);
    payerData = ks.signVoucher(domain, tx, sender, v);
    const st = ks.status();
    Object.assign(out, { root: ks.root, keysLeft: st.remaining });
    if (st.warn) c.deps.printErr(`warning: ${st.remaining} of ${st.capacity} one-time keys left; rotate to a new root soon`);
  }
  if (o.json) c.deps.print(json({ ...out, gasLimit: tx.gasLimit, maxFeePerGas: tx.maxFeePerGas, payerData }));
  else {
    c.deps.print(payerData);
    c.deps.print(`send it with the same --gas ${tx.gasLimit} --max-fee ${tx.maxFeePerGas} --tip ${tx.maxPriorityFeePerGas}`);
  }
  return 0;
}

// ---------------------------------------------------------------- entry

export async function main(argv: string[], deps: CliDeps): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    const { values: o, positionals } = parseArgs({ args: rest, options: OPTIONS, allowPositionals: true, strict: true });
    const rpcUrl = o.rpc ?? deps.env.LK_RPC ?? ATLANTIC.rpc;
    const c: Ctx = {
      deps,
      req: deps.request ?? httpRequest(rpcUrl, { limit: parseRateLimit(deps.env.LK_RPC_LIMIT ?? '450/300') }),
      o: o as Opts,
      registry: address(o.registry ?? deps.env.LK_REGISTRY ?? ATLANTIC.registry, 'registry'),
      expectedChain: BigInt(deps.env.LK_CHAIN_ID ?? ATLANTIC.chainId),
    };
    for (const [k, v] of Object.entries(o)) {
      if (typeof v === 'string' && v.trim() === '') throw new UsageError(`--${k} was given an empty value`);
    }
    if (o.timeout !== undefined && !/^\d+$/.test(o.timeout)) throw new UsageError('--timeout must be whole seconds');
    switch (cmd) {
      case 'doctor':
        return await cmdDoctor(c, c.expectedChain);
      case 'explain':
        return cmdExplain(c, positionals[0]);
      case 'preflight':
        return await cmdPreflight(c);
      case 'send':
        return await cmdSend(c);
      case 'attribute':
        return await cmdAttribute(c, positionals);
      case 'why':
        return await cmdWhy(c, positionals);
      case 'monitor':
        return await cmdMonitor(c, positionals);
      case 'report':
        return await cmdReport(c, positionals);
      case 'verify-code':
        return await cmdVerifyCode(c, positionals[0]);
      case 'keygen':
        return cmdKeygen(c);
      case 'voucher':
        return await cmdVoucher(c);
      case undefined:
      case 'help':
      case '--help':
        deps.print(USAGE);
        return cmd === undefined ? 1 : 0;
      default:
        throw new UsageError(`unknown command: ${cmd}`);
    }
  } catch (e) {
    deps.printErr(`error: ${(e as Error).message}`);
    if (e instanceof UsageError || String((e as { code?: unknown }).code ?? '').startsWith('ERR_PARSE_ARGS')) deps.printErr(USAGE);
    return 1;
  }
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2), {
    env: process.env,
    print: (s) => console.log(s),
    printErr: (s) => console.error(s),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  }).then((code) => {
    process.exitCode = code;
  });
}
