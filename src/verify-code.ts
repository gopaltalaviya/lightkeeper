/**
 * Checks that the code deployed at an address is the code a Foundry artifact compiles to.
 *
 * Immutables are written into the runtime code at deploy time, so their byte ranges (from the
 * artifact's `deployedBytecode.immutableReferences`) are zeroed in both before comparing. The
 * masked hash is keccak256 of the on-chain code with those ranges zeroed; it equals the hash of the
 * artifact's own runtime code (whose immutable slots are already zero) when the code matches.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { keccak256, type Address, type Hex } from 'viem';

export interface ImmutableRange {
  start: number;
  length: number;
}

export interface FoundryArtifact {
  deployedBytecode: {
    object: string;
    immutableReferences?: Record<string, ImmutableRange[]>;
  };
}

export interface CodeVerification {
  match: boolean;
  /** On-chain code size in bytes. */
  size: number;
  /** Artifact runtime code size in bytes. */
  expectedSize: number;
  /** keccak256 of the on-chain code as deployed. */
  codeHash: Hex;
  /** keccak256 of the on-chain code with the immutable ranges zeroed. */
  maskedHash: Hex;
  /** First byte offset where the masked codes differ; null on a match. */
  firstDiff: number | null;
  /** Total bytes masked as immutables. */
  immutableBytes: number;
  /**
   * What each immutable holds in the on-chain code (its first reference). A match covers everything
   * but these, so read them: for QuotaSponsor the one immutable is the SponsorRegistry address.
   * `consistent` is false when the references of one immutable hold different bytes.
   */
  immutables: { id: string; value: Hex; consistent: boolean }[];
}

const bytesOf = (h: string, what: string): Uint8Array => {
  const s = h.replace(/^0x/i, '');
  if (s.length % 2 || !/^[0-9a-f]*$/i.test(s)) throw new Error(`${what}: not hex bytes`);
  return Uint8Array.from(s.match(/../g) ?? [], (b) => parseInt(b, 16));
};

const toHexBytes = (b: Uint8Array): Hex => `0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;

function mask(code: Uint8Array, ranges: ImmutableRange[]): Uint8Array {
  const out = code.slice();
  for (const r of ranges) out.fill(0, Math.min(r.start, out.length), Math.min(r.start + r.length, out.length));
  return out;
}

/** Pure comparison of on-chain runtime code against a Foundry artifact. */
export function verifyCode(onchain: Hex | string, artifact: FoundryArtifact): CodeVerification {
  const object = artifact?.deployedBytecode?.object ?? '';
  // unlinked library placeholders (__$...$__) are not hex and cannot be compared
  if (object.includes('__$')) throw new Error('artifact has unlinked library references; link them first');
  const expected = bytesOf(object, 'artifact deployedBytecode');
  if (expected.length === 0) throw new Error('artifact has no deployed bytecode (an interface or abstract contract?)');
  const code = bytesOf(onchain, 'on-chain code');
  const ranges = Object.values(artifact.deployedBytecode.immutableReferences ?? {}).flat();
  const a = mask(code, ranges);
  const b = mask(expected, ranges);
  let firstDiff: number | null = null;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) {
      firstDiff = i;
      break;
    }
  }
  if (firstDiff === null && a.length !== b.length) firstDiff = n;
  const immutables = Object.entries(artifact.deployedBytecode.immutableReferences ?? {}).map(([id, refs]) => {
    const vals = refs.map((r) => toHexBytes(code.slice(r.start, r.start + r.length)));
    return { id, value: vals[0] ?? '0x', consistent: vals.every((v) => v === vals[0]) };
  });
  return {
    match: firstDiff === null && immutables.every((i) => i.consistent),
    size: code.length,
    expectedSize: expected.length,
    codeHash: keccak256(toHexBytes(code)),
    maskedHash: keccak256(toHexBytes(a)),
    firstDiff,
    immutableBytes: ranges.reduce((s, r) => s + r.length, 0),
    immutables,
  };
}

/** Loads `<outDir>/<name>.sol/<name>.json` (Foundry's layout). */
export function loadArtifact(name: string, outDir: string): FoundryArtifact {
  const file = join(outDir, `${name}.sol`, `${name}.json`);
  if (!existsSync(file)) throw new Error(`artifact not found: ${file} (run forge build in contracts/)`);
  return JSON.parse(readFileSync(file, 'utf8')) as FoundryArtifact;
}

/** Reads the code at `address` (latest block) and compares it with the artifact. Read-only. */
export async function verifyCodeAt(
  request: (method: string, params: unknown[]) => Promise<unknown>,
  address: Address,
  artifact: FoundryArtifact,
): Promise<CodeVerification> {
  const code = (await request('eth_getCode', [address, 'latest'])) as string;
  return verifyCode(code || '0x', artifact);
}
