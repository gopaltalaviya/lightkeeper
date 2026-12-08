import { describe, expect, it } from 'vitest';
import { decodeAbiParameters, keccak256, recoverAddress, toHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { verifyWots, WotsTree } from '../src/pq/wots.ts';
import {
  PAYER_DATA_ABI,
  buildEcdsaPayerData,
  buildWotsPayerData,
  decodePayerData,
  voucherDigest,
  type GuardDomain,
  type Voucher,
} from '../src/voucher.ts';
import type { SponsoredTxFields } from '../src/tx.ts';

const domain: GuardDomain = { chainId: 688689n, verifyingContract: '0x000000000000000000000000000000000000beef' };
const SENDER: Address = '0x00000000000000000000000000000000000000a1';
const signer = privateKeyToAccount(keccak256(toHex('voucher test key')));

const tx: SponsoredTxFields = {
  chainId: 688689n, nonce: 0n, maxPriorityFeePerGas: 0n, maxFeePerGas: 2_000_000_000n, gasLimit: 400_000n,
  to: '0x00000000000000000000000000000000000000b2', value: 0n, data: '0xb20eb4c4' + '00'.repeat(31) + '01' as Hex,
  accessList: [], payer: domain.verifyingContract, payerData: '0x',
};
const v: Voucher = { kind: 1, expiry: 2_000_000_000n, nonce: 7n, sessionUntil: 2_000_003_600n, sessionCalls: 3, sessionWei: 10n ** 15n };

describe('vouchers', () => {
  it('binds the digest to sender, call, gas, fees and every voucher field', () => {
    const d = voucherDigest(domain, tx, SENDER, v);
    const changes: [string, Hex][] = [
      ['sender', voucherDigest(domain, tx, '0x00000000000000000000000000000000000000a2', v)],
      ['to', voucherDigest(domain, { ...tx, to: '0x00000000000000000000000000000000000000b3' }, SENDER, v)],
      ['data', voucherDigest(domain, { ...tx, data: '0xb20eb4c4' }, SENDER, v)],
      ['value', voucherDigest(domain, { ...tx, value: 1n }, SENDER, v)],
      ['gasLimit', voucherDigest(domain, { ...tx, gasLimit: 400_001n }, SENDER, v)],
      ['maxFee', voucherDigest(domain, { ...tx, maxFeePerGas: 2_000_000_001n }, SENDER, v)],
      ['tip', voucherDigest(domain, { ...tx, maxPriorityFeePerGas: 1n }, SENDER, v)],
      ['nonce', voucherDigest(domain, tx, SENDER, { ...v, nonce: 8n })],
      ['expiry', voucherDigest(domain, tx, SENDER, { ...v, expiry: v.expiry + 1n })],
      ['session', voucherDigest(domain, tx, SENDER, { ...v, sessionCalls: 4 })],
      ['chain', voucherDigest({ ...domain, chainId: 1n }, tx, SENDER, v)],
      ['contract', voucherDigest({ ...domain, verifyingContract: '0x000000000000000000000000000000000000bee0' }, tx, SENDER, v)],
    ];
    for (const [what, other] of changes) expect(other, what).not.toBe(d);
  });

  it('builds ECDSA payerData that decodes and recovers to the signer', async () => {
    const pd = await buildEcdsaPayerData(domain, tx, SENDER, v, signer);
    const dec = decodePayerData(pd);
    expect(dec.scheme).toBe(1);
    expect(dec.voucher).toEqual(v);
    expect(await recoverAddress({ hash: voucherDigest(domain, tx, SENDER, v), signature: dec.sig })).toBe(signer.address);
    // canonical ABI layout the contract reads in place: 8 head words, then the signature bytes
    const [scheme, , sig] = decodeAbiParameters(PAYER_DATA_ABI, pd);
    expect(scheme).toBe(1);
    expect((sig as Hex).length).toBe(2 + 65 * 2);
  });

  it('builds WOTS payerData whose nonce is the one-time leaf and which verifies', () => {
    const tree = new WotsTree(keccak256(toHex('voucher wots seed')), 3);
    const pd = buildWotsPayerData(domain, tx, SENDER, { ...v, nonce: 0n }, tree, 5);
    const dec = decodePayerData(pd);
    expect(dec.scheme).toBe(2);
    expect(dec.voucher.nonce).toBe(5n);
    expect(dec.wots!.leafIndex).toBe(5);
    expect(verifyWots(tree.root, tree.pubSeed, voucherDigest(domain, tx, SENDER, dec.voucher), dec.wots!)).toBe(true);
    expect(() => buildWotsPayerData(domain, tx, SENDER, v, tree, 5)).toThrow(/already used/);
  });

  it('rejects voucher fields the contract would reject or truncate', async () => {
    await expect(buildEcdsaPayerData(domain, tx, SENDER, { ...v, kind: 2 as 0 }, signer)).rejects.toThrow(/kind/);
    await expect(buildEcdsaPayerData(domain, tx, SENDER, { ...v, sessionCalls: 2 ** 32 }, signer)).rejects.toThrow(/sessionCalls/);
    await expect(buildEcdsaPayerData(domain, tx, SENDER, { ...v, expiry: 2n ** 64n }, signer)).rejects.toThrow(/expiry/);
    await expect(buildEcdsaPayerData(domain, { ...tx, to: null }, SENDER, v, signer)).resolves.toMatch(/^0x/); // creation: to = 0x0
  });
});
