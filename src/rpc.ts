/**
 * Minimal JSON-RPC transport. Lightkeeper talks raw JSON-RPC so that the Pharos 0x53 transaction type
 * (unknown to generic client libraries) is never reformatted, and so every call is easy to mock.
 */
import type { Address, Hex } from 'viem';
import type { RpcClient } from './attribute.ts';
import type { PreflightClient } from './preflight.ts';

export type RawRequest = (method: string, params: unknown[]) => Promise<unknown>;

export interface HttpOptions {
  timeoutMs?: number;
  /** Retries for rate limits (429), server errors (5xx) and network failures. Default 4. */
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * HTTP JSON-RPC. Transient failures are retried with exponential backoff (0.5 s, 1 s, 2 s, ...).
 * A JSON-RPC error (e.g. a revert) is final and becomes an Error carrying `code` and revert `data`.
 */
export function httpRequest(url: string, opts: HttpOptions = {}): RawRequest {
  const retries = opts.retries ?? 4;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let id = 0;
  return async (method, params) => {
    let last = '';
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) await sleep(500 * 2 ** (attempt - 1));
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
        continue;
      }
      if (!res.ok) throw new Error(`${method}: HTTP ${res.status} from RPC`);
      const body = (await res.json()) as { result?: unknown; error?: { code: number; message: string; data?: unknown } };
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
      const b = (await req('eth_getBlockByNumber', ['latest', false])) as { baseFeePerGas?: string };
      return { baseFeePerGas: b.baseFeePerGas ? BigInt(b.baseFeePerGas) : null };
    },
    call: async ({ account, to, data, value }) => ({
      data: (await req('eth_call', [{ from: account, to, data, ...(value ? { value: hex(value) } : {}) }, 'latest'])) as Hex,
    }),
    estimateGas: async ({ account, to, data, value }) =>
      BigInt((await req('eth_estimateGas', [{ from: account as Address, ...(to ? { to } : {}), data, value: hex(value) }])) as string),
  };
}
