#!/usr/bin/env node
/**
 * Lightkeeper as agent tools: a Model Context Protocol server on stdio (one JSON-RPC message per line).
 *
 * Every tool runs the same code path as the `lk` command of the same purpose, so an agent gets the same
 * checks a person does. The server is read-only unless LK_MCP_ALLOW_SEND=1. An agent can never choose
 * the RPC endpoint, the registry or a key, and it cannot force a transaction past a failed preflight.
 */
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { ATLANTIC, main as lk, parseAmount } from './cli.ts';
import { isMain } from './is-main.ts';
import { httpRequest, parseRateLimit, type RawRequest } from './rpc.ts';

export const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
export const SERVER_INFO = { name: 'lightkeeper', version: '0.1.0' };
const MAX_LINE = 1_000_000;
const MAX_LIST = 20;

export interface McpDeps {
  env: Record<string, string | undefined>;
  sleep: (ms: number) => Promise<void>;
  /** JSON-RPC transport to the chain; defaults to HTTP against LK_RPC. */
  request?: RawRequest;
  /** What this server run has sent; created on first use. */
  state?: SendState;
}

export interface SendState {
  /** Sends broadcast in this run, whatever their outcome. */
  sends: number;
  /** A broadcast transaction with no known outcome; further sends wait for its receipt. */
  pending?: string;
}

type Kind = 'address' | 'hex' | 'amount' | 'uint' | 'hashes' | 'addresses';

interface Param {
  kind: Kind;
  description: string;
  required?: boolean;
  /** The `lk` flag, when it differs from the argument name. */
  flag?: string;
  /** Passed as a positional argument instead of a flag (lists always are). */
  positional?: boolean;
  max?: bigint;
  /** Value used when the agent gives none. */
  dflt?: string;
}

interface Tool {
  name: string;
  description: string;
  command: string;
  json: boolean;
  /** Changes chain state: needs LK_MCP_ALLOW_SEND=1. */
  sends?: boolean;
  /** What each exit code of the command means, appended to the text result. */
  outcomes?: Record<number, string>;
  params: Record<string, Param>;
}

const TX_PARAMS: Record<string, Param> = {
  to: { kind: 'address', required: true, description: 'Contract the sponsored call goes to.' },
  payer: { kind: 'address', required: true, description: 'Sponsor contract that implements willPay and pays the fee.' },
  data: { kind: 'hex', description: 'Calldata of the call (0x-prefixed hex). Default: empty.' },
  value: { kind: 'amount', description: 'Value sent with the call, paid by the sender: wei, or with a suffix such as 2gwei or 0.5pros. Default 0.' },
  payerData: { kind: 'hex', flag: 'payer-data', description: 'Sponsor voucher (payer_data). When set, gas and maxFee must be the values the voucher was issued for.' },
  gas: { kind: 'uint', description: 'Fixed gasLimit. Default: sized from the simulation (body + willPay + overhead, x 1.2).' },
  maxFee: { kind: 'amount', flag: 'max-fee', description: 'max_fee_per_gas. Default: 2 x base fee + tip.' },
  tip: { kind: 'amount', description: 'max_priority_fee_per_gas. Default 0.' },
  nonce: { kind: 'uint', description: 'Sender nonce. Default: the pending nonce.' },
};

export const TOOLS: Tool[] = [
  {
    name: 'lk_preflight',
    description:
      'Check a Pharos sponsored (type 0x53) transaction before it is signed: whether the sponsor will pay (willPay), whether its vault is funded and admits this fee, whether the call itself reverts, and whether gasLimit covers the call plus willPay. Read-only. Returns JSON: ok, checks[] (id, status, detail), requiredGas and the sized transaction.',
    command: 'preflight',
    json: true,
    params: { sender: { kind: 'address', required: true, description: 'Account that will sign the transaction.' }, ...TX_PARAMS },
  },
  {
    name: 'lk_send_gasless',
    description:
      'Preflight, sign and send one sponsored (type 0x53) transaction from the configured sender account, then wait for its receipt. Refuses to send when any preflight check fails. A call that reverts on-chain is still charged to the sponsor. Disabled unless the server was started with LK_MCP_ALLOW_SEND=1. Do not call it again for a transaction reported as not mined: check its hash with lk_who_paid.',
    command: 'send',
    json: false,
    sends: true,
    outcomes: {
      0: 'success',
      1: 'not sent (preflight failed, or above the cost limit)',
      3: 'reverted (the sponsor was still charged)',
      4: 'not mined in time, or its receipt could not be read (do not resend; check the hash with lk_who_paid)',
      5: 'rejected by the node (not admitted: no receipt, no fee)',
      6: 'declined by the sponsor (still included; the sender paid its gas, no quota used)',
      7: 'mined with status 0, but who paid is not established (sponsor decline or app revert): check the hash with lk_why',
    },
    params: {
      ...TX_PARAMS,
      timeoutSeconds: { kind: 'uint', flag: 'timeout', max: 300n, dflt: '45', description: 'How long to wait for the receipt. Default 45, at most 300. Keep it below your own request timeout.' },
    },
  },
  {
    name: 'lk_who_paid',
    description:
      'Fee attribution for mined transactions: for each block, who paid each fee (sponsor or sender), reconciled against the sponsor vault settlement and the sender balances. Read-only. Returns JSON with a verdict per block: match, shortfall, vault-write-in-block or mismatch.',
    command: 'attribute',
    json: true,
    params: { hashes: { kind: 'hashes', required: true, description: `Transaction hashes (1 to ${MAX_LIST}).` } },
  },
  {
    name: 'lk_why',
    description:
      'Explains mined sponsored transactions: sponsored, app call reverted (the sponsor paid), or declined by the sponsor (still included; the sender paid), from the sender balance around the block and the receipt fee. For a sponsor with a checkPayment or explain view it adds the rule that decided, replayed on the state before the block. Read-only. Returns JSON with a verdict per transaction: sponsored, app-reverted, declined, sender-paid, self-paid or unclear.',
    command: 'why',
    json: true,
    params: { hashes: { kind: 'hashes', required: true, description: `Transaction hashes (1 to ${MAX_LIST}).` } },
  },
  {
    name: 'lk_monitor',
    description:
      'Health of sponsor pools in the SponsorRegistry: locked balance, pending withdrawal, burn rate and runway in hours and transactions. Read-only. Returns JSON with status ok, warn or critical and the reasons.',
    command: 'monitor',
    json: true,
    params: { sponsors: { kind: 'addresses', required: true, description: `Sponsor contract addresses (1 to ${MAX_LIST}).` } },
  },
  {
    name: 'lk_report',
    description:
      'Spend report for one sponsor: per sender, how many calls it sponsored, how many app calls reverted (still charged to the sponsor) and how many it declined (the sender paid), with the wei paid by each side; per block, what the sponsor owed against its vault debit. Transactions come from the sponsor\'s Sponsored events in a block range (GuardedSponsor, at most 200,000 blocks) and/or from given hashes. Read-only. Returns JSON with senders[], blocks[] (verdict match, shortfall, vault-write-in-block or mismatch) and totals.',
    command: 'report',
    json: true,
    params: {
      sponsor: { kind: 'address', required: true, positional: true, description: 'Sponsor contract address.' },
      fromBlock: { kind: 'uint', flag: 'from-block', description: 'First block of the range (with toBlock).' },
      toBlock: { kind: 'uint', flag: 'to-block', description: 'Last block of the range (with fromBlock).' },
      hashes: { kind: 'hashes', description: `Transaction hashes to include (1 to ${MAX_LIST}).` },
    },
  },
  {
    name: 'lk_explain',
    description: 'Decode the revert data of a rejected willPay call into the error name, its arguments and what to change. Offline.',
    command: 'explain',
    json: false,
    params: { data: { kind: 'hex', required: true, positional: true, description: 'Revert data (0x-prefixed hex).' } },
  },
];

const PATTERNS = {
  address: /^0x[0-9a-fA-F]{40}$/,
  hash: /^0x[0-9a-fA-F]{64}$/,
  hex: /^0x(?:[0-9a-fA-F]{2})*$/,
  amount: /^\d{1,78}(?:\.\d{1,18})?(?:wei|gwei|pros|phrs)?$/i,
  uint: /^\d{1,78}$/,
};

function schemaOf(p: Param): Record<string, unknown> {
  const d = { description: p.description };
  switch (p.kind) {
    case 'address':
      return { type: 'string', pattern: PATTERNS.address.source, ...d };
    case 'hex':
      return { type: 'string', pattern: PATTERNS.hex.source, ...d };
    case 'amount':
      return { type: 'string', pattern: PATTERNS.amount.source, ...d };
    case 'uint':
      return { type: 'integer', minimum: 0, ...d };
    case 'hashes':
      return { type: 'array', minItems: 1, maxItems: MAX_LIST, items: { type: 'string', pattern: PATTERNS.hash.source }, ...d };
    case 'addresses':
      return { type: 'array', minItems: 1, maxItems: MAX_LIST, items: { type: 'string', pattern: PATTERNS.address.source }, ...d };
  }
}

const listing = TOOLS.map((t) => ({
  name: t.name,
  description: t.description,
  inputSchema: {
    type: 'object',
    properties: Object.fromEntries(Object.entries(t.params).map(([k, p]) => [k, schemaOf(p)])),
    required: Object.entries(t.params).filter(([, p]) => p.required).map(([k]) => k),
    additionalProperties: false,
  },
  annotations: { readOnlyHint: !t.sends, destructiveHint: false, openWorldHint: t.command !== 'explain' },
}));

class ArgError extends Error {}

/** A non-negative whole number given as a JSON integer or a decimal string. */
function wholeNumber(v: unknown): string | undefined {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? String(v) : undefined;
  return typeof v === 'string' && PATTERNS.uint.test(v) ? v : undefined;
}

function scalar(name: string, p: Param, v: unknown): string {
  const bad = (what: string) => new ArgError(`${name}: expected ${what}`);
  switch (p.kind) {
    case 'address':
      if (typeof v !== 'string' || !PATTERNS.address.test(v)) throw bad('an address (0x + 40 hex characters)');
      return v;
    case 'hex':
      if (typeof v !== 'string' || !PATTERNS.hex.test(v)) throw bad('0x-prefixed hex with an even number of digits');
      return v;
    case 'amount': {
      const n = typeof v === 'number' ? wholeNumber(v) : typeof v === 'string' && PATTERNS.amount.test(v) ? v : undefined;
      if (n === undefined) throw bad('an amount in wei, or with a suffix such as 2gwei or 0.5pros');
      return n;
    }
    case 'uint': {
      const n = wholeNumber(v);
      if (n === undefined) throw bad('a non-negative whole number');
      if (p.max !== undefined && BigInt(n) > p.max) throw new ArgError(`${name}: at most ${p.max}`);
      return n;
    }
    default:
      throw bad('a single value');
  }
}

function list(name: string, p: Param, v: unknown): string[] {
  const hashes = p.kind === 'hashes';
  const re = hashes ? PATTERNS.hash : PATTERNS.address;
  if (!Array.isArray(v) || v.length < 1 || v.length > MAX_LIST) throw new ArgError(`${name}: expected a list of 1 to ${MAX_LIST} ${hashes ? 'transaction hashes' : 'addresses'}`);
  for (const item of v) {
    if (typeof item !== 'string' || !re.test(item)) throw new ArgError(`${name}: not ${hashes ? 'a transaction hash' : 'an address'}: ${JSON.stringify(item).slice(0, 80)}`);
  }
  return v as string[];
}

/**
 * Turns validated tool arguments into an `lk` command line. Every value is checked against its shape,
 * flags are passed as `--flag=value` and positionals after `--`, so an argument can never become a flag.
 */
export function toArgv(tool: Tool, args: unknown): string[] {
  if (args === undefined || args === null) args = {};
  if (typeof args !== 'object' || Array.isArray(args)) throw new ArgError('arguments must be an object');
  const given = args as Record<string, unknown>;
  for (const k of Object.keys(given)) {
    if (!Object.hasOwn(tool.params, k)) throw new ArgError(`unknown argument: ${k.slice(0, 40)}`);
  }
  const flags: string[] = [];
  const positionals: string[] = [];
  for (const [name, p] of Object.entries(tool.params)) {
    const v = given[name];
    if (v === undefined || v === null) {
      if (p.required) throw new ArgError(`${name} is required`);
      if (p.dflt !== undefined) flags.push(`--${p.flag ?? name}=${p.dflt}`);
      continue;
    }
    if (p.kind === 'hashes' || p.kind === 'addresses') positionals.push(...list(name, p, v));
    else if (p.positional) positionals.push(scalar(name, p, v));
    else flags.push(`--${p.flag ?? name}=${scalar(name, p, v)}`);
  }
  return [tool.command, ...(tool.json ? ['--json'] : []), ...flags, '--', ...positionals];
}

interface ToolResult {
  content: { type: 'text'; text: string }[];
  isError: boolean;
}

const result = (text: string, isError: boolean): ToolResult => ({ content: [{ type: 'text', text }], isError });

/**
 * Hides the RPC url, which may carry an API key, from everything returned to the agent: the url as
 * configured, its normalised form, and its path, query and credentials on their own.
 */
function redactor(rpc: string | undefined): (s: string) => string {
  const parts = new Set<string>();
  if (rpc) {
    parts.add(rpc);
    try {
      const u = new URL(rpc);
      parts.add(u.href);
      for (const p of [u.pathname, u.search, u.username, u.password]) if (p.length >= 8) parts.add(p);
    } catch {
      // not a url: the literal value is still hidden
    }
  }
  const ordered = [...parts].sort((a, b) => b.length - a.length);
  return (s) => ordered.reduce((t, p) => t.split(p).join('<LK_RPC>'), s);
}

const addressList = (v: string | undefined) => (v ? v.split(',').map((a) => a.trim().toLowerCase()).filter(Boolean) : undefined);

/**
 * The most one send may cost in gas (gasLimit x maxFeePerGas), whoever ends up paying it. The default,
 * 0.01 PROS, covers a 300,000 gas call at 33 gwei.
 */
const maxSendFee = (env: McpDeps['env']): bigint => parseAmount(env.LK_MCP_MAX_FEE || '0.01pros', 'LK_MCP_MAX_FEE');

/**
 * The operator's limits on sending, checked before anything is signed. Returns why the send is refused,
 * or undefined when it may go ahead. A limit that cannot be read refuses the send.
 */
async function sendRefusal(args: Record<string, unknown>, deps: McpDeps, state: SendState, req: RawRequest): Promise<string | undefined> {
  const { env } = deps;
  if (env.LK_MCP_ALLOW_SEND !== '1') {
    return 'sending is disabled: this server is read-only. The operator enables it by starting the server with LK_MCP_ALLOW_SEND=1 and LK_SENDER_KEY set.';
  }
  let maxSends: number;
  let maxValue: bigint;
  try {
    if (env.LK_MCP_MAX_SENDS !== undefined && !/^\d{1,6}$/.test(env.LK_MCP_MAX_SENDS)) throw new Error('LK_MCP_MAX_SENDS');
    maxSends = Number(env.LK_MCP_MAX_SENDS ?? '10');
    maxValue = env.LK_MCP_MAX_VALUE ? parseAmount(env.LK_MCP_MAX_VALUE, 'LK_MCP_MAX_VALUE') : 0n;
    maxSendFee(env);
  } catch {
    return 'sending is refused: the operator limits LK_MCP_MAX_SENDS, LK_MCP_MAX_VALUE or LK_MCP_MAX_FEE are not readable.';
  }
  if (state.sends >= maxSends) return `sending is refused: this server run has reached its limit of ${maxSends} sends (LK_MCP_MAX_SENDS).`;
  const value = args.value === undefined || args.value === null ? 0n : parseAmount(String(args.value), 'value');
  if (value > maxValue) return `sending is refused: value ${value} wei is above the operator limit of ${maxValue} wei (LK_MCP_MAX_VALUE).`;
  const payers = addressList(env.LK_MCP_PAYERS);
  if (payers && !payers.includes(String(args.payer).toLowerCase())) return `sending is refused: payer ${String(args.payer)} is not allowed by the operator (LK_MCP_PAYERS).`;
  const targets = addressList(env.LK_MCP_TARGETS);
  if (targets && !targets.includes(String(args.to).toLowerCase())) return `sending is refused: target ${String(args.to)} is not allowed by the operator (LK_MCP_TARGETS).`;
  if (state.pending) {
    // An earlier send has no known outcome. Sending again would use the next nonce: a second transaction.
    let receipt: unknown;
    try {
      receipt = await req('eth_getTransactionReceipt', [state.pending]);
    } catch {
      receipt = null;
    }
    if (!receipt) return `sending is refused: the earlier send ${state.pending} is unresolved (no receipt yet). Check it with lk_who_paid; a new send is allowed once it has a receipt. If the explorer shows that it never reached the chain, the operator can restart this server.`;
    state.pending = undefined;
  }
  return undefined;
}

async function callTool(tool: Tool, args: unknown, deps: McpDeps): Promise<ToolResult> {
  let argv: string[];
  try {
    argv = toArgv(tool, args);
  } catch (e) {
    if (e instanceof ArgError) return result(`invalid arguments: ${e.message}`, true);
    throw e;
  }
  const clean = redactor(deps.env.LK_RPC);
  const state = (deps.state ??= { sends: 0 });
  // one transport for the whole run, so the client-side rate limit spans every call
  const lazyRequest = (): RawRequest =>
    (deps.request ??= httpRequest(deps.env.LK_RPC ?? ATLANTIC.rpc, { limit: parseRateLimit(deps.env.LK_RPC_LIMIT ?? '450/300') }));
  if (tool.sends) {
    const refused = await sendRefusal((args ?? {}) as Record<string, unknown>, deps, state, (m, p) => lazyRequest()(m, p));
    if (refused) return result(clean(refused), true);
    argv.splice(1, 0, `--max-cost=${maxSendFee(deps.env)}`); // checked after the gas is sized, before signing
  }
  const out: string[] = [];
  const err: string[] = [];
  const code = await lk(argv, { env: deps.env, print: (s) => out.push(s), printErr: (s) => err.push(s), sleep: deps.sleep, request: tool.command === 'explain' ? deps.request : lazyRequest() });
  const errors = err.filter((l) => l.startsWith('error:'));
  if (!tool.sends) {
    if (errors.length) return result(clean(errors.join('\n')), true);
    return result(clean(out.join('\n')), false);
  }
  // A send: once "sending <hash>" was printed, the transaction may be out. The hash is always reported,
  // and unless the outcome is final (mined, or refused by the node) further sends wait for its receipt.
  const hash = out.map((l) => /^sending (0x[0-9a-f]{64})$/.exec(l)?.[1]).find(Boolean);
  if (hash) {
    state.sends++;
    if (errors.length || ![0, 3, 5, 6, 7].includes(code)) state.pending = hash;
  }
  if (errors.length) {
    if (hash) errors.push(`the transaction ${hash} may have been sent. Do not resend: check it with lk_who_paid.`);
    return result(clean([...out, ...errors].join('\n')), true);
  }
  out.push(`result: ${tool.outcomes?.[code] ?? `exit code ${code}`}`);
  return result(clean(out.join('\n')), false);
}

type Id = string | number | null;
const reply = (id: Id, res: unknown) => ({ jsonrpc: '2.0' as const, id, result: res });
const fail = (id: Id, code: number, message: string) => ({ jsonrpc: '2.0' as const, id, error: { code, message } });

/**
 * Handles one JSON-RPC message, or a batch of them (answered in order, as one array). Returns the
 * response, or undefined when none is due (notifications).
 */
export async function handle(msg: unknown, deps: McpDeps): Promise<object | undefined> {
  if (!Array.isArray(msg)) return handleOne(msg, deps);
  if (!msg.length) return fail(null, -32600, 'empty batch');
  const replies: object[] = [];
  for (const one of msg) {
    const r = await handleOne(one, deps);
    if (r) replies.push(r);
  }
  return replies.length ? replies : undefined;
}

async function handleOne(msg: unknown, deps: McpDeps): Promise<object | undefined> {
  if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) return fail(null, -32600, 'expected a JSON-RPC request object');
  const m = msg as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  const hasId = typeof m.id === 'string' || typeof m.id === 'number';
  const id: Id = hasId ? (m.id as string | number) : null;
  if (m.method === undefined && hasId && ('result' in m || 'error' in m)) return undefined; // a client response
  if (m.jsonrpc !== '2.0' || typeof m.method !== 'string') return fail(id, -32600, 'not a JSON-RPC 2.0 request');
  if (!hasId) return undefined; // a notification
  const params = (typeof m.params === 'object' && m.params !== null ? m.params : {}) as Record<string, unknown>;
  try {
    switch (m.method) {
      case 'initialize': {
        const wanted = params.protocolVersion;
        const protocolVersion = typeof wanted === 'string' && PROTOCOL_VERSIONS.includes(wanted) ? wanted : PROTOCOL_VERSIONS[0];
        return reply(id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
          instructions: 'Tools for Pharos sponsored (type 0x53) transactions. Run lk_preflight before lk_send_gasless; use lk_who_paid on a hash to see who paid.',
        });
      }
      case 'ping':
        return reply(id, {});
      case 'tools/list':
        return reply(id, { tools: listing });
      case 'tools/call': {
        const tool = TOOLS.find((t) => t.name === params.name);
        if (!tool) return fail(id, -32602, `unknown tool: ${String(params.name).slice(0, 60)}`);
        return reply(id, await callTool(tool, params.arguments, deps));
      }
      default:
        return fail(id, -32601, `method not found: ${m.method.slice(0, 60)}`);
    }
  } catch (e) {
    return fail(id, -32603, redactor(deps.env.LK_RPC)(`internal error: ${String((e as Error)?.message ?? e).split('\n')[0]}`));
  }
}

/**
 * Serves the protocol over a pair of streams. Tool calls (and batches) run one at a time, in order, so
 * two sends can never race for the same nonce; everything else, such as ping, is answered at once and
 * is never held up by a slow call. Resolves when the input ends and every reply is written.
 */
export function serve(input: Readable, output: Writable, deps: McpDeps): Promise<void> {
  const rl = createInterface({ input, crlfDelay: Infinity });
  let open = true;
  output.on('error', () => (open = false)); // the client went away: stop writing, never crash
  const send = (o: object) => {
    if (open) output.write(JSON.stringify(o) + '\n');
  };
  const answer = async (msg: unknown) => {
    const res = await handle(msg, deps);
    if (res) send(res);
  };
  let queue: Promise<void> = Promise.resolve();
  const immediate = new Set<Promise<void>>();
  rl.on('line', (raw) => {
    const line = raw.replace(/^\uFEFF/, ''); // some shells prefix piped input with a byte-order mark
    if (!line.trim()) return;
    if (line.length > MAX_LINE) return send(fail(null, -32600, 'request too large'));
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return send(fail(null, -32700, 'parse error'));
    }
    const queued = Array.isArray(msg) || (msg as { method?: unknown } | null)?.method === 'tools/call';
    if (queued) {
      queue = queue.then(() => answer(msg)).catch(() => {});
    } else {
      const p: Promise<void> = answer(msg).catch(() => {}).finally(() => immediate.delete(p));
      immediate.add(p);
    }
  });
  return new Promise((resolve) => rl.on('close', () => void Promise.all([queue, ...immediate]).then(() => resolve())));
}

if (isMain(import.meta.url)) {
  // stdout carries only protocol messages; anything for the operator goes to stderr
  console.error(`lightkeeper MCP server on stdio (${process.env.LK_MCP_ALLOW_SEND === '1' ? 'sending ENABLED' : 'read-only'})`);
  void serve(process.stdin, process.stdout, { env: process.env, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
}
