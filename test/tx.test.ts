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

describe('0x53 codec: property test on random and extreme transactions', () => {
  let st = 0x1234567890abcdefn;
  const rnd = (bits: number): bigint => {
    let out = 0n;
    for (let i = 0; i < Math.ceil(bits / 64); i++) {
      st ^= st >> 12n;
      st ^= (st << 25n) & 0xffffffffffffffffn;
      st ^= st >> 27n;
      out = (out << 64n) | ((st * 0x2545f4914f6cdd1dn) & 0xffffffffffffffffn);
    }
    return out & ((1n << BigInt(bits)) - 1n);
  };
  const bytes = (n: number) => `0x${Array.from({ length: n }, () => Number(rnd(8)).toString(16).padStart(2, '0')).join('')}` as `0x${string}`;
  const addr = () => `0x${rnd(160).toString(16).padStart(40, '0')}` as `0x${string}`;
  const val = (i: number, bits: number) => [0n, 1n, (1n << BigInt(bits)) - 1n][i % 3] ?? rnd(bits);

  it('sign -> decode -> re-encode is byte-identical and recovers the signer, for 60 transactions', async () => {
    const acct = privateKeyToAccount(keccak256('0x01'));
    for (let i = 0; i < 60; i++) {
      const edge = i < 30;
      const v = (bits: number) => (edge ? val(i + bits, bits) : rnd(bits));
      const nAccess = i % 4;
      const prio = v(64);
      const fee = v(64);
      const tx: SponsoredTxFields = {
        chainId: edge ? val(i, 64) || 1n : 688689n,
        nonce: v(64),
        maxPriorityFeePerGas: prio, // the spec makes chain_id, nonce, both fees and gas_limit uint64
        maxFeePerGas: fee > prio ? fee : prio, // and requires max_fee >= max_priority_fee
        gasLimit: v(64),
        to: i % 6 === 0 ? null : addr(),
        value: v(256),
        data: bytes([0, 1, 55, 56, 1024][i % 5]),
        accessList: Array.from({ length: nAccess }, () => ({ address: addr(), storageKeys: Array.from({ length: i % 3 }, () => bytes(32)) })),
        payer: addr() === '0x0000000000000000000000000000000000000000' ? addr() : addr(),
        payerData: bytes([0, 1, 65, 300][i % 4]),
      };
      const raw = await signSponsoredTx(tx, acct);
      const back = decodeSponsoredTx(raw);
      expect(encodeSponsoredTx(back), `case ${i}`).toBe(raw);
      expect(back).toMatchObject({ ...tx, payer: back.payer });
      expect(back.payer.toLowerCase()).toBe(tx.payer.toLowerCase());
      expect(await recoverSender(back), `case ${i}`).toBe(acct.address);
    }
  });

  it('rejects every truncation of a valid transaction instead of decoding garbage', async () => {
    const raw = await signSponsoredTx(
      { chainId: 688689n, nonce: 1n, maxPriorityFeePerGas: 0n, maxFeePerGas: 2n, gasLimit: 90000n, to: addr(), value: 0n, data: bytes(36), accessList: [], payer: addr(), payerData: '0x' },
      privateKeyToAccount(keccak256('0x02')),
    );
    for (let cut = 4; cut < raw.length; cut += 2) {
      expect(() => decodeSponsoredTx(raw.slice(0, cut) as `0x${string}`), `cut at ${cut}`).toThrow();
    }
  });
});

describe('0x53 codec: uint64 fields (spec: chain_id, nonce, fees, gas_limit)', () => {
  it('refuses to encode a fee above uint64 instead of silently wrapping', async () => {
    const tx = { chainId: 1n, nonce: 0n, maxPriorityFeePerGas: 0n, maxFeePerGas: 1n << 64n, gasLimit: 1n, to: null, value: 0n, data: '0x' as const, accessList: [], payer: '0x0000000000000000000000000000000000000001' as const, payerData: '0x' as const };
    await expect(signSponsoredTx(tx, privateKeyToAccount(keccak256('0x03')))).rejects.toThrow(/uint64/);
  });
});

