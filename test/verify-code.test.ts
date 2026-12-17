import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { keccak256, type Hex } from 'viem';
import { loadArtifact, verifyCode, verifyCodeAt, type FoundryArtifact } from '../src/verify-code.ts';

// 18 bytes of code with one 4-byte immutable at offset 4
const TEMPLATE = '0x6080604000000000600052602060006000f3' as Hex;
const artifact: FoundryArtifact = {
  deployedBytecode: { object: TEMPLATE, immutableReferences: { '7': [{ start: 4, length: 4 }] } },
};
const ONCHAIN = '0x60806040deadbeef600052602060006000f3' as Hex; // the immutable filled in at deploy

describe('verifyCode', () => {
  it('matches when only the immutable bytes differ, and hashes both the raw and the masked code', () => {
    const r = verifyCode(ONCHAIN, artifact);
    expect(r.match).toBe(true);
    expect(r.size).toBe(18);
    expect(r.codeHash).toBe(keccak256(ONCHAIN));
    expect(r.maskedHash).toBe(keccak256(TEMPLATE)); // immutables zeroed
    expect(r.firstDiff).toBeNull();
    expect(r.immutableBytes).toBe(4);
  });

  it('shows the value each immutable holds on-chain, since a match says nothing about it', () => {
    const r = verifyCode(ONCHAIN, artifact);
    expect(r.immutables).toEqual([{ id: '7', value: '0xdeadbeef', consistent: true }]);
    const twice: FoundryArtifact = {
      deployedBytecode: { object: TEMPLATE, immutableReferences: { '7': [{ start: 4, length: 2 }, { start: 6, length: 2 }] } },
    };
    const r2 = verifyCode(ONCHAIN, twice);
    expect(r2.immutables).toEqual([{ id: '7', value: '0xdead', consistent: false }]);
    expect(r2.match).toBe(false); // one immutable cannot hold two values in code built from this source
  });

  it('would mismatch without masking: the immutable range is what makes it match', () => {
    const r = verifyCode(ONCHAIN, { deployedBytecode: { object: TEMPLATE } });
    expect(r.match).toBe(false);
    expect(r.firstDiff).toBe(4);
  });

  it('reports the first differing byte offset on a real mismatch', () => {
    const tampered = ('0x60806040deadbeef600052602060016000f3') as Hex; // byte 14 changed
    const r = verifyCode(tampered, artifact);
    expect(r.match).toBe(false);
    expect(r.firstDiff).toBe(14);
  });

  it('reports a length difference at the end of the shorter code', () => {
    const r = verifyCode(`${ONCHAIN}00` as Hex, artifact);
    expect(r.match).toBe(false);
    expect(r.firstDiff).toBe(18);
  });

  it('does not match an address with no code', () => {
    const r = verifyCode('0x', artifact);
    expect(r).toMatchObject({ match: false, size: 0, firstDiff: 0 });
  });

  it('refuses an artifact with no deployed bytecode (an interface or abstract contract)', () => {
    expect(() => verifyCode(ONCHAIN, { deployedBytecode: { object: '0x' } })).toThrow(/no deployed bytecode/);
  });
});

describe('loadArtifact', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'lk-vc-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('loads <out>/<Name>.sol/<Name>.json', () => {
    mkdirSync(join(dir, 'Foo.sol'));
    writeFileSync(join(dir, 'Foo.sol', 'Foo.json'), JSON.stringify(artifact));
    expect(loadArtifact('Foo', dir).deployedBytecode.object).toBe(TEMPLATE);
  });

  it('says how to build it when the artifact is missing', () => {
    expect(() => loadArtifact('Missing', dir)).toThrow(/artifact not found.*Missing\.json.*forge build/s);
  });
});

describe('verifyCodeAt', () => {
  it('reads the code at latest with eth_getCode and compares it', async () => {
    const calls: unknown[][] = [];
    const r = await verifyCodeAt(async (method, params) => {
      calls.push([method, ...params]);
      return ONCHAIN;
    }, '0x33d217d628f3439239a9302ab1f8d3b9bb36982d', artifact);
    expect(calls).toEqual([['eth_getCode', '0x33d217d628f3439239a9302ab1f8d3b9bb36982d', 'latest']]);
    expect(r.match).toBe(true);
  });
});
