import { describe, expect, it } from 'vitest';
import { keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  decodeSponsoredTx,
  encodeSponsoredTx,
  payerDigest,
  recoverPayer,
  recoverSender,
  senderDigest,
  signSponsoredTx,
  type SponsoredTxFields,
} from '../src/tx.ts';

// Reference vector from the Sponsored Transactions EIP draft (PharosNetwork/pharos-proposal).
const V = {
  signed:
    '0x53f8aa82053980010a82c3508080826000c0941563915e194d8cfba1943570603f7606a3115508b8418db884349cab407ff72e20e2210dce9c197fb20972669e5229c63b6797a9786813be0756a50d40116344bea784813e3edc06c12297b69c28bb517609c3da324f0001a095792930f25103b264d0214d94b1474761e60ac682fcf4fb872025f7fc0464d0a04ada0eb20f64b5be56c19f9c34fcf026079129a9393da5d5171ab398a1d441eb',
  hash: '0xc66e09ea428485b2dbf61a7c74b39acaf302aa8670b3dd7d4f212c06709607fe',
  sender: '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a',
  payer: '0x1563915e194d8cfba1943570603f7606a3115508',
  payerDigest: '0xa869aff4d1e5e7842591555af8f4d4ae957f4f16ce67846dae43ce4917401143',
  senderDigest: '0xbcdd6a47eb61aebd0bf0c10495715e0b79117e7574f9c29232a13c1dd469e761',
  payerData:
    '0x8db884349cab407ff72e20e2210dce9c197fb20972669e5229c63b6797a9786813be0756a50d40116344bea784813e3edc06c12297b69c28bb517609c3da324f00',
} as const;

describe('0x53 codec: spec vector', () => {
  const tx = decodeSponsoredTx(V.signed);

  it('decodes all 14 fields', () => {
    expect(tx.chainId).toBe(1337n);
    expect(tx.nonce).toBe(0n);
    expect(tx.maxPriorityFeePerGas).toBe(1n);
    expect(tx.maxFeePerGas).toBe(10n);
    expect(tx.gasLimit).toBe(50000n);
    expect(tx.to).toBeNull();
    expect(tx.value).toBe(0n);
    expect(tx.data).toBe('0x6000');
    expect(tx.accessList).toEqual([]);
    expect(tx.payer).toBe(V.payer);
    expect(tx.payerData).toBe(V.payerData);
  });

  it('re-encodes byte-for-byte and hashes to the spec tx hash', () => {
    expect(encodeSponsoredTx(tx)).toBe(V.signed);
    expect(keccak256(V.signed)).toBe(V.hash);
  });

  it('computes both digests', () => {
    expect(senderDigest(tx)).toBe(V.senderDigest);
    expect(payerDigest(tx, V.sender)).toBe(V.payerDigest);
  });

  it('recovers sender and payer', async () => {
    expect((await recoverSender(tx)).toLowerCase()).toBe(V.sender);
    expect((await recoverPayer(tx, V.sender)).toLowerCase()).toBe(V.payer);
  });
});

describe('0x53 codec: properties', () => {
  const base: SponsoredTxFields = {
    chainId: 688689n,
    nonce: 3n,
    maxPriorityFeePerGas: 1n,
    maxFeePerGas: 2_000_000_000n,
    gasLimit: 120_000n,
    to: '0x78e4F60a08118F57b63f063bAC296cC38a4adA66',
    value: 0n,
    data: '0x1234',
    accessList: [],
    payer: '0x78e4F60a08118F57b63f063bAC296cC38a4adA66',
    payerData: '0x',
  };

  it('payer digest ignores to/value/data but sender digest does not', () => {
    const changed = { ...base, data: '0xdead' as const, value: 1n };
    const s = '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a';
    expect(payerDigest(changed, s)).toBe(payerDigest(base, s));
    expect(senderDigest(changed)).not.toBe(senderDigest(base));
  });

  it('signs, round-trips and recovers the signer (contract payer)', async () => {
    const acct = privateKeyToAccount(
      '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318',
    );
    const raw = await signSponsoredTx(base, acct);
    expect(raw.startsWith('0x53')).toBe(true);
    const back = decodeSponsoredTx(raw);
    expect(encodeSponsoredTx(back)).toBe(raw);
    expect(await recoverSender(back)).toBe(acct.address);
  });

  it('rejects payloads without exactly 14 fields and zero payer', () => {
    expect(() => decodeSponsoredTx('0x53c3010203')).toThrow(/14 fields/);
    expect(() =>
      encodeSponsoredTx({
        ...base,
        payer: '0x0000000000000000000000000000000000000000',
        yParity: 0,
        r: '0x01',
        s: '0x01',
      }),
    ).toThrow(/payer/);
  });

  it('rejects EOA payer_data whose parity byte is not 0 or 1, or whose s is high', async () => {
    const tx = { chainId: 1n, nonce: 0n, maxPriorityFeePerGas: 0n, maxFeePerGas: 1n, gasLimit: 21000n, to: null, value: 0n, data: '0x' as const, accessList: [], payer: '0x0000000000000000000000000000000000000001' as const };
    const r = '11'.repeat(32);
    await expect(recoverPayer({ ...tx, payerData: `0x${r}${'22'.repeat(32)}1b` }, tx.payer)).rejects.toThrow(/parity/);
    await expect(recoverPayer({ ...tx, payerData: `0x${r}${'ff'.repeat(32)}00` }, tx.payer)).rejects.toThrow(/high s/);
  });
});
