/**
 * Codec for Pharos native sponsored transactions (EIP-2718 type 0x53).
 *
 *   0x53 ‖ rlp([chain_id, nonce, max_priority_fee_per_gas, max_fee_per_gas, gas_limit,
 *               to, value, data, access_list, payer, payer_data, y_parity, r, s])
 *
 * sender_digest = keccak256(0x53 ‖ rlp(first 11 fields))
 * payer_digest  = keccak256(0x53 ‖ 0x00 ‖ rlp([chain_id, sender, nonce, max_prio, max_fee, gas_limit]))
 */
import {
  concatHex,
  fromRlp,
  getAddress,
  hexToBigInt,
  keccak256,
  numberToHex,
  parseSignature,
  recoverAddress,
  toRlp,
  type Address,
  type Hex,
} from 'viem';

export const TX_TYPE = '0x53' as const;
export const PAYER_AUTHORIZATION_MAGIC = '0x00' as const;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const U64_MAX = (1n << 64n) - 1n;

export type AccessList = { address: Address; storageKeys: Hex[] }[];

export interface SponsoredTxFields {
  chainId: bigint;
  nonce: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gasLimit: bigint;
  /** null for contract creation */
  to: Address | null;
  value: bigint;
  data: Hex;
  accessList: AccessList;
  payer: Address;
  payerData: Hex;
}

export interface SenderSignature {
  yParity: 0 | 1;
  r: Hex;
  s: Hex;
}

export type SignedSponsoredTx = SponsoredTxFields & SenderSignature;

/** Anything that can sign a raw 32-byte digest (viem LocalAccount satisfies this). */
export interface DigestSigner {
  address: Address;
  sign: (args: { hash: Hex }) => Promise<Hex>;
}

// ---------- RLP helpers ----------

const scalar = (n: bigint): Hex => (n === 0n ? '0x' : numberToHex(n));
const trimHex = (h: Hex): Hex => scalar(hexToBigInt(h));
const toScalar = (h: Hex): bigint => (h === '0x' ? 0n : hexToBigInt(h));

function validate(tx: SponsoredTxFields): void {
  for (const k of ['chainId', 'nonce', 'maxPriorityFeePerGas', 'maxFeePerGas', 'gasLimit'] as const) {
    if (tx[k] < 0n || tx[k] > U64_MAX) throw new Error(`${k} must fit uint64`);
  }
  if (tx.maxFeePerGas < tx.maxPriorityFeePerGas)
    throw new Error('maxFeePerGas must be >= maxPriorityFeePerGas');
  if (!/^0x[0-9a-fA-F]{40}$/.test(tx.payer) || tx.payer.toLowerCase() === ZERO_ADDRESS)
    throw new Error('payer must be a non-zero 20-byte address');
}

function unsignedList(tx: SponsoredTxFields): (Hex | Hex[] | (Hex | Hex[])[][])[] {
  return [
    scalar(tx.chainId),
    scalar(tx.nonce),
    scalar(tx.maxPriorityFeePerGas),
    scalar(tx.maxFeePerGas),
    scalar(tx.gasLimit),
    tx.to ?? '0x',
    scalar(tx.value),
    tx.data,
    tx.accessList.map((e) => [e.address, e.storageKeys]),
    tx.payer,
    tx.payerData,
  ];
}

// ---------- digests ----------

export function senderDigest(tx: SponsoredTxFields): Hex {
  validate(tx);
  return keccak256(concatHex([TX_TYPE, toRlp(unsignedList(tx) as never)]));
}

export function payerDigest(tx: SponsoredTxFields, sender: Address): Hex {
  validate(tx);
  const list = [
    scalar(tx.chainId),
    sender,
    scalar(tx.nonce),
    scalar(tx.maxPriorityFeePerGas),
    scalar(tx.maxFeePerGas),
    scalar(tx.gasLimit),
  ];
  return keccak256(concatHex([TX_TYPE, PAYER_AUTHORIZATION_MAGIC, toRlp(list)]));
}

// ---------- encode / decode ----------

export function encodeSponsoredTx(tx: SignedSponsoredTx): Hex {
  validate(tx);
  const list = [
    ...unsignedList(tx),
    tx.yParity === 0 ? '0x' : '0x01',
    trimHex(tx.r),
    trimHex(tx.s),
  ];
  return concatHex([TX_TYPE, toRlp(list as never)]);
}

export function decodeSponsoredTx(raw: Hex): SignedSponsoredTx {
  if (!raw.toLowerCase().startsWith(TX_TYPE)) throw new Error('not a 0x53 transaction');
  const f = fromRlp(`0x${raw.slice(4)}`, 'hex') as unknown as (Hex | Hex[])[];
  if (!Array.isArray(f) || f.length !== 14)
    throw new Error(`sponsored tx payload must have exactly 14 fields, got ${Array.isArray(f) ? f.length : 0}`);
  const [chainId, nonce, prio, maxFee, gas, to, value, data, al, payer, payerData, y, r, s] = f as Hex[];
  const yp = toScalar(y);
  if (yp !== 0n && yp !== 1n) throw new Error('y_parity must be 0 or 1');
  const tx: SignedSponsoredTx = {
    chainId: toScalar(chainId),
    nonce: toScalar(nonce),
    maxPriorityFeePerGas: toScalar(prio),
    maxFeePerGas: toScalar(maxFee),
    gasLimit: toScalar(gas),
    to: to === '0x' ? null : (to as Address),
    value: toScalar(value),
    data,
    accessList: (al as unknown as [Hex, Hex[]][]).map(([address, storageKeys]) => ({
      address: address as Address,
      storageKeys,
    })),
    payer: payer as Address,
    payerData,
    yParity: Number(yp) as 0 | 1,
    r: numberToHex(toScalar(r), { size: 32 }),
    s: numberToHex(toScalar(s), { size: 32 }),
  };
  validate(tx);
  return tx;
}

export const sponsoredTxHash = (raw: Hex): Hex => keccak256(raw);

// ---------- signing / recovery ----------

const SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

function splitSig(sig: Hex): SenderSignature {
  const p = parseSignature(sig);
  const yParity = (p.yParity ?? (p.v === 28n ? 1 : 0)) as 0 | 1;
  return { r: p.r, s: p.s, yParity };
}

/** Sign as the transaction sender; returns the raw 0x53 envelope ready for eth_sendRawTransaction. */
export async function signSponsoredTx(tx: SponsoredTxFields, sender: DigestSigner): Promise<Hex> {
  const sig = splitSig(await sender.sign({ hash: senderDigest(tx) }));
  return encodeSponsoredTx({ ...tx, ...sig });
}

/** EOA payer authorization: 65-byte r ‖ s ‖ y_parity over payer_digest. */
export async function signPayerData(
  tx: SponsoredTxFields,
  sender: Address,
  payer: DigestSigner,
): Promise<Hex> {
  const { r, s, yParity } = splitSig(await payer.sign({ hash: payerDigest(tx, sender) }));
  return concatHex([r, s, yParity === 0 ? '0x00' : '0x01']);
}

export async function recoverSender(tx: SignedSponsoredTx): Promise<Address> {
  return getAddress(
    await recoverAddress({ hash: senderDigest(tx), signature: { r: tx.r, s: tx.s, yParity: tx.yParity } }),
  );
}

export async function recoverPayer(tx: SponsoredTxFields, sender: Address): Promise<Address> {
  if ((tx.payerData.length - 2) / 2 !== 65) throw new Error('EOA payer_data must be 65 bytes');
  const r = `0x${tx.payerData.slice(2, 66)}` as Hex;
  const s = `0x${tx.payerData.slice(66, 130)}` as Hex;
  const v = tx.payerData.slice(130, 132);
  if (v !== '00' && v !== '01') throw new Error('EOA payer_data parity byte must be 0x00 or 0x01');
  if (BigInt(s) > SECP256K1_HALF_N) throw new Error('EOA payer_data has a high s value (non-canonical signature)');
  const yParity = Number.parseInt(v, 16) as 0 | 1;
  return getAddress(await recoverAddress({ hash: payerDigest(tx, sender), signature: { r, s, yParity } }));
}
