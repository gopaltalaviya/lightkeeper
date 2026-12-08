/**
 * Vouchers for GuardedSponsor: a sponsor operator signs permission for one exact call, and the sender
 * carries it in the 0x53 `payer_data` field. Two signature schemes share one EIP-712 message:
 *   scheme 1 = ECDSA (classical), scheme 2 = WOTS+ one-time signature under a Merkle root (post-quantum).
 *
 * payerData = abi.encode(uint8 scheme, Voucher v, bytes sig)
 *   scheme 1: sig = r ‖ s ‖ v (65 bytes)
 *   scheme 2: sig = abi.encode(WotsSig(uint32 leafIndex, bytes32[67] chains, bytes32[] authPath))
 */
import {
  decodeAbiParameters,
  encodeAbiParameters,
  hashTypedData,
  keccak256 as keccak,
  parseAbiParameters,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';
import type { DigestSigner, SponsoredTxFields } from './tx.ts';
import { WOTS_LEN, type WotsSignature, type WotsTree } from './pq/wots.ts';

export interface GuardDomain {
  chainId: bigint;
  /** The GuardedSponsor contract (the tx `payer`). */
  verifyingContract: Address;
}

export interface Voucher {
  /** 0 = authorise this call only; 1 = also open a session for the sender. */
  kind: 0 | 1;
  /** Unix seconds; the voucher is void after it. */
  expiry: bigint;
  /** ECDSA: a unique nonce. WOTS: the one-time leaf index. */
  nonce: bigint;
  sessionUntil: bigint;
  sessionCalls: number;
  sessionWei: bigint;
}

export const SCHEME_ECDSA = 1;
export const SCHEME_WOTS = 2;

const VOUCHER_TUPLE = '(uint8 kind, uint64 expiry, uint256 nonce, uint64 sessionUntil, uint32 sessionCalls, uint128 sessionWei)';
export const PAYER_DATA_ABI = parseAbiParameters(`uint8 scheme, ${VOUCHER_TUPLE} v, bytes sig`);
const WOTS_SIG_ABI = parseAbiParameters('(uint32 leafIndex, bytes32[67] chains, bytes32[] authPath)');

const types = {
  Voucher: [
    { name: 'sender', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'dataHash', type: 'bytes32' },
    { name: 'gasLimit', type: 'uint64' },
    { name: 'maxFeePerGas', type: 'uint256' },
    { name: 'maxPriorityFeePerGas', type: 'uint256' },
    { name: 'kind', type: 'uint8' },
    { name: 'expiry', type: 'uint64' },
    { name: 'nonce', type: 'uint256' },
    { name: 'sessionUntil', type: 'uint64' },
    { name: 'sessionCalls', type: 'uint32' },
    { name: 'sessionWei', type: 'uint128' },
  ],
} as const;

const U = (bits: number) => (1n << BigInt(bits)) - 1n;

/** Rejects values the contract would reject (kind) or that its typed fields cannot hold. */
export function validateVoucher(v: Voucher): void {
  if (v.kind !== 0 && v.kind !== 1) throw new Error('voucher kind must be 0 (single call) or 1 (open session)');
  const checks: [string, bigint, number][] = [
    ['expiry', v.expiry, 64],
    ['nonce', v.nonce, 256],
    ['sessionUntil', v.sessionUntil, 64],
    ['sessionCalls', BigInt(v.sessionCalls), 32],
    ['sessionWei', v.sessionWei, 128],
  ];
  for (const [name, val, bits] of checks) {
    if (val < 0n || val > U(bits)) throw new Error(`voucher ${name} must fit uint${bits}`);
  }
}

/** The EIP-712 digest GuardedSponsor.voucherDigest computes for this tx, sender and voucher. */
export function voucherDigest(domain: GuardDomain, tx: SponsoredTxFields, sender: Address, v: Voucher): Hex {
  validateVoucher(v);
  return hashTypedData({
    domain: { name: 'GuardedSponsor', version: '1', chainId: domain.chainId, verifyingContract: domain.verifyingContract },
    types,
    primaryType: 'Voucher',
    message: {
      sender,
      to: tx.to ?? zeroAddress,
      value: tx.value,
      dataHash: keccak(tx.data),
      gasLimit: tx.gasLimit,
      maxFeePerGas: tx.maxFeePerGas,
      maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
      kind: v.kind,
      expiry: v.expiry,
      nonce: v.nonce,
      sessionUntil: v.sessionUntil,
      sessionCalls: v.sessionCalls,
      sessionWei: v.sessionWei,
    },
  });
}

function encode(scheme: number, v: Voucher, sig: Hex): Hex {
  return encodeAbiParameters(PAYER_DATA_ABI, [scheme, { ...v }, sig]);
}

/** Signs the voucher with an ECDSA key (scheme 1) and returns the payerData to put in the tx. */
export async function buildEcdsaPayerData(
  domain: GuardDomain,
  tx: SponsoredTxFields,
  sender: Address,
  v: Voucher,
  signer: DigestSigner,
): Promise<Hex> {
  const sig = await signer.sign({ hash: voucherDigest(domain, tx, sender, v) });
  return encode(SCHEME_ECDSA, v, sig);
}

/**
 * Signs the voucher with WOTS+ one-time key `leaf` (scheme 2). The voucher nonce is set to the leaf,
 * as the contract requires. The tree refuses a leaf it has already used; persist leaf use with
 * `WotsKeystore` before releasing the result, or the one-time key can be reused after a restart.
 */
export function buildWotsPayerData(
  domain: GuardDomain,
  tx: SponsoredTxFields,
  sender: Address,
  v: Voucher,
  tree: WotsTree,
  leaf: number,
): Hex {
  const voucher = { ...v, nonce: BigInt(leaf) };
  const s = tree.sign(leaf, voucherDigest(domain, tx, sender, voucher));
  return encode(SCHEME_WOTS, voucher, encodeWotsSig(s));
}

export function encodeWotsSig(s: WotsSignature): Hex {
  if (s.chains.length !== WOTS_LEN) throw new Error(`WOTS signature needs ${WOTS_LEN} chains`);
  return encodeAbiParameters(WOTS_SIG_ABI, [
    { leafIndex: s.leafIndex, chains: s.chains as unknown as readonly Hex[] & { length: 67 }, authPath: s.authPath },
  ] as never);
}

export interface DecodedPayerData {
  scheme: number;
  voucher: Voucher;
  sig: Hex;
  wots?: WotsSignature;
}

export function decodePayerData(pd: Hex): DecodedPayerData {
  const [scheme, raw, sig] = decodeAbiParameters(PAYER_DATA_ABI, pd);
  const voucher: Voucher = {
    kind: raw.kind as 0 | 1,
    expiry: raw.expiry,
    nonce: raw.nonce,
    sessionUntil: raw.sessionUntil,
    sessionCalls: raw.sessionCalls,
    sessionWei: raw.sessionWei,
  };
  const out: DecodedPayerData = { scheme, voucher, sig };
  if (scheme === SCHEME_WOTS) {
    const [w] = decodeAbiParameters(WOTS_SIG_ABI, sig);
    out.wots = { leafIndex: w.leafIndex, chains: [...w.chains], authPath: [...w.authPath] };
  }
  return out;
}
