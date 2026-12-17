/**
 * Minimal JSON-RPC transport. Lightkeeper talks raw JSON-RPC so that the Pharos 0x53 transaction type
 * (unknown to generic client libraries) is never reformatted, and so every call is easy to mock.
 */
import type { Address, Hex } from 'viem';
import type { RpcClient } from './attribute.ts';
import type { PreflightClient, Pricing } from './preflight.ts';

export type RawRequest = (method: string, params: unknown[]) => Promise<unknown>;

export interface HttpOptions {
  timeoutMs?: number;
  /** Retries for rate limits (HTTP 429 or a JSON-RPC rate-limit error), 5xx and network failures. Default 6 (~30 s). */
  retries?: number;
  /** Client-side throttle: at most `max` requests (attempts) per `windowMs`. */
  limit?: RateLimit;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface RateLimit {
  max: number;
  windowMs: number;
}

/** Parses LK_RPC_LIMIT, "requests/seconds" (e.g. "450/300"); unset or "off" disables the throttle. */
export function parseRateLimit(v: string | undefined): RateLimit | undefined {
  if (v === undefined || v === '' || v === 'off') return undefined;
  const m = /^(\d+)\/(\d+)$/.exec(v);
  if (!m || Number(m[1]) < 1 || Number(m[2]) < 1) throw new Error(`LK_RPC_LIMIT must look like "450/300" (requests/seconds) or "off", got "${v}"`);
  return { max: Number(m[1]), windowMs: Number(m[2]) * 1000 };
}

const MAX_RETRY_AFTER_MS = 60_000;
/** -32011 is the Atlantic RPC's per-second limit. An error with revert data (hex) is the call's own answer, whatever its text says. */
export const isRateLimitError = (e: { code?: unknown; message?: string; data?: unknown }) =>
  e.code === -32005 || e.code === -32011 || e.code === 429 || typeof e.data !== 'string' && /rate.?limit|request limit|too many requests|request too fast/i.test(e.message ?? '');

/** Retry-After as seconds or an HTTP date, in ms (capped); undefined when absent or unreadable. */
function retryAfterMs(res: Response, now: number): number | undefined {
  const v = res.headers.get('retry-after');
  if (!v) return undefined;
  const ms = /^\d+$/.test(v.trim()) ? Number(v) * 1000 : Date.parse(v) - now;
  return Number.isFinite(ms) && ms >= 0 ? Math.min(ms, MAX_RETRY_AFTER_MS) : undefined;
}

/**
 * HTTP JSON-RPC. Transient failures are retried with exponential backoff (0.5 s, 1 s, 2 s, ...), or longer
 * when the server's Retry-After asks (capped at 60 s). Re-sending is safe for every method used here,
 * including eth_sendRawTransaction: the same signed bytes are the same transaction. Any other JSON-RPC
 * error (e.g. a revert) is final and becomes an Error carrying `code` and revert `data`.
 */
export function httpRequest(url: string, opts: HttpOptions = {}): RawRequest {
  const retries = opts.retries ?? 6;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const sent: number[] = []; // attempt times inside the current window (oldest first)
  const throttle = async () => {
    const lim = opts.limit;
    if (!lim) return;
    for (;;) {
      const t = now();
      while (sent.length && sent[0] <= t - lim.windowMs) sent.shift();
      if (sent.length < lim.max) break;
      await sleep(sent[0] + lim.windowMs - t);
    }
    sent.push(now());
  };
  let id = 0;
  const parsed = URL.canParse(url) ? new URL(url) : undefined;
  const usable = !!parsed && /^https?:$/.test(parsed.protocol);
  return async (method, params) => {
    if (!usable) throw new Error('the RPC URL is not a valid http(s) address (check LK_RPC or --rpc)'); // not echoed: it may hold an API key
    if (parsed.username || parsed.password) throw new Error('the RPC URL must not contain a user name or password (check LK_RPC or --rpc)'); // fetch refuses it, and would repeat it
    let last = '';
    let wait: number | undefined;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const backoff = 500 * 2 ** (attempt - 1);
      if (attempt > 0) await sleep(wait !== undefined && wait > backoff ? wait : backoff);
      wait = undefined;
      await throttle();
      let res: Response;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
          signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
        });
      } catch (e) {
        last = `${method}: network error (${(e as Error).message})`;
        continue;
      }
      if (res.status === 429 || res.status >= 500) {
        last = `${method}: HTTP ${res.status} from RPC`;
        wait = retryAfterMs(res, now());
        continue;
      }
      if (!res.ok) throw new Error(`${method}: HTTP ${res.status} from RPC`);
      const body = (await res.json()) as { result?: unknown; error?: { code: number; message: string; data?: unknown } };
      if (body.error && isRateLimitError(body.error)) {
        last = `${method}: ${body.error.message} (rate limited)`;
        continue;
      }
      if (body.error) throw Object.assign(new Error(`${method}: ${body.error.message}`), { code: body.error.code, data: body.error.data });
      return body.result;
    }
    throw new Error(`${last} (gave up after ${retries} retries)`);
  };
}

export const rpcClient = (req: RawRequest): RpcClient => ({ request: ({ method, params }) => req(method, params) });

const hex = (n: bigint) => `0x${n.toString(16)}`;

export function preflightClient(req: RawRequest): PreflightClient {
  return {
    getCode: async ({ address }) => (await req('eth_getCode', [address, 'latest'])) as Hex,
    getBalance: async ({ address }) => BigInt((await req('eth_getBalance', [address, 'latest'])) as string),
    getTransactionCount: async ({ address }) => Number(BigInt((await req('eth_getTransactionCount', [address, 'pending'])) as string)),
    getBlock: async () => {
      const b = (await req('eth_getBlockByNumber', ['latest', false])) as { baseFeePerGas?: string; number?: string };
      return { baseFeePerGas: b.baseFeePerGas ? BigInt(b.baseFeePerGas) : null, number: b.number ? BigInt(b.number) : null };
    },
    call: async ({ account, to, data, value, ...p }) => ({
      data: (await req('eth_call', pricedParams({ from: account, to, data, ...(value ? { value: hex(value) } : {}) }, p))) as Hex,
    }),
    estimateGas: async ({ account, to, data, value, ...p }) =>
      BigInt((await req('eth_estimateGas', pricedParams({ from: account as Address, ...(to ? { to } : {}), data, value: hex(value) }, p, true))) as string),
  };
}

/**
 * JSON-RPC params for a simulated call: the call object with gasPrice/gas, the block (pinned or latest)
 * and, when given, a state override as the third parameter. Unpriced estimates keep their one-parameter form.
 */
function pricedParams(callObj: Record<string, unknown>, p: Pricing, estimate = false): unknown[] {
  const obj = { ...callObj, ...(p.gasPrice !== undefined ? { gasPrice: hex(p.gasPrice) } : {}), ...(p.gas !== undefined ? { gas: hex(p.gas) } : {}) };
  const block = p.blockNumber !== undefined ? hex(p.blockNumber) : 'latest';
  const overrides = p.stateOverride?.length
    ? Object.fromEntries(p.stateOverride.map((o) => [o.address, o.balance !== undefined ? { balance: hex(o.balance) } : {}]))
    : undefined;
  if (overrides) return [obj, block, overrides];
  if (estimate && p.blockNumber === undefined) return [obj];
  return [obj, block];
}
