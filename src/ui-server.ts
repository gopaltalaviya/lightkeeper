/**
 * The local Lightkeeper console server: serves web/, a read-only JSON-RPC relay to the configured node
 * (so the page works against RPCs that do not send CORS headers), and the proof files of this checkout.
 *
 * Threat model: the server listens on 127.0.0.1, but any website the user visits can still try to reach
 * it. So it accepts only its own Host (DNS rebinding), only JSON POSTs from its own origin (cross-site
 * requests), only a fixed list of read methods with checked parameter shapes (no state overrides, no
 * unbounded log ranges), caps request and response sizes, and never reveals the RPC URL, which may carry
 * an API key. No key is ever involved: nothing here can send or sign.
 */
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;
const DATA = /^0x([0-9a-fA-F]{2}){0,4096}$/;
const BLOCK = /^(latest|pending|safe|finalized|0x[0-9a-fA-F]{1,16})$/;
/** Widest eth_getLogs range the relay forwards (the page asks for 600 blocks). */
export const MAX_LOG_RANGE = 5000n;
const MAX_BODY = 256 * 1024;
const MAX_RESPONSE = 5 * 1024 * 1024;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const onlyKeys = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).every((k) => keys.includes(k));
const callObj = (o: unknown) =>
  isObj(o) && onlyKeys(o, ['to', 'data', 'from']) && typeof o.to === 'string' && ADDR.test(o.to) && typeof o.data === 'string' && DATA.test(o.data) &&
  (o.from === undefined || (typeof o.from === 'string' && ADDR.test(o.from)));
function logFilter(o: unknown): boolean {
  if (!isObj(o) || !onlyKeys(o, ['address', 'topics', 'fromBlock', 'toBlock'])) return false;
  if (typeof o.address !== 'string' || !ADDR.test(o.address)) return false;
  if (o.topics !== undefined && !(Array.isArray(o.topics) && o.topics.length <= 4 && o.topics.every((t) => t === null || (typeof t === 'string' && HASH.test(t))))) return false;
  if (typeof o.fromBlock !== 'string' || typeof o.toBlock !== 'string' || !/^0x[0-9a-fA-F]{1,16}$/.test(o.fromBlock) || !/^0x[0-9a-fA-F]{1,16}$/.test(o.toBlock)) return false;
  const from = BigInt(o.fromBlock), to = BigInt(o.toBlock);
  return from <= to && to - from < MAX_LOG_RANGE;
}
const str = (re: RegExp) => (v: unknown) => typeof v === 'string' && re.test(v);
/** The read methods the console uses, each with the exact parameter shape it may forward. */
const SHAPES: Record<string, ((v: unknown) => boolean)[]> = {
  eth_chainId: [],
  eth_blockNumber: [],
  eth_gasPrice: [],
  eth_call: [callObj, str(BLOCK)],
  eth_getBalance: [str(ADDR), str(BLOCK)],
  eth_getCode: [str(ADDR), str(BLOCK)],
  eth_getTransactionCount: [str(ADDR), str(BLOCK)],
  eth_getBlockByNumber: [str(BLOCK), (v) => v === false],
  eth_getLogs: [logFilter],
  eth_getTransactionByHash: [str(HASH)],
  eth_getTransactionReceipt: [str(HASH)],
};
export const READ_METHODS = new Set(Object.keys(SHAPES));
const shapeOk = (method: string, params: unknown[]) => SHAPES[method].length === params.length && SHAPES[method].every((check, i) => check(params[i]));

export interface UiOptions {
  /** The checkout root: the page is served from its web/ folder. */
  root: string;
  /** The proof config and proof state files to publish (the only other files served, and only if JSON). */
  proofConfig: string;
  proofState: string;
  rpcUrl: string;
  registry: string;
  explorer: string;
  chainId: number;
}

const TYPES: Record<string, string> = { html: 'text/html; charset=utf-8', svg: 'image/svg+xml', css: 'text/css', js: 'text/javascript' };
/** web/ is flat: a published name is letters, digits, dots, dashes; never a path, never a Windows device name. */
const WEB_NAME = /^\/([a-z0-9][a-z0-9.-]*\.(html|svg|css|js))$/i;
const DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

function send(res: ServerResponse, status: number, body: string, type = 'application/json') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
  res.end(body);
}
const fail = (res: ServerResponse, status: number, error: string) => send(res, status, JSON.stringify({ error }));

function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        resolve(null);
        req.removeAllListeners('data');
        req.resume();
      } else parts.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    req.on('error', reject);
  });
}

/** Reads at most `max` bytes of a response body; null when it is larger. */
async function readCapped(r: Response, max: number): Promise<string | null> {
  if (!r.body) return '';
  const reader = r.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  return Buffer.concat(parts).toString('utf8');
}

export function createUiServer(o: UiOptions): Server {
  let rpc: URL;
  try {
    rpc = new URL(o.rpcUrl);
  } catch {
    throw new Error('LK_RPC is not a valid URL'); // never echo it: it may carry an API key
  }
  if (rpc.protocol !== 'http:' && rpc.protocol !== 'https:') throw new Error('LK_RPC must be an http(s) URL');
  if (rpc.username || rpc.password) throw new Error('LK_RPC must not contain a user name or password'); // fetch refuses such a URL
  if (!/^https?:\/\/[^\s"'<>]+$/.test(o.explorer)) throw new Error('the explorer URL must be http(s)');
  // pieces of the RPC URL that could identify a key, removed from anything relayed back
  const secrets = [o.rpcUrl, rpc.username, rpc.password, rpc.pathname.length > 1 ? rpc.pathname : '', rpc.search]
    .flatMap((v) => [v, ...v.split(/[/?&=]/)])
    .filter((v) => v.length >= 6 && v !== rpc.protocol);
  // loopback RPC = a local test chain (anvil): the page must not call it the live network
  const host = rpc.hostname.replace(/^\[|\]$/g, '');
  const rpcLocal = host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
  const redact = (t: string) => secrets.reduce((acc, s) => acc.split(s).join('<redacted>'), t);

  async function relay(req: IncomingMessage, res: ServerResponse) {
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return fail(res, 415, 'JSON requests only');
    const body = await readBody(req);
    if (body === null) return fail(res, 413, 'request too large');
    let j: { id?: unknown; method?: unknown; params?: unknown };
    try {
      j = JSON.parse(body);
    } catch {
      return fail(res, 400, 'malformed JSON');
    }
    if (!isObj(j) || typeof j.method !== 'string') return fail(res, 400, 'one JSON-RPC request object expected');
    if (!READ_METHODS.has(j.method)) return fail(res, 403, `${j.method.slice(0, 64)} is not a read method; the console never sends or signs`);
    const params = j.params === undefined ? [] : j.params;
    if (!Array.isArray(params) || !shapeOk(j.method, params)) return fail(res, 400, `unexpected parameters for ${j.method}`);
    const id = typeof j.id === 'number' || typeof j.id === 'string' ? j.id : 1;
    let up: Response;
    try {
      up = await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id, method: j.method, params }), signal: AbortSignal.timeout(30_000) });
    } catch {
      return fail(res, 502, 'RPC unreachable');
    }
    const text = await readCapped(up, MAX_RESPONSE).catch(() => undefined);
    if (text === undefined) return fail(res, 502, 'RPC unreachable');
    if (text === null) return fail(res, 502, 'RPC response too large');
    send(res, up.status, redact(text));
  }

  return createServer(async (req, res) => {
    try {
      // DNS rebinding: a page on another name that resolves to 127.0.0.1 sends that name as Host
      const port = req.socket.localPort;
      const own = [`127.0.0.1:${port}`, `localhost:${port}`];
      if (!own.includes((req.headers.host ?? '').toLowerCase())) return fail(res, 403, 'unexpected Host');
      const origin = req.headers.origin;
      if (origin !== undefined && !own.some((h) => origin.toLowerCase() === `http://${h}`)) return fail(res, 403, 'cross-origin request refused');
      const path = decodeURIComponent((req.url ?? '/').split('?')[0]);
      if (req.method === 'POST' && path === '/rpc') return await relay(req, res);
      if (req.method !== 'GET') return fail(res, 405, 'method not allowed');
      if (path === '/api/config') return send(res, 200, JSON.stringify({ registry: o.registry, explorer: o.explorer, chainId: o.chainId, rpcLocal }));
      const file = path === '/api/proof-config' ? o.proofConfig : path === '/api/proof-state' ? o.proofState : undefined;
      if (file) {
        const s = await readFile(file, 'utf8').catch(() => null);
        if (s === null) return fail(res, 404, 'not found');
        try {
          JSON.parse(s); // only a JSON proof file is published: a mistyped path never leaks e.g. an .env
        } catch {
          return fail(res, 404, 'not a JSON proof file');
        }
        return send(res, 200, s);
      }
      const m = WEB_NAME.exec(path === '/' ? '/index.html' : path);
      if (m && !DEVICE.test(m[1])) {
        const s = await readFile(join(o.root, 'web', m[1])).catch(() => null);
        if (s) {
          res.writeHead(200, { 'content-type': TYPES[m[2].toLowerCase()], 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': CSP });
          return res.end(s);
        }
      }
      fail(res, 404, 'not found');
    } catch {
      fail(res, 400, 'bad request');
    }
  });
}
