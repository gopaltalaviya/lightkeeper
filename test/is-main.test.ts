import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isMain } from '../src/is-main.ts';

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'lk-main-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('isMain', () => {
  it('is true only for the script that was started', () => {
    const a = join(dir, 'a.js');
    const b = join(dir, 'b.js');
    writeFileSync(a, '');
    writeFileSync(b, '');
    expect(isMain(pathToFileURL(a).href, a)).toBe(true);
    expect(isMain(pathToFileURL(a).href, b)).toBe(false);
    expect(isMain(pathToFileURL(a).href, undefined)).toBe(false);
    expect(isMain(pathToFileURL(a).href, join(dir, 'missing.js'))).toBe(false);
  });

  it('follows a symlink, which is how an installed bin starts the script', (ctx) => {
    const real = join(dir, 'cli.js');
    const link = join(dir, 'lk');
    writeFileSync(real, '');
    try {
      symlinkSync(real, link);
    } catch {
      return ctx.skip(); // symlinks need a privilege on some systems
    }
    expect(isMain(pathToFileURL(real).href, link)).toBe(true);
  });
});
