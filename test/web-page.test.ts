/**
 * Static checks on the console page (web/index.html): self-contained, script parses, every element the
 * script looks up exists, accessible names and focus, and text contrast that meets WCAG AA in both themes.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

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
