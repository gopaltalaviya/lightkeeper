import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { encodeErrorResult, keccak256, toHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { guardErrorsAbi } from '../src/guard-abi.ts';
import { handle, serve, toArgv, TOOLS, type McpDeps } from '../src/mcp.ts';
import { decodeSponsoredTx, recoverSender } from '../src/tx.ts';

const KEY = keccak256(toHex('mcp test sender'));
const SENDER = privateKeyToAccount(KEY).address;
const SPONSOR: Address = '0x78e4f60a08118f57b63f063bac296cc38a4ada66';
const REGISTRY = '0x6971878d08a820dcd2ac83a879752788ade4f6c5';
const APP: Address = '0x00000000000000000000000000000000000000b2';
const TRUE = `0x${'0'.repeat(63)}1`;
const x = (n: bigint) => `0x${n.toString(16)}`;

interface World {
  willPayError?: Hex;
  sent: string[];
  calls: string[];
  receipt?: Record<string, string>;
  receiptThrows?: boolean;
  sendError?: { code: number; message: string };
  /** When set, the node also serves the mined tx and the sender's balance fell by this much in its block. */
  senderLoss?: bigint;
}

function calldataGas(h: string): bigint {
  let g = 0n;
  for (let i = 2; i < h.length; i += 2) g += h.slice(i, i + 2) === '00' ? 4n : 16n;
  return g;
}

function deps(w: World, env: Record<string, string> = {}): McpDeps {
  return {
    env,
    sleep: async () => {},
    request: async (method, params) => {
      w.calls.push(method);
      const p = params as Record<string, string>[];
      switch (method) {
        case 'eth_chainId':
          return x(688689n);
        case 'eth_getBlockByNumber':
          return { number: '0x64', timestamp: '0x1000', baseFeePerGas: x(1_000_000_000n), transactions: [] };
        case 'eth_getCode':
          return [SPONSOR, REGISTRY].includes((p[0] as unknown as string).toLowerCase()) ? '0x6080' : '0x';
        case 'eth_getBalance':
          return x(10n ** 18n - ((params as string[])[1] === w.receipt?.blockNumber ? (w.senderLoss ?? 0n) : 0n));
        case 'eth_getTransactionCount':
          return x(3n);
        case 'eth_call': {
          if (p[0].to.toLowerCase() === SPONSOR) {
            if (w.willPayError) throw Object.assign(new Error('execution reverted'), { data: w.willPayError });
            return TRUE;
          }
          if (p[0].data?.startsWith('0x14bf9d2b')) return x(0n); // withdrawalOf: nothing pending
          return x(10n ** 21n); // locked balance, vault max gas price
        }
        case 'eth_estimateGas':
          if (p[0].to?.toLowerCase() === SPONSOR) return x(21_000n + calldataGas(p[0].data) + 40_000n);
          return x(30_000n);
        case 'eth_sendRawTransaction':
          if (w.sendError) throw Object.assign(new Error(w.sendError.message), { code: w.sendError.code });
          w.sent.push(p[0] as unknown as string);
          return keccak256(p[0] as unknown as Hex);
        case 'eth_getTransactionByHash':
          return w.senderLoss === undefined ? null : { hash: (params as string[])[0], from: SENDER, type: '0x53', payer: SPONSOR };
        case 'eth_getTransactionReceipt':
          if (w.receiptThrows) throw new Error('fetch failed');
          return w.receipt ?? null;
      }
      throw new Error(`unexpected ${method}`);
    },
  };
}

const world = (o: Partial<World> = {}): World => ({ sent: [], calls: [], ...o });
const TX = { to: APP, data: '0x6057361d0000000000000000000000000000000000000000000000000000000000000001', payer: SPONSOR };

interface Reply {
  id?: unknown;
  result?: { content: { type: string; text: string }[]; isError: boolean } & Record<string, unknown>;
  error?: { code: number; message: string };
}
let nextId = 1;
const call = async (d: McpDeps, name: string, args: unknown) =>
  (await handle({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } }, d)) as Reply;
const text = (r: Reply) => r.result!.content.map((c) => c.text).join('\n');

describe('MCP server: protocol', () => {
  it('initialize: answers with the client protocol version, the tools capability and the server name', async () => {
    const r = (await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } }, deps(world()))) as Reply;
    expect(r.id).toBe(1);
    expect(r.result).toMatchObject({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'lightkeeper' } });
  });

  it('initialize: an unknown client version gets the newest version the server speaks', async () => {
    const r = (await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } }, deps(world()))) as Reply;
    expect(r.result!.protocolVersion).toBe('2025-06-18');
  });

  it('tools/list: seven tools with closed schemas, none exposing an RPC url, a key or a force switch', async () => {
    const r = (await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, deps(world()))) as Reply;
    const tools = (r.result as unknown as { tools: { name: string; description: string; inputSchema: { additionalProperties: boolean; properties: Record<string, unknown>; required: string[] } }[] }).tools;
    expect(tools.map((t) => t.name).sort()).toEqual(['lk_explain', 'lk_monitor', 'lk_preflight', 'lk_report', 'lk_send_gasless', 'lk_who_paid', 'lk_why']);
    for (const t of tools) {
      expect(t.description.length).toBeGreaterThan(20);
      expect(t.inputSchema.additionalProperties).toBe(false);
      for (const p of Object.keys(t.inputSchema.properties)) expect(p).not.toMatch(/rpc|key|force|registry|seed/i);
    }
    expect(tools.find((t) => t.name === 'lk_preflight')!.inputSchema.required).toEqual(['sender', 'to', 'payer']);
    expect(TOOLS.length).toBe(7);
  });

  it('lk_report: read-only spend report from Sponsored events or tx hashes; no block scan for agents', () => {
    const report = TOOLS.find((t) => t.name === 'lk_report')!;
    expect(report.sends).toBeFalsy();
    expect(Object.keys(report.params)).not.toContain('scan');
    expect(toArgv(report, { sponsor: SPONSOR, fromBlock: 10, toBlock: 20 })).toEqual(['report', '--json', '--from-block=10', '--to-block=20', '--', SPONSOR]);
    const h = `0x${'ab'.repeat(32)}`;
    expect(toArgv(report, { sponsor: SPONSOR, hashes: [h] })).toEqual(['report', '--json', '--', SPONSOR, h]);
    expect(() => toArgv(report, { fromBlock: 1, toBlock: 2 })).toThrow(/sponsor is required/);
  });

  it('notifications and client responses get no reply; ping gets an empty result', async () => {
    const d = deps(world());
    expect(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }, d)).toBeUndefined();
    expect(await handle({ jsonrpc: '2.0', id: 9, result: {} }, d)).toBeUndefined();
    expect(await handle({ jsonrpc: '2.0', id: 3, method: 'ping' }, d)).toEqual({ jsonrpc: '2.0', id: 3, result: {} });
  });

  it('errors: unknown method, unknown tool, a batch and a non-request are JSON-RPC errors', async () => {
    const d = deps(world());
    expect(((await handle({ jsonrpc: '2.0', id: 4, method: 'resources/list' }, d)) as Reply).error!.code).toBe(-32601);
    expect(((await handle({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'lk_deploy', arguments: {} } }, d)) as Reply).error!.code).toBe(-32602);
    expect(((await handle([], d)) as Reply).error!.code).toBe(-32600);
    expect(((await handle('ping', d)) as Reply).error!.code).toBe(-32600);
    expect(((await handle({ id: 7, method: 'ping' }, d)) as Reply).error!.code).toBe(-32600);
  });

  it('a batch gets one array with a reply per request, and none for its notifications', async () => {
    const r = (await handle(
      [{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'nope' }, 5],
      deps(world()),
    )) as Reply[];
    expect(r.map((x) => x.id)).toEqual([1, 2, null]);
    expect(r[1].error!.code).toBe(-32601);
    expect(await handle([{ jsonrpc: '2.0', method: 'notifications/initialized' }], deps(world()))).toBeUndefined();
  });

  it('a tools/call sent as a notification is never executed', async () => {
    const w = world();
    const d = deps(w, { LK_SENDER_KEY: KEY, LK_MCP_ALLOW_SEND: '1' });
    expect(await handle({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'lk_send_gasless', arguments: TX } }, d)).toBeUndefined();
    expect(w.calls).toEqual([]);
  });

  it('schemas use single JSON types, and the send wait defaults to 45 s so a reply beats the usual client timeout', async () => {
    const r = (await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, deps(world()))) as Reply;
    const tools = (r.result as unknown as { tools: { name: string; inputSchema: { properties: Record<string, { type: unknown }> } }[] }).tools;
    for (const t of tools) for (const p of Object.values(t.inputSchema.properties)) expect(typeof p.type).toBe('string');
    const send = TOOLS.find((t) => t.name === 'lk_send_gasless')!;
    expect(toArgv(send, TX)).toContain('--timeout=45');
    expect(toArgv(send, { ...TX, timeoutSeconds: 300 })).toContain('--timeout=300');
    expect(() => toArgv(send, { ...TX, timeoutSeconds: 301 })).toThrow(/at most 300/);
  });

  it('amounts take the native token suffix pros (phrs still accepted), and the help names pros', () => {
    const send = TOOLS.find((t) => t.name === 'lk_send_gasless')!;
    expect(toArgv(send, { ...TX, value: '0.5pros' })).toContain('--value=0.5pros');
    expect(toArgv(send, { ...TX, value: '0.5PHRS' })).toContain('--value=0.5PHRS');
    expect(() => toArgv(send, { ...TX, value: '0.5btc' })).toThrow(/0\.5pros/);
    expect(send.params.value.description).toMatch(/0\.5pros/);
    const shown = TOOLS.flatMap((t) => [t.description, ...Object.values(t.params).map((p) => p.description)]).join('\n');
    expect(shown).not.toMatch(/phrs/i);
  });
});

describe('MCP server: tools', () => {
  it('lk_preflight: returns the full report as JSON', async () => {
    const w = world();
    const r = await call(deps(w), 'lk_preflight', { ...TX, sender: SENDER });
    expect(r.result!.isError).toBe(false);
    const report = JSON.parse(text(r)) as { ok: boolean; checks: { id: string; status: string }[]; tx: { gasLimit: string } };
    expect(report.ok).toBe(true);
    expect(report.checks.map((c) => c.id)).toContain('vault-gasprice');
    expect(BigInt(report.tx.gasLimit)).toBeGreaterThan(30_000n);
    expect(w.sent).toEqual([]);
  });

  it('lk_preflight: a sponsor rejection is a result (ok false, named error), not a tool failure', async () => {
    const w = world({ willPayError: encodeErrorResult({ abi: guardErrorsAbi, errorName: 'NotAuthorized' }) });
    const r = await call(deps(w), 'lk_preflight', { ...TX, sender: SENDER });
    expect(r.result!.isError).toBe(false);
    expect(JSON.parse(text(r)).ok).toBe(false);
    expect(text(r)).toContain('NotAuthorized');
  });

  it('lk_send_gasless: disabled unless LK_MCP_ALLOW_SEND=1, and then nothing touches the chain', async () => {
    const w = world();
    const r = await call(deps(w, { LK_SENDER_KEY: KEY }), 'lk_send_gasless', TX);
    expect(r.result!.isError).toBe(true);
    expect(text(r)).toMatch(/LK_MCP_ALLOW_SEND/);
    // only the exact value 1 enables it
    for (const v of ['0', 'true', 'yes', ' 1', '']) {
      const other = await call(deps(w, { LK_SENDER_KEY: KEY, LK_MCP_ALLOW_SEND: v }), 'lk_send_gasless', TX);
      expect(other.result!.isError, `LK_MCP_ALLOW_SEND="${v}"`).toBe(true);
    }
    expect(w.calls).toEqual([]);
  });

  it('lk_send_gasless: signs with LK_SENDER_KEY, sends once, reports the hash, never the key', async () => {
    const w = world({ receipt: { status: '0x1', blockNumber: '0x65', gasUsed: x(60_000n) } });
    const r = await call(deps(w, { LK_SENDER_KEY: KEY, LK_MCP_ALLOW_SEND: '1' }), 'lk_send_gasless', TX);
    expect(r.result!.isError).toBe(false);
    expect(w.sent.length).toBe(1);
    const tx = decodeSponsoredTx(w.sent[0] as Hex);
    expect(await recoverSender(tx)).toBe(SENDER);
    expect(tx.payer.toLowerCase()).toBe(SPONSOR);
    expect(text(r)).toContain(keccak256(w.sent[0] as Hex));
    expect(text(r)).toMatch(/result: success/);
    expect(text(r)).not.toContain(KEY.slice(2));
  });

  it('lk_send_gasless: a failed preflight is never sent (there is no force switch)', async () => {
    const w = world({ willPayError: encodeErrorResult({ abi: guardErrorsAbi, errorName: 'NotAuthorized' }) });
    const d = deps(w, { LK_SENDER_KEY: KEY, LK_MCP_ALLOW_SEND: '1' });
    const r = await call(d, 'lk_send_gasless', TX);
    expect(w.sent).toEqual([]);
    expect(text(r)).toMatch(/result: not sent/);
    const forced = await call(d, 'lk_send_gasless', { ...TX, force: true });
    expect(forced.result!.isError).toBe(true);
    expect(text(forced)).toMatch(/unknown argument: force/);
    expect(w.sent).toEqual([]);
  });

  it('lk_send_gasless: a reverted call is reported as charged to the sponsor', async () => {
    // status 0 and the sender's balance did not move: the sponsor paid for a call that reverted
    const w = world({ receipt: { status: '0x0', blockNumber: '0x65', gasUsed: x(60_000n), effectiveGasPrice: x(10n ** 9n) }, senderLoss: 0n });
    const r = await call(deps(w, { LK_SENDER_KEY: KEY, LK_MCP_ALLOW_SEND: '1' }), 'lk_send_gasless', TX);
    expect(text(r)).toMatch(/result: reverted \(the sponsor was still charged\)/);
  });

  it('lk_send_gasless: a sponsor decline (status 0, the sender paid the fee) is not reported as sponsor-charged, and is final', async () => {
    const w = world({ receipt: { status: '0x0', blockNumber: '0x65', gasUsed: x(60_000n), effectiveGasPrice: x(10n ** 9n) }, senderLoss: 60_000n * 10n ** 9n });
    const d = deps(w, { LK_SENDER_KEY: KEY, LK_MCP_ALLOW_SEND: '1' });
    const r = await call(d, 'lk_send_gasless', TX);
    expect(text(r)).toMatch(/result: declined by the sponsor/);
    expect(text(r)).not.toMatch(/sponsor was still charged/);
    // the outcome is final, so it does not hold later sends back as "unresolved"
    expect(text(await call(d, 'lk_send_gasless', TX))).not.toMatch(/unresolved|no known outcome|still pending/i);
  });

  it('lk_send_gasless: status 0 with no evidence of who paid is reported as not established', async () => {
    const w = world({ receipt: { status: '0x0', blockNumber: '0x65', gasUsed: x(60_000n) } });
    const r = await call(deps(w, { LK_SENDER_KEY: KEY, LK_MCP_ALLOW_SEND: '1' }), 'lk_send_gasless', TX);
    expect(text(r)).toMatch(/result: mined with status 0, but who paid is not established/);
    expect(text(r)).not.toMatch(/sponsor was still charged/);
  });

  it('lk_why: explains a mined transaction from validated hashes only', async () => {
    const w = world({ receipt: { status: '0x0', blockNumber: '0x65', gasUsed: x(60_000n), effectiveGasPrice: x(10n ** 9n) }, senderLoss: 60_000n * 10n ** 9n });
    const r = await call(deps(w), 'lk_why', { hashes: [keccak256('0x01')] });
    expect(JSON.parse(text(r).split('\nresult:')[0])[0]).toMatchObject({ verdict: 'declined', paidBy: 'sender' });
    const bad = world();
    const refused = await call(deps(bad), 'lk_why', { hashes: ['--json'] });
    expect(refused.error ?? refused.result?.isError).toBeTruthy();
    expect(bad.calls).toEqual([]);
  });

  it('arguments: flags cannot be smuggled in, and bad shapes are refused before any RPC call', async () => {
    const w = world();
    const d = deps(w, { LK_SENDER_KEY: KEY, LK_MCP_ALLOW_SEND: '1' });
    const bad: [string, unknown][] = [
      ['lk_preflight', { ...TX, sender: SENDER, to: '--force' }],
      ['lk_preflight', { ...TX, sender: SENDER, rpc: 'http://evil.example' }],
      ['lk_preflight', { ...TX, sender: SENDER, data: '0x123' }],
      ['lk_preflight', { ...TX, sender: SENDER, gas: -1 }],
      ['lk_preflight', { ...TX, sender: SENDER, gas: '1e9' }],
      ['lk_preflight', { ...TX, sender: SENDER, value: '1 --force' }],
      ['lk_preflight', { to: APP, payer: SPONSOR }],
      ['lk_preflight', [APP]],
      ['lk_who_paid', { hashes: ['--json'] }],
      ['lk_who_paid', { hashes: [] }],
      ['lk_who_paid', { hashes: 'not-a-list' }],
      ['lk_monitor', { sponsors: [SPONSOR, '--rpc=http://evil.example'] }],
      ['lk_monitor', { sponsors: Array(21).fill(SPONSOR) }],
      ['lk_explain', { data: 'DROP' }],
      ['lk_send_gasless', { ...TX, timeoutSeconds: 301 }],
      ['lk_send_gasless', { ...TX, sender: SENDER }],
      ['lk_preflight', { ...TX, sender: SENDER, __proto__: { force: true }, constructor: 'x' }],
    ];
    for (const [name, args] of bad) {
      const r = await call(d, name, args);
      expect(r.result!.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
    }
    expect(w.calls).toEqual([]);
  });

  describe('lk_send_gasless: no double send', () => {
    const env = { LK_SENDER_KEY: KEY, LK_MCP_ALLOW_SEND: '1' };
    const mined = { status: '0x1', blockNumber: '0x65', gasUsed: x(60_000n) };

    it('an error after the broadcast still reports the hash, and blocks further sends until it has a receipt', async () => {
      const w = world({ receiptThrows: true });
      const d = deps(w, env);
      const first = await call(d, 'lk_send_gasless', TX);
      expect(w.sent.length).toBe(1);
      const hash = keccak256(w.sent[0] as Hex);
      expect(text(first)).toContain(hash);
      expect(text(first)).toMatch(/do not resend/i);

      const second = await call(d, 'lk_send_gasless', TX);
      expect(second.result!.isError).toBe(true);
      expect(text(second)).toContain(hash);
      expect(text(second)).toMatch(/unresolved/);
      expect(w.sent.length).toBe(1);

      w.receiptThrows = false;
      const third = await call(d, 'lk_send_gasless', TX);
      expect(third.result!.isError).toBe(true); // still no receipt
      expect(w.sent.length).toBe(1);

      w.receipt = mined;
      const fourth = await call(d, 'lk_send_gasless', TX);
      expect(text(fourth)).toMatch(/result: success/);
      expect(w.sent.length).toBe(2);
    });

    it('a send that is not mined in time blocks the next one', async () => {
      const w = world();
      const d = deps(w, env);
      expect(text(await call(d, 'lk_send_gasless', TX))).toMatch(/result: not mined in time/);
      expect((await call(d, 'lk_send_gasless', TX)).result!.isError).toBe(true);
      expect(w.sent.length).toBe(1);
    });

    it('"nonce too low": a receipt shows that the transaction itself was mined; without one it is a rejection and does not block sending', async () => {
      const w = world({ sendError: { code: -32000, message: 'nonce too low' }, receipt: mined });
      expect(text(await call(deps(w, env), 'lk_send_gasless', TX))).toMatch(/result: success/);
      w.receipt = undefined;
      const d = deps(w, env);
      expect(text(await call(d, 'lk_send_gasless', TX))).toMatch(/result: rejected by the node/);
      w.sendError = undefined;
      w.receipt = mined;
      expect(text(await call(d, 'lk_send_gasless', TX))).toMatch(/result: success/);
      // the receipt cannot be read: not known, so it is never called rejected
      const u = world({ sendError: { code: -32000, message: 'nonce too low' }, receiptThrows: true });
      expect(text(await call(deps(u, env), 'lk_send_gasless', TX))).toMatch(/do not resend/i);
    });

    it('a rejection by the node is final: it is reported and does not block the next send', async () => {
      const w = world({ sendError: { code: -32000, message: 'sponsor rejected: willPay reverted' } });
      const d = deps(w, env);
      const r = await call(d, 'lk_send_gasless', TX);
      expect(text(r)).toMatch(/result: rejected by the node/);
      expect(text(r)).toMatch(/willPay reverted/);
      w.sendError = undefined;
      w.receipt = mined;
      expect(text(await call(d, 'lk_send_gasless', TX))).toMatch(/result: success/);
    });
  });

  describe('lk_send_gasless: operator limits', () => {
    const env = { LK_SENDER_KEY: KEY, LK_MCP_ALLOW_SEND: '1' };
    const mined = { status: '0x1', blockNumber: '0x65', gasUsed: x(60_000n) };

    it('value is refused by default, and capped by LK_MCP_MAX_VALUE', async () => {
      const w = world({ receipt: mined });
      const refused = await call(deps(w, env), 'lk_send_gasless', { ...TX, value: '1' });
      expect(refused.result!.isError).toBe(true);
      expect(text(refused)).toMatch(/LK_MCP_MAX_VALUE/);
      const capped = { ...env, LK_MCP_MAX_VALUE: '1gwei' };
      expect((await call(deps(w, capped), 'lk_send_gasless', { ...TX, value: '2gwei' })).result!.isError).toBe(true);
      expect(w.sent).toEqual([]);
      expect(text(await call(deps(w, capped), 'lk_send_gasless', { ...TX, value: '1gwei' }))).toMatch(/result: success/);
      expect(decodeSponsoredTx(w.sent[0] as Hex).value).toBe(1_000_000_000n);
      // a limit that cannot be read fails closed
      const before = w.sent.length;
      expect((await call(deps(w, { ...env, LK_MCP_MAX_VALUE: 'lots' }), 'lk_send_gasless', TX)).result!.isError).toBe(true);
      expect((await call(deps(w, { ...env, LK_MCP_MAX_SENDS: 'many' }), 'lk_send_gasless', TX)).result!.isError).toBe(true);
      expect(w.sent.length).toBe(before);
    });

    it('the most a send can cost in gas is capped, by default and by LK_MCP_MAX_FEE', async () => {
      const w = world({ receipt: mined });
      const greedy = { ...TX, gas: '1000000', maxFee: '20gwei' }; // up to 0.02 PROS
      const refused = await call(deps(w, env), 'lk_send_gasless', greedy);
      expect(text(refused)).toMatch(/20000000000000000 wei.*above the limit of 10000000000000000 wei/);
      expect(text(refused)).toMatch(/not sent/);
      expect(text(await call(deps(w, { ...env, LK_MCP_MAX_FEE: '1' }), 'lk_send_gasless', TX))).toMatch(/above the limit of 1 wei/); // also for gas the tool sized itself
      const unreadable = await call(deps(w, { ...env, LK_MCP_MAX_FEE: 'lots' }), 'lk_send_gasless', TX);
      expect(unreadable.result!.isError).toBe(true);
      expect(text(unreadable)).toMatch(/LK_MCP_MAX_FEE/);
      expect(w.sent).toEqual([]);
      expect(text(await call(deps(w, { ...env, LK_MCP_MAX_FEE: '0.02pros' }), 'lk_send_gasless', greedy))).toMatch(/result: success/);
      expect(TOOLS.flatMap((t) => Object.entries(t.params).flatMap(([k, p]) => [k, p.flag]))).not.toContain('max-cost'); // the agent cannot set it
      expect((await call(deps(w, env), 'lk_send_gasless', { ...TX, 'max-cost': '1pros' })).result!.isError).toBe(true);
    });

    it('LK_MCP_PAYERS and LK_MCP_TARGETS restrict who pays and what is called', async () => {
      const w = world({ receipt: mined });
      const other = '0x00000000000000000000000000000000000000c3';
      expect(text(await call(deps(w, { ...env, LK_MCP_PAYERS: other }), 'lk_send_gasless', TX))).toMatch(/payer .* not allowed/);
      expect(text(await call(deps(w, { ...env, LK_MCP_TARGETS: other }), 'lk_send_gasless', TX))).toMatch(/target .* not allowed/);
      expect(w.sent).toEqual([]);
      const ok = { ...env, LK_MCP_PAYERS: `${other}, ${SPONSOR.toUpperCase().replace('0X', '0x')}`, LK_MCP_TARGETS: APP };
      expect(text(await call(deps(w, ok), 'lk_send_gasless', TX))).toMatch(/result: success/);
    });

    it('LK_MCP_MAX_SENDS caps the sends of one server run (default 10)', async () => {
      const w = world({ receipt: mined });
      const d = deps(w, { ...env, LK_MCP_MAX_SENDS: '1' });
      expect(text(await call(d, 'lk_send_gasless', TX))).toMatch(/result: success/);
      const second = await call(d, 'lk_send_gasless', TX);
      expect(second.result!.isError).toBe(true);
      expect(text(second)).toMatch(/LK_MCP_MAX_SENDS/);
      expect(w.sent.length).toBe(1);

      const w2 = world({ receipt: mined });
      const d2 = deps(w2, env);
      for (let i = 0; i < 11; i++) await call(d2, 'lk_send_gasless', TX);
      expect(w2.sent.length).toBe(10);
    });
  });

  it('lk_explain: decodes a sponsor rejection', async () => {
    const data = encodeErrorResult({ abi: guardErrorsAbi, errorName: 'GasCapExceeded', args: [500_000n, 150_000n] });
    const r = await call(deps(world()), 'lk_explain', { data });
    expect(r.result!.isError).toBe(false);
    expect(text(r)).toMatch(/GasCapExceeded\(500000, 150000\)/);
  });

  it('an RPC failure is a tool error with the reason, and the RPC url (it may hold an API key) is redacted', async () => {
    const d = deps(world(), { LK_RPC: 'https://rpc.example/v2/SECRETKEY' });
    for (const shown of ['https://rpc.example/v2/SECRETKEY', 'https://RPC.example/v2/SECRETKEY/', 'POST /v2/SECRETKEY?id=1']) {
      d.request = async () => {
        throw new Error(`fetch failed for ${shown}`);
      };
      const r = await call(d, 'lk_who_paid', { hashes: [keccak256('0x01')] });
      expect(r.result!.isError).toBe(true);
      expect(text(r)).toMatch(/fetch failed/);
      expect(text(r), shown).not.toContain('SECRETKEY');
    }
  });
});

describe('MCP server: stdio transport', () => {
  it('answers one JSON line per request, in order, and survives a malformed line', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on('data', (c: Buffer) => chunks.push(c.toString('utf8')));
    const done = serve(input, output, deps(world()));
    // the first line carries a byte-order mark, as some shells add one to piped input
    input.write('\uFEFF' + JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
    input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    input.write('{not json\n');
    input.write('\n');
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'lk_preflight', arguments: { ...TX, sender: SENDER } } }) + '\r\n');
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }) + '\n');
    input.end();
    await done;
    const lines = chunks.join('').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Reply);
    // a tool call does not hold up ping or a parse error, so only the set of replies is fixed
    expect(lines.map((l) => String(l.id)).sort()).toEqual(['1', '2', '3', 'null']);
    expect(lines.find((l) => l.id === null)!.error!.code).toBe(-32700);
    expect(lines.find((l) => l.id === 2)!.result!.isError).toBe(false);
  });

  it('a slow tool call does not block ping, and tool calls still run one at a time', async () => {
    const w = world();
    const d = deps(w);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let running = 0;
    let maxRunning = 0;
    const inner = d.request!;
    d.request = async (m, p) => {
      if (m === 'eth_chainId') {
        running++;
        maxRunning = Math.max(maxRunning, running);
        await gate;
        running--;
      }
      return inner(m, p);
    };
    const input = new PassThrough();
    const output = new PassThrough();
    const ids: unknown[] = [];
    output.on('data', (c: Buffer) => ids.push(...c.toString('utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as Reply).id)));
    const done = serve(input, output, d);
    const preflight = (id: number) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'lk_preflight', arguments: { ...TX, sender: SENDER } } }) + '\n';
    input.write(preflight(1));
    input.write(preflight(2));
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }) + '\n');
    await new Promise((r) => setTimeout(r, 50));
    expect(ids).toEqual([3]);
    release();
    input.end();
    await done;
    expect(ids).toEqual([3, 1, 2]);
    expect(maxRunning).toBe(1);
  });

  it('as a real process: stdout carries only protocol lines, and the server is read-only by default', () => {
    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'lk_explain', arguments: { data: encodeErrorResult({ abi: guardErrorsAbi, errorName: 'NotAuthorized' }) } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'lk_send_gasless', arguments: TX } },
    ];
    const r = spawnSync(process.execPath, [join('node_modules', 'tsx', 'dist', 'cli.mjs'), join('src', 'mcp.ts')], {
      input: requests.map((q) => JSON.stringify(q)).join('\n') + '\n',
      env: { ...process.env, LK_MCP_ALLOW_SEND: '', LK_SENDER_KEY: KEY, LK_RPC: 'http://127.0.0.1:1' },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(r.status).toBe(0);
    const lines = r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Reply);
    expect(lines.map((l) => l.id)).toEqual([1, 2, 3, 4]);
    expect(text(lines[2])).toMatch(/NotAuthorized/);
    expect(lines[3].result!.isError).toBe(true);
    expect(text(lines[3])).toMatch(/sending is disabled/);
    expect(r.stderr).toMatch(/read-only/);
  }, 35_000); // above the 30 s the process itself gets
});
