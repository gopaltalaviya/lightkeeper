import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUiServer, READ_METHODS, type UiOptions } from '../src/ui-server.ts';

let dir: string;
let upstream: Server;
let ui: Server;
let base: string;
let upPort: number;
let mode: 'ok' | 'big' | 'echo' = 'ok';
const seen: string[] = [];
const SECRET = 'k3yS3cr3t';

const listen = (s: Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as { port: number }).port)));
const JSON_HDR = { 'content-type': 'application/json' };
const rpc = (method: string, params: unknown[] = [], headers: Record<string, string> = {}) =>
  fetch(`${base}/rpc`, { method: 'POST', headers: { ...JSON_HDR, ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
const ADDR = '0x6971878d08a820dcd2ac83a879752788ade4f6c5';

/** A raw request with a chosen Host header (fetch cannot set Host). */
function raw(path: string, host: string, method = 'GET', body?: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port: u.port, path, method, headers: { host, ...headers } }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode!, body: b }));
    });
    r.on('error', reject);
    r.end(body);
  });
}

const opts = (o: Partial<UiOptions> = {}): UiOptions => ({
  root: dir, proofConfig: join(dir, 'proof.config.json'), proofState: join(dir, 'proof-state.json'),
  rpcUrl: `http://127.0.0.1:${upPort}/v1/${SECRET}`, registry: ADDR, explorer: 'https://explorer.test', chainId: 688689, ...o,
});

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'lk-ui-'));
  mkdirSync(join(dir, 'web'));
  writeFileSync(join(dir, 'web', 'index.html'), '<!doctype html><title>t</title>');
  writeFileSync(join(dir, 'secret.txt'), 'not public');
  writeFileSync(join(dir, 'proof.config.json'), JSON.stringify({ sponsor: '0x1' }));
  upstream = createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      const j = JSON.parse(b);
      seen.push(j.method);
      res.setHeader('content-type', 'application/json');
      if (mode === 'big') return res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result: '0x' + 'ab'.repeat(3_000_000) }));
      if (mode === 'echo') return res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, error: { code: -32000, message: `invalid api key at ${req.url}` } }));
      res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result: '0xa8371' }));
    });
  });
  upPort = await listen(upstream);
  ui = createUiServer(opts());
  base = `http://127.0.0.1:${await listen(ui)}`;
});

afterAll(() => {
  ui?.close();
  upstream?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('local UI server', () => {
  it('serves the page with a strict Content-Security-Policy', async () => {
    const r = await fetch(`${base}/`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toMatch(/text\/html/);
    const csp = r.headers.get('content-security-policy') ?? '';
    expect(csp).toMatch(/default-src 'self'/);
    expect(csp).toMatch(/connect-src 'self'/);
    expect(csp).toMatch(/frame-ancestors 'self'/);
    expect(await r.text()).toContain('<title>t</title>');
  });

  it('forwards read-only RPC methods to the configured node', async () => {
    const r = await rpc('eth_chainId');
    expect(r.status).toBe(200);
    expect((await r.json()).result).toBe('0xa8371');
    expect(seen).toContain('eth_chainId');
  });

  it('refuses every method that could send or sign, without contacting the node', async () => {
    const before = seen.length;
    for (const m of ['eth_sendRawTransaction', 'eth_sendTransaction', 'eth_sign', 'personal_sign', 'anvil_setBalance', 'debug_traceTransaction']) {
      const r = await rpc(m);
      expect(r.status, m).toBe(403);
    }
    expect(seen.length).toBe(before);
    expect(READ_METHODS.has('eth_sendRawTransaction')).toBe(false);
  });

  it('refuses batches, malformed bodies and oversized bodies', async () => {
    const batch = await fetch(`${base}/rpc`, { method: 'POST', headers: JSON_HDR, body: JSON.stringify([{ method: 'eth_chainId' }]) });
    expect(batch.status).toBe(400);
    const bad = await fetch(`${base}/rpc`, { method: 'POST', headers: JSON_HDR, body: '{nope' });
    expect(bad.status).toBe(400);
    const big = await fetch(`${base}/rpc`, { method: 'POST', headers: JSON_HDR, body: JSON.stringify({ method: 'eth_call', params: ['x'.repeat(300_000)] }) });
    expect(big.status).toBe(413);
  });

  it('serves only the page folder and the two proof files, never other repo files', async () => {
    for (const p of ['/secret.txt', '/../secret.txt', '/web/../secret.txt', '/%2e%2e/secret.txt', '/package.json', '/con.html', '/NUL.js', '/aux.css', '/com1.html']) {
      const r = await fetch(`${base}${p}`);
      expect(r.status, p).toBe(404);
    }
    const cfg = await fetch(`${base}/api/proof-config`);
    expect(cfg.status).toBe(200);
    expect(await cfg.json()).toEqual({ sponsor: '0x1' });
    expect((await fetch(`${base}/api/proof-state`)).status).toBe(404); // not written yet
  });

  it('serves a proof file only when it is JSON (a mistyped --state .env is never published)', async () => {
    writeFileSync(join(dir, 'proof-state.json'), `LK_DEPLOYER_KEY=0x${'1'.repeat(64)}\n`);
    const r = await fetch(`${base}/api/proof-state`);
    expect(r.status).toBe(404);
    expect(await r.text()).not.toContain('LK_DEPLOYER_KEY');
    rmSync(join(dir, 'proof-state.json'));
  });

  it('exposes the non-secret settings the page needs (never the RPC URL itself)', async () => {
    const j = await (await fetch(`${base}/api/config`)).json();
    expect(j).toEqual({ registry: ADDR, explorer: 'https://explorer.test', chainId: 688689, rpcLocal: true });
  });

  it('tells the page whether the RPC is a local chain, so it never labels a test chain as the live network', async () => {
    for (const [url, local] of [['http://localhost:8545', true], ['http://[::1]:8545', true], ['http://127.0.0.5:8545', true], ['https://atlantic.dplabs-internal.com', false], ['https://rpc.example/127.0.0.1', false]] as const) {
      const s = createUiServer(opts({ rpcUrl: url }));
      const port = await listen(s);
      try {
        const j = await (await fetch(`http://127.0.0.1:${port}/api/config`)).json();
        expect(j.rpcLocal, url).toBe(local);
        expect(JSON.stringify(j)).not.toContain(new URL(url).host);
      } finally {
        s.close();
      }
    }
  });
});

describe('local UI server: cross-site and upstream abuse', () => {
  it('rejects any Host other than 127.0.0.1 / localhost on its own port (DNS rebinding)', async () => {
    const port = new URL(base).port;
    for (const p of ['/', '/api/config', '/api/proof-config']) {
      expect((await raw(p, 'evil.example:' + port)).status, p).toBe(403);
      expect((await raw(p, '127.0.0.1:1')).status, p).toBe(403);
    }
    const before = seen.length;
    const body = JSON.stringify({ method: 'eth_chainId', params: [] });
    expect((await raw('/rpc', 'evil.example:' + port, 'POST', body, JSON_HDR)).status).toBe(403);
    expect(seen.length).toBe(before);
    expect((await raw('/', 'localhost:' + port)).status).toBe(200);
    expect((await raw('/', '127.0.0.1:' + port)).status).toBe(200);
  });

  it('rejects cross-site POSTs: a non-JSON content type or a foreign Origin never reaches the node', async () => {
    const before = seen.length;
    const plain = await fetch(`${base}/rpc`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ method: 'eth_chainId', params: [] }) });
    expect(plain.status).toBe(415);
    expect((await rpc('eth_chainId', [], { origin: 'https://evil.example' })).status).toBe(403);
    expect(seen.length).toBe(before);
    expect((await rpc('eth_chainId', [], { origin: base })).status).toBe(200);
  });

  it('checks the shape of every forwarded call: no state overrides, extra fields or unbounded log ranges', async () => {
    const before = seen.length;
    const bad: [string, unknown[]][] = [
      ['eth_call', [{ to: ADDR, data: '0x' }, 'latest', { [ADDR]: { balance: '0x1' } }]],
      ['eth_call', [{ to: ADDR, data: '0x', gas: '0xffffffff' }, 'latest']],
      ['eth_call', [{ to: 'nope', data: '0x' }, 'latest']],
      ['eth_getLogs', [{ fromBlock: '0x0', toBlock: '0x10' }]],
      ['eth_getLogs', [{ address: ADDR, fromBlock: '0x0', toBlock: '0x100000' }]],
      ['eth_getLogs', [{ address: ADDR, fromBlock: 'earliest', toBlock: 'latest' }]],
      ['eth_getBalance', ['0xnotanaddress', 'latest']],
      ['eth_getBlockByNumber', ['latest', true]],
      ['eth_chainId', ['extra']],
    ];
    for (const [m, p] of bad) expect((await rpc(m, p)).status, `${m} ${JSON.stringify(p).slice(0, 60)}`).toBe(400);
    expect(seen.length).toBe(before);
    const good: [string, unknown[]][] = [
      ['eth_call', [{ to: ADDR, data: '0x59355736' }, 'latest']],
      ['eth_call', [{ to: ADDR, data: '0x59355736' }, '0x10']],
      ['eth_getLogs', [{ address: ADDR, topics: ['0x' + '8'.repeat(64)], fromBlock: '0x1', toBlock: '0x259' }]],
      ['eth_getBalance', [ADDR, 'latest']],
      ['eth_getBlockByNumber', ['0x10', false]],
    ];
    for (const [m, p] of good) expect((await rpc(m, p)).status, m).toBe(200);
  });

  it('caps the size of what it relays back', async () => {
    mode = 'big';
    try {
      const r = await rpc('eth_chainId');
      expect(r.status).toBe(502);
      expect(await r.text()).toMatch(/too large/);
    } finally {
      mode = 'ok';
    }
  });

  it('never reveals the RPC URL (it may carry an API key): not in errors, not in relayed node errors', async () => {
    mode = 'echo';
    try {
      const r = await rpc('eth_chainId');
      expect(await r.text()).not.toContain(SECRET);
    } finally {
      mode = 'ok';
    }
    const down = createUiServer(opts({ rpcUrl: `http://127.0.0.1:1/x/${SECRET}` }));
    const port = await listen(down);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/rpc`, { method: 'POST', headers: JSON_HDR, body: JSON.stringify({ method: 'eth_chainId', params: [] }) });
      expect(r.status).toBe(502);
      expect(await r.text()).not.toContain(SECRET);
    } finally {
      down.close();
    }
  });

  it('refuses an RPC URL with a user name or password at startup, without repeating it (no request could succeed)', () => {
    let message = '';
    try {
      createUiServer(opts({ rpcUrl: `http://user:${SECRET}@127.0.0.1:1/` }));
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/user name or password/);
    expect(message).not.toContain(SECRET);
  });

  it('refuses unsafe settings at startup: a non-http explorer or RPC URL', () => {
    expect(() => createUiServer(opts({ explorer: 'javascript:alert(1)' }))).toThrow(/explorer/i);
    expect(() => createUiServer(opts({ rpcUrl: `not a url ${SECRET}` }))).toThrow(/LK_RPC/);
    try {
      createUiServer(opts({ rpcUrl: `not a url ${SECRET}` }));
    } catch (e) {
      expect((e as Error).message).not.toContain(SECRET);
    }
  });
});
