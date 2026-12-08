import { describe, expect, it } from 'vitest';
import { keccak256, toHex } from 'viem';
import { WotsTree, verifyWots, wotsDigits, WOTS_LEN } from '../src/pq/wots.ts';

const seed = keccak256(toHex('test secret seed'));
const tree = new WotsTree(seed, 3); // 8 one-time keys
const msg = keccak256(toHex('voucher digest'));

describe('WOTS+ (keccak, w=16) with Merkle batching', () => {
  it('has 67 chains and a checksum that rises when message digits fall', () => {
    expect(WOTS_LEN).toBe(67);
    const d = wotsDigits(msg);
    expect(d).toHaveLength(67);
    const sum = d.slice(0, 64).reduce((a, x) => a + (15 - x), 0);
    expect(d[64] * 256 + d[65] * 16 + d[66]).toBe(sum);
  });

  it('a signature verifies against the root', () => {
    const sig = tree.sign(5, msg);
    expect(verifyWots(tree.root, tree.pubSeed, msg, sig)).toBe(true);
  });

  it('rejects another message, another leaf index and a tampered chain', () => {
    const sig = tree.sign(2, msg);
    expect(verifyWots(tree.root, tree.pubSeed, keccak256(toHex('other')), sig)).toBe(false);
    expect(verifyWots(tree.root, tree.pubSeed, msg, { ...sig, leafIndex: 3 })).toBe(false);
    const chains = [...sig.chains];
    chains[10] = keccak256(chains[10]);
    expect(verifyWots(tree.root, tree.pubSeed, msg, { ...sig, chains })).toBe(false);
  });

  it('refuses to sign the same leaf twice (one-time key)', () => {
    const t = new WotsTree(seed, 2);
    t.sign(0, msg);
    expect(() => t.sign(0, msg)).toThrow(/already used/);
  });

  it('root depends on the seed', () => {
    expect(new WotsTree(keccak256(toHex('x')), 3).root).not.toBe(tree.root);
  });
});
