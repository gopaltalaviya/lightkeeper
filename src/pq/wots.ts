/**
 * WOTS+ one-time signatures over keccak256, batched under a Merkle root (XMSS-style, simplified).
 * Hash-based: security rests only on keccak preimage resistance, so it stays secure against
 * quantum attackers (Grover leaves ~128-bit security for 256-bit outputs).
 *
 * Parameters: n = 32, w = 16 -> len1 = 64 message digits, len2 = 3 checksum digits, len = 67 chains.
 *
 *   F(x)  = keccak256(pubSeed ‖ uint32 leaf ‖ uint8 chain ‖ uint8 step ‖ x)      (tweakable chain hash)
 *   leaf  = keccak256(0x00 ‖ pk_0 ‖ … ‖ pk_66)
 *   node  = keccak256(0x01 ‖ left ‖ right)
 *
 * Must match contracts/src/pq/WotsVerifier.sol byte for byte.
 */
import { bytesToHex, hexToBytes, keccak256, type Hex } from 'viem';

export const WOTS_W = 16;
export const WOTS_LEN1 = 64;
export const WOTS_LEN2 = 3;
export const WOTS_LEN = WOTS_LEN1 + WOTS_LEN2;

export interface WotsSignature {
  leafIndex: number;
  /** 67 chain values, 32 bytes each */
  chains: Hex[];
  /** Merkle authentication path, leaf to root */
  authPath: Hex[];
}

const k = (b: Uint8Array): Uint8Array => keccak256(b, 'bytes');

/** Base-16 digits of the 32-byte message (high nibble first) followed by the 3-digit checksum. */
export function wotsDigits(msg: Hex): number[] {
  const m = hexToBytes(msg);
  if (m.length !== 32) throw new Error('message must be 32 bytes');
  const d: number[] = [];
  for (const byte of m) d.push(byte >> 4, byte & 0x0f);
  const csum = d.reduce((a, x) => a + (WOTS_W - 1 - x), 0); // <= 960 = 0x3c0
  d.push((csum >> 8) & 0xf, (csum >> 4) & 0xf, csum & 0xf);
  return d;
}

/** Apply F `steps` times starting at position `start`. */
function chain(pubSeed: Uint8Array, leaf: number, idx: number, x: Uint8Array, start: number, steps: number): Uint8Array {
  const buf = new Uint8Array(70);
  buf.set(pubSeed, 0);
  new DataView(buf.buffer).setUint32(32, leaf, false);
  buf[36] = idx;
  let v = x;
  for (let s = start; s < start + steps; s++) {
    buf[37] = s;
    buf.set(v, 38);
    v = k(buf);
  }
  return v;
}

function leafHash(pks: Uint8Array[]): Uint8Array {
  const buf = new Uint8Array(1 + 32 * WOTS_LEN);
  buf[0] = 0x00;
  pks.forEach((p, i) => buf.set(p, 1 + 32 * i));
  return k(buf);
}

function nodeHash(l: Uint8Array, r: Uint8Array): Uint8Array {
  const buf = new Uint8Array(65);
  buf[0] = 0x01;
  buf.set(l, 1);
  buf.set(r, 33);
  return k(buf);
}

export class WotsTree {
  readonly height: number;
  readonly pubSeed: Hex;
  readonly root: Hex;
  private readonly secret: Uint8Array;
  private readonly ps: Uint8Array;
  private readonly levels: Uint8Array[][];
  private readonly used = new Set<number>();

  constructor(secretSeed: Hex, height: number, usedLeaves: Iterable<number> = []) {
    if (height < 1 || height > 16) throw new Error('height must be 1..16');
    this.height = height;
    this.secret = hexToBytes(secretSeed);
    if (this.secret.length !== 32) throw new Error('WOTS seed must be 32 bytes');
    this.ps = k(new Uint8Array([0x02, ...this.secret]));
    this.pubSeed = bytesToHex(this.ps);
    const leaves: Uint8Array[] = [];
    for (let i = 0; i < 1 << height; i++) {
      leaves.push(leafHash(this.sk(i).map((sk, c) => chain(this.ps, i, c, sk, 0, WOTS_W - 1))));
    }
    this.levels = [leaves];
    while (this.levels.at(-1)!.length > 1) {
      const prev = this.levels.at(-1)!;
      const next: Uint8Array[] = [];
      for (let i = 0; i < prev.length; i += 2) next.push(nodeHash(prev[i], prev[i + 1]));
      this.levels.push(next);
    }
    this.root = bytesToHex(this.levels.at(-1)![0]);
    for (const u of usedLeaves) this.used.add(u);
  }

  get capacity(): number {
    return 1 << this.height;
  }

  /** Lowest leaf index not yet used by this signer. */
  nextLeaf(): number {
    for (let i = 0; i < this.capacity; i++) if (!this.used.has(i)) return i;
    throw new Error('all one-time keys used; rotate to a new root');
  }

  private sk(leaf: number): Uint8Array[] {
    const out: Uint8Array[] = [];
    const buf = new Uint8Array(1 + this.secret.length + 5);
    buf[0] = 0x03;
    buf.set(this.secret, 1);
    const dv = new DataView(buf.buffer);
    for (let c = 0; c < WOTS_LEN; c++) {
      dv.setUint32(1 + this.secret.length, leaf, false);
      buf[buf.length - 1] = c;
      out.push(k(buf));
    }
    return out;
  }

  /** Sign a 32-byte digest with one-time key `leafIndex`. Never reuse a leaf: two signatures allow forgery. */
  sign(leafIndex: number, msg: Hex): WotsSignature {
    if (leafIndex < 0 || leafIndex >= this.capacity) throw new Error('leaf out of range');
    if (this.used.has(leafIndex)) throw new Error(`one-time key ${leafIndex} already used`);
    this.used.add(leafIndex);
    const d = wotsDigits(msg);
    const chains = this.sk(leafIndex).map((sk, c) => bytesToHex(chain(this.ps, leafIndex, c, sk, 0, d[c])));
    const authPath: Hex[] = [];
    let idx = leafIndex;
    for (let lvl = 0; lvl < this.height; lvl++) {
      authPath.push(bytesToHex(this.levels[lvl][idx ^ 1]));
      idx >>= 1;
    }
    return { leafIndex, chains, authPath };
  }
}

/** Reference verifier (mirrors the Solidity verifier). */
export function verifyWots(root: Hex, pubSeed: Hex, msg: Hex, sig: WotsSignature): boolean {
  if (sig.chains.length !== WOTS_LEN) return false;
  const ps = hexToBytes(pubSeed);
  const d = wotsDigits(msg);
  const pks = sig.chains.map((c, i) => chain(ps, sig.leafIndex, i, hexToBytes(c), d[i], WOTS_W - 1 - d[i]));
  let node = leafHash(pks);
  let idx = sig.leafIndex;
  for (const sib of sig.authPath) {
    node = idx & 1 ? nodeHash(hexToBytes(sib), node) : nodeHash(node, hexToBytes(sib));
    idx >>= 1;
  }
  return idx === 0 && bytesToHex(node) === root.toLowerCase();
}
