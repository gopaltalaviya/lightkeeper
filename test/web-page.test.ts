/**
 * Static checks on the console page (web/index.html): self-contained, script parses, every element the
 * script looks up exists, accessible names and focus, and text contrast that meets WCAG AA in both themes.
 */
import { readFileSync } from 'node:fs';
import { keccak256, toFunctionSelector, toHex } from 'viem';
import { describe, expect, it } from 'vitest';
import { assess } from '../src/monitor.ts';

const html = readFileSync('web/index.html', 'utf8');
const script = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
const css = html.slice(html.indexOf('<style>') + 7, html.indexOf('</style>'));

function tokens(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-f]{3,6})/gi)) out[m[1]] = m[2];
  return out;
}
function lum(hex: string): number {
  const h = hex.length === 4 ? hex.slice(1).split('').map((c) => c + c).join('') : hex.slice(1);
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

describe('console page', () => {
  it('every selector the console calls is the keccak of the getter it means', () => {
    const block = script.slice(script.indexOf('const S = {'), script.indexOf('};', script.indexOf('const S = {')));
    const S = Object.fromEntries([...block.matchAll(/(\w+):\s*'(0x[0-9a-f]{8})'/g)].map((m) => [m[1], m[2]]));
    const signatures: Record<string, string> = {
      locked: 'lockedBalanceOf(address)', withdrawal: 'withdrawalOf(address)', maxGasPrice: 'maxGasPriceOf(address)',
      owner: 'owner()', paused: 'paused()', limits: 'limits()', allowlisted: 'allowlisted(address)', budgets: 'budgets(address)',
      poolUsed: 'poolWeiUsed()', poolStart: 'poolPeriodStart()', voucherSigner: 'voucherSigner()', pqRoot: 'pqRoot()', blocked: 'blocked(address)',
      remainingBudget: 'remainingBudgetWei(address)', quotas: 'quotas(address)', feeCap: 'maxFeePerGas()',
    };
    expect(Object.keys(S).sort()).toEqual(Object.keys(signatures).sort());
    for (const [k, sig] of Object.entries(signatures)) expect(S[k], k).toBe(toFunctionSelector(sig));
  });

  it('the workflow replay uses the recorded Atlantic proof: real case ids, quota and gas from proof-state.json', () => {
    const state = JSON.parse(readFileSync('proof-state.json', 'utf8')) as { results: { id: string; outcome: string; gasUsed?: string; quota?: Record<string, { before: string; after: string }> }[] };
    const block = script.slice(script.indexOf('const SCEN = {'), script.indexOf('const ORDER ='));
    const SCEN = new Function(`${block}; return SCEN;`)() as Record<string, { proof: string; quota: number; paid: number; vault: number; steps: [number, string, string][] }>;
    expect(Object.keys(SCEN)).toEqual(['valid', 'spoof', 'overcap', 'revert']);
    for (const sc of Object.values(SCEN)) {
      const r = state.results.find((x) => x.id === sc.proof);
      expect(r, sc.proof).toBeDefined();
      const q = Object.values(r!.quota ?? {})[0];
      expect(sc.quota, `${sc.proof} quota`).toBeCloseTo(Number(BigInt(q.before) - BigInt(q.after)) / 1e18, 12);
      if (r!.outcome === 'rejected') expect([sc.vault, sc.quota], `${sc.proof}: a decline costs the vault and quota nothing`).toEqual([0, 0]);
      const gasLine = sc.steps.map((s) => s[2]).join(' ').match(/gas used ([\d,]+)/);
      if (gasLine) expect(gasLine[1].replace(/,/g, '')).toBe(r!.gasUsed);
    }
    expect(html).not.toMatch(/Live workflow/);
  });

  it('a skipped workflow gate does not reuse the skip-link class (it would get the link\'s position and background)', () => {
    expect(css).toMatch(/^\.skip \{/m);
    expect(script).not.toMatch(/classList\.(add|remove|toggle)\('skip'/);
    expect(css).not.toMatch(/\.gate\.skip\b/);
  });

  it('names the native token PROS, as Atlantic does', () => {
    expect(html).not.toMatch(/PHRS/);
    expect(html).toMatch(/PROS locked/);
  });

  it('reads a plain sponsor\'s remaining budget when it is not a GuardedSponsor', () => {
    expect(script).toMatch(/S\.remainingBudget \+ pad\(a\)/);
    expect(script).toMatch(/remaining/);
  });

  it('counts sponsored calls only where the sponsor emits Sponsored events; otherwise says why there is no count', () => {
    const fn = script.slice(script.indexOf('function sponsoredCount('), script.indexOf('/* end sponsoredCount */'));
    const sponsoredCount = new Function(`${fn}; return sponsoredCount;`)() as (logs: unknown, isGuard: boolean, burned: bigint | null) => { n: number | null; note: string | null };
    // a plain sponsor (ChallengeSponsor) emits no Sponsored events: an empty log is not "0 calls"
    expect(sponsoredCount([], false, 10n)).toEqual({ n: null, note: 'not counted: this sponsor emits no Sponsored events' });
    expect(sponsoredCount([{}, {}], true, 10n)).toEqual({ n: 2, note: null });
    expect(sponsoredCount(null, true, 10n)).toEqual({ n: null, note: 'not counted: the event log could not be read' });
    expect(sponsoredCount([], true, 0n)).toEqual({ n: 0, note: null });
    expect(sponsoredCount([], true, 10n)).toEqual({ n: 0, note: 'the vault fell with no sponsored call: not spent on sponsorship' });
    expect(script).toMatch(/sponsoredCount\(logs, !!guard \|\| !!quota, /); // both sponsors emit the event
    expect(script).not.toMatch(/Sponsored calls<\/dt><dd>\$\{r\.txCount \?\? '–'\}/);
  });

  it('decodes QuotaSponsor quotas, and takes no other reply for one', () => {
    const fn = script.slice(script.indexOf('function decodeQuota('), script.indexOf('/* end decodeQuota */'));
    const word = (d: string, i: number) => BigInt('0x' + d.slice(2 + 64 * i, 66 + 64 * i));
    const decodeQuota = new Function('word', `${fn}; return decodeQuota;`)(word) as (d: unknown) => { calls: bigint; wei: bigint; version: bigint } | null;
    const enc = (...v: bigint[]) => '0x' + v.map((n) => n.toString(16).padStart(64, '0')).join('');
    expect(decodeQuota(enc(4n, 3716000000000000n, 1n))).toEqual({ calls: 4n, wei: 3716000000000000n, version: 1n }); // A on Atlantic after the proof
    for (const other of [null, '0x', enc(1n), enc(1n, 2n), enc(1n, 2n, 3n, 4n)]) expect(decodeQuota(other)).toBeNull();
  });

  it('the console assesses a vault by the same rules as lk monitor, deposits included', () => {
    const fn = script.slice(script.indexOf('function assess('), script.indexOf('// Sponsored events come from'));
    const web = new Function('fmtWei', `${fn}; return assess;`)(String) as (i: object) => { status: string; runwayHours: number | null; runwayTxs: bigint | null; burnPerHour: bigint | null };
    const E = 10n ** 18n;
    const cases = [
      { locked: 10n * E, lockedThen: 11n * E }, { locked: 98n * E, lockedThen: 100n * E, deposits: 1, txCount: 100 }, { locked: E, lockedThen: 2n * E, deposits: 1 },
      { locked: 98n * E, lockedThen: 100n * E, deposits: null }, { locked: 10n * E, lockedThen: 5n * E }, { locked: 10n * E, lockedThen: 10n * E, deposits: 0 },
      { locked: 0n, lockedThen: 0n }, { locked: 10n * E, lockedThen: 11n * E, pending: 1n }, { locked: 5n, lockedThen: 6n, txCount: 1, deposits: 1 },
    ].map((c) => ({ pending: 0n, seconds: 3600, ...c }));
    for (const c of cases) {
      const a = assess(c), b = web(c);
      expect([b.status, b.runwayHours, b.runwayTxs, b.burnPerHour], String(Object.values(c))).toEqual([a.status, a.runwayHours, a.runwayTxs, a.burnPerHour]);
    }
    expect(script).toContain(`'${keccak256(toHex('Locked(address,uint256,uint256)'))}'`);
  });

  it('a vault read that fails is never shown as no spend or no exit', () => {
    const fn = script.slice(script.indexOf('function assess('), script.indexOf('// Sponsored events come from'));
    const web = new Function('fmtWei', `${fn}; return assess;`)(String) as (i: object) => { runwayHours: number | null; unsure: boolean; reasons: string[] };
    const r = web({ locked: 10n, lockedThen: null, pending: 0n, seconds: 3600, deposits: 0 });
    expect([r.runwayHours, r.unsure]).toEqual([null, true]);
    expect(r.reasons.join(' ')).toMatch(/earlier vault balance could not be read/);
    expect(r.reasons.join(' ')).not.toMatch(/No spend/);
    expect(script).not.toMatch(/safe\(call\(reg, S\.withdrawal/); // fails the read, as lk monitor does
    expect(script).not.toMatch(/thenR \? w0\(thenR\) : locked/);
  });

  it('rpc: waits and retries when the node limits requests, and shows the reason of a failure as text', async () => {
    const src = script.slice(script.indexOf('let rid = 0;'), script.indexOf('/* end rpc */'));
    const answer = (status: number, body: object) => new Response(JSON.stringify(body), { status });
    const limited = () => answer(429, { error: { code: -32011, message: 'cu limit exceeded', data: { traceId: 'ab' } }, id: 1 });
    const make = (seq: (() => Response)[]) => {
      const waits: number[] = [];
      let n = 0;
      const fetchMock = async () => seq[Math.min(n++, seq.length - 1)]();
      const rpc = new Function('fetch', 'setTimeout', `${src}; return rpc;`)(fetchMock, (f: () => void, ms: number) => (waits.push(ms), f())) as (m: string) => Promise<unknown>;
      return { rpc, waits, calls: () => n };
    };
    const ok = () => answer(200, { result: '0x1' });
    const a = make([limited, limited, ok]);
    expect(await a.rpc('eth_blockNumber')).toBe('0x1');
    expect(a.waits.length).toBe(2);
    expect(a.waits[1]).toBeGreaterThan(a.waits[0]);
    const b = make([limited]);
    await expect(b.rpc('eth_blockNumber')).rejects.toThrow(/limiting requests/);
    expect(b.calls()).toBeLessThanOrEqual(6);
    const c = make([() => answer(502, { error: 'RPC unreachable' })]);
    await expect(c.rpc('eth_blockNumber')).rejects.toThrow('RPC unreachable');
    const d = make([() => answer(500, { error: { code: -1, message: 'node down' } })]);
    await expect(d.rpc('eth_blockNumber')).rejects.toThrow('node down');
    const e = make([() => answer(200, { error: { code: 3, message: 'execution reverted' } })]);
    await expect(e.rpc('eth_call')).rejects.toMatchObject({ code: 3 });
    expect(e.calls()).toBe(1);
  });

  it('only a revert means a getter is missing: a failed read is an error, not another kind of sponsor', async () => {
    const fn = script.slice(script.indexOf('const optional = '), script.indexOf('/* end optional */'));
    const optional = new Function(`${fn}; return optional;`)() as (p: Promise<unknown>) => Promise<unknown>;
    expect(await optional(Promise.resolve('0x01'))).toBe('0x01');
    expect(await optional(Promise.reject(Object.assign(new Error('execution reverted'), { code: 3 })))).toBeNull();
    await expect(optional(Promise.reject(new Error('HTTP 429')))).rejects.toThrow(/429/);
    expect(script).toContain(`r.P === null ? '<span class="pill warn">unreadable</span>'`);
    for (const g of ['limits', 'feeCap', 'quotas', 'owner', 'paused', 'voucherSigner', 'pqRoot', 'poolUsed', 'poolStart', 'allowlisted', 'blocked', 'budgets', 'remainingBudget']) expect(script).toMatch(new RegExp(`optional\\(call\\(sponsor, S\\.${g}\\b`));
  });

  it('is navigable: one main landmark, and every tab names the panel it controls', () => {
    const markup = html.slice(0, html.indexOf('<script>'));
    expect(markup.match(/<main\b/g)).toHaveLength(1);
    const tabs = [...markup.matchAll(/<button\b[^>]*role="tab"[^>]*>/g)].map((m) => m[0]);
    expect(tabs).toHaveLength(8);
    for (const t of tabs) {
      const panel = /aria-controls="([\w-]+)"/.exec(t)?.[1];
      expect(panel, t).toBeDefined();
      expect(markup).toMatch(new RegExp(`id="${panel}"[^>]*role="tabpanel"|role="tabpanel"[^>]*id="${panel}"`));
      expect(t.includes('tabindex="0"')).toBe(t.includes('aria-selected="true"')); // one tab stop per list
    }
    expect(css).toMatch(/\.copy \{[^}]*min-width: 24px[^}]*min-height: 24px/); // WCAG 2.2 target size
  });

  it('every id in the markup is used once, so the hero beam script turns the beam and not the backdrop', () => {
    const ids = [...html.slice(0, html.indexOf('<script>')).matchAll(/\bid="([A-Za-z][\w-]*)"/g)].map((m) => m[1]);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
    const target = /const beamEl = \$\('([\w-]+)'\)/.exec(script)![1];
    expect(html).toMatch(new RegExp(`<path id="${target}" class="beam"`));
  });

  it('loads nothing from another origin (no CDN, fonts or trackers)', () => {
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).not.toMatch(/<link[^>]+href="https?:/i);
    const urls = [...html.matchAll(/https?:\/\/[^\s"'`)<]+/g)].map((m) => m[0]);
    for (const u of urls) expect(u, u).toMatch(/^(http:\/\/www\.w3\.org\/2000\/svg|https:\/\/atlantic\.pharosscan\.xyz)$/);
  });

  it('has a title, language, viewport and both colour schemes', () => {
    expect(html).toMatch(/<html lang="en">/);
    expect(html).toMatch(/<title>[^<]{3,40}<\/title>/);
    expect(html).toMatch(/name="viewport"/);
    expect(css).toMatch(/prefers-color-scheme: light/);
    expect(css).toMatch(/:root\[data-theme="light"\]/);
    expect(css).toMatch(/prefers-reduced-motion: reduce/);
  });

  it('the inline script is valid JavaScript', () => {
    expect(() => new Function(script)).not.toThrow();
  });

  it('every element id the script looks up exists in the page', () => {
    const ids = new Set([...html.matchAll(/\bid="([A-Za-z][\w-]*)"/g)].map((m) => m[1]));
    const used = new Set([...script.matchAll(/\$\('([A-Za-z][\w-]*)'\)/g), ...script.matchAll(/getElementById\('([A-Za-z][\w-]*)'\)/g)].map((m) => m[1]));
    // ids built from data at runtime ($('n' + who)) are checked separately
    const missing = [...used].filter((id) => !ids.has(id));
    expect(missing).toEqual([]);
    for (const who of ['A', 'B', 'C', 'X']) expect(ids.has('n' + who), 'n' + who).toBe(true);
  });

  it('every button has an accessible name', () => {
    const buttons = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)];
    expect(buttons.length).toBeGreaterThan(5);
    for (const [, attrs, inner] of buttons) {
      const text = inner.replace(/<[^>]+>/g, '').replace(/\$\{[^}]*\}/g, 'x').trim();
      expect(text.length > 0 || /aria-label="[^"]+"/.test(attrs), attrs).toBe(true);
    }
  });

  it('chain data shortened for display is always escaped before it reaches the HTML', () => {
    const interpolations = [...script.matchAll(/\$\{[^`]*?\}/g)].map((m) => m[0]);
    const raw = interpolations.filter((t) => /(?<!esc\()\bshort\(/.test(t));
    expect(raw).toEqual([]);
  });

  it('keyboard focus is visible', () => {
    expect(css).toMatch(/:focus-visible\s*\{[^}]*outline:\s*2px/);
  });

  it('text meets WCAG AA contrast (4.5:1) in the dark and the light theme', () => {
    const dark = tokens(css.slice(css.indexOf(':root {'), css.indexOf('}', css.indexOf(':root {'))));
    const lightStart = css.indexOf(':root[data-theme="light"] {');
    const light = tokens(css.slice(lightStart, css.indexOf('}', lightStart)));
    for (const [name, t] of [['dark', dark], ['light', light]] as const) {
      for (const fg of ['fg', 'fg-2', 'fg-3', 'ok', 'warn', 'bad', 'info']) {
        for (const bg of ['bg', 'panel']) {
          expect(contrast(t[fg], t[bg]), `${name}: --${fg} on --${bg}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it('the auto light theme uses exactly the same tokens as the explicit light theme', () => {
    const a = css.indexOf(':root[data-theme="light"] {');
    const b = css.indexOf(':root:not([data-theme="dark"]) {');
    expect(tokens(css.slice(b, css.indexOf('}', b)))).toEqual(tokens(css.slice(a, css.indexOf('}', a))));
  });
});
