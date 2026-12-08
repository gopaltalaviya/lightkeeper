import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { keccak256, toHex } from 'viem';
import { WotsKeystore } from '../src/pq/keystore.ts';
import { verifyWots } from '../src/pq/wots.ts';

const SEED = keccak256(toHex('keystore test seed'));
const OTHER = keccak256(toHex('another seed'));
const MSG = keccak256(toHex('message'));
let dir: string;
let state: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lk-ks-'));
  state = join(dir, 'pq-state.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('WOTS keystore (stateful one-time keys)', () => {
  it('refuses to open a missing state file (it would restart at leaf 0 and reuse keys)', () => {
    expect(() => WotsKeystore.open(state, SEED, 2)).toThrow(/missing/);
    WotsKeystore.create(state, SEED, 2);
    expect(() => WotsKeystore.create(state, SEED, 2)).toThrow(/exists/); // never overwritten
  });

  it('rejects a seed that is not 32 bytes', () => {
    expect(() => WotsKeystore.create(state, '0x' as `0x${string}`, 2)).toThrow(/32 bytes/);
  });

  it('does not burn a one-time key on invalid voucher input', () => {
    const ks = WotsKeystore.create(state, SEED, 2);
    const v = { kind: 1 as const, expiry: 1n, nonce: 0n, sessionUntil: 1n, sessionCalls: 2 ** 32, sessionWei: 0n };
    const tx = { chainId: 1n, nonce: 0n, maxPriorityFeePerGas: 0n, maxFeePerGas: 1n, gasLimit: 1n, to: null, value: 0n, data: '0x' as const, accessList: [], payer: '0x0000000000000000000000000000000000000001' as const, payerData: '0x' as const };
    expect(() => ks.signVoucher({ chainId: 1n, verifyingContract: tx.payer }, tx, tx.payer, v)).toThrow(/sessionCalls/);
    expect(ks.status().used).toBe(0);
  });

  it('reports who holds a lock and since when', () => {
    const ks = WotsKeystore.create(state, SEED, 2);
    ks.lock();
    expect(() => WotsKeystore.open(state, SEED, 2).reserve()).toThrow(/locked by pid \d+ since/);
  });

  it('persists every reserved leaf before signing, across restarts', () => {
    const a = WotsKeystore.create(state, SEED, 2);
    const s0 = a.sign(MSG);
    const s1 = a.sign(MSG);
    expect([s0.leafIndex, s1.leafIndex]).toEqual([0, 1]);
    expect(verifyWots(a.root, a.pubSeed, MSG, s0)).toBe(true);
    const b = WotsKeystore.open(state, SEED, 2); // "after a restart"
    expect(b.status()).toMatchObject({ used: 2, capacity: 4, remaining: 2 });
    expect(b.sign(MSG).leafIndex).toBe(2);
  });

  it('marks a leaf used even if signing never completes (crash after reserve)', () => {
    const a = WotsKeystore.create(state, SEED, 2);
    const leaf = a.reserve();
    const b = WotsKeystore.open(state, SEED, 2);
    expect(b.reserve()).not.toBe(leaf);
  });

  it('refuses when exhausted and warns from 80% use', () => {
    const a = WotsKeystore.create(state, SEED, 2);
    a.sign(MSG);
    a.sign(MSG);
    expect(a.status().warn).toBe(false);
    a.sign(MSG); // 3 of 4 = 75%
    expect(a.status().warn).toBe(false);
    a.sign(MSG); // 4 of 4
    expect(a.status().warn).toBe(true);
    expect(() => a.sign(MSG)).toThrow(/all one-time keys used/);
  });

  it('refuses a state file that belongs to another key or tree', () => {
    WotsKeystore.create(state, SEED, 2).sign(MSG);
    expect(() => WotsKeystore.open(state, OTHER, 2)).toThrow(/different key/);
    expect(() => WotsKeystore.open(state, SEED, 3)).toThrow(/different key/);
  });

  it('never silently resets a corrupted state file', () => {
    WotsKeystore.create(state, SEED, 2).sign(MSG);
    writeFileSync(state, '{ not json');
    expect(() => WotsKeystore.open(state, SEED, 2)).toThrow(/corrupt/);
  });

  it('holds an exclusive lock so two processes cannot hand out the same leaf', () => {
    const a = WotsKeystore.create(state, SEED, 2);
    expect(() => WotsKeystore.open(state, SEED, 2)).not.toThrow(); // open only reads
    const release = a.lock();
    expect(() => WotsKeystore.open(state, SEED, 2).reserve()).toThrow(/locked/);
    release();
    expect(() => WotsKeystore.open(state, SEED, 2).reserve()).not.toThrow();
  });

  it('stores no secret material in the state file', () => {
    WotsKeystore.create(state, SEED, 2).sign(MSG);
    const raw = readFileSync(state, 'utf8');
    expect(raw).not.toContain(SEED.slice(2));
    expect(JSON.parse(raw)).toMatchObject({ version: 1, height: 2, used: [0] });
  });
});
